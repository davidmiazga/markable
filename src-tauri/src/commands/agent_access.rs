//! Agent access: a local server that an agent the user already runs reaches
//! through the stdio MCP bridge `scripts/markable-mcp.mjs`.
//!
//! The Agent access plugin starts it with `agent_access_start` and stops it
//! with `agent_access_stop`. App setup never starts it. It listens on
//! 127.0.0.1 only, on a port the OS picks, and writes that port and a per-run
//! token to `agent-access.json` in the app data folder. Every request must
//! carry the token. The server holds no model and no API key.
//!
//! The plugin's Chat talks to the AI the person chose, with the key and model
//! from the plugin's settings file, through `agent_connection_check` and
//! `agent_chat_ask` (see "Chat with the person's AI" below).
//!
//! Routes (JSON in, `{ ok, result | error }` out):
//!   GET  /v1/status          — identifies a Markable agent server
//!   POST /v1/read_index      — index of the active vault
//!   POST /v1/read_note       — one note inside an active vault root
//!   POST /v1/write_note      — write or replace one note inside an active vault root
//!   POST /v1/read_settings   — theme.active, theme.cssOverrides, theme.graphStyle
//!   POST /v1/write_settings  — patch those three; every other settings field is kept

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

use crate::commands::vault::{build_vault_index, VaultIndexPayload};

pub const PORT_FILE_NAME: &str = "agent-access.json";
pub const SETTINGS_CHANGED_EVENT: &str = "agent-settings-changed";
pub const TOOL_NAMES: [&str; 5] = [
    "read_index",
    "read_note",
    "write_note",
    "read_settings",
    "write_settings",
];

const SETTINGS_FILENAME: &str = "settings.json";
const DEFAULT_GRAPH_STYLE: &str = "vault";
const DEFAULT_THEME: &str = "default-dark";
const BUNDLED_THEMES: [&str; 3] = ["default-light", "default-dark", "system"];
const NOTE_EXTENSIONS: [&str; 4] = ["md", "markdown", "html", "htm"];
const HTML_EXTENSIONS: [&str; 2] = ["html", "htm"];
const DEFAULT_EXCLUDE_PATTERNS: [&str; 3] = ["node_modules", ".git", "*.log"];
const DEFAULT_MAX_INDEX_SIZE: u32 = 500;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_NOTE_BYTES: usize = 8 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(3);

// ─── Errors ───────────────────────────────────────────────────────────────────

#[derive(Debug, PartialEq)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}

impl ApiError {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
    fn bad_request(message: impl Into<String>) -> Self {
        Self::new(400, message)
    }
    fn forbidden(message: impl Into<String>) -> Self {
        Self::new(403, message)
    }
    fn not_found(message: impl Into<String>) -> Self {
        Self::new(404, message)
    }
    fn too_large(message: impl Into<String>) -> Self {
        Self::new(413, message)
    }
    fn internal(message: impl Into<String>) -> Self {
        Self::new(500, message)
    }
}

// ─── Note paths ───────────────────────────────────────────────────────────────

/// Drop `.` and resolve `..` without touching the disk. `None` when `..`
/// climbs above the start of the path.
fn normalize_lexically(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    Some(out)
}

fn has_extension(path: &Path, allowed: &[&str]) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| allowed.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// Resolve `requested` to a note inside one of `roots`.
///
/// `requested` is absolute, or relative to the first root. After `.` and `..`
/// are resolved it must sit below a root, have no hidden component, end in
/// `.md`, `.markdown`, `.html`, or `.htm`, and the nearest part of it that
/// exists on disk must not lead out of the root through a symlink.
pub fn resolve_note_path(requested: &str, roots: &[String]) -> Result<PathBuf, ApiError> {
    let requested = requested.trim();
    if requested.is_empty() {
        return Err(ApiError::bad_request("A note path is required."));
    }
    if requested.contains('\0') {
        return Err(ApiError::bad_request("The note path is not valid."));
    }
    let first_root = roots
        .first()
        .ok_or_else(|| ApiError::bad_request("No vault is open in Markable."))?;

    let raw = Path::new(requested);
    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        Path::new(first_root.trim()).join(raw)
    };
    let outside = || ApiError::forbidden(format!("{} is outside the open vault.", requested));
    let candidate = normalize_lexically(&joined).ok_or_else(outside)?;

    let root = roots
        .iter()
        .filter_map(|root| normalize_lexically(Path::new(root.trim())))
        .find(|root| candidate.starts_with(root) && candidate != *root)
        .ok_or_else(outside)?;

    let relative = candidate.strip_prefix(&root).map_err(|_| outside())?;
    if relative
        .components()
        .any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
    {
        return Err(ApiError::forbidden(
            "Hidden files and folders are not notes.",
        ));
    }
    if !has_extension(&candidate, &NOTE_EXTENSIONS) {
        return Err(ApiError::bad_request(
            "Only .md, .markdown, .html, and .htm notes can be read or written.",
        ));
    }

    let real_root = std::fs::canonicalize(&root).map_err(|_| {
        ApiError::not_found(format!("The vault folder {} is missing.", root.display()))
    })?;
    let mut probe = Some(candidate.as_path());
    while let Some(path) = probe {
        if let Ok(real) = std::fs::canonicalize(path) {
            if real.starts_with(&real_root) {
                return Ok(candidate);
            }
            return Err(outside());
        }
        probe = path.parent();
    }
    Err(outside())
}

// ─── Settings ─────────────────────────────────────────────────────────────────

/// The three theme fields an agent may change (docs/agent-customization.md).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentThemeFields {
    pub active: String,
    pub css_overrides: String,
    pub graph_style: String,
}

#[derive(Debug, Default, PartialEq)]
pub struct SettingsPatch {
    pub active: Option<String>,
    pub css_overrides: Option<String>,
    pub graph_style: Option<String>,
}

/// Trimmed graph style name. Blank becomes `vault`.
pub fn normalize_graph_style(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        DEFAULT_GRAPH_STYLE.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Read the agent fields from raw settings JSON, with the app's defaults.
pub fn agent_theme_fields(settings: &Value) -> AgentThemeFields {
    let theme = settings.get("theme");
    let text = |key: &str| theme.and_then(|t| t.get(key)).and_then(Value::as_str);
    AgentThemeFields {
        active: text("active")
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(DEFAULT_THEME)
            .to_string(),
        css_overrides: text("cssOverrides").unwrap_or("").to_string(),
        graph_style: normalize_graph_style(text("graphStyle").unwrap_or("")),
    }
}

/// Parse a `write_settings` body. Only `active`, `cssOverrides`, and
/// `graphStyle` are accepted, each as text, and at least one must be present.
pub fn parse_settings_patch(body: &Value) -> Result<SettingsPatch, ApiError> {
    let map = body.as_object().ok_or_else(|| {
        ApiError::bad_request("Send a JSON object with active, cssOverrides, or graphStyle.")
    })?;
    let mut patch = SettingsPatch::default();
    for (key, value) in map {
        let slot = match key.as_str() {
            "active" => &mut patch.active,
            "cssOverrides" => &mut patch.css_overrides,
            "graphStyle" => &mut patch.graph_style,
            other => {
                return Err(ApiError::bad_request(format!(
                    "{} cannot be changed. Only active, cssOverrides, and graphStyle can.",
                    other
                )))
            }
        };
        let text = value
            .as_str()
            .ok_or_else(|| ApiError::bad_request(format!("{} must be text.", key)))?;
        *slot = Some(text.to_string());
    }
    if let Some(active) = patch.active.as_mut() {
        *active = active.trim().to_string();
        if active.is_empty() {
            return Err(ApiError::bad_request("active must name a theme."));
        }
    }
    if let Some(style) = patch.graph_style.as_mut() {
        *style = normalize_graph_style(style);
    }
    if patch == SettingsPatch::default() {
        return Err(ApiError::bad_request(
            "Pass at least one of active, cssOverrides, or graphStyle.",
        ));
    }
    Ok(patch)
}

/// Patch the agent fields into raw settings JSON. Every other field, inside
/// and outside `theme`, is kept. The stored graph style is always normalized.
pub fn apply_settings_patch(
    settings: &mut Value,
    patch: &SettingsPatch,
) -> Result<AgentThemeFields, ApiError> {
    let root = settings
        .as_object_mut()
        .ok_or_else(|| ApiError::internal("Markable settings are not a JSON object."))?;
    let theme = root
        .entry("theme")
        .or_insert_with(|| Value::Object(Map::new()));
    if !theme.is_object() {
        *theme = Value::Object(Map::new());
    }
    let theme = theme
        .as_object_mut()
        .ok_or_else(|| ApiError::internal("Markable theme settings are not an object."))?;
    if let Some(active) = &patch.active {
        theme.insert("active".to_string(), Value::String(active.clone()));
    }
    if let Some(css) = &patch.css_overrides {
        theme.insert("cssOverrides".to_string(), Value::String(css.clone()));
    }
    let style = patch
        .graph_style
        .clone()
        .or_else(|| {
            theme
                .get("graphStyle")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    theme.insert(
        "graphStyle".to_string(),
        Value::String(normalize_graph_style(&style)),
    );
    Ok(agent_theme_fields(settings))
}

/// Theme names `theme.active` accepts: the bundled three, then `custom:<file>`
/// for each `.css` file in the app's themes folder.
pub fn available_themes(data_dir: &Path) -> Vec<String> {
    let mut custom: Vec<String> = std::fs::read_dir(data_dir.join("themes"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && has_extension(path, &["css"]))
        .filter_map(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .map(|name| format!("custom:{}", name))
        })
        .collect();
    custom.sort();
    BUNDLED_THEMES
        .iter()
        .map(|name| name.to_string())
        .chain(custom)
        .collect()
}

/// The vault named by `activeVaultId`, read from raw settings JSON.
#[derive(Debug, Clone, PartialEq)]
pub struct ActiveVault {
    pub id: String,
    pub name: String,
    pub root_paths: Vec<String>,
    pub exclude_patterns: Vec<String>,
    pub max_index_size: u32,
}

pub fn active_vault(settings: &Value) -> Option<ActiveVault> {
    let id = settings.get("activeVaultId")?.as_str()?;
    let entry = settings
        .get("vaults")?
        .as_array()?
        .iter()
        .find(|vault| vault.get("id").and_then(Value::as_str) == Some(id))?;
    let strings = |key: &str| -> Option<Vec<String>> {
        entry.get(key).and_then(Value::as_array).map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty())
                .collect()
        })
    };
    let root_paths = strings("rootPaths").unwrap_or_default();
    if root_paths.is_empty() {
        return None;
    }
    Some(ActiveVault {
        id: id.to_string(),
        name: entry
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        root_paths,
        exclude_patterns: strings("excludePatterns").unwrap_or_else(|| {
            DEFAULT_EXCLUDE_PATTERNS
                .iter()
                .map(|p| p.to_string())
                .collect()
        }),
        max_index_size: entry
            .get("maxIndexSize")
            .and_then(Value::as_u64)
            .map(|n| n.min(u32::MAX as u64) as u32)
            .unwrap_or(DEFAULT_MAX_INDEX_SIZE),
    })
}

fn index_view(vault: &ActiveVault, payload: VaultIndexPayload) -> Value {
    let html_notes: Vec<Value> = payload
        .non_md_files
        .iter()
        .filter(|file| has_extension(Path::new(&file.path), &HTML_EXTENSIONS))
        .map(|file| json!({ "path": file.path, "name": file.name }))
        .collect();
    json!({
        "vaultId": payload.vault_id,
        "name": vault.name,
        "rootPaths": vault.root_paths,
        "builtAt": payload.built_at,
        "capped": payload.capped,
        "totalFilesFound": payload.total_files_found,
        "entries": payload.entries,
        "htmlNotes": html_notes,
        "folders": payload.directories,
    })
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────

#[derive(Debug)]
struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    fn json_body(&self) -> Result<Value, ApiError> {
        if self.body.is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_slice(&self.body)
            .map_err(|_| ApiError::bad_request("The request body must be JSON."))
    }
}

fn read_request<R: Read>(reader: &mut R) -> Result<Request, ApiError> {
    let unreadable = |_| ApiError::bad_request("The request could not be read.");
    let mut buf: Vec<u8> = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break at;
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err(ApiError::too_large("Request headers are too large."));
        }
        let n = reader.read(&mut chunk).map_err(unreadable)?;
        if n == 0 {
            return Err(ApiError::bad_request("The request ended early."));
        }
        buf.extend_from_slice(&chunk[..n]);
    };

    let head = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| ApiError::bad_request("Request headers must be UTF-8."))?;
    let mut lines = head.split("\r\n");
    let mut request_line = lines.next().unwrap_or("").split(' ');
    let method = request_line.next().unwrap_or("").to_string();
    let path = request_line.next().unwrap_or("").to_string();
    if method.is_empty() || path.is_empty() {
        return Err(ApiError::bad_request("The request line is not valid."));
    }
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(key, value)| (key.trim().to_ascii_lowercase(), value.trim().to_string()))
        .collect();
    let mut request = Request {
        method,
        path,
        headers,
        body: Vec::new(),
    };

    if request.header("transfer-encoding").is_some() {
        return Err(ApiError::bad_request(
            "Send a Content-Length body, not a chunked one.",
        ));
    }
    let length = match request.header("content-length") {
        Some(value) => value
            .parse::<usize>()
            .map_err(|_| ApiError::bad_request("Content-Length is not a number."))?,
        None => 0,
    };
    if length > MAX_BODY_BYTES {
        return Err(ApiError::too_large("The request body is too large."));
    }
    let mut body = buf[header_end + 4..].to_vec();
    if body.len() < length {
        let mut rest = vec![0u8; length - body.len()];
        reader.read_exact(&mut rest).map_err(unreadable)?;
        body.extend_from_slice(&rest);
    }
    body.truncate(length);
    request.body = body;
    Ok(request)
}

fn write_response<W: Write>(writer: &mut W, status: u16, body: &Value) -> std::io::Result<()> {
    let text = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    };
    write!(
        writer,
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        status,
        reason,
        text.len()
    )?;
    writer.write_all(&text)?;
    writer.flush()
}

fn same_token(presented: &[u8], expected: &[u8]) -> bool {
    presented.len() == expected.len()
        && presented
            .iter()
            .zip(expected)
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// Browsers send `Origin`; the bridge does not. `Host` must name this port on
/// loopback, which blocks DNS rebinding. The token must match the port file.
fn check_access(request: &Request, token: &str, port: u16) -> Result<(), ApiError> {
    if request.header("origin").is_some() {
        return Err(ApiError::forbidden("Browser requests are not accepted."));
    }
    let host = request.header("host").unwrap_or("");
    let local = [format!("127.0.0.1:{}", port), format!("localhost:{}", port)];
    if !local.iter().any(|name| name.eq_ignore_ascii_case(host)) {
        return Err(ApiError::forbidden("Unexpected Host header."));
    }
    let presented = request
        .header("authorization")
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or("");
    if !same_token(presented.as_bytes(), token.as_bytes()) {
        return Err(ApiError::new(
            401,
            "Missing or wrong Agent access token. Turn Agent access off and on, then try again.",
        ));
    }
    Ok(())
}

// ─── Routes ───────────────────────────────────────────────────────────────────

/// What the server needs from the running app. Tests build one over temp dirs.
pub struct ServerContext {
    /// Holds settings.json, themes/, and the port file.
    pub data_dir: PathBuf,
    pub app_id: String,
    /// Sends an event to the open window.
    pub notify: Box<dyn Fn(&str, Value) + Send + Sync>,
}

fn route(ctx: &ServerContext, request: &Request) -> Result<Value, ApiError> {
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/v1/status") => Ok(json!({
            "app": "markable",
            "appId": ctx.app_id,
            "tools": TOOL_NAMES,
        })),
        ("POST", "/v1/read_index") => read_index(ctx),
        ("POST", "/v1/read_note") => read_note(ctx, &request.json_body()?),
        ("POST", "/v1/write_note") => write_note(ctx, &request.json_body()?),
        ("POST", "/v1/read_settings") => read_settings(ctx),
        ("POST", "/v1/write_settings") => write_settings(ctx, &request.json_body()?),
        (method, path) => Err(ApiError::not_found(format!(
            "No route for {} {}.",
            method, path
        ))),
    }
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn required_text<'a>(body: &'a Value, key: &str) -> Result<&'a str, ApiError> {
    body.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request(format!("{} must be text.", key)))
}

fn load_settings(ctx: &ServerContext) -> Result<Value, ApiError> {
    let path = ctx.data_dir.join(SETTINGS_FILENAME);
    let text = std::fs::read_to_string(&path)
        .map_err(|e| ApiError::internal(format!("Markable settings could not be read: {}", e)))?;
    let value: Value = serde_json::from_str(&text)
        .map_err(|e| ApiError::internal(format!("Markable settings are not valid JSON: {}", e)))?;
    if !value.is_object() {
        return Err(ApiError::internal(
            "Markable settings are not a JSON object.",
        ));
    }
    Ok(value)
}

fn open_vault(ctx: &ServerContext) -> Result<ActiveVault, ApiError> {
    active_vault(&load_settings(ctx)?).ok_or_else(|| {
        ApiError::bad_request("No vault is open in Markable. Open one in the app first.")
    })
}

fn read_index(ctx: &ServerContext) -> Result<Value, ApiError> {
    let vault = open_vault(ctx)?;
    let payload = tauri::async_runtime::block_on(build_vault_index(
        vault.id.clone(),
        vault.root_paths.clone(),
        vault.exclude_patterns.clone(),
        vault.max_index_size,
        vault.name.clone(),
    ))
    .map_err(ApiError::internal)?;
    Ok(index_view(&vault, payload))
}

fn read_note(ctx: &ServerContext, body: &Value) -> Result<Value, ApiError> {
    let vault = open_vault(ctx)?;
    let path = resolve_note_path(required_text(body, "path")?, &vault.root_paths)?;
    let missing = || ApiError::not_found(format!("No note at {}.", path.display()));
    let meta = std::fs::metadata(&path).map_err(|_| missing())?;
    if !meta.is_file() {
        return Err(missing());
    }
    if meta.len() > MAX_NOTE_BYTES as u64 {
        return Err(ApiError::too_large("The note is too large to send."));
    }
    let content = crate::commands::io::read_file(path_text(&path)).map_err(ApiError::internal)?;
    Ok(json!({ "path": path_text(&path), "content": content }))
}

fn write_note(ctx: &ServerContext, body: &Value) -> Result<Value, ApiError> {
    let vault = open_vault(ctx)?;
    let path = resolve_note_path(required_text(body, "path")?, &vault.root_paths)?;
    let content = required_text(body, "content")?;
    if content.len() > MAX_NOTE_BYTES {
        return Err(ApiError::too_large("The note is too large to write."));
    }
    let folder = path.parent().unwrap_or(Path::new(""));
    if !folder.is_dir() {
        return Err(ApiError::bad_request(format!(
            "The folder {} does not exist. Create it in Markable first.",
            folder.display()
        )));
    }
    if path.is_dir() {
        return Err(ApiError::bad_request(format!(
            "{} is a folder, not a note.",
            path.display()
        )));
    }
    let created = !path.exists();
    crate::commands::io::write_file(path_text(&path), content.to_string())
        .map_err(ApiError::internal)?;
    Ok(json!({
        "path": path_text(&path),
        "created": created,
        "bytes": content.len(),
    }))
}

fn read_settings(ctx: &ServerContext) -> Result<Value, ApiError> {
    let settings = load_settings(ctx)?;
    Ok(json!({
        "theme": agent_theme_fields(&settings),
        "themes": available_themes(&ctx.data_dir),
    }))
}

fn write_settings(ctx: &ServerContext, body: &Value) -> Result<Value, ApiError> {
    let patch = parse_settings_patch(body)?;
    if let Some(active) = &patch.active {
        let themes = available_themes(&ctx.data_dir);
        if !themes.iter().any(|name| name == active) {
            return Err(ApiError::bad_request(format!(
                "Unknown theme {}. Use one of: {}.",
                active,
                themes.join(", ")
            )));
        }
    }
    let mut settings = load_settings(ctx)?;
    let theme = apply_settings_patch(&mut settings, &patch)?;
    let text = serde_json::to_string_pretty(&settings)
        .map_err(|e| ApiError::internal(format!("Failed to serialize settings: {}", e)))?;
    crate::commands::io::write_file(path_text(&ctx.data_dir.join(SETTINGS_FILENAME)), text)
        .map_err(ApiError::internal)?;
    (ctx.notify)(SETTINGS_CHANGED_EVENT, json!({ "theme": theme }));
    Ok(json!({ "theme": theme }))
}

fn serve_connection(ctx: &ServerContext, token: &str, port: u16, stream: &mut TcpStream) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let outcome = read_request(stream).and_then(|request| {
        check_access(&request, token, port)?;
        route(ctx, &request)
    });
    let (status, body) = match outcome {
        Ok(result) => (200, json!({ "ok": true, "result": result })),
        Err(error) => (error.status, json!({ "ok": false, "error": error.message })),
    };
    let _ = write_response(stream, status, &body);
}

// ─── Server lifecycle ─────────────────────────────────────────────────────────

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn write_port_file(path: &Path, port: u16, token: &str, app_id: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create the app data folder: {}", e))?;
    }
    let body = json!({
        "port": port,
        "token": token,
        "pid": std::process::id(),
        "appId": app_id,
        "startedAt": now_ms(),
    });
    let text = serde_json::to_string_pretty(&body)
        .map_err(|e| format!("Failed to serialize the port file: {}", e))?;
    let temp = path.with_extension("json.tmp");
    let _ = std::fs::remove_file(&temp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options.open(&temp).and_then(|mut file| {
        file.write_all(text.as_bytes())?;
        file.sync_all()
    });
    let renamed = written.and_then(|_| std::fs::rename(&temp, path));
    renamed.map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        format!("Failed to write {}: {}", path.display(), e)
    })
}

/// Remove the port file only when it still holds this server's token, so a
/// second copy of the app that wrote it later keeps its own.
fn remove_port_file(path: &Path, token: &str) {
    let ours = std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| {
            value
                .get("token")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .map(|stored| stored == token)
        .unwrap_or(false);
    if ours {
        let _ = std::fs::remove_file(path);
    }
}

/// Port, port file, and app id the plugin shows. The token stays in the file.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAccessStatus {
    pub port: u16,
    pub port_file: String,
    pub app_id: String,
}

pub struct AgentServer {
    port: u16,
    token: String,
    port_file: PathBuf,
    app_id: String,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl AgentServer {
    /// Bind 127.0.0.1 on a free port, write the port file, and serve
    /// requests one at a time on a background thread until `stop`.
    pub fn start(ctx: ServerContext) -> Result<AgentServer, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .map_err(|e| format!("Agent access could not listen on 127.0.0.1: {}", e))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Agent access could not read its port: {}", e))?
            .port();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let port_file = ctx.data_dir.join(PORT_FILE_NAME);
        let app_id = ctx.app_id.clone();
        write_port_file(&port_file, port, &token, &app_id)?;

        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let thread_token = token.clone();
        let spawned = std::thread::Builder::new()
            .name("markable-agent-access".to_string())
            .spawn(move || {
                for connection in listener.incoming() {
                    if thread_stop.load(Ordering::SeqCst) {
                        break;
                    }
                    match connection {
                        Ok(mut stream) => serve_connection(&ctx, &thread_token, port, &mut stream),
                        Err(e) => {
                            eprintln!("[agent-access] accept failed: {}", e);
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                }
            });
        let thread = spawned.map_err(|e| {
            remove_port_file(&port_file, &token);
            format!("Agent access could not start its thread: {}", e)
        })?;

        Ok(AgentServer {
            port,
            token,
            port_file,
            app_id,
            stop,
            thread: Some(thread),
        })
    }

    pub fn status(&self) -> AgentAccessStatus {
        AgentAccessStatus {
            port: self.port,
            port_file: path_text(&self.port_file),
            app_id: self.app_id.clone(),
        }
    }

    /// Stop listening and remove the port file.
    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        let Some(thread) = self.thread.take() else {
            return;
        };
        self.stop.store(true, Ordering::SeqCst);
        // The accept loop blocks; one connection wakes it to see the flag.
        let wake = SocketAddr::from(([127, 0, 0, 1], self.port));
        if TcpStream::connect_timeout(&wake, Duration::from_secs(1)).is_ok() {
            let _ = thread.join();
        }
        remove_port_file(&self.port_file, &self.token);
    }
}

impl Drop for AgentServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// ─── Tauri commands ───────────────────────────────────────────────────────────

/// The running server, if the plugin has turned it on.
#[derive(Default)]
pub struct AgentAccessState(Mutex<Option<AgentServer>>);

/// Called by the Agent access plugin's onEnable. Starting twice returns the
/// running server's status.
#[tauri::command]
pub async fn agent_access_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AgentAccessState>,
) -> Result<AgentAccessStatus, String> {
    let mut slot = state
        .0
        .lock()
        .map_err(|_| "Agent access state is unavailable.".to_string())?;
    if let Some(server) = slot.as_ref() {
        return Ok(server.status());
    }
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data directory: {}", e))?;
    let emitter = app.clone();
    let server = AgentServer::start(ServerContext {
        data_dir,
        app_id: app.config().identifier.clone(),
        notify: Box::new(move |event, payload| {
            let _ = emitter.emit(event, payload);
        }),
    })?;
    let status = server.status();
    *slot = Some(server);
    Ok(status)
}

/// Called by the Agent access plugin's onDisable.
#[tauri::command]
pub async fn agent_access_stop(state: tauri::State<'_, AgentAccessState>) -> Result<(), String> {
    let server = state
        .0
        .lock()
        .map_err(|_| "Agent access state is unavailable.".to_string())?
        .take();
    if let Some(server) = server {
        server.stop();
    }
    Ok(())
}

/// Stop the server when the app exits with the plugin still on.
pub fn stop_on_exit(app: &tauri::AppHandle) {
    let server = app
        .try_state::<AgentAccessState>()
        .and_then(|state| state.0.lock().ok().and_then(|mut slot| slot.take()));
    if let Some(server) = server {
        server.stop();
    }
}

// ─── Chat with the person's AI ────────────────────────────────────────────────
//
// Chat sends the transcript to the AI the person chose, with the key and model
// stored in `plugins/agent-access/settings.json`. The request goes through
// `curl`, which reads its whole config (key included) from stdin, so the key
// never shows in the process list.

const CHAT_SYSTEM_PROMPT: &str =
    "You are a helpful assistant chatting inside Markable, a Markdown notes app. Answer in plain text.";
const CHECK_PROMPT: &str = "Reply with the single word pong.";
const CLAUDE_MAX_TOKENS: u32 = 4096;
const CONNECT_TIMEOUT_SECS: u32 = 10;
const REPLY_TIMEOUT_SECS: u32 = 120;
const CURL_TIMED_OUT: i32 = 28;

/// Result of Check: `message` is the plain line the settings page shows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConnectionCheck {
    pub ok: bool,
    pub message: String,
}

/// One transcript entry sent to the AI. `role` is `user` or `assistant`.
#[derive(Debug, Clone, Deserialize)]
pub struct ChatTurn {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Provider {
    OpenRouter,
    Claude,
    OpenAi,
    Gemini,
    OpenCode,
    Local,
}

impl Provider {
    fn parse(id: &str) -> Provider {
        match id.trim() {
            "claude" => Provider::Claude,
            "openai" => Provider::OpenAi,
            "gemini" => Provider::Gemini,
            "opencode" => Provider::OpenCode,
            "local" => Provider::Local,
            _ => Provider::OpenRouter,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Provider::OpenRouter => "OpenRouter",
            Provider::Claude => "Anthropic/Claude",
            Provider::OpenAi => "OpenAI/ChatGPT",
            Provider::Gemini => "Google/Gemini",
            Provider::OpenCode => "OpenCode",
            Provider::Local => "Local",
        }
    }

    fn default_address(self) -> &'static str {
        match self {
            Provider::OpenRouter => "https://openrouter.ai/api/v1",
            Provider::Claude => "https://api.anthropic.com/v1",
            Provider::OpenAi => "https://api.openai.com/v1",
            Provider::Gemini => "https://generativelanguage.googleapis.com/v1beta",
            Provider::OpenCode => "https://opencode.ai/inference/openai/v1",
            Provider::Local => "http://127.0.0.1:11434/v1",
        }
    }

    fn needs_key(self) -> bool {
        self != Provider::Local
    }

    /// The service a pasted key belongs to, judged by its prefix.
    fn of_key(key: &str) -> Option<Provider> {
        if key.starts_with("sk-or-") {
            Some(Provider::OpenRouter)
        } else if key.starts_with("sk-ant-") {
            Some(Provider::Claude)
        } else if key.starts_with("oc_sk_") {
            Some(Provider::OpenCode)
        } else if key.starts_with("AIza") || key.starts_with("AQ.") {
            Some(Provider::Gemini)
        } else if key.starts_with("sk-") {
            Some(Provider::OpenAi)
        } else {
            None
        }
    }
}

/// Keys carry no whitespace or quotes; pasting often adds both.
fn clean_key(value: &str) -> String {
    value
        .chars()
        .filter(|c| !c.is_whitespace() && !c.is_control() && *c != '"' && *c != '\'')
        .collect()
}

/// The four facts Chat needs, as stored in the plugin's settings file.
#[derive(Debug, Clone)]
struct Connection {
    provider: Provider,
    address: String,
    key: String,
    model: String,
}

impl Connection {
    fn new(provider: &str, address: &str, key: &str, model: &str) -> Connection {
        let provider = Provider::parse(provider);
        let address = address.trim().trim_end_matches('/');
        Connection {
            provider,
            address: if address.is_empty() {
                provider.default_address().to_string()
            } else {
                address.to_string()
            },
            key: if provider.needs_key() {
                clean_key(key)
            } else {
                String::new()
            },
            model: model.trim().to_string(),
        }
    }

    /// The first missing or wrong fact, in plain words, before any call.
    fn problem(&self) -> Option<String> {
        let label = self.provider.label();
        if self.provider.needs_key() {
            if self.key.is_empty() {
                return Some(format!("Paste your {label} key."));
            }
            if let Some(other) = Provider::of_key(&self.key) {
                if other != self.provider {
                    let other_label = other.label();
                    let article = if other_label.chars().next().is_some_and(|c| {
                        matches!(c.to_ascii_uppercase(), 'A' | 'E' | 'I' | 'O' | 'U')
                    }) {
                        "an"
                    } else {
                        "a"
                    };
                    return Some(format!(
                        "This looks like {article} {other_label} key. You chose {label}."
                    ));
                }
            }
        }
        if self.model.is_empty() {
            return Some("Enter a model name.".to_string());
        }
        None
    }

    /// URL, headers, and JSON body for one chat call.
    fn request(&self, turns: &[ChatTurn]) -> (String, Vec<String>, String) {
        let messages: Vec<Value> = turns
            .iter()
            .filter(|t| (t.role == "user" || t.role == "assistant") && !t.content.trim().is_empty())
            .map(|t| json!({ "role": t.role, "content": t.content }))
            .collect();
        let mut headers = vec!["Content-Type: application/json".to_string()];
        if self.provider == Provider::Claude {
            headers.push(format!("x-api-key: {}", self.key));
            headers.push("anthropic-version: 2023-06-01".to_string());
            let body = json!({
                "model": self.model,
                "max_tokens": CLAUDE_MAX_TOKENS,
                "system": CHAT_SYSTEM_PROMPT,
                "messages": messages,
            });
            return (
                format!("{}/messages", self.address),
                headers,
                body.to_string(),
            );
        }
        if self.provider == Provider::Gemini {
            headers.push(format!("x-goog-api-key: {}", self.key));
            let contents: Vec<Value> = turns
                .iter()
                .filter(|t| {
                    (t.role == "user" || t.role == "assistant") && !t.content.trim().is_empty()
                })
                .map(|t| {
                    json!({
                        "role": if t.role == "assistant" { "model" } else { "user" },
                        "parts": [{ "text": t.content }],
                    })
                })
                .collect();
            let body = json!({
                "systemInstruction": { "parts": [{ "text": CHAT_SYSTEM_PROMPT }] },
                "contents": contents,
            });
            return (
                format!("{}/models/{}:generateContent", self.address, self.model),
                headers,
                body.to_string(),
            );
        }
        if !self.key.is_empty() {
            headers.push(format!("Authorization: Bearer {}", self.key));
        }
        if self.provider == Provider::OpenRouter {
            headers.push("X-Title: Markable".to_string());
        }
        let mut all = vec![json!({ "role": "system", "content": CHAT_SYSTEM_PROMPT })];
        all.extend(messages);
        let body = json!({ "model": self.model, "messages": all });
        (
            format!("{}/chat/completions", self.address),
            headers,
            body.to_string(),
        )
    }

    /// Plain line for a call that came back with a non-2xx status.
    fn refusal(&self, status: u16, payload: &str) -> String {
        let label = self.provider.label();
        let detail = service_error_text(payload);
        let lower = detail.to_lowercase();
        match status {
            401 | 403
                if self.provider == Provider::OpenCode
                    && (lower.contains("free") || lower.contains("subscription")) =>
            {
                format!(
                    "{label} only allows paid models or a Go subscription from Markable. Choose a paid model, then click Check again."
                )
            }
            400 | 401 | 403
                if lower.contains("api key")
                    || lower.contains("api_key")
                    || lower.contains("invalid authentication") =>
            {
                format!("{label} did not accept this key. Copy the whole key and paste it again.")
            }
            401 | 403 => {
                format!("{label} did not accept this key. Copy the whole key and paste it again.")
            }
            402 => format!(
                "{label} says the account has no credit left. Add credit, then click Check again."
            ),
            429 => {
                format!("{label} is limiting requests right now. Wait a minute, then try again.")
            }
            400 | 404 if lower.contains("model") => format!(
                "{label} does not offer the model \"{}\". Check the model name.",
                self.model
            ),
            404 => format!(
                "Nothing at {} answers chat requests. Check the address in the settings file.",
                self.address
            ),
            500..=599 => format!("{label} is having trouble right now. Try again later."),
            _ if detail.is_empty() => format!("{label} refused the request (status {status})."),
            _ => format!("{label} refused the request: {detail}"),
        }
    }

    /// Plain line for a call that never got an answer.
    fn unreachable(&self, failure: CurlFailure) -> String {
        let label = self.provider.label();
        match failure {
            CurlFailure::Missing => {
                "Markable needs curl to reach the AI, and curl is not installed.".to_string()
            }
            CurlFailure::TimedOut => format!("{label} did not answer in time. Try again."),
            CurlFailure::Unreadable => format!("The answer from {label} was not readable."),
            CurlFailure::Unreachable if self.provider == Provider::Local => format!(
                "Nothing answered at {}. Start the local AI app, then click Check again.",
                self.address
            ),
            CurlFailure::Unreachable => {
                format!("Markable could not reach {label}. Check the internet connection.")
            }
        }
    }
}

fn service_error_text(payload: &str) -> String {
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return payload.trim().chars().take(180).collect();
    };
    value
        .pointer("/error/message")
        .or_else(|| value.get("error"))
        .or_else(|| value.get("message"))
        .map(|v| {
            v.as_str()
                .map(str::to_string)
                .unwrap_or_else(|| v.to_string())
        })
        .unwrap_or_default()
}

fn reply_text(provider: Provider, payload: &str) -> Option<String> {
    let value: Value = serde_json::from_str(payload).ok()?;
    let parts = if provider == Provider::Claude {
        value.get("content")?.clone()
    } else if provider == Provider::Gemini {
        value.pointer("/candidates/0/content/parts")?.clone()
    } else {
        value.pointer("/choices/0/message/content")?.clone()
    };
    let text = match parts {
        Value::String(text) => text,
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(""),
        _ => return None,
    };
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CurlFailure {
    Missing,
    Unreachable,
    TimedOut,
    Unreadable,
}

/// A curl config value: quoted, with `\` and `"` escaped and line breaks
/// written as escapes so one value stays on one line.
fn curl_quote(value: &str) -> String {
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
        .replace('\t', "\\t");
    format!("\"{escaped}\"")
}

fn curl_config(url: &str, headers: &[String], body: &str) -> String {
    let mut config = format!("url = {}\n", curl_quote(url));
    for header in headers {
        config.push_str(&format!("header = {}\n", curl_quote(header)));
    }
    config.push_str(&format!("data-binary = {}\n", curl_quote(body)));
    config.push_str("silent\nshow-error\n");
    config.push_str(&format!("connect-timeout = {CONNECT_TIMEOUT_SECS}\n"));
    config.push_str(&format!("max-time = {REPLY_TIMEOUT_SECS}\n"));
    config.push_str(&format!("write-out = {}\n", curl_quote("\n%{http_code}")));
    config
}

/// Run curl with `config` on stdin; returns the HTTP status and body.
fn run_curl(config: &str) -> Result<(u16, String), CurlFailure> {
    let mut child = Command::new("curl")
        .args(["-q", "--config", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| CurlFailure::Missing)?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(config.as_bytes())
            .map_err(|_| CurlFailure::Unreachable)?;
    }
    let output = child
        .wait_with_output()
        .map_err(|_| CurlFailure::Unreachable)?;
    match output.status.code() {
        Some(0) => {}
        Some(CURL_TIMED_OUT) => return Err(CurlFailure::TimedOut),
        _ => return Err(CurlFailure::Unreachable),
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let (payload, code) = text.rsplit_once('\n').ok_or(CurlFailure::Unreadable)?;
    let status = code
        .trim()
        .parse::<u16>()
        .map_err(|_| CurlFailure::Unreadable)?;
    Ok((status, payload.to_string()))
}

/// One chat call. `Err` is the plain line to show the person.
fn ask(connection: &Connection, turns: &[ChatTurn]) -> Result<String, String> {
    if let Some(problem) = connection.problem() {
        return Err(problem);
    }
    let (url, headers, body) = connection.request(turns);
    let (status, payload) = run_curl(&curl_config(&url, &headers, &body))
        .map_err(|failure| connection.unreachable(failure))?;
    if !(200..300).contains(&status) {
        return Err(connection.refusal(status, &payload));
    }
    reply_text(connection.provider, &payload).ok_or_else(|| {
        format!(
            "{} answered, but the reply was empty.",
            connection.provider.label()
        )
    })
}

async fn ask_off_thread(connection: Connection, turns: Vec<ChatTurn>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || ask(&connection, &turns))
        .await
        .map_err(|_| "The chat call stopped unexpectedly.".to_string())?
}

/// Path of the Agent access settings file, for Show settings file.
#[tauri::command]
pub fn agent_settings_file(app: tauri::AppHandle) -> Result<String, String> {
    let path = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not find the app data folder: {e}"))?
        .join("plugins")
        .join("agent-access")
        .join("settings.json");
    Ok(path_text(&path))
}

/// Check the AI, key, and model with one real call.
#[tauri::command]
pub async fn agent_connection_check(
    provider: String,
    address: String,
    api_key: String,
    model: String,
) -> Result<AgentConnectionCheck, String> {
    let connection = Connection::new(&provider, &address, &api_key, &model);
    let turns = vec![ChatTurn {
        role: "user".to_string(),
        content: CHECK_PROMPT.to_string(),
    }];
    Ok(match ask_off_thread(connection, turns).await {
        Ok(_) => AgentConnectionCheck {
            ok: true,
            message: "Connected. Chat is ready.".to_string(),
        },
        Err(message) => AgentConnectionCheck { ok: false, message },
    })
}

/// Send the Chat transcript to the AI and return its reply.
#[tauri::command]
pub async fn agent_chat_ask(
    provider: String,
    address: String,
    api_key: String,
    model: String,
    messages: Vec<ChatTurn>,
) -> Result<String, String> {
    let connection = Connection::new(&provider, &address, &api_key, &model);
    ask_off_thread(connection, messages).await
}

// ─── Tests ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn text(path: &Path) -> String {
        path.to_string_lossy().to_string()
    }

    fn vault_dir() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("vault/notes")).unwrap();
        let root = text(&dir.path().join("vault"));
        (dir, root)
    }

    // ── Path containment ─────────────────────────────────────────────────────

    #[test]
    fn note_path_inside_root_resolves_relative_and_absolute() {
        let (_dir, root) = vault_dir();
        let roots = vec![root.clone()];
        let expected = Path::new(&root).join("notes/a.md");

        assert_eq!(resolve_note_path("notes/a.md", &roots).unwrap(), expected);
        assert_eq!(
            resolve_note_path("./notes/x/../a.md", &roots).unwrap(),
            expected
        );
        assert_eq!(
            resolve_note_path(&text(&expected), &roots).unwrap(),
            expected
        );
        assert_eq!(
            resolve_note_path("notes/Board.HTML", &roots).unwrap(),
            Path::new(&root).join("notes/Board.HTML")
        );
    }

    #[test]
    fn note_path_cannot_climb_out_of_root() {
        let (dir, root) = vault_dir();
        let roots = vec![root.clone()];
        for escape in [
            "../outside.md".to_string(),
            "notes/../../outside.md".to_string(),
            format!("{}/notes/../../outside.md", root),
            text(&dir.path().join("outside.md")),
            "/etc/hosts.md".to_string(),
        ] {
            let error = resolve_note_path(&escape, &roots).unwrap_err();
            assert_eq!(error.status, 403, "{} should be refused", escape);
        }
    }

    #[test]
    fn note_path_sibling_with_shared_prefix_is_outside() {
        let (dir, root) = vault_dir();
        fs::create_dir_all(dir.path().join("vault-other")).unwrap();
        let sibling = text(&dir.path().join("vault-other/a.md"));
        assert_eq!(
            resolve_note_path(&sibling, &[root]).unwrap_err().status,
            403
        );
    }

    #[test]
    fn note_path_accepts_any_active_root_for_absolute_paths() {
        let (dir, root) = vault_dir();
        fs::create_dir_all(dir.path().join("second")).unwrap();
        let second = text(&dir.path().join("second"));
        let target = Path::new(&second).join("b.md");
        assert_eq!(
            resolve_note_path(&text(&target), &[root, second]).unwrap(),
            target
        );
    }

    #[test]
    fn note_path_refuses_hidden_parts_other_files_and_no_vault() {
        let (_dir, root) = vault_dir();
        let roots = vec![root.clone()];
        assert_eq!(
            resolve_note_path(".git/config.md", &roots)
                .unwrap_err()
                .status,
            403
        );
        assert_eq!(
            resolve_note_path("notes/.draft.md", &roots)
                .unwrap_err()
                .status,
            403
        );
        assert_eq!(
            resolve_note_path("notes/run.sh", &roots)
                .unwrap_err()
                .status,
            400
        );
        assert_eq!(resolve_note_path("notes", &roots).unwrap_err().status, 400);
        assert_eq!(resolve_note_path(&root, &roots).unwrap_err().status, 403);
        assert_eq!(resolve_note_path("  ", &roots).unwrap_err().status, 400);
        assert_eq!(resolve_note_path("a\0.md", &roots).unwrap_err().status, 400);
        assert_eq!(resolve_note_path("a.md", &[]).unwrap_err().status, 400);
    }

    #[cfg(unix)]
    #[test]
    fn note_path_refuses_a_symlink_out_of_root() {
        let (dir, root) = vault_dir();
        let outside = dir.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.md"), "secret").unwrap();
        std::os::unix::fs::symlink(&outside, Path::new(&root).join("link")).unwrap();
        std::os::unix::fs::symlink(
            outside.join("secret.md"),
            Path::new(&root).join("notes/alias.md"),
        )
        .unwrap();
        let roots = vec![root];
        assert_eq!(
            resolve_note_path("link/new.md", &roots).unwrap_err().status,
            403
        );
        assert_eq!(
            resolve_note_path("link/secret.md", &roots)
                .unwrap_err()
                .status,
            403
        );
        assert_eq!(
            resolve_note_path("notes/alias.md", &roots)
                .unwrap_err()
                .status,
            403
        );
    }

    // ── Settings patch ───────────────────────────────────────────────────────

    fn sample_settings() -> Value {
        json!({
            "version": 1,
            "window": { "x": 10, "y": 20, "width": 800, "height": 600 },
            "editor": { "baseFontSize": 18 },
            "theme": {
                "active": "custom:nord.css",
                "fallback": "default-dark",
                "cssOverrideBasics": { "text": "#ff0000" },
                "cssOverrides": "a { color: red; }"
            },
            "plugins": { "agent-access": { "enabled": true, "kind": "core" } },
            "vaults": [{ "id": "v1", "name": "Notes", "rootPaths": ["/notes"] }],
            "activeVaultId": "v1",
            "futureKey": { "nested": true }
        })
    }

    #[test]
    fn graph_style_blank_becomes_vault() {
        assert_eq!(normalize_graph_style(""), "vault");
        assert_eq!(normalize_graph_style("   "), "vault");
        assert_eq!(normalize_graph_style(" constellation "), "constellation");
    }

    #[test]
    fn patch_graph_style_keeps_every_other_field() {
        let mut settings = sample_settings();
        let patch = parse_settings_patch(&json!({ "graphStyle": "constellation" })).unwrap();
        let fields = apply_settings_patch(&mut settings, &patch).unwrap();

        assert_eq!(fields.graph_style, "constellation");
        assert_eq!(fields.active, "custom:nord.css");
        assert_eq!(fields.css_overrides, "a { color: red; }");

        let mut expected = sample_settings();
        expected["theme"]["graphStyle"] = json!("constellation");
        assert_eq!(settings, expected);
    }

    #[test]
    fn patch_empty_graph_style_is_stored_as_vault() {
        let mut settings = sample_settings();
        settings["theme"]["graphStyle"] = json!("constellation");
        let patch = parse_settings_patch(&json!({ "graphStyle": "" })).unwrap();
        apply_settings_patch(&mut settings, &patch).unwrap();
        assert_eq!(settings["theme"]["graphStyle"], "vault");
    }

    #[test]
    fn patch_theme_and_css_fill_a_missing_graph_style() {
        let mut settings = sample_settings();
        let patch = parse_settings_patch(&json!({
            "active": " system ",
            "cssOverrides": ""
        }))
        .unwrap();
        let fields = apply_settings_patch(&mut settings, &patch).unwrap();
        assert_eq!(
            fields,
            AgentThemeFields {
                active: "system".to_string(),
                css_overrides: String::new(),
                graph_style: "vault".to_string(),
            }
        );
        assert_eq!(settings["theme"]["fallback"], "default-dark");
        assert_eq!(settings["theme"]["cssOverrideBasics"]["text"], "#ff0000");
        assert_eq!(settings["editor"]["baseFontSize"], 18);
    }

    #[test]
    fn settings_patch_accepts_only_the_three_fields_as_text() {
        assert!(parse_settings_patch(&json!({ "fallback": "x" })).is_err());
        assert!(parse_settings_patch(&json!({ "editor": {} })).is_err());
        assert!(parse_settings_patch(&json!({ "graphStyle": 3 })).is_err());
        assert!(parse_settings_patch(&json!({ "active": "  " })).is_err());
        assert!(parse_settings_patch(&json!({})).is_err());
        assert!(parse_settings_patch(&json!("vault")).is_err());
    }

    #[test]
    fn theme_fields_use_app_defaults_when_missing() {
        assert_eq!(
            agent_theme_fields(&json!({})),
            AgentThemeFields {
                active: "default-dark".to_string(),
                css_overrides: String::new(),
                graph_style: "vault".to_string(),
            }
        );
    }

    #[test]
    fn available_themes_lists_bundled_then_custom_files() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("themes")).unwrap();
        fs::write(dir.path().join("themes/nord.css"), ":root{}").unwrap();
        fs::write(dir.path().join("themes/notes.txt"), "").unwrap();
        assert_eq!(
            available_themes(dir.path()),
            vec!["default-light", "default-dark", "system", "custom:nord.css"]
        );
    }

    #[test]
    fn active_vault_reads_the_entry_named_by_active_vault_id() {
        let vault = active_vault(&sample_settings()).unwrap();
        assert_eq!(vault.id, "v1");
        assert_eq!(vault.root_paths, vec!["/notes"]);
        assert_eq!(vault.max_index_size, 500);
        assert_eq!(
            vault.exclude_patterns,
            vec!["node_modules", ".git", "*.log"]
        );

        let mut none = sample_settings();
        none["activeVaultId"] = Value::Null;
        assert!(active_vault(&none).is_none());
    }

    // ── HTTP framing and access ──────────────────────────────────────────────

    fn parse(raw: &str) -> Result<Request, ApiError> {
        read_request(&mut raw.as_bytes())
    }

    #[test]
    fn read_request_parses_line_headers_and_body() {
        let request = parse(
            "POST /v1/read_note HTTP/1.1\r\nHost: 127.0.0.1:9\r\nContent-Length: 12\r\n\r\n{\"path\":\"a\"}x",
        )
        .unwrap();
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/v1/read_note");
        assert_eq!(request.header("host"), Some("127.0.0.1:9"));
        assert_eq!(request.json_body().unwrap(), json!({ "path": "a" }));
    }

    #[test]
    fn read_request_refuses_chunked_short_and_oversized_bodies() {
        assert!(parse("POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n").is_err());
        assert!(parse("POST / HTTP/1.1\r\nContent-Length: 10\r\n\r\n{}").is_err());
        let huge = format!(
            "POST / HTTP/1.1\r\nContent-Length: {}\r\n\r\n",
            MAX_BODY_BYTES + 1
        );
        assert_eq!(parse(&huge).unwrap_err().status, 413);
    }

    #[test]
    fn access_needs_the_token_a_loopback_host_and_no_origin() {
        let ok =
            "GET /v1/status HTTP/1.1\r\nHost: localhost:7\r\nAuthorization: Bearer t0k\r\n\r\n";
        assert!(check_access(&parse(ok).unwrap(), "t0k", 7).is_ok());

        let wrong_token = ok.replace("t0k", "bad");
        assert_eq!(
            check_access(&parse(&wrong_token).unwrap(), "t0k", 7)
                .unwrap_err()
                .status,
            401
        );
        let rebound = ok.replace("localhost:7", "evil.example:7");
        assert_eq!(
            check_access(&parse(&rebound).unwrap(), "t0k", 7)
                .unwrap_err()
                .status,
            403
        );
        let browser = ok.replace("\r\n\r\n", "\r\nOrigin: https://evil.example\r\n\r\n");
        assert_eq!(
            check_access(&parse(&browser).unwrap(), "t0k", 7)
                .unwrap_err()
                .status,
            403
        );
    }

    // ── Server (each test listens, then stops) ───────────────────────────────

    type Events = Arc<Mutex<Vec<(String, Value)>>>;

    fn start_server(data_dir: &Path) -> (AgentServer, Events) {
        let events: Events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let server = AgentServer::start(ServerContext {
            data_dir: data_dir.to_path_buf(),
            app_id: "com.markable.test".to_string(),
            notify: Box::new(move |event, payload| {
                sink.lock().unwrap().push((event.to_string(), payload));
            }),
        })
        .unwrap();
        (server, events)
    }

    fn port_file_token(data_dir: &Path) -> (u16, String) {
        let value: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join(PORT_FILE_NAME)).unwrap())
                .unwrap();
        (
            value["port"].as_u64().unwrap() as u16,
            value["token"].as_str().unwrap().to_string(),
        )
    }

    fn call(port: u16, token: &str, method: &str, path: &str, body: &Value) -> (u16, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let payload = serde_json::to_vec(body).unwrap();
        write!(
            stream,
            "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            method,
            path,
            port,
            token,
            payload.len()
        )
        .unwrap();
        stream.write_all(&payload).unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap();
        let status = head.split(' ').nth(1).unwrap().parse().unwrap();
        (status, serde_json::from_str(body).unwrap())
    }

    fn write_settings_file(data_dir: &Path, root: &str) -> Value {
        let mut settings = sample_settings();
        settings["vaults"][0]["rootPaths"] = json!([root]);
        fs::write(
            data_dir.join(SETTINGS_FILENAME),
            serde_json::to_string_pretty(&settings).unwrap(),
        )
        .unwrap();
        settings
    }

    #[test]
    fn server_writes_port_file_answers_with_token_and_stops() {
        let dir = tempfile::tempdir().unwrap();
        let (server, _) = start_server(dir.path());
        let (port, token) = port_file_token(dir.path());
        assert_eq!(server.status().port, port);

        let (status, body) = call(port, &token, "GET", "/v1/status", &json!({}));
        assert_eq!(status, 200);
        assert_eq!(body["result"]["appId"], "com.markable.test");
        assert_eq!(call(port, "wrong", "GET", "/v1/status", &json!({})).0, 401);
        assert_eq!(
            call(port, &token, "POST", "/v1/run_shell", &json!({})).0,
            404
        );

        server.stop();
        assert!(!dir.path().join(PORT_FILE_NAME).exists());
        assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    }

    #[test]
    fn server_patches_named_settings_and_tells_the_window() {
        let dir = tempfile::tempdir().unwrap();
        let before = write_settings_file(dir.path(), "/notes");
        fs::create_dir_all(dir.path().join("themes")).unwrap();
        fs::write(dir.path().join("themes/nord.css"), ":root{}").unwrap();
        let (server, events) = start_server(dir.path());
        let (port, token) = port_file_token(dir.path());

        let (status, body) = call(
            port,
            &token,
            "POST",
            "/v1/write_settings",
            &json!({ "graphStyle": "" }),
        );
        assert_eq!(status, 200, "{}", body);
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join(SETTINGS_FILENAME)).unwrap())
                .unwrap();
        let mut expected = before.clone();
        expected["theme"]["graphStyle"] = json!("vault");
        assert_eq!(saved, expected);

        let (status, _) = call(
            port,
            &token,
            "POST",
            "/v1/write_settings",
            &json!({ "active": "custom:missing.css" }),
        );
        assert_eq!(status, 400);
        let (status, _) = call(
            port,
            &token,
            "POST",
            "/v1/write_settings",
            &json!({ "fallback": "system" }),
        );
        assert_eq!(status, 400);

        let (_, read) = call(port, &token, "POST", "/v1/read_settings", &json!({}));
        assert_eq!(read["result"]["theme"]["graphStyle"], "vault");
        assert!(read["result"]["themes"]
            .as_array()
            .unwrap()
            .contains(&json!("custom:nord.css")));

        let sent = events.lock().unwrap().clone();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, SETTINGS_CHANGED_EVENT);
        assert_eq!(sent[0].1["theme"]["active"], "custom:nord.css");
        server.stop();
    }

    #[test]
    fn server_reads_and_writes_notes_only_inside_the_open_vault() {
        let dir = tempfile::tempdir().unwrap();
        let root = text(&dir.path().join("vault"));
        fs::create_dir_all(dir.path().join("vault/notes")).unwrap();
        fs::write(dir.path().join("vault/notes/a.md"), "# A\n[[b]]").unwrap();
        write_settings_file(dir.path(), &root);
        let (server, _) = start_server(dir.path());
        let (port, token) = port_file_token(dir.path());

        let (status, body) = call(
            port,
            &token,
            "POST",
            "/v1/write_note",
            &json!({ "path": "notes/board.html", "content": "<h1>Board</h1>" }),
        );
        assert_eq!(status, 200, "{}", body);
        assert_eq!(body["result"]["created"], true);
        assert_eq!(
            fs::read_to_string(dir.path().join("vault/notes/board.html")).unwrap(),
            "<h1>Board</h1>"
        );

        let (status, _) = call(
            port,
            &token,
            "POST",
            "/v1/write_note",
            &json!({ "path": "../escape.md", "content": "x" }),
        );
        assert_eq!(status, 403);
        assert!(!dir.path().join("escape.md").exists());
        let (status, _) = call(
            port,
            &token,
            "POST",
            "/v1/write_note",
            &json!({ "path": "new-folder/a.md", "content": "x" }),
        );
        assert_eq!(status, 400);

        let (status, body) = call(
            port,
            &token,
            "POST",
            "/v1/read_note",
            &json!({ "path": "notes/a.md" }),
        );
        assert_eq!(status, 200);
        assert_eq!(body["result"]["content"], "# A\n[[b]]");

        let (status, body) = call(port, &token, "POST", "/v1/read_index", &json!({}));
        assert_eq!(status, 200, "{}", body);
        let entries = body["result"]["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["title"], "A");
        assert_eq!(entries[0]["outboundLinks"], json!(["b"]));
        assert_eq!(body["result"]["htmlNotes"][0]["name"], "board.html");
        server.stop();
    }

    // ── Chat with the person's AI ────────────────────────────────────────────

    use std::sync::mpsc;

    fn user(text: &str) -> ChatTurn {
        ChatTurn {
            role: "user".to_string(),
            content: text.to_string(),
        }
    }

    /// Answer one HTTP request with `status` and `body`; the receiver gets
    /// the raw request text.
    fn fake_ai(status: u16, body: &str) -> (String, mpsc::Receiver<String>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = format!(
            "http://127.0.0.1:{}/v1",
            listener.local_addr().unwrap().port()
        );
        let body = body.to_string();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = stream.read(&mut buf).unwrap();
                request.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&request).to_string();
                if let Some((head, rest)) = text.split_once("\r\n\r\n") {
                    let length = head
                        .lines()
                        .find_map(|l| {
                            l.to_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().to_string())
                        })
                        .and_then(|v| v.parse::<usize>().ok())
                        .unwrap_or(0);
                    if rest.len() >= length {
                        let _ = tx.send(text);
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            let response = format!(
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes());
        });
        (address, rx)
    }

    fn received(rx: &mpsc::Receiver<String>) -> String {
        rx.recv_timeout(Duration::from_secs(5)).expect("no request")
    }

    #[test]
    fn key_loses_spaces_and_quotes_and_local_ignores_it() {
        assert_eq!(clean_key("  \"sk-or-abc\"\n"), "sk-or-abc");
        assert_eq!(clean_key("'sk-ant- 123'"), "sk-ant-123");
        let local = Connection::new("local", "", "sk-or-abc", "llama3.2");
        assert_eq!(local.key, "");
        assert_eq!(local.address, "http://127.0.0.1:11434/v1");
        assert_eq!(local.problem(), None);
    }

    #[test]
    fn check_names_the_missing_or_wrong_fact() {
        let missing = Connection::new("openai", "", "  ", "gpt-6-luna");
        assert_eq!(missing.problem().unwrap(), "Paste your OpenAI/ChatGPT key.");

        let other = Connection::new("openrouter", "", "sk-ant-xyz", "openrouter/free");
        assert_eq!(
            other.problem().unwrap(),
            "This looks like an Anthropic/Claude key. You chose OpenRouter."
        );

        let gemini_as_openai = Connection::new("openai", "", "AQ.xyz", "gpt-6-luna");
        assert_eq!(
            gemini_as_openai.problem().unwrap(),
            "This looks like a Google/Gemini key. You chose OpenAI/ChatGPT."
        );

        let no_model = Connection::new("claude", "", "sk-ant-xyz", " ");
        assert_eq!(no_model.problem().unwrap(), "Enter a model name.");

        let fine = Connection::new("claude", "", "sk-ant-xyz", "claude-haiku-5-5");
        assert_eq!(fine.problem(), None);
    }

    #[test]
    fn refusals_are_plain_lines() {
        let c = Connection::new("openai", "", "sk-x", "gpt-x");
        assert!(c
            .refusal(401, "{}")
            .starts_with("OpenAI/ChatGPT did not accept this key."));
        assert_eq!(
            c.refusal(
                404,
                r#"{"error":{"message":"The model `gpt-x` does not exist"}}"#
            ),
            "OpenAI/ChatGPT does not offer the model \"gpt-x\". Check the model name."
        );
        assert!(c.refusal(402, "{}").contains("no credit"));
        assert!(c
            .refusal(404, "not here")
            .starts_with("Nothing at https://api.openai.com/v1"));
        assert_eq!(
            c.refusal(418, r#"{"error":"teapot"}"#),
            "OpenAI/ChatGPT refused the request: teapot"
        );
        let gemini = Connection::new("gemini", "", "AQ.x", "gemini-3.8-flash");
        assert!(gemini
            .refusal(
                400,
                r#"{"error":{"message":"API key not valid. Please pass a valid API key."}}"#
            )
            .starts_with("Google/Gemini did not accept this key."));
        let opencode = Connection::new("opencode", "", "oc_sk_x", "opencode/free");
        assert!(opencode
            .refusal(
                403,
                r#"{"error":{"message":"Free-tier models are only available from OpenCode"}}"#
            )
            .contains("paid models or a Go subscription"));
    }

    #[test]
    fn curl_config_keeps_each_value_on_one_quoted_line() {
        let config = curl_config(
            "http://x/v1",
            &["Authorization: Bearer k\"1".to_string()],
            "{\"a\":\"b\\nc\"}",
        );
        assert!(config.contains("header = \"Authorization: Bearer k\\\"1\"\n"));
        assert!(config.contains("data-binary = \"{\\\"a\\\":\\\"b\\\\nc\\\"}\"\n"));
        assert!(config.contains("write-out = \"\\n%{http_code}\"\n"));
    }

    #[test]
    fn openai_style_call_sends_key_and_transcript_and_reads_reply() {
        let (address, rx) = fake_ai(200, r#"{"choices":[{"message":{"content":" Hi there "}}]}"#);
        let c = Connection::new("openai", &address, "sk-test-1", "gpt-6-luna");
        let turns = vec![
            user("hello"),
            ChatTurn {
                role: "assistant".to_string(),
                content: "hey".to_string(),
            },
            user("say \"hi\"\nplease"),
        ];
        assert_eq!(ask(&c, &turns).unwrap(), "Hi there");

        let request = received(&rx);
        assert!(request.starts_with("POST /v1/chat/completions "));
        assert!(request.contains("Authorization: Bearer sk-test-1"));
        let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["model"], "gpt-6-luna");
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][3]["content"], "say \"hi\"\nplease");
    }

    #[test]
    fn claude_call_uses_messages_route_and_its_key_header() {
        let (address, rx) = fake_ai(200, r#"{"content":[{"type":"text","text":"pong"}]}"#);
        let c = Connection::new("claude", &address, "sk-ant-test", "claude-haiku-5-5");
        assert_eq!(ask(&c, &[user(CHECK_PROMPT)]).unwrap(), "pong");

        let request = received(&rx);
        assert!(request.starts_with("POST /v1/messages "));
        assert!(request.contains("x-api-key: sk-ant-test"));
        assert!(!request.contains("Authorization"));
    }

    #[test]
    fn gemini_call_uses_generate_content_and_its_key_header() {
        let (address, rx) = fake_ai(
            200,
            r#"{"candidates":[{"content":{"parts":[{"text":"pong"}]}}]}"#,
        );
        let c = Connection::new("gemini", &address, "AQ.test", "gemini-3.8-flash");
        assert_eq!(ask(&c, &[user(CHECK_PROMPT)]).unwrap(), "pong");

        let request = received(&rx);
        assert!(request.starts_with("POST /v1/models/gemini-3.8-flash:generateContent "));
        assert!(request.contains("x-goog-api-key: AQ.test"));
        assert!(!request.contains("Authorization"));
        let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["contents"][0]["role"], "user");
        assert_eq!(body["contents"][0]["parts"][0]["text"], CHECK_PROMPT);
    }

    #[test]
    fn opencode_call_uses_openai_style_and_its_key() {
        let (address, rx) = fake_ai(200, r#"{"choices":[{"message":{"content":"pong"}}]}"#);
        let c = Connection::new("opencode", &address, "oc_sk_test", "glm-5.3");
        assert_eq!(ask(&c, &[user(CHECK_PROMPT)]).unwrap(), "pong");

        let request = received(&rx);
        assert!(request.starts_with("POST /v1/chat/completions "));
        assert!(request.contains("Authorization: Bearer oc_sk_test"));
        let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["model"], "glm-5.3");
    }

    #[test]
    fn rejected_key_comes_back_as_a_plain_line() {
        let (address, _rx) = fake_ai(401, r#"{"error":{"message":"Invalid API key"}}"#);
        let c = Connection::new("openrouter", &address, "sk-or-bad", "openrouter/free");
        assert_eq!(
            ask(&c, &[user("hi")]).unwrap_err(),
            "OpenRouter did not accept this key. Copy the whole key and paste it again."
        );
    }

    #[test]
    fn local_ai_that_is_not_running_says_so() {
        let port = TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let address = format!("http://127.0.0.1:{port}/v1");
        let c = Connection::new("local", &address, "", "llama3.2");
        assert_eq!(
            ask(&c, &[user("hi")]).unwrap_err(),
            format!(
                "Nothing answered at {address}. Start the local AI app, then click Check again."
            )
        );
    }
}
