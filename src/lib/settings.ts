/**
 * Settings persistence layer.
 *
 * Manages an in-memory settings singleton that syncs with the Rust backend.
 * Settings are loaded once during init (before window.show) and saved
 * immediately for user actions or debounced for high-frequency events.
 */

import { getSettings, saveSettings, settingsFileExisted } from "./bridge";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { PhysicalPosition, PhysicalSize } from "@tauri-apps/api/dpi";
import type { VaultEntry } from "./vault-types";
import type { FindScope } from "../editor/vault-search-utils";
import {
  DEFAULT_DATA_PROTECTION,
  type DataProtectionSettings,
} from "./data-protection";

// --- Types (mirror Rust MarkableSettings) ---

/**
 * Persisted position for the floating FindWidget.
 * Stored as viewport-relative pixel coordinates (top-left corner of the widget).
 * null means "use default position" (upper-right, below the title bar).
 */
export interface FindWidgetPosition {
  x: number;
  y: number;
}

/**
 * One entry in the session restore list.
 *
 * Stored in MarkableSettings.openFiles. Each entry captures everything needed
 * to reopen a file and restore the user's scroll position:
 *
 *   filePath  — absolute path used as the argument to readFile() on restore.
 *   scrollTop — the value of editorView.scrollDOM.scrollTop when the user
 *               last navigated away from (or closed) the tab. Applied via
 *               editorView.scrollDOM.scrollTop = entry.scrollTop after setState().
 *
 * Untitled tabs are NOT included — they have no filePath and cannot be
 * reconstructed from disk (FR-6.3). Only tabs where filePath !== null appear
 * in this array.
 */
export interface SessionTabEntry {
  /** Absolute file path on the host filesystem. */
  filePath: string;
  /**
   * Scroll position in CSS pixels at the time the tab was last left or saved.
   * Zero when the document was opened but never scrolled.
   */
  scrollTop: number;

  /**
   * True when this tab was pinned at the time the session was saved.
   * Restored by TabManager.init() on the next launch.
   */
  pinned?: boolean;

  /**
   * "html" restores a vault HTML file as a running page.
   * Absent or "editor" restores a markdown editor tab.
   */
  kind?: "editor" | "html";
}

/**
 * One entry in the cross-vault custom-folder-icon list (folder-icon-assignment
 * step_06c — FR-14).
 *
 * Path is absolute. Label defaults to the file's basename at add-time and is
 * not user-editable in MVP (DW-16). `addedAt` is epoch ms and is the stable
 * sort key the picker uses to display newest entries first.
 */
export interface CustomIconEntry {
  /** Absolute path to the user's .svg file (stored verbatim). */
  path: string;
  /** Display label shown in the picker tile's title attribute. */
  label: string;
  /** Add timestamp in ms since epoch — picker sort key. */
  addedAt: number;
}

/**
 * Per-plugin enable/disable state entry in the unified `plugins` map.
 *
 * `kind` distinguishes core plugins (shipped with the app) from user plugins
 * (loaded from the user's plugins directory). It is stored so the panel can
 * display the correct section without re-reading disk on each open.
 */
export interface PluginEnableRecord {
  enabled: boolean;
  kind: "core" | "user";
}

// ── Sidebar settings ──────────────────────────────────────────────────────────

export type DockSide = "left" | "right" | "top" | "bottom";

/**
 * Per-panel accordion state for one registered panel.
 * Keyed by panelId in SidebarSlotState.panels.
 */
export interface SidebarPanelState {
  accordionExpanded: boolean;
  iconized?: boolean;
  pinned?: boolean;
}

/**
 * Persisted state for one sidebar slot (left, right, top, or bottom).
 *
 * open           — whether the slot is currently visible.
 * activeTabId    — id of the panel whose content is shown; null if no panels
 *                  were registered when the settings were last written.
 * width          — slot width in pixels (clamped 150–600 at write time).
 * height         — slot height in pixels for top/bottom docks (clamped 120–450, default 200).
 * panels         — per-panel accordion state map (key = panelId).
 * panelOrder     — user-defined stack order (top-to-bottom). Panels not in
 *                  this list fall back to registration order at the end.
 */
export interface SidebarSlotState {
  open: boolean;
  activeTabId: string | null;
  width: number;
  height?: number;
  panels: Record<string, SidebarPanelState>;
  panelOrder?: string[];
}

/**
 * One saved Workspace Panel-Locations preset.
 * Captures per-panel dock placement overrides and the state of all 4 dock slots.
 */
export interface SidebarPanelLocationPreset {
  name: string;
  panelSides: Record<string, DockSide>;
  slots: {
    left: SidebarSlotState;
    right: SidebarSlotState;
    top: SidebarSlotState;
    bottom: SidebarSlotState;
  };
}

/**
 * Top-level sidebar settings object stored under MarkableSettings.sidebar.
 * The Rust backend's raw-JSON pass-through makes this field safe without
 * touching Rust structs (same precedent as findWidget, keybindings, plugins).
 *
 * panelSides stores per-panel user overrides for which sidebar side the panel
 * should appear on. Keys are panel ids; values are "left", "right", "top", or
 * "bottom". When a key is absent the panel uses its descriptor.side default.
 */
export interface SidebarSettings {
  left: SidebarSlotState;
  right: SidebarSlotState;
  top?: SidebarSlotState;
  bottom?: SidebarSlotState;
  /**
   * Per-panel side override map. Populated by movePanel() / movePanelToSide()
   * when the user reassigns a panel from its descriptor-declared default side.
   * Absent key = panel uses descriptor.side. Empty object = no overrides.
   */
  panelSides?: Record<string, DockSide>;
  /**
   * When true, panel positions and dock sizes are locked against accidental
   * drag-to-move/reorder, dock-move menu changes, and resize handle drags.
   * Default: false.
   */
  locked?: boolean;
  /**
   * User-saved Workspace Panel-Locations presets.
   */
  savedPanelLocations?: SidebarPanelLocationPreset[];
}

/**
 * Default state for one sidebar slot. Used when the settings file predates
 * the sidebar field (EC-10 migration case) and as the factory default.
 *
 * Sidebars default to closed on first run (FR-6, EC-10). Markable-Project
 * keeps that as the product default for every user (board-first kanban view);
 * other flavors may open a side later (e.g. PKM file-browser-first).
 */
export const DEFAULT_SIDEBAR_SLOT: SidebarSlotState = {
  open: false,
  activeTabId: null,
  width: 220,
  panels: {},
};

export interface MarkableSettings {
  version: number;
  window: WindowSettings;
  editor: EditorSettings;
  theme: ThemeSettings;
  recentFiles: string[];
  /** TC-6: optional field — null means use default position (upper-right). */
  findWidget: FindWidgetPosition | null;
  /** Custom keybinding overrides. Maps command-id → key string (e.g. "Cmd-Shift-O"). Absent = use default. */
  keybindings?: Record<string, string>;
  /** Active list style for ambiguous markers (e.g. "1."). */
  listStyle?: "standard" | "alphanumeric" | "decimal" | "steps";
  /**
   * Unified plugin enable/disable state map. Keys are plugin ids (kebab-case).
   *
   * This is the single authoritative source for plugin state as of Chunk 3.
   * Populated from old flat fields by migratePluginSettings() on first run
   * after upgrade. Existing settings.json files may still contain the old flat
   * fields (focusMode, typewriterMode, wordCount, statusBar, userPlugins) —
   * those are read by migratePluginSettings() and written back into this map,
   * then ignored at the TypeScript layer. The Rust raw-JSON pass-through means
   * removing them from this interface does not corrupt settings files.
   *
   * Absent key = never configured (treated as disabled on first run).
   * Absent map = settings file pre-dates Chunk 3 (migratePluginSettings runs).
   */
  plugins?: Record<string, PluginEnableRecord>;

  /**
   * Sidebar slot state for left and right sidebars.
   *
   * Optional — absent in settings files created before sidebar support was
   * added. SidebarManager.init() applies DEFAULT_SIDEBAR_SLOT for each side
   * that is absent. The Rust raw-JSON pass-through means this field is safe
   * to add without modifying any Rust struct.
   */
  sidebar?: SidebarSettings;

  /**
   * Active tab display mode. Defaults to "minimal" (compact dot/pill strip).
   *
   * Optional — absent in settings files created before multi-document tabs
   * were added. TabManager.init() falls back to "minimal" when this field
   * is absent. The Rust raw-JSON pass-through means this field is safe to
   * add without any Rust struct change.
   */
  tabMode?: "minimal" | "regular" | "vertical";

  /**
   * Session restore data: the list of open file paths and their scroll positions
   * at the time the app was last closed or the session was last saved.
   *
   * Only tabs with a non-null filePath are included (untitled tabs cannot be
   * restored by path). Absent when no session has been saved yet.
   *
   * Typed as SessionTabEntry[] so callers get property auto-complete and
   * type-checking when reading filePath and scrollTop.
   */
  openFiles?: SessionTabEntry[];

  /**
   * Zero-based index of the active tab in the openFiles array at last save.
   * Used to restore the user's focus to the same document on next launch.
   * Clamped to the valid range by TabManager.init() after restore (FR-6.6).
   */
  activeTabIndex?: number;

  /**
   * PKM vault list. Each entry describes a named, bounded collection of file
   * paths that forms the indexing scope for the File Browser and Knowledge
   * Graph features.
   *
   * Optional — absent in settings files created before PKM support was added.
   * vault-manager.ts treats an absent or empty array as "no vaults configured".
   * The Rust raw-JSON pass-through means this field is safe to add without
   * touching any Rust struct.
   */
  vaults?: VaultEntry[];

  /**
   * The id of the currently active vault, or null when no vault is active.
   *
   * Optional — absent in settings files created before PKM support.
   * vault-manager.init() resets this to null when the referenced vault id
   * no longer exists in the `vaults` array (EC-11).
   */
  activeVaultId?: string | null;

  /**
   * Last-used scope for the find widget ("file", "vault", or "folder").
   *
   * Optional — absent in settings files created before multi-file find was
   * added. FindWidget._restoreScope() defaults to "file" when this field is
   * absent via the ?? "file" guard (FR-11). The Rust raw-JSON pass-through
   * means this field is safe to add without modifying any Rust struct.
   */
  findWidgetScope?: FindScope;

  /**
   * Quick Capture overlay configuration.
   * Optional — absent in settings files created before Quick Capture was added.
   * QuickCaptureWidget falls back to DEFAULT_SETTINGS.quickCapture when absent.
   */
  quickCapture?: QuickCaptureSettings;

  /**
   * Core safeguard for Markdown deletes. Absent settings files mean off.
   * Rust `delete_file` reads this same object from settings.json.
   */
  dataProtection?: DataProtectionSettings;

  /**
   * Cross-vault custom folder-icon list (folder-icon-assignment step_06c).
   *
   * User-curated list of absolute SVG paths surfaced by the folder-icon
   * picker's "Custom" section. Lives at user-settings level (not per-vault)
   * so a user who maintains a personal SVG library does not have to re-add
   * each file in every vault (FR-14).
   *
   * Capped at 100 entries with refuse-add behaviour (FR-18, EC-20).
   *
   * IMPORTANT (EC-21): removing an entry from this list does NOT clear
   * folder assignments that reference the path. `_folder.md` is the source
   * of truth for assignment; this list is the picker's favourites surface
   * only.
   */
  customFolderIcons?: CustomIconEntry[];

  /**
   * Per-vault Collections UI state (step 16).
   *
   * Optional — absent in settings files created before Collections shipped.
   * `collections-persistence.ts` reads through this map keyed by vault id,
   * with `?? {}` fallbacks so reads are null-safe.
   *
   * Structure: `collections[vaultId].lastOpenedStackByCollection` maps a
   * Collection's absolute folder path to the absolute path of the Stack the
   * user was viewing when they navigated away — used to auto-restore the
   * Stack view on re-entry. `collections[vaultId].scrollPositionByStack` is
   * the per-Stack scroll position the renderer applies on first paint.
   *
   * The Rust raw-JSON pass-through means this field is safe to add without
   * touching any Rust struct.
   */
  collections?: Record<string, CollectionsPerVaultState>;

  /**
   * Install lineage for this Application Support directory.
   *
   * `"markable"` — first launch after flavor subtraction (single-file editor).
   * `"legacy-kitchen-sink"` — `settings.json` already existed (today’s
   * `com.markable.app` data). Kept until a Re-markable migration exists.
   *
   * Stamped once in loadSettings(). Absent on disk means “not yet classified”.
   */
  productLine?: ProductLine;
}

/** Persisted install lineage. See MarkableSettings.productLine. */
export type ProductLine = "markable" | "legacy-kitchen-sink";

/**
 * Per-vault Collections state shape (step 16). Both keys are optional and
 * have empty-object semantics — callers compose partial updates without
 * worrying about creating missing intermediates.
 */
export interface CollectionsPerVaultState {
  lastOpenedStackByCollection?: Record<string, string>;
  scrollPositionByStack?: Record<string, number>;
}

export interface QuickCaptureSettings {
  /** Folder name relative to the active vault root. Default: "Inbox". */
  inboxFolder: string;
  /** Absolute path used when no vault is active. Supports "~/" prefix. */
  fallbackPath: string;
}

/** Window size mode per axis: a preset percentage of screen, or "manual" (user-defined). */
export type WindowSizeMode = "50%" | "65%" | "80%" | "100%" | "manual";

export interface WindowSettings {
  x: number;
  y: number;
  width: number;
  height: number;
  fullscreen: boolean;
  maximized: boolean;
  /** Width mode. "manual" = remember last width. */
  sizeW?: WindowSizeMode;
  /** Height mode. "manual" = remember last height. */
  sizeH?: WindowSizeMode;
  /** Always maximize on launch — overrides sizeW/sizeH. */
  launchMaximized?: boolean;
}

export interface EditorSettings {
  contentMaxWidth: number;
  contentPadding: string;
  baseFontSize: number;
  /** Content width as CSS value, e.g. "900px" or "80%". Overrides contentMaxWidth if set. */
  contentWidth?: string;
  /**
   * Fraction of the editor pane that a `content-width: wide` codeblock uses.
   * 0–100 (interpreted as a percentage). Default 85. The block CSS computes
   * `calc(var(--editor-pane-width) * fraction)` so the value reflects how
   * much of the actual editor pane (not the viewport) the block occupies.
   */
  wideWidthPct?: number;
  /**
   * Fraction of the editor pane that a `content-width: full` codeblock uses.
   * 0–100. Default 100.
   */
  fullWidthPct?: number;
  /**
   * Whether the browser's native spell-checker underlines are shown in the
   * editor content element. Defaults to false (off). Set via the "Editor"
   * section in the Settings panel (FR-B.1, FR-B.3).
   *
   * Optional (`?`) so that old settings files that pre-date this field
   * are handled gracefully: applyEditorSettings uses `?? false` to coerce
   * the absent value to false, preventing `spellcheck="undefined"` on the
   * DOM element (EC-B.01, AD-09).
   */
  spellCheck?: boolean;
}

/** Editable rows in Settings → CSS Overrides, in list order. */
export const CSS_OVERRIDE_FIELDS = [
  { key: "text", label: "Text", token: "--text-primary" },
  { key: "background", label: "Background", token: "--bg-primary" },
  { key: "primary", label: "Primary", token: "--accent-color" },
  { key: "secondary", label: "Secondary", token: "--text-secondary" },
  { key: "links", label: "Links", token: "--link-color" },
  { key: "hover", label: "Hover", token: "--text-hover" },
] as const;

export type CssOverrideField = (typeof CSS_OVERRIDE_FIELDS)[number]["key"];

export type CssOverrideBasics = Record<CssOverrideField, string>;

export function emptyCssOverrideBasics(): CssOverrideBasics {
  return {
    text: "",
    background: "",
    primary: "",
    secondary: "",
    links: "",
    hover: "",
  };
}

export interface ThemeSettings {
  active: string;
  fallback: string;
  /**
   * Values for the six CSS Overrides fields. Empty string keeps the theme.
   * Optional so older settings.json files remain valid. Stored via the Rust
   * raw-JSON pass-through — no Rust field needed.
   */
  cssOverrideBasics?: CssOverrideBasics;
  /**
   * Raw CSS typed in Specifics, injected after the six fields. Empty string
   * means no extra rules. Optional so older settings.json files remain valid.
   */
  cssOverrides?: string;
  /**
   * Graph style name. `vault` is the graph's current look; other names are
   * saved for a later graph card and do not change the graph yet. Empty is
   * stored as `vault`. loadSettings fills it for older settings files.
   */
  graphStyle?: string;
}

/** Graph style name for the graph's current look. */
export const DEFAULT_GRAPH_STYLE = "vault";

/** Trimmed graph style name. Empty, blank, or non-string becomes `vault`. */
export function normalizeGraphStyle(name: unknown): string {
  if (typeof name !== "string") return DEFAULT_GRAPH_STYLE;
  const trimmed = name.trim();
  return trimmed === "" ? DEFAULT_GRAPH_STYLE : trimmed;
}

/**
 * The theme fields an outside agent may change (docs/agent-customization.md).
 * The Agent access server sends all three after it patches settings.json.
 */
export interface AgentThemeFields {
  active?: string;
  cssOverrides?: string;
  graphStyle?: string;
}

/**
 * Copy the agent fields onto `theme`. Every other theme field is kept.
 * A blank `active` is ignored. The graph style is normalized.
 */
export function mergeAgentThemeFields(
  theme: ThemeSettings,
  fields: AgentThemeFields,
): ThemeSettings {
  const next: ThemeSettings = { ...theme };
  if (typeof fields.active === "string" && fields.active.trim() !== "") {
    next.active = fields.active.trim();
  }
  if (typeof fields.cssOverrides === "string") {
    next.cssOverrides = fields.cssOverrides;
  }
  if (fields.graphStyle !== undefined) {
    next.graphStyle = normalizeGraphStyle(fields.graphStyle);
  }
  return next;
}

/** DOM id for the user CSS-overrides <style> element. */
export const CSS_OVERRIDES_STYLE_ID = "markable-css-overrides";

/** Drop characters that would close the generated `:root` rule. */
function safeOverrideColor(value: string): string {
  return value.replace(/[{}<>;]|\/\*|\*\//g, "").trim().slice(0, 80);
}

/**
 * Build the override sheet: a `:root` block from the six fields, then the
 * specifics text so those rules win. Empty input returns "".
 */
export function cssOverrideSheet(
  basics: CssOverrideBasics | undefined | null,
  custom: string | undefined | null,
): string {
  const fields = { ...emptyCssOverrideBasics(), ...(basics ?? {}) };
  const lines: string[] = [];
  for (const field of CSS_OVERRIDE_FIELDS) {
    const safe = safeOverrideColor(fields[field.key] ?? "");
    if (!safe) continue;
    lines.push(`  ${field.token}: ${safe};`);
  }
  const block = lines.length ? `:root {\n${lines.join("\n")}\n}\n` : "";
  return `${block}${custom ?? ""}`.trim();
}

/**
 * Inject or remove the user CSS overrides stylesheet.
 *
 * A non-empty sheet creates/updates `#markable-css-overrides` at the end of
 * `<head>` so it wins over the active theme (including custom theme sheets).
 * An empty sheet removes the element. Specifics CSS the browser cannot parse
 * is left as typed — no error UI.
 */
export function applyCssOverrides(
  basics: CssOverrideBasics | undefined | null,
  custom: string | undefined | null,
): void {
  const value = cssOverrideSheet(basics, custom);
  const existing = document.getElementById(CSS_OVERRIDES_STYLE_ID);

  if (value === "") {
    existing?.remove();
    return;
  }

  let style = existing as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement("style");
    style.id = CSS_OVERRIDES_STYLE_ID;
    document.head.appendChild(style);
  } else {
    // Re-append so the node sits after any theme stylesheet injected since.
    document.head.appendChild(style);
  }
  style.textContent = value;
}

// --- Defaults ---

export const DEFAULT_SETTINGS: MarkableSettings = {
  version: 1,
  window: {
    x: -1,
    y: -1,
    width: 0,
    height: 0,
    fullscreen: false,
    maximized: false,
    sizeW: "50%",
    sizeH: "80%",
  },
  editor: {
    contentMaxWidth: 900,
    contentPadding: "responsive",
    baseFontSize: 16,
    spellCheck: false, // EC-B.05: default off; reset-all handler relies on this (AD-08)
    wideWidthPct: 85,
    fullWidthPct: 100,
  },
  theme: {
    active: "default-dark",
    fallback: "default-dark",
    cssOverrideBasics: emptyCssOverrideBasics(),
    cssOverrides: "",
    graphStyle: DEFAULT_GRAPH_STYLE,
  },
  recentFiles: [],
  /** FR-8.1: null means use default position (upper-right, below title bar). */
  findWidget: null,
  keybindings: {},
  quickCapture: {
    inboxFolder: "Inbox",
    fallbackPath: "~/Documents/Markable Inbox",
  },
  dataProtection: { ...DEFAULT_DATA_PROTECTION },
  sidebar: {
    left: { ...DEFAULT_SIDEBAR_SLOT },
    right: { ...DEFAULT_SIDEBAR_SLOT },
    top: { ...DEFAULT_SIDEBAR_SLOT, height: 200 },
    bottom: { ...DEFAULT_SIDEBAR_SLOT, height: 200 },
    panelSides: {},
    locked: false,
    savedPanelLocations: [],
  },
  // folder-icon-assignment step_06c — cross-vault custom SVG list. Empty by
  // default; populated only via the picker's "Add custom SVG…" flow.
  customFolderIcons: [],
  productLine: "markable",
};

// --- Window state helpers ---

export function isWindowOffScreen(
  x: number,
  y: number,
  width: number,
  height: number,
  screenWidth: number,
  screenHeight: number
): boolean {
  const MIN_VISIBLE_PX = 50;
  const visibleRight = Math.min(x + width, screenWidth) - Math.max(x, 0);
  const visibleBottom = Math.min(y + height, screenHeight) - Math.max(y, 0);
  if (visibleRight < MIN_VISIBLE_PX || visibleBottom < MIN_VISIBLE_PX) {
    return true;
  }
  return false;
}

export async function applyWindowSettings(settings: WindowSettings): Promise<void> {
  const appWindow = getCurrentWebviewWindow();

  // Launch maximized overrides everything
  if (settings.launchMaximized) {
    try { await appWindow.maximize(); } catch {}
    return;
  }

  const modeW = settings.sizeW ?? "50%";
  const modeH = settings.sizeH ?? "80%";
  const scaleFactor = window.devicePixelRatio || 1;
  const screenW = window.screen.width * scaleFactor;
  const screenH = window.screen.height * scaleFactor;

  // Resolve width
  let w: number;
  if (modeW === "manual" && settings.width > 0) {
    w = settings.width;
  } else {
    const pct = modeW === "manual" ? 50 : parseInt(modeW, 10);
    w = Math.round(screenW * pct / 100);
  }

  // Resolve height
  let h: number;
  if (modeH === "manual" && settings.height > 0) {
    h = settings.height;
  } else {
    const pct = modeH === "manual" ? 50 : parseInt(modeH, 10);
    h = Math.round(screenH * pct / 100);
  }

  // Resolve position: if both axes are manual and we have a saved position, use it.
  // Otherwise center on screen.
  let x: number, y: number;
  if (modeW === "manual" && modeH === "manual" && settings.width > 0 && settings.height > 0) {
    x = settings.x;
    y = settings.y;
    // Validate not off-screen
    if (isWindowOffScreen(x, y, w, h, window.screen.width, window.screen.height)) {
      x = Math.round((screenW - w) / 2);
      y = Math.round((screenH - h) / 2);
    }
  } else {
    x = Math.round((screenW - w) / 2);
    y = Math.round((screenH - h) / 2);
  }

  try {
    await appWindow.setSize(new PhysicalSize(w, h));
    await appWindow.setPosition(new PhysicalPosition(x, y));
  } catch (err) {
    console.error("Failed to apply window size:", err);
    await appWindow.center();
  }

  if (settings.fullscreen) {
    try { await appWindow.setFullscreen(true); } catch {}
  }
  if (settings.maximized && !settings.fullscreen) {
    try { await appWindow.maximize(); } catch {}
  }
}

// --- In-memory singleton ---

let currentSettings: MarkableSettings = structuredClone(DEFAULT_SETTINGS);
let settingsWritable = true;

export function getCurrentSettings(): MarkableSettings {
  return currentSettings;
}

/**
 * Load settings from Rust backend. Call once during init, before window.show().
 * On failure, returns defaults and marks settings as read-only for the session.
 */
export function resolveProductLine(
  diskProductLine: ProductLine | undefined,
  settingsFileExisted: boolean,
): ProductLine {
  if (diskProductLine === "markable" || diskProductLine === "legacy-kitchen-sink") {
    return diskProductLine;
  }
  // get_settings writes defaults on first launch — existence must be
  // sampled before that call. Existing com.markable.app data stays
  // kitchen-sink until a Re-markable migration exists.
  return settingsFileExisted ? "legacy-kitchen-sink" : "markable";
}

export async function loadSettings(): Promise<MarkableSettings> {
  const existedResult = await settingsFileExisted();
  // Fail closed: if we cannot tell, treat the install as existing kitchen-sink
  // so we never subtract chrome from unknown Application Support data.
  const settingsFileWasPresent = !existedResult.ok || existedResult.value === true;

  const result = await getSettings();

  if (result.ok) {
    // Merge loaded data over defaults so that any new optional fields added to
    // DEFAULT_SETTINGS (e.g. findWidget) are present even in old settings files
    // that pre-date the field. Object spread at the top level is sufficient for
    // flat optional fields; nested objects (window, editor, theme) are replaced
    // wholesale by the persisted value, which is correct since they are always
    // fully written on save.
    //
    // productLine is classified from the raw disk value, not the merge —
    // DEFAULT_SETTINGS.productLine is "markable" and must not re-stamp
    // existing Application Support data.
    //
    // theme.graphStyle is filled after the merge: a saved theme object
    // replaces the default one, and older files have no graph style.
    const diskLine = result.value.productLine;
    const productLine = resolveProductLine(diskLine, settingsFileWasPresent);
    const merged: MarkableSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      ...result.value,
      productLine,
    };
    currentSettings = {
      ...merged,
      theme: { ...merged.theme, graphStyle: normalizeGraphStyle(merged.theme?.graphStyle) },
    };
    if (diskLine !== productLine && settingsWritable) {
      const saved = await saveSettings(currentSettings);
      if (!saved.ok) {
        console.error("Failed to persist productLine:", saved.error.message);
      }
    }
  } else {
    console.error("Failed to load settings:", result.error.message);
    console.warn("Using default settings.");
    currentSettings = {
      ...structuredClone(DEFAULT_SETTINGS),
      productLine: resolveProductLine(undefined, settingsFileWasPresent),
    };
    settingsWritable = false;
  }

  return currentSettings;
}

/**
 * Update settings in memory and persist to disk immediately.
 * Use for user actions (settings panel changes, theme switch, etc).
 */
export async function updateSettings(
  updater: (current: MarkableSettings) => MarkableSettings
): Promise<void> {
  currentSettings = updater(currentSettings);

  if (!settingsWritable) {
    console.warn("Settings not writable. Changes are in-memory only.");
    return;
  }

  const result = await saveSettings(currentSettings);
  if (!result.ok) {
    console.error("Failed to save settings:", result.error.message);
  }
}

/**
 * Update settings in memory WITHOUT persisting.
 * Use when batching changes before a manual save.
 */
export function updateSettingsInMemory(
  updater: (current: MarkableSettings) => MarkableSettings
): void {
  currentSettings = updater(currentSettings);
}

/**
 * Merge agent theme fields into the in-memory settings and save the whole
 * object. The Agent access server already patched settings.json; saving here
 * keeps a later save of the in-memory copy from dropping that change.
 */
export async function saveAgentThemeFields(fields: AgentThemeFields): Promise<ThemeSettings> {
  await updateSettings((s) => ({ ...s, theme: mergeAgentThemeFields(s.theme, fields) }));
  return currentSettings.theme;
}

// --- Editor settings ---

export const EDITOR_CONSTRAINTS = {
  contentMaxWidth: { min: 500, max: 1400, step: 50 },
  baseFontSize: { min: 8, max: 48, step: 2 },
} as const;

/**
 * Apply editor settings to the live editor and CSS variables.
 *
 * Two responsibilities:
 *  1. CSS variables — sets `--settings-content-max-width` and
 *     `--settings-base-font-size` on the document root (unchanged behaviour).
 *  2. Spell-check compartment — dispatches a `spellCheckCompartment.reconfigure`
 *     effect to the live `__MARKABLE_EDITOR_VIEW__` (FR-B.2, AD-07).
 *
 * The EditorView global may be absent when this function is called during
 * startup (before createEditor() completes). In that case the compartment
 * reconfiguration is silently skipped; the compartment's initial value
 * ("false") holds until applyEditorSettings is called again post-mount
 * with the loaded settings (EC-B.04).
 *
 * The `?? false` guard on `editor.spellCheck` handles old settings files
 * that pre-date this field, preventing `spellcheck="undefined"` from being
 * set as a DOM attribute (EC-B.01, AD-09).
 *
 * @param editor - The current editor settings object.
 */
export function applyEditorSettings(editor: EditorSettings): void {
  const root = document.documentElement;
  const cw = editor.contentWidth ?? `${editor.contentMaxWidth}px`;
  root.style.setProperty("--settings-content-max-width", cw);
  root.style.setProperty("--settings-base-font-size", `${editor.baseFontSize}px`);
  // Block-level wide/full fractions (0–1 floats) — consumed by the
  // .cm-block-width-wide / -full rules in styles.css.
  const widePct = editor.wideWidthPct ?? 85;
  const fullPct = editor.fullWidthPct ?? 100;
  root.style.setProperty("--settings-wide-fraction", String(Math.max(0, Math.min(100, widePct)) / 100));
  root.style.setProperty("--settings-full-fraction", String(Math.max(0, Math.min(100, fullPct)) / 100));

  /*
   * Reconfigure the spell-check compartment on the live EditorView.
   * Uses the established window-global pattern (AD-07) so that the
   * function signature does not change and all call sites in main.ts
   * and settings-panel.ts remain unchanged.
   *
   * `?? false` ensures that an undefined spellCheck field from an old
   * settings file is treated as false, not as the string "undefined"
   * on the DOM attribute (EC-B.01, AD-09).
   */
  const spellCheckEnabled = editor.spellCheck ?? false;
  const view = (window as any).__MARKABLE_EDITOR_VIEW__;
  const compartment = (window as any).__MARKABLE_SPELL_CHECK_COMPARTMENT__;
  const cmView = (window as any).__CM_VIEW__;
  if (view && compartment && cmView) {
    /*
     * EditorView.contentAttributes is a Facet — its value is provided via
     * `.of()` not via a direct call. This mirrors the initial value set in
     * buildExtensions() and the CM6 Facet API contract.
     *
     * CM6 is accessed via window globals (same pattern as plugin IIFE bundles)
     * to avoid pulling @codemirror/* imports into settings.ts, which is a
     * shared module imported by the file-browser bundle chain.
     */
    view.dispatch({
      effects: compartment.reconfigure(
        cmView.EditorView.contentAttributes.of({
          spellcheck: spellCheckEnabled ? "true" : "false",
        })
      ),
    });
  }
  // EC-B.04: if view/compartment/cmView are absent (called before editor mounts),
  // dispatch is skipped; the compartment's initial value ("false") holds.
}

// --- Recent files ---

const MAX_RECENT_FILES = 10;

export async function addRecentFile(path: string): Promise<void> {
  await updateSettings((s) => {
    const files = s.recentFiles.filter((f) => f !== path);
    files.unshift(path);
    if (files.length > MAX_RECENT_FILES) {
      files.length = MAX_RECENT_FILES;
    }
    return { ...s, recentFiles: files };
  });
}

export async function removeRecentFile(path: string): Promise<void> {
  await updateSettings((s) => ({
    ...s,
    recentFiles: s.recentFiles.filter((f) => f !== path),
  }));
}

export async function clearRecentFiles(): Promise<void> {
  await updateSettings((s) => ({
    ...s,
    recentFiles: [],
  }));
}

export function getMostRecentFile(): string | null {
  return currentSettings.recentFiles.length > 0 ? currentSettings.recentFiles[0] : null;
}

// --- Debounced save (for window move/resize) ---

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
const DEBOUNCE_MS = 1000;

export function saveSettingsDebounced(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
  }

  debounceTimer = setTimeout(async () => {
    debounceTimer = null;
    if (!settingsWritable) return;

    const result = await saveSettings(currentSettings);
    if (!result.ok) {
      console.error("Debounced settings save failed:", result.error.message);
    }
  }, DEBOUNCE_MS);
}
