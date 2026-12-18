#!/usr/bin/env node
/**
 * Stdio MCP bridge for Markable's Agent access plugin.
 *
 * An agent starts this script as an MCP server. Each tool call is forwarded
 * to the local server Markable runs while the Agent access plugin is on. The
 * port and token come from `agent-access.json` in Markable's app data folder;
 * when no running Markable answers, the call returns an error saying the
 * plugin is off. Nothing here talks to anything but 127.0.0.1.
 *
 * Framing: reads Content-Length framed or newline-delimited JSON-RPC, and
 * answers in the framing the client used.
 *
 * Environment:
 *   MARKABLE_AGENT_PORT_FILE  exact port file to use
 *   MARKABLE_APP_ID           bundle id of the Markable to reach (e.g. com.markable.editor)
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PORT_FILE_NAME = "agent-access.json";
export const OFF_MESSAGE =
  "Agent access is off. Turn on the Agent access plugin in Markable's Plugins panel, then try again.";
const PROTOCOL_VERSION = "2024-11-05";
const FALLBACK_APP_IDS = [
  "com.markable.editor",
  "com.markable.app",
  "com.markable.pkm",
  "com.markable.project",
  "com.markable.diary",
  "com.markable.quicknote",
  "com.markable.book",
];
const REQUEST_TIMEOUT_MS = 60_000;

const noteArg = {
  path: {
    type: "string",
    description: "Absolute path, or a path relative to the vault's first folder.",
  },
};

export const TOOLS = [
  {
    name: "read_index",
    description:
      "Index of the vault open in Markable: notes with titles, tags, and links, HTML notes, and folders.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "read_note",
    description: "Read one .md, .markdown, .html, or .htm note inside the open vault.",
    inputSchema: {
      type: "object",
      properties: noteArg,
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_note",
    description:
      "Write or replace one note inside the open vault. The folder must already exist. " +
      "A custom view is an .html note; Markable shows it and gives it window.markable to read the vault.",
    inputSchema: {
      type: "object",
      properties: { ...noteArg, content: { type: "string", description: "Full note text." } },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "read_settings",
    description:
      "Read theme.active, theme.cssOverrides, and theme.graphStyle, plus the theme names Markable accepts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "write_settings",
    description:
      "Change any of theme.active, theme.cssOverrides, theme.graphStyle. Other settings are kept. " +
      "An empty graphStyle is stored as vault. Markable restyles at once.",
    inputSchema: {
      type: "object",
      properties: {
        active: { type: "string", description: "A theme name from read_settings." },
        cssOverrides: { type: "string", description: "CSS applied after the theme." },
        graphStyle: { type: "string", description: "Graph style name. Default vault." },
      },
      additionalProperties: false,
    },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name));

// ─── Finding Markable ─────────────────────────────────────────────────────────

/** Per-user app data folder Tauri uses for `appId`. */
export function appDataDir(appId, platform = process.platform, env = process.env) {
  const home = os.homedir();
  if (platform === "darwin") return path.join(home, "Library", "Application Support", appId);
  if (platform === "win32") return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), appId);
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), appId);
}

function flavorAppIds() {
  const flavorsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "flavors");
  try {
    return fs
      .readdirSync(flavorsDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(flavorsDir, name), "utf8")).identifier;
        } catch {
          return undefined;
        }
      })
      .filter((id) => typeof id === "string" && id);
  } catch {
    return [];
  }
}

/** Port files to try, most specific first. */
export function candidatePortFiles(env = process.env) {
  if (env.MARKABLE_AGENT_PORT_FILE) return [env.MARKABLE_AGENT_PORT_FILE];
  const ids = env.MARKABLE_APP_ID ? [env.MARKABLE_APP_ID] : [...flavorAppIds(), ...FALLBACK_APP_IDS];
  return [...new Set(ids)].map((id) => path.join(appDataDir(id, process.platform, env), PORT_FILE_NAME));
}

function readPortFile(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Number.isInteger(value.port) && typeof value.token === "string") return { ...value, file };
  } catch {
    // Missing or half-written: treated as off.
  }
  return null;
}

/** One HTTP request to the local server. Resolves `{ status, body }`. */
function request(server, method, route, payload) {
  return new Promise((resolve, reject) => {
    const data = payload === undefined ? "" : JSON.stringify(payload);
    const req = http.request(
      {
        host: "127.0.0.1",
        port: server.port,
        method,
        path: route,
        headers: {
          Authorization: `Bearer ${server.token}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
          } catch {
            reject(new Error("Markable sent a reply that is not JSON."));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("Markable did not answer in time.")));
    req.on("error", reject);
    req.end(data);
  });
}

/** The running Markable to talk to. Throws OFF_MESSAGE when none answers. */
export async function findServer(env = process.env) {
  const live = [];
  for (const file of candidatePortFiles(env)) {
    const server = readPortFile(file);
    if (!server) continue;
    try {
      const { status, body } = await request(server, "GET", "/v1/status");
      if (status === 200 && body?.result?.app === "markable") live.push(server);
    } catch {
      // Stale port file from a Markable that quit without cleaning up.
    }
  }
  if (live.length === 0) throw new Error(OFF_MESSAGE);
  if (live.length > 1) {
    const ids = live.map((server) => server.appId).join(", ");
    throw new Error(`More than one Markable has Agent access on (${ids}). Set MARKABLE_APP_ID to pick one.`);
  }
  return live[0];
}

export async function callTool(name, args, env = process.env) {
  if (!TOOL_NAMES.has(name)) throw new Error(`Unknown tool ${name}.`);
  const server = await findServer(env);
  let reply;
  try {
    reply = await request(server, "POST", `/v1/${name}`, args ?? {});
  } catch (error) {
    throw new Error(`${OFF_MESSAGE} (${error.message})`);
  }
  if (!reply.body?.ok) throw new Error(reply.body?.error || `Markable answered ${reply.status}.`);
  return reply.body.result;
}

// ─── JSON-RPC ─────────────────────────────────────────────────────────────────

/** Answer one JSON-RPC message. Returns null for notifications. */
export async function handleMessage(message, env = process.env) {
  const { id, method, params } = message ?? {};
  const isNotification = id === undefined || id === null;
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, text) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: text } });

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "markable", version: "1.0.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call":
      try {
        const result = await callTool(params?.name, params?.arguments, env);
        return reply({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
      } catch (error) {
        return reply({ content: [{ type: "text", text: error.message }], isError: true });
      }
    default:
      if (isNotification) return null;
      return fail(-32601, `Method not found: ${method}`);
  }
}

/**
 * Splits stdin into JSON-RPC messages. Each message carries the framing it
 * arrived in so the answer can use the same one.
 */
export function createFrameReader(onMessage) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const text = buffer.toString("latin1");
      const start = text.search(/\S/);
      if (start === -1) {
        buffer = Buffer.alloc(0);
        return;
      }
      if (/^content-length:/i.test(text.slice(start))) {
        const headerEnd = text.indexOf("\r\n\r\n", start);
        if (headerEnd === -1) return;
        const match = /content-length:\s*(\d+)/i.exec(text.slice(start, headerEnd));
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const bodyStart = headerEnd + 4;
        const bodyEnd = bodyStart + Number(match[1]);
        if (buffer.length < bodyEnd) return;
        const body = buffer.subarray(bodyStart, bodyEnd).toString("utf8");
        buffer = buffer.subarray(bodyEnd);
        onMessage(body, "content-length");
      } else {
        const newline = buffer.indexOf(0x0a, start);
        if (newline === -1) return;
        const line = buffer.subarray(start, newline).toString("utf8").trim();
        buffer = buffer.subarray(newline + 1);
        if (line) onMessage(line, "newline");
      }
    }
  };
}

export function frame(message, framing) {
  const json = JSON.stringify(message);
  if (framing === "newline") return `${json}\n`;
  return `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`;
}

function main() {
  const write = (message, framing) => process.stdout.write(frame(message, framing));
  const read = createFrameReader((text, framing) => {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, framing);
      return;
    }
    const answered = handleMessage(message).then((answer) => {
      if (answer) write(answer, framing);
    });
    pending.add(answered);
    void answered.finally(() => pending.delete(answered));
  });
  const pending = new Set();
  process.stdin.on("data", read);
  process.stdin.on("end", () => {
    void Promise.allSettled([...pending]).then(() => process.exit(0));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
