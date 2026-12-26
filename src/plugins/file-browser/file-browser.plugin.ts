/**
 * file-browser.plugin.ts
 *
 * IIFE plugin: File Browser sidebar panel for Markable 2.0.
 *
 * Registers a left-sidebar panel titled "Files" that shows:
 *   - A vault root node at depth 0 (vault name + icon).
 *   - A collapsible/expandable directory tree of the active vault's contents.
 *   - A search/filter input that switches to a flat filtered view when non-empty.
 *   - A "No vault" empty state with a "Manage Vaults" button.
 *   - An active-file highlight that updates on tab switch.
 *
 * This file implements Step 02a (read-only). No write operations are included.
 * File CRUD operations are added in Step 02b.
 *
 * Self-containment rules (IIFE constraints):
 *   - No app-internal imports at runtime — only type-only imports (erased by tsc).
 *   - All Tauri interaction goes through window.__TAURI_INTERNALS__.invoke.
 *   - Vault state is accessed via window.__MARKABLE_VAULT_MANAGER__.
 *   - Tab navigation uses window.__MARKABLE_TAB_MANAGER__.
 *   - Pure utility modules (file-tree.ts, vault-types.ts) are bundled inline
 *     by Rollup at build time so they are available in the IIFE scope.
 *
 * @module file-browser.plugin
 */

// Type-only imports — erased by tsc at compile time; safe for the IIFE context.
import type { MarkablePluginAPI } from "../markable-plugin-api";
import type { VaultEntry, VaultIndex, VaultFileChangedEvent } from "../../lib/vault-types";
import type { SidebarPanelDescriptor } from "../markable-plugin-api";

// Material Symbols icons — bundled inline by Rollup at build time.
import {
  ICON_VAULT,
  ICON_FOLDER,
  ICON_FOLDER_OPEN,
  ICON_FOLDER_MANAGED,
  ICON_FILE,
  ICON_FILE_MARKDOWN,
  ICON_FILE_IMAGE,
  ICON_FILE_JSON,
  ICON_FILE_CODE,
  ICON_CHEVRON,
  ICON_UNMOUNT,
  ICON_VISIBILITY,
  ICON_ADD_CIRCLE,
  ICON_STAR,
  ICON_PIN,
} from "./icons/material/index";

// Pure utility modules — bundled inline by Rollup (no window globals needed).
import {
  buildTreeFromIndex,
  sortNodes,
  filterTree,
  diffTree,
  unmountedVaultNodes,
  type TreeNode,
} from "./file-tree";

import { mountManageVaultsPanel, showCreateVaultForm } from "./manage-vaults-ui";

// File operation helpers — bundled inline by Rollup.
import {
  createNote,
  renameNode,
  deleteFile,
  deleteDirectory,
  moveNode,
  validateFilename,
  getFileStem,
  getParentDir,
  getBasename,
  showInlineError,
} from "./file-browser-ops";

// Folder-icon-assignment — bundled inline by Rollup.
// folder-icons.ts provides the curated catalog + interpretIconValue resolver.
// folder-icon-store.ts batch-reads `_folder.md icon:` values via the Rust bridge.
// folder-icon-custom-cache.ts sanitises and caches user-supplied SVGs by path+mtime.
import { FOLDER_ICONS } from "./folder-icons";
import { buildFolderIconMap } from "./folder-icon-store";
import {
  getCustomSvg,
  hasReportedMissingPath,
  markPathReported,
} from "./folder-icon-custom-cache";
import { openFolderIconPicker } from "./folder-icon-picker";

// Folder View — bundled inline by Rollup.
import { buildFolderViewSet } from "./folder-view/detection";
import { FOLDER_VIEW_CSS } from "./folder-view/folder-view-css";
import { FOLDER_TABLE_CSS } from "./folder-view/folder-table-css";
import { BOOKSHELF_CSS } from "./folder-view/bookshelf-css";
import { COLLECTIONS_CSS } from "./collections/collections-css";
import {
  openFolderViewTab as _openFolderViewTab,
  buildFolderViewRenderFn,
} from "./folder-view/tab";
// step_08 (view-modal): `openTemplatePicker` and the four `*_SVG`
// constants + `FOLDER_VIEW_TEMPLATES` + `openFolderViewPicker` +
// `writeFolderViewTemplate` have been deleted entirely. The
// Hub Page / Media Gallery / Project Table / Simple Index templates
// move to a deferred "Layouts" flow (DW-3); the right-click handler
// now opens the Unified View Modal via `openViewModal`.
import { openViewModal, type ViewModalMode } from "../../lib/codeblock-modal";
import type { SelectBuilderInitial } from "../../lib/select-builder";
import { parseSelectBodyForBuilder } from "../../editor/select-widget";
import { writeFolderMdCodeblock } from "./folder-view/codeblock-writer";
import { extractSelectCodeblockBody } from "./folder-view/parser";
import { readFile } from "../../lib/bridge";

// Smart Folders — bundled inline by Rollup (step_01 & step_02).
import type { SmartFolderDef } from "./smart-folders/types";
import {
  sanitizeDef,
  sanitizeAll,
  generateSmartFolderId,
  loadSmartFolders,
  saveSmartFolders,
} from "./smart-folders/settings";
import {
  evaluateAllSmartFolders,
  clearEvaluationCache,
  getAllEvaluationResults,
  removeEvaluationResult,
  openFilterEditor,
  registerCommitDraftCallback,
} from "./smart-folders/index";
import {
  buildSmartFolderContextMenuItems,
} from "./smart-folders/context-menu";
import {
  buildSmartFolderNode,
  smartFolderPath,
  isSmartFolderPath,
} from "./smart-folders/tree-injection";

import {
  PLACES_CSS,
  addFilePlace,
  addGroupPlace,
  addHeadingPlace,
  addSearchPlace,
  buildPlaceSection,
  entriesFromPaths,
  filePathsIn,
  headingsIn,
  isNotePath,
  listFolderItems,
  mergeVaultSlices,
  readNotePreview,
  relocatePlace,
  removeFilePlace,
  removePlace,
  renamePlace,
  renderFileDashboard,
  renderPinCanvas,
  sanitizePathList,
  sanitizePinLayout,
  sanitizePlaceList,
  sanitizePlaceSections,
  setPlaceColor,
  togglePlaceCollapsed,
  type PinCardLayout,
  type PlaceColor,
  type PlaceEntry,
} from "./places";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Unique identifier for this plugin. */
const PLUGIN_ID = "file-browser";

/** Unique identifier for the sidebar panel registered by this plugin. */
const PANEL_ID = "file-browser";

/** CSS style tag element ID (idempotent injection guard). */
const STYLE_ID = "__markable_file_browser_css__";

/** Debounce delay (ms) for the search input before filtering the tree. */
const SEARCH_DEBOUNCE_MS = 150;

/** Debounce delay (ms) for persisting expanded-paths settings after toggle. */
const SETTINGS_SAVE_DEBOUNCE_MS = 500;

// ── Inline CSS ────────────────────────────────────────────────────────────────

/*
 * The CSS is inlined here as a template literal so the IIFE is a single
 * self-contained file that does not depend on a runtime <link> tag.
 * This follows the same pattern as backlinks.plugin.ts's BACKLINKS_CSS constant.
 *
 * The full style rules live in file-browser.css for authoring; this string
 * is a verbatim copy injected at runtime via a <style id="..."> element.
 */
const FILE_BROWSER_CSS = `
.file-browser-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  font-family: var(--ui-font);
  font-size: 13px;
}
.file-browser-header {
  flex-shrink: 0;
}
.file-browser-header.has-search {
  border-bottom: 1px solid var(--border-color, rgba(128,128,128,.2));
}
.file-browser-search-row {
  padding: 6px 8px 6px;
}
.file-browser-search-row.hidden { display: none; }
.file-browser-search {
  width: 100%;
  box-sizing: border-box;
  padding: 4px 8px;
  background: var(--input-bg, var(--code-bg, rgba(0,0,0,.08)));
  border: 1px solid var(--input-border, var(--border-color, rgba(128,128,128,.25)));
  border-radius: 4px;
  font-family: var(--ui-font);
  font-size: 12px;
  color: var(--text-primary);
  outline: none;
}
.file-browser-search:focus {
  border-color: var(--accent-color);
  box-shadow: 0 0 0 2px var(--accent-focus-ring, rgba(92,107,192,.15));
}
.file-tree {
  list-style: none;
  padding: 0;
  margin: 0;
  overflow-y: auto;
  overflow-x: hidden;
  flex: 1;
}
.tree-node {
  display: flex;
  align-items: center;
  height: 28px;
  cursor: pointer;
  padding-right: 8px;
  user-select: none;
  white-space: nowrap;
  overflow: hidden;
  outline: none;
}
.tree-node:hover { background: var(--hover-bg, rgba(128,128,128,.08)); }
.tree-node:focus-visible { box-shadow: inset 0 0 0 1px var(--accent-color); }
.tree-node-active {
  background: var(--selection-bg, rgba(92,107,192,.15));
  box-shadow: inset 2px 0 0 var(--accent-color);
}
/* .tree-node-indent kept for DOM structure compatibility with inline-create inputs */
.tree-node-indent { display: none; }
.tree-node-icon {
  flex-shrink: 0;
  width: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: .9;
}
.vault-icon svg, .folder-icon svg, .file-icon svg, .vault-row-unmount-btn svg, .sf-gear-btn svg { display: block; fill: currentColor; }
.tree-node-source-file { opacity: 0.5; }
.tree-node-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding-left: 3px;
  color: var(--text-primary);
  font-size: 13px;
  line-height: 28px;
}
.tree-node-vault {
  font-weight: 600;
  height: auto;
  min-height: 36px;
  margin: 2px 6px;
  padding-top: 4px;
  padding-bottom: 4px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--text-primary, #888) 7%, transparent);
}
.tree-node-vault .tree-node-label { line-height: 28px; }
.tree-node-vault.is-disabled {
  font-weight: 500;
  background: transparent;
}
.tree-node-vault.is-disabled .tree-node-label,
.tree-node-vault.is-disabled .vault-icon,
.tree-node-vault.is-disabled .vault-row-unmount-btn {
  color: var(--text-secondary, rgba(128,128,128,.75));
}
.tree-node-vault.is-disabled .vault-row-unmount-btn {
  opacity: 1;
}
.tree-node-vault.is-disabled .vault-row-unmount-btn.is-mount svg {
  transform: scaleX(-1);
}
.tree-node-vault .vault-icon {
  display: flex;
  width: 20px;
  height: 20px;
  margin-left: 4px;
  flex-shrink: 0;
  opacity: 1;
  color: var(--text-primary);
}
.tree-node-vault .vault-icon svg {
  width: 20px;
  height: 20px;
  display: block;
  fill: currentColor;
}
.tree-node-vault .vault-row-unmount-btn {
  width: 16px;
  height: 16px;
  margin-left: auto;
  margin-right: 8px;
  opacity: 0.9;
  color: var(--text-secondary, rgba(128,128,128,.8));
}
.tree-node-vault .vault-row-unmount-btn svg {
  width: 16px;
  height: 16px;
}
.tree-node-vault:hover .vault-row-unmount-btn,
.tree-node-vault:focus-visible .vault-row-unmount-btn {
  opacity: 1;
}

/* ── Hover-reveal unmount button on vault rows (step_02) ─────────────────── */
/*
 * OQ-VUX-02: The button must always be in layout at 12% opacity so the
 * affordance is discoverable on hover without a jarring layout shift.
 * Using opacity (not display:none) preserves the button's space in the row
 * and keeps pointer-events active for the transition to work correctly.
 */
.vault-row-unmount-btn {
  display: flex;           /* always in layout — never display:none */
  opacity: 0.12;           /* 12% resting state per OQ-VUX-02 */
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-left: auto;
  margin-right: 2px;
  background: none;
  border: none;
  border-radius: 3px;
  color: var(--text-secondary, rgba(128,128,128,.55));
  cursor: pointer;
  padding: 0;
  line-height: 1;
  transition: opacity 0.12s ease, color 0.12s ease;
}
.tree-node-vault:hover .vault-row-unmount-btn,
.tree-node-vault:focus-visible .vault-row-unmount-btn,
.vault-row-unmount-btn:hover {
  opacity: 1;
  color: var(--text-primary);
}
.vault-row-unmount-btn.is-mount:hover {
  color: var(--text-primary) !important;
}
.file-tree-card {
  margin: 6px 8px;
  border-radius: 6px;
  overflow: hidden;
}
.file-tree-card .file-tree {
  overflow-y: visible;
  overflow-x: visible;
  flex: none;
}
.file-browser-add-row {
  display: flex;
  align-items: center;
  height: 28px;
  padding: 0 8px;
  cursor: pointer;
  color: var(--text-secondary, rgba(128,128,128,.6));
  font-size: 12px;
  gap: 5px;
  user-select: none;
  border-radius: 0 0 6px 6px;
}
.file-browser-add-row:hover {
  background: var(--hover-bg, rgba(128,128,128,.08));
  color: var(--text-primary);
}
.tree-node-directory .tree-node-label { font-weight: 500; }
.tree-node-chevron {
  flex-shrink: 0;
  width: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary, rgba(128,128,128,.55));
  transition: transform .12s ease;
}
.tree-node-chevron svg { fill: currentColor; display: block; }
.tree-node[aria-expanded="true"] .tree-node-chevron { transform: rotate(90deg); }
.file-browser-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
  font-family: var(--ui-font);
  font-size: 12px;
  color: var(--muted-text, var(--text-secondary, rgba(128,128,128,.7)));
  text-align: center;
  gap: 10px;
}
.file-browser-empty p { margin: 0; }
.file-browser-empty button {
  margin-top: 4px;
  padding: 5px 12px;
  background: var(--accent-color);
  color: var(--btn-primary-text, #fff);
  border: none;
  border-radius: 4px;
  font-family: var(--ui-font);
  font-size: 12px;
  cursor: pointer;
}
.file-browser-empty button:hover { opacity: .85; }
.file-browser-cap-notice {
  padding: 4px 10px;
  font-family: var(--ui-font);
  font-size: 11px;
  color: var(--muted-text, var(--text-secondary));
  background: var(--hover-bg, rgba(128,128,128,.06));
  border-bottom: 1px solid var(--border-color, rgba(128,128,128,.15));
}

/* ── Smart Folders (step_03) ──────────────────────────────────────────────── */
/* tree-node-smart-folder: class added to <li> elements for Smart Folder roots;
   used by context-menu dispatcher to distinguish from real directories (step_06). */
.tree-node-smart-folder {
  padding-left: 0 !important; /* override depth-based inline style — SF roots are always top-level */
  border-top: 1px solid hsla(0,0%,100%,.1);
  border-bottom: 1px solid hsla(0,0%,100%,.1);
  padding-top: 2px;
  padding-bottom: 2px;
  cursor: grab;
}
.tree-node-smart-folder.is-sf-dragging { opacity: .45; }
/* Horizontal insertion line for SF drag-reorder */
.sf-drag-insert-line {
  position: fixed;
  height: 2px;
  background: var(--accent-color, #7c83f5);
  box-shadow: 0 0 4px var(--accent-color, #7c83f5);
  pointer-events: none;
  z-index: 9998;
  border-radius: 1px;
}

/* Smart Folder icon: slightly tinted with the accent colour so it stands out
   from regular folder icons (step_04 / FR-17). Falls back to currentColor when
   the theme does not define --accent-color. */
.folder-icon-smart svg { fill: var(--accent-color, currentColor); opacity: .85; }

/* Gear button — always in layout at 12% opacity (matches vault unmount button pattern). */
.sf-gear-btn {
  display: flex;
  opacity: 0.12;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-left: auto;
  margin-right: 2px;
  background: none;
  border: none;
  border-radius: 3px;
  color: var(--text-secondary, rgba(128,128,128,.55));
  cursor: pointer;
  padding: 0;
  line-height: 1;
  transition: opacity 0.12s ease, color 0.12s ease;
}
.tree-node-smart-folder:hover .sf-gear-btn,
.tree-node-smart-folder:focus-visible .sf-gear-btn { opacity: 0.5; }
.sf-gear-btn:hover { opacity: 1 !important; color: var(--accent-color, #7c83f5) !important; }

/* ── Smart Folder filter editor modal (step_05) ───────────────────────────── */
/* The modal reuses .settings-overlay / .settings-panel / .btn from the global
   settings-panel.css. Only smart-folder-specific overrides live here. */

/* Wider than the settings panel (440px) to fit the 5-column rule grid. */
.sf-modal { width: 580px; }

.sf-name-row { margin-bottom: 12px; }

.sf-filters-label { margin-top: 4px; margin-bottom: 8px; }

/* Rule rows */
.smart-folder-rules { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 8px; width: 100%; }
.smart-folder-rule-row {
  display: flex;
  gap: 6px;
  align-items: center;
  width: 100%;
}
.smart-folder-rule-row .settings-select,
.smart-folder-rule-row .settings-input { font-size: 12px; padding: 4px 8px; }
.sf-type     { flex: 0 0 110px; min-width: 0; }
.sf-operator { flex: 0 0 145px; min-width: 0; }
.sf-value    { flex: 1; display: flex; align-items: center; gap: 4px; min-width: 0; }
.sf-value .settings-input,
.sf-value .settings-select { flex: 1; min-width: 0; }
.sf-value-number { flex: 0 0 72px !important; width: 72px; }
.sf-days-label { font-size: 12px; color: var(--text-secondary); white-space: nowrap; }

/* +/- buttons */
.sf-row-remove, .sf-row-add {
  width: 26px; height: 26px;
  display: flex; align-items: center; justify-content: center;
  padding-bottom: 4px; /* optical correction: + and − glyphs sit low in their em square */
  border: 1px solid var(--border-color, rgba(128,128,128,.25));
  background: transparent; border-radius: 4px; cursor: pointer;
  font-size: 15px; color: var(--text-secondary);
  transition: background 0.1s, color 0.1s;
}
.sf-row-remove:hover { background: var(--code-bg); color: var(--error-color, #c44); }
.sf-row-add:hover    { background: var(--code-bg); color: var(--text-primary); }

/* Footer layout */
.sf-modal-footer { display: flex; align-items: center; gap: 8px; }
.smart-folder-validation-msg { color: var(--error-color, #c44); font-size: 12px; flex: 1; }

/* Empty-hint row shown when a Smart Folder has zero matches (EC-03, AD-12). */
.smart-folder-empty-hint {
  cursor: default;
  opacity: .55;
  font-style: italic;
  padding-left: 36px;
  user-select: none;
}
.smart-folder-empty-hint:hover { background: transparent; }

/* Count badge suffix rendered next to Smart Folder name (A-5, step_07). */
.tree-node-smart-suffix {
  margin-left: 4px;
  font-size: 11px;
  opacity: .5;
  font-weight: normal;
}

/* ── Context menu ──────────────────────────────────────────────────────────── */
.context-menu {
  position: fixed;
  z-index: 9999;
  list-style: none;
  padding: 4px 0;
  margin: 0;
  min-width: 160px;
  background: var(--menu-bg, var(--bg-primary, #fff));
  border: 1px solid var(--border-color, rgba(128,128,128,.25));
  border-radius: 6px;
  box-shadow: 0 4px 16px var(--shadow-color, rgba(0,0,0,.2));
  font-family: var(--ui-font);
  font-size: 13px;
}
.context-menu-item {
  padding: 6px 16px;
  cursor: pointer;
  color: var(--text-primary);
  white-space: nowrap;
}
.context-menu-item:hover { background: var(--hover-bg, rgba(128,128,128,.08)); }
.context-menu-item.disabled { opacity: .4; cursor: default; pointer-events: none; }
.context-menu-separator {
  height: 1px;
  background: var(--border-color, rgba(128,128,128,.15));
  margin: 4px 0;
}

/* ── Inline rename / create input ─────────────────────────────────────────── */
.tree-node-rename-input {
  width: 100%;
  box-sizing: border-box;
  background: var(--input-bg, var(--code-bg, rgba(0,0,0,.08)));
  border: 1px solid var(--accent-color);
  border-radius: 3px;
  padding: 1px 4px;
  font-family: var(--ui-font);
  font-size: 13px;
  color: var(--text-primary);
  outline: none;
}
.tree-node-inline-error {
  display: block;
  padding: 2px 8px;
  font-family: var(--ui-font);
  font-size: 11px;
  color: var(--error-color, #c0392b);
}

/* ── Drag-and-drop ─────────────────────────────────────────────────────────── */
.drag-over {
  background: var(--drag-target-bg, rgba(92,107,192,.1));
  outline: 1px dashed var(--accent-color);
}

/* Dim the node being dragged so the user has clear visual feedback (FR-2, FR-3). */
.is-dragging {
  opacity: 0.5;
}

/* ── Link-update banner ────────────────────────────────────────────────────── */
.file-browser-link-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 12px;
  background: var(--warning-bg, rgba(255,193,7,.15));
  border-bottom: 1px solid var(--border-color, rgba(128,128,128,.15));
  font-family: var(--ui-font);
  font-size: 12px;
  color: var(--text-primary);
}
.file-browser-link-banner-btn {
  padding: 2px 8px;
  background: var(--accent-color);
  color: var(--btn-primary-text, #fff);
  border: none;
  border-radius: 3px;
  font-family: var(--ui-font);
  font-size: 11px;
  cursor: pointer;
}
.file-browser-link-banner-dismiss {
  background: var(--hover-bg, rgba(128,128,128,.15));
  color: var(--text-secondary);
}

/* ── Inline error strip ────────────────────────────────────────────────────── */
.file-browser-inline-error {
  padding: 4px 12px;
  background: var(--error-bg, rgba(192,57,43,.1));
  border-bottom: 1px solid var(--error-color, #c0392b);
  font-family: var(--ui-font);
  font-size: 11px;
  color: var(--error-color, #c0392b);
}

/* ── Manage Vaults panel (inside .settings-body) ──────────────────────────── */
.vault-list-rows { display: flex; flex-direction: column; }
.vault-list-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 6px;
  border-left: 3px solid transparent;
  cursor: pointer;
  transition: background 0.1s ease;
}
.vault-list-row:hover { background: var(--hover-bg, rgba(128,128,128,.08)); }
.vault-list-row.active {
  border-left-color: var(--link-color, var(--accent-color));
  background: var(--selection-bg, rgba(92,107,192,.08));
}
.vault-list-row-info { flex: 1; min-width: 0; }
.vault-list-row-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.vault-list-row-paths {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 2px;
}
.vault-list-row-meta { font-size: 11px; color: var(--text-secondary); white-space: nowrap; flex-shrink: 0; }
.vault-form { display: flex; flex-direction: column; }
.vault-form-field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 16px; }
.vault-paths-list { display: flex; flex-direction: column; gap: 6px; }
.vault-path-entry {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--code-bg, rgba(0,0,0,.04));
  border: 1px solid var(--border-color, rgba(128,128,128,.2));
  border-radius: 6px;
}
.vault-path-entry-text {
  flex: 1;
  font-size: 12px;
  font-family: var(--mono-font);
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.vault-path-entry-remove {
  flex-shrink: 0;
  background: none;
  border: none;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: 16px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 4px;
}
.vault-path-entry-remove:hover { color: var(--error-color, #c0392b); background: var(--hover-bg, rgba(128,128,128,.08)); }
.vault-add-path-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  width: 100%;
  box-sizing: border-box;
  background: none;
  border: 1px dashed var(--border-color, rgba(128,128,128,.3));
  border-radius: 6px;
  padding: 7px 12px;
  font-family: var(--ui-font);
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  transition: border-color 0.1s, color 0.1s;
}
.vault-add-path-btn:hover { border-color: var(--link-color); color: var(--link-color); }
.vault-overlap-warning {
  padding: 8px 12px;
  background: var(--warning-bg, rgba(255,193,7,.12));
  border: 1px solid var(--warning-border, rgba(255,193,7,.4));
  border-radius: 6px;
  font-size: 12px;
  color: var(--text-primary);
}
.vault-performance-warning {
  padding: 6px 10px;
  background: var(--warning-bg, rgba(255,193,7,.12));
  border: 1px solid var(--warning-border, rgba(255,193,7,.4));
  border-radius: 6px;
  font-size: 11px;
  color: var(--text-primary);
  margin-top: 6px;
}
.vault-inline-error { font-size: 11px; color: var(--error-color, #c0392b); margin-top: 4px; }
.vault-form-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  padding-top: 16px;
  border-top: 1px solid var(--border-color, rgba(128,128,128,.15));
  margin-top: 8px;
}
.vault-form-actions .btn-danger { margin-left: auto; }
.vault-form-textarea { resize: vertical; min-height: 80px; }
.manage-vaults-empty {
  padding: 40px 16px;
  text-align: center;
  color: var(--text-secondary);
  font-size: 13px;
}
.manage-vaults-empty p { margin: 0 0 12px; }
.manage-vaults-list-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}

.file-tree-pinned-section {
  flex-shrink: 0;
  border-bottom: 1px solid var(--border-color, rgba(128,128,128,.15));
  margin-bottom: 4px;
}

.file-tree-section-header {
  padding: 6px 12px 4px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-secondary, rgba(255,255,255,.4));
  user-select: none;
}

.tree-node-pinned {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 12px;
  cursor: pointer;
  border-radius: 4px;
}

.tree-node-pinned:hover {
  background: var(--bg-hover, rgba(128,128,128,.1));
}

.tree-node-pinned.tree-node-active {
  background: var(--selection-bg, rgba(92,107,192,.2));
}


` + FOLDER_VIEW_CSS + FOLDER_TABLE_CSS + BOOKSHELF_CSS + COLLECTIONS_CSS + PLACES_CSS;


// ── CSS injection / removal ───────────────────────────────────────────────────

/**
 * Inject the File Browser CSS into the document head.
 *
 * Guarded by STYLE_ID so repeated calls (e.g. from rapid enable/disable cycles)
 * never insert duplicate <style> tags.
 */
export function injectFileBrowserCSS(): void {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID)) return;

  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = FILE_BROWSER_CSS;
  document.head.appendChild(style);
}

/**
 * Remove the File Browser CSS from the document head.
 *
 * No-op when the tag is not present (e.g. onDisable called before onEnable,
 * or running in a test environment without a real document).
 */
export function removeFileBrowserCSS(): void {
  if (typeof document === "undefined") return;
  document.getElementById(STYLE_ID)?.remove();
}

// ── Module-level state ────────────────────────────────────────────────────────

/** Whether the plugin is currently enabled (guards all async callbacks). */
let _enabled = false;

/** The panel container element (null when the panel is not mounted). */
let _panelContainer: HTMLElement | null = null;

/** The <ul class="file-tree"> element inside the panel (null when unmounted). */
let _treeEl: HTMLElement | null = null;

/** The search input element (null when unmounted). Exposed via _testing.getSearchEl(). */
let _searchEl: HTMLInputElement | null = null;

/** The current search query string (empty string = no filter active). */
let _searchQuery = "";

/** Whether the search row is currently expanded. */
let _searchVisible = false;

/** Reference to the header-action search toggle button (in the sidebar title bar). */
let _searchToggleBtn: HTMLButtonElement | null = null;

/**
 * The currently rendered tree nodes.
 *
 * Kept in module state so the incremental update path (onIndexUpdated) can call
 * diffTree against the previous render without re-building from scratch.
 */
let _currentTree: TreeNode[] = [];

/**
 * Whether the panel is in "loading" state (awaiting index build).
 *
 * When true, the panel shows a loading spinner instead of the tree.
 */
let _isLoading = false;

/**
 * Debounce timer handle for the search input.
 * Cleared and reset on each input event; fires after SEARCH_DEBOUNCE_MS.
 */
let _searchTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Debounce timer handle for settings persistence after expand/collapse.
 * Cleared and reset each time the user toggles a directory's expanded state.
 */
let _settingsSaveTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Expanded directory paths for the currently active vault.
 *
 * Persisted to plugin settings on a debounced schedule whenever the user
 * expands or collapses a directory. Keyed by vault ID so each vault's state
 * is preserved independently.
 */
let _expandedPaths: Set<string> = new Set();

/**
 * Absolute paths that the user has pinned to the "Pinned" section at the top
 * of the tree. Keyed per vault via FileBrowserSettings.pinnedPaths.
 */
let _pinnedPaths: Set<string> = new Set();
let _pinItems: PlaceEntry[] = [];
let _bookmarkItems: PlaceEntry[] = [];
let _pinsCollapsed = false;
let _bookmarksCollapsed = false;

/**
 * Bookmarked file paths for the active vault. Independent of pins: a note
 * can be bookmarked, pinned, or both. Values are paths only.
 */
let _bookmarkPaths: Set<string> = new Set();

/** Pin-canvas positions for the active vault, keyed by note path. */
let _pinLayouts: Record<string, PinCardLayout> = {};

/** Open folder dashboard / pin canvas views, redrawn when pins change. */
let _placeRefresh: Array<{ host: HTMLElement; draw: () => void }> = [];

/**
 * Smart Folder definitions for the currently active vault (step_01).
 *
 * Loaded from settings on vault change. An empty array means no smart
 * folders are defined for this vault (EC-02). Populated by loadSmartFolders
 * inside loadExpandedPaths. Persisted via saveSmartFolders.
 */
let _smartFolders: SmartFolderDef[] = [];

/**
 * Cached plugin API reference so we can call saveSettings from event handlers
 * without threading the api object through every function call.
 */
let _api: MarkablePluginAPI | null = null;

/** The vault-changed callback ref, stored so it can be removed in onDisable. */
let _vaultChangedCb: ((vault: VaultEntry | null) => void) | null = null;

/** The index-updated callback ref, stored so it can be removed in onDisable. */
let _indexUpdatedCb: ((event: VaultFileChangedEvent) => void) | null = null;

/** Window event listener for tab-changed events, stored for cleanup. */
let _tabChangedListener: ((e: Event) => void) | null = null;

/** Interval timer for polling tab change when custom event is unavailable. */
let _pollTimer: ReturnType<typeof setInterval> | null = null;

/** The last known file path from __MARKABLE_CURRENT_FILE__ for tab-change detection. */
let _lastKnownFile: string | null = null;

/**
 * The currently visible context menu element, or null.
 *
 * Kept in module state so the "click outside" dismissal handler can find and
 * remove it without needing to query the DOM.
 */
let _contextMenu: HTMLElement | null = null;

/** Document-level click listener for dismissing the context menu on outside click. */
let _contextMenuDismiss: ((e: MouseEvent) => void) | null = null;

/**
 * Document-level keydown listener that closes the context menu on Escape.
 *
 * Stored at module level (not as a local variable inside showContextMenu) so
 * closeContextMenu() can always remove it regardless of which code path
 * triggered the close. Without this, every showContextMenu() call that is
 * closed via a path other than Escape leaks one keydown listener — Finding 4.
 */
let _contextMenuEscHandler: ((e: KeyboardEvent) => void) | null = null;

/** Unsubscribe function returned by vault-file-changed Tauri event listener. */
let _fsUnlisten: (() => void) | null = null;

/** Debounce timer for FS watcher events — fires after 300ms of silence. */
let _fsDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/** The vault Rust is watching for us, or null. `key` also covers its folders. */
let _watchedVault: { id: string; key: string } | null = null;

/** Runs watcher starts and stops one at a time, in the order they were asked for. */
let _fsWatchQueue: Promise<void> = Promise.resolve();

/** True while a reload caused by a disk change is running. */
let _diskReloadRunning = false;

/** Retry timer for a tree refresh held back while the user is mid-action. */
let _treeRefreshTimer: ReturnType<typeof setTimeout> | null = null;

/** Vault whose saved settings (expanded folders, pins) are loaded. */
let _loadedVaultId: string | null = null;

/**
 * The absolute path of the folder currently selected/highlighted in the
 * file browser. Updated when the user single-clicks a directory node or
 * right-clicks a directory node (context menu target).
 *
 * null when no folder is selected or when only files are selected.
 *
 * Exposed via window.__MARKABLE_FILE_BROWSER__.getSelectedFolderPath()
 * so the find widget can read it without a direct import dependency.
 * This follows the pull model: the find widget reads synchronously at search
 * time rather than caching an event-delivered value.
 */
let _selectedFolderPath: string | null = null;

/**
 * Tracks the path of the node currently being dragged within the tree.
 * Set on dragstart, cleared on dragend. Used instead of dataTransfer.types
 * in the dragover handler because WKWebView (Tauri/macOS) does not always
 * expose custom MIME types in dataTransfer.types during dragover, which
 * prevents preventDefault() from being called and blocks the drop event.
 */
let _activeDragPath: string | null = null;

/**
 * Last computed folder-view set, updated each renderTreeContent call. FR-06.
 *
 * Stored at module level so context menu handlers (handleContextMenu,
 * buildPinnedSection) can read it without needing folderViewSet threaded
 * through every call path (step_06).
 */
let _lastFolderViewSet: Set<string> = new Set();

/**
 * Folder-icon assignment map (step_05 of folder-icon-assignment).
 *
 * Keyed by parent directory path → raw icon value (catalog iconId OR absolute
 * SVG path — interpretation lives in interpretIconValue). Populated
 * asynchronously by `refreshFolderIconMap()` which is fire-and-forget'd from
 * `renderTreeContent`: the first paint renders the current (possibly stale or
 * empty) map; once the bridge call resolves and the map differs, the next
 * vault-changed tick re-renders with the fresh data. This keeps
 * renderTreeContent synchronous and the render hot path free of I/O (NFR-2).
 *
 * Empty map = no assignments, fall back to "folder-icon" for every directory
 * (NFR-1: byte-identical to today's behaviour).
 */
let _folderIconMap: Map<string, string> = new Map();

/**
 * Token used to discard stale `refreshFolderIconMap` responses when the user
 * switches vaults rapidly. Each call increments the token; the response
 * applies its result only if the token matches the value at request time.
 */
let _folderIconMapToken = 0;

/**
 * Module-level wrapper for openFolderViewTab from tab.ts.
 *
 * Kept as a function reference (not a direct import call) so that
 * buildActivateHandler and attachNodeListeners can close over it without
 * needing the import at their declaration sites. This lets us avoid a
 * circular dependency while still using the real implementation (AD-1).
 *
 * @param path - Absolute path of the folder to open.
 */
const openFolderViewTab = (
  path: string,
  viewFilePath?: string,
  opts?: { readonly suppressEditModal?: boolean },
): void => {
  _openFolderViewTab(path, viewFilePath, opts);
};

// ── Settings persistence ──────────────────────────────────────────────────────

/**
 * Settings shape persisted to disk via api.saveSettings().
 *
 * expandedPaths maps each vault ID to an array of expanded directory paths,
 * preserving the user's open/close state across panel open/close cycles.
 *
 * smartFolders is optional (undefined = no smart folders defined yet for any vault).
 * This keeps existing settings files valid without migration (EC-02, AD-2).
 */
interface FileBrowserSettings {
  expandedPaths: Record<string, string[]>;
  pinnedPaths?: Record<string, string[]>;
  /** Per-vault Smart Folder definitions. Optional so legacy settings files stay valid. */
  smartFolders?: Record<string, SmartFolderDef[]>;
  /** Per-vault bookmark paths. Optional so older settings files stay valid. */
  bookmarks?: Record<string, string[]>;
  /** Per-vault pin-canvas positions. Paths and coordinates only — never note text. */
  pinLayouts?: Record<string, Record<string, PinCardLayout>>;
  /** Ordered pin tree. Absent on older settings, which still use pinnedPaths. */
  pinItems?: Record<string, PlaceEntry[]>;
  bookmarkItems?: Record<string, PlaceEntry[]>;
  placeSections?: Record<string, { pinsCollapsed?: boolean; bookmarksCollapsed?: boolean }>;
}

/**
 * Load plugin settings from disk and populate _expandedPaths for the given vault.
 *
 * Called during onEnable and when the active vault changes. Falls back to an
 * empty set when no saved settings exist (first run).
 *
 * @param vaultId - The vault ID whose expanded paths to restore.
 */
async function loadExpandedPaths(vaultId: string): Promise<void> {
  if (!_api) return;

  /*
   * EC-07: Clear the evaluation cache before loading the new vault's
   * smart folders. This prevents stale results from a previous vault
   * from bleeding into the new vault's tree (clearEvaluationCache also
   * resets the tag-scan cache so the new vault's scan runs fresh).
   */
  clearEvaluationCache();

  try {
    const saved = await _api.loadSettings() as FileBrowserSettings | null;
    const paths = saved?.expandedPaths?.[vaultId] ?? [];
    _expandedPaths = new Set(paths);
    const pinned = saved?.pinnedPaths?.[vaultId] ?? [];
    _pinItems = saved?.pinItems?.[vaultId] === undefined
      ? entriesFromPaths(sanitizePathList(pinned))
      : sanitizePlaceList(saved?.pinItems?.[vaultId]);
    _bookmarkItems = saved?.bookmarkItems?.[vaultId] === undefined
      ? entriesFromPaths(sanitizePathList(saved?.bookmarks?.[vaultId]))
      : sanitizePlaceList(saved?.bookmarkItems?.[vaultId]);
    const sections = sanitizePlaceSections(saved?.placeSections?.[vaultId]);
    _pinsCollapsed = sections.pinsCollapsed;
    _bookmarksCollapsed = sections.bookmarksCollapsed;
    syncPlacePathSets();
    _pinLayouts = sanitizePinLayout(saved?.pinLayouts?.[vaultId]);
    // Load smart folders for this vault (step_01). sanitizeAll inside
    // loadSmartFolders prunes corruption silently (EC-08, NFR-06).
    _smartFolders = await loadSmartFolders(_api, vaultId);
  } catch {
    _expandedPaths = new Set();
    _pinnedPaths = new Set();
    _bookmarkPaths = new Set();
    _pinItems = [];
    _bookmarkItems = [];
    _pinsCollapsed = false;
    _bookmarksCollapsed = false;
    _pinLayouts = {};
    // Cleanup #4: defensively reset _smartFolders on load failure so
    // a previous vault's definitions never persist into a new vault.
    _smartFolders = [];
  }
}

/**
 * Persist the current _expandedPaths set to disk (debounced).
 *
 * Each call resets the debounce timer so rapid expand/collapse interactions
 * produce only one disk write when the user pauses.
 *
 * @param vaultId - The vault ID whose paths are being saved.
 */
function scheduleSettingsSave(vaultId: string): void {
  if (_settingsSaveTimer !== null) {
    clearTimeout(_settingsSaveTimer);
  }

  _settingsSaveTimer = setTimeout(async () => {
    if (!_api || !_enabled) return;
    try {
      const existing = (await _api.loadSettings()) as FileBrowserSettings | null;
      await _api.saveSettings(mergeVaultSlices(existing as Record<string, unknown> | null, vaultId, {
        expandedPaths: Array.from(_expandedPaths),
        pinnedPaths: filePathsIn(_pinItems),
        smartFolders: _smartFolders,
        bookmarks: filePathsIn(_bookmarkItems),
        pinLayouts: _pinLayouts,
        pinItems: _pinItems,
        bookmarkItems: _bookmarkItems,
        placeSections: { pinsCollapsed: _pinsCollapsed, bookmarksCollapsed: _bookmarksCollapsed },
      }));
    } catch {
      /* Save failure is non-critical — expanded state is in-memory until next open. */
    }
  }, SETTINGS_SAVE_DEBOUNCE_MS);
}

// ── Pinned paths helpers ──────────────────────────────────────────────────────

function syncPlacePathSets(): void {
  _pinnedPaths = new Set(filePathsIn(_pinItems));
  _bookmarkPaths = new Set(filePathsIn(_bookmarkItems));
}

function commitPlaces(vaultId: string): void {
  syncPlacePathSets();
  scheduleSettingsSave(vaultId);
  renderPanel();
  refreshPlaceViews();
}

function pinPath(path: string, vaultId: string): void {
  _pinItems = addFilePlace(_pinItems, path);
  commitPlaces(vaultId);
}

function unpinPath(path: string, vaultId: string): void {
  _pinItems = removeFilePlace(_pinItems, path);
  delete _pinLayouts[path];
  commitPlaces(vaultId);
}

function bookmarkPath(path: string, vaultId: string): void {
  _bookmarkItems = addFilePlace(_bookmarkItems, path);
  commitPlaces(vaultId);
}

function unbookmarkPath(path: string, vaultId: string): void {
  _bookmarkItems = removeFilePlace(_bookmarkItems, path);
  commitPlaces(vaultId);
}

function placeList(which: "pins" | "bookmarks"): PlaceEntry[] {
  return which === "pins" ? _pinItems : _bookmarkItems;
}

function setPlaceList(which: "pins" | "bookmarks", entries: PlaceEntry[], vaultId: string): void {
  if (which === "pins") _pinItems = entries;
  else _bookmarkItems = entries;
  commitPlaces(vaultId);
}

function placeSectionOpts(
  title: string,
  entries: PlaceEntry[],
  collapsed: boolean,
  activeFile: string | null,
  vaultId: string,
  which: "pins" | "bookmarks",
  removeIcon: string,
  removeTitle: string,
) {
  return {
    title,
    entries,
    collapsed,
    activePath: activeFile,
    removeIcon,
    removeTitle,
    onToggleSection: () => {
      if (which === "pins") _pinsCollapsed = !_pinsCollapsed;
      else _bookmarksCollapsed = !_bookmarksCollapsed;
      commitPlaces(vaultId);
    },
    onToggleGroup: (id: string) => {
      setPlaceList(which, togglePlaceCollapsed(placeList(which), id), vaultId);
    },
    onNewGroup: () => {
      const name = window.prompt("Group name", "Group");
      if (!name?.trim()) return;
      setPlaceList(which, addGroupPlace(placeList(which), name.trim()), vaultId);
    },
    onOpenFile: (path: string, heading?: string) => {
      if (heading) {
        (window as unknown as { __MARKABLE_REVEAL_HEADING__?: { path: string; heading: string } })
          .__MARKABLE_REVEAL_HEADING__ = { path, heading };
      }
      openListedFile(path);
    },
    onRunSearch: (query: string) => {
      _searchVisible = true;
      _searchQuery = query;
      _updateSearchToggleState();
      renderPanel();
    },
    onRemove: (id: string) => setPlaceList(which, removePlace(placeList(which), id), vaultId),
    onReorder: (id: string, parentId: string | null, index: number) => {
      setPlaceList(which, relocatePlace(placeList(which), id, parentId, index), vaultId);
    },
    onContextMenu: (event: MouseEvent, entry: PlaceEntry, _row: HTMLElement) => {
      event.preventDefault();
      event.stopPropagation();
      showPlaceMenu(entry, which, vaultId, event.clientX, event.clientY);
    },
  };
}

const PLACE_SWATCHES: PlaceColor[] = ["red", "orange", "yellow", "green", "blue", "purple"];

function showPlaceMenu(
  entry: PlaceEntry,
  which: "pins" | "bookmarks",
  vaultId: string,
  x: number,
  y: number,
): void {
  const items: Array<{ label: string; handler: (() => void) | null; separator?: boolean }> = [];
  if (entry.kind === "group") {
    items.push({
      label: "Rename group",
      handler: () => {
        const name = window.prompt("Group name", entry.name ?? "Group");
        if (!name?.trim()) return;
        setPlaceList(which, renamePlace(placeList(which), entry.id, name.trim()), vaultId);
      },
    });
  }
  showContextMenu(items, x, y);
  const menu = _contextMenu;
  if (!menu) return;

  const row = document.createElement("li");
  row.className = "place-swatch-row";
  for (const color of PLACE_SWATCHES) {
    const swatch = document.createElement("button");
    swatch.type = "button";
    swatch.className = `place-swatch place-color-${color}`;
    swatch.title = color;
    if (entry.color === color) swatch.classList.add("is-selected");
    swatch.addEventListener("click", (event) => {
      event.stopPropagation();
      setPlaceList(which, setPlaceColor(placeList(which), entry.id, color), vaultId);
      closeContextMenu();
    });
    row.appendChild(swatch);
  }

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "place-swatch-remove";
  remove.title = "Remove";
  remove.textContent = "×";
  remove.addEventListener("click", (event) => {
    event.stopPropagation();
    setPlaceList(which, removePlace(placeList(which), entry.id), vaultId);
    closeContextMenu();
  });
  row.appendChild(remove);
  menu.appendChild(row);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(0, Math.min(x, window.innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(0, Math.min(y, window.innerHeight - rect.height - 4))}px`;
}

function refreshPlaceViews(): void {
  _placeRefresh = _placeRefresh.filter((view) => view.host.isConnected);
  for (const view of _placeRefresh) view.draw();
}

/**
 * Depth-first search for a TreeNode by absolute path.
 * Used by buildPinnedSection to distinguish files from directories.
 */
function findNodeByPath(nodes: TreeNode[], path: string): TreeNode | null {
  for (const node of nodes) {
    if (node.path === path) return node;
    const found = findNodeByPath(node.children, path);
    if (found) return found;
  }
  return null;
}

/**
 * Build the "Pinned" sticky section rendered above the vault tree.
 * Returns null when no paths are pinned (section is omitted entirely).
 */
function buildPinnedSection(activeFile: string | null, vaultId: string): HTMLElement | null {
  if (_pinnedPaths.size === 0) return null;

  const section = document.createElement("div");
  section.className = "file-tree-pinned-section";

  const header = document.createElement("div");
  header.className = "file-tree-section-header";
  header.textContent = "Pinned";
  section.appendChild(header);

  const ul = document.createElement("ul");
  ul.className = "file-tree file-tree-pinned";
  ul.setAttribute("role", "tree");

  for (const pinnedPath of _pinnedPaths) {
    const name = pinnedPath.split("/").pop() ?? pinnedPath;
    const isDir = findNodeByPath(_currentTree, pinnedPath)?.type === "directory";

    const li = document.createElement("li");
    li.className = "tree-node tree-node-pinned";
    li.setAttribute("data-path", pinnedPath);
    li.tabIndex = 0;
    if (pinnedPath === activeFile) li.classList.add("tree-node-active");

    const nameSpan = document.createElement("span");
    nameSpan.className = "tree-node-label";
    nameSpan.textContent = name;
    nameSpan.title = pinnedPath;

    li.appendChild(nameSpan);
    li.appendChild(buildStatusMark(ICON_PIN, "Unpin", () => unpinPath(pinnedPath, vaultId)));

    if (!isDir && isNotePath(pinnedPath)) {
      li.classList.add("has-preview");
      const preview = document.createElement("p");
      preview.className = "file-browser-pin-preview";
      li.appendChild(preview);
      void readNotePreview(pinnedPath).then((text) => {
        if (preview.isConnected) preview.textContent = text;
      });
    }

    if (!isDir) {
      li.addEventListener("click", () => {
        const tabMgr = (window as any).__MARKABLE_TAB_MANAGER__;
        void tabMgr?.openFileInTab?.(pinnedPath);
      });
    }

    li.addEventListener("contextmenu", (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const normalItems = isDir
        ? buildDirContextMenuItems(li, pinnedPath, vaultId, _lastFolderViewSet.has(pinnedPath))
        : buildFileContextMenuItems(li, pinnedPath, vaultId);
      const unpinItem = { label: "Unpin", handler: () => unpinPath(pinnedPath, vaultId) };
      showContextMenu(
        [unpinItem, { separator: true, label: "", handler: null }, ...normalItems],
        e.clientX,
        e.clientY,
      );
    });

    ul.appendChild(li);
  }

  section.appendChild(ul);
  return section;
}

// ── Manage Vaults modal ───────────────────────────────────────────────────────

/**
 * Build the full-screen overlay element using the settings-panel shell classes.
 *
 * Uses .settings-overlay (position:fixed, flex centering) and .settings-backdrop
 * (semi-transparent scrim). The backdrop click dismisses the modal.
 *
 * Extracted from openManageVaultsModal to keep each helper ≤30 lines.
 *
 * @returns The configured overlay <div> element.
 */
const MANAGE_VAULTS_OVERLAY_ID = "__fb_manage_vaults_overlay__";
let manageVaultsOpening = false;

function closeManageVaultsModal(): void {
  manageVaultsOpening = false;
  document.querySelectorAll(`#${MANAGE_VAULTS_OVERLAY_ID}`).forEach((el) => el.remove());
}

function buildModalOverlay(): HTMLDivElement {
  const overlay = document.createElement("div");
  overlay.id = MANAGE_VAULTS_OVERLAY_ID;
  overlay.className = "settings-overlay";
  overlay.style.zIndex = "9999";
  const backdrop = document.createElement("div");
  backdrop.className = "settings-backdrop";
  backdrop.addEventListener("click", (e) => {
    e.stopPropagation();
    closeManageVaultsModal();
  });
  overlay.appendChild(backdrop);
  return overlay;
}

/**
 * Build the .settings-panel modal shell with a themed header and scrollable body.
 *
 * Appends the modal to the overlay and returns the .settings-body div where
 * the ManageVaults panel content should be mounted.
 *
 * Extracted from openManageVaultsModal to keep each helper ≤30 lines.
 *
 * @param overlay - The backdrop overlay element (modal is appended to it).
 * @returns The .settings-body div — pass this to mountManageVaultsPanel.
 */
function buildModalContent(overlay: HTMLDivElement): HTMLDivElement {
  const modal = document.createElement("div");
  modal.className = "settings-panel";
  modal.style.cssText = "width:520px;max-width:90vw";

  const header = document.createElement("div");
  header.className = "settings-header";
  const title = document.createElement("h2");
  title.className = "settings-title";
  title.textContent = "Manage Vaults";
  header.appendChild(title);
  const closeBtn = document.createElement("button");
  closeBtn.className = "settings-close-btn";
  closeBtn.setAttribute("aria-label", "Close");
  closeBtn.textContent = "✕";
  closeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    closeManageVaultsModal();
  });
  header.appendChild(closeBtn);
  modal.appendChild(header);

  const body = document.createElement("div");
  body.className = "settings-body";
  modal.appendChild(body);

  overlay.appendChild(modal);
  return body;
}

/**
 * Open the Manage Vaults UI as a modal overlay.
 *
 * Creates a full-screen overlay div, appends it to document.body, and
 * mounts the ManageVaults panel inside it. A close button and backdrop
 * click both dismiss the overlay. The manage-vaults-ui module is bundled
 * inline by Rollup.
 *
 * When `selectedVaultId` is provided, the modal opens directly on the edit
 * form for that vault (MEDIUM-4: "Edit Vault…" context menu fix).
 *
 * @param selectedVaultId - Optional vault ID to pre-select for editing.
 */
function openManageVaultsModal(selectedVaultId?: string): void {
  /* A click listener may pass the MouseEvent. Only a real vault id counts. */
  const vaultId = typeof selectedVaultId === "string" ? selectedVaultId : undefined;
  if (manageVaultsOpening) return;
  if (document.getElementById(MANAGE_VAULTS_OVERLAY_ID)) return;

  manageVaultsOpening = true;
  const overlay = buildModalOverlay();
  /* In the document before any further work, so a second opener in this
   * same turn sees it and stops. */
  document.body.appendChild(overlay);
  try {
    const body = buildModalContent(overlay);
    mountManageVaultsPanel(body, vaultId, closeManageVaultsModal);
  } finally {
    manageVaultsOpening = false;
  }
}

/**
 * Open the Manage Vaults UI pre-navigated to the Create Vault form.
 *
 * Replaces direct calls to openManageVaultsModal() from "New Vault" entry
 * points so the user lands on the create form immediately — not the vault
 * list — decoupling the two actions (step_01).
 *
 * The double-open guard from openManageVaultsModal() is replicated here so
 * calling openNewVaultModal() twice does not produce two overlays (EC-VUX-07).
 */
function openNewVaultModal(): void {
  if (manageVaultsOpening) return;
  if (document.getElementById(MANAGE_VAULTS_OVERLAY_ID)) return;

  manageVaultsOpening = true;
  const overlay = buildModalOverlay();
  document.body.appendChild(overlay);
  let body: HTMLDivElement;
  try {
    body = buildModalContent(overlay);
    mountManageVaultsPanel(body, undefined, closeManageVaultsModal);
  } finally {
    manageVaultsOpening = false;
  }
  /*
   * Attach the overlay to the DOM *before* calling showCreateVaultForm()
   * so that any internal DOM queries inside showCreateVaultForm() (e.g.
   * querying the modal body for an active input to focus) find the element
   * already attached. Order matters: mount → append → navigate.
   */
  /* Skip the list view: navigate directly to the create form (step_01) */
  showCreateVaultForm();
}

// ── DOM helpers ───────────────────────────────────────────────────────────────

// ── Icon system ───────────────────────────────────────────────────────────────

/**
 * IconSet interface — the single extension point for icon themes.
 *
 * All three methods receive contextual arguments so future implementations
 * can return different SVG strings based on file extension, folder name,
 * or expanded state without any changes to the call sites.
 *
 * To add a new icon theme:
 *   1. Create an object that satisfies this interface.
 *   2. Call setIconSet(myIconSet) before or after plugin enable.
 *   3. Call renderPanel() to repaint.
 */
interface IconSet {
  /** SVG string for the vault root node. */
  vault(): string;
  /**
   * SVG string for a directory node.
   * @param _name     - Directory basename (for named-folder overrides later).
   * @param _expanded - Whether the directory is currently open.
   */
  folder(_name: string, _expanded: boolean): string;
  /**
   * SVG string for a file node.
   * @param _name - Full filename including extension (for ext overrides later).
   */
  file(_name: string): string;
}

/**
 * Inject width/height into a Material Symbols SVG string.
 * The fetched SVGs have no width/height attributes (stripped by fetch script)
 * so we add them here for consistent 16×16 rendering.
 */
function wrapSvg(svg: string, size: number): string {
  if (/\swidth="/.test(svg)) return svg;
  return svg.replace("<svg ", `<svg width="${size}" height="${size}" `);
}

/** Map a filename extension to the appropriate Material Symbol icon string. */
function fileIconFor(name: string): string {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (ext === "md" || ext === "markdown") return ICON_FILE_MARKDOWN;
  if (ext === "png" || ext === "jpg" || ext === "jpeg" ||
      ext === "gif" || ext === "webp" || ext === "svg" ||
      ext === "ico" || ext === "bmp" || ext === "tiff") return ICON_FILE_IMAGE;
  if (ext === "json" || ext === "jsonc") return ICON_FILE_JSON;
  if (ext === "yaml" || ext === "yml" || ext === "toml" ||
      ext === "env"  || ext === "ini"  || ext === "cfg") return ICON_FILE_CODE;
  return ICON_FILE;
}

/**
 * Built-in icon set using Google Material Symbols Outlined (Apache 2.0).
 * Icons are inlined at build time — no runtime network calls.
 */
const OUTLINE_ICONS: IconSet = {
  vault:  ()           => wrapSvg(ICON_VAULT, 16),
  folder: (_n, exp)    => wrapSvg(exp ? ICON_FOLDER_OPEN : ICON_FOLDER, 16),
  file:   (name)       => wrapSvg(fileIconFor(name), 16),
};

/** Active icon set. Replace via setIconSet() to switch themes. */
let _iconSet: IconSet = OUTLINE_ICONS;

/**
 * Swap the active icon set and repaint the panel.
 *
 * @param set - Any object satisfying the IconSet interface.
 */
export function setIconSet(set: IconSet): void {
  _iconSet = set;
  if (_enabled) renderPanel();
}

// ── Node rendering ─────────────────────────────────────────────────────────────

/**
 * Build and append the chevron, icon, and label spans to a node <li>.
 *
 * Uses _iconSet so the icon source is swappable without touching this function.
 */
function appendIconAndLabel(li: HTMLElement, node: TreeNode): void {
  /* VSCode-style: depth * 16px padding-left, then [chevron][icon][label] */
  li.style.paddingLeft = `${node.depth * 16}px`;

  /* Chevron for folders. Vault rows use the inventory icon as their only mark. */
  if (node.type !== "vault") {
    const chevron = document.createElement("span");
    chevron.className = "tree-node-chevron";
    if (node.type === "directory") {
      chevron.innerHTML = wrapSvg(ICON_CHEVRON, 14);
    }
    li.appendChild(chevron);
  }

  /* Icon — resolved through the active icon set.
     Smart Folder nodes use the folder_managed Material Symbol (FR-17 / step_04).
     Directory nodes whose `iconClass` is a folder-icon-* variant render the
     curated catalog SVG instead of the default folder glyph (step_05 of
     folder-icon-assignment). Custom-SVG nodes get an empty slot here; the
     post-mount injection pass (`injectCustomFolderIcons`) fills it with the
     sanitised file body off the render hot path (NFR-2). */
  const icon = document.createElement("span");
  if (node.iconClass === "folder-smart") {
    // Smart Folder: use folder_managed icon with a distinct modifier class.
    icon.className = "tree-node-icon folder-icon folder-icon-smart";
    icon.innerHTML = wrapSvg(ICON_FOLDER_MANAGED, 16);
  } else if (
    node.type === "directory" &&
    typeof node.iconClass === "string" &&
    node.iconClass.startsWith("folder-icon-")
  ) {
    // Folder-icon-assignment variant — either a curated catalog id
    // (`folder-icon-<id>`) or the custom-SVG sentinel (`folder-icon-custom`).
    // The parent `.folder-icon` class is retained so any existing sizing or
    // hover rules still match.
    icon.className = `tree-node-icon folder-icon ${node.iconClass}`;
    if (node.iconClass === "folder-icon-custom") {
      // Slot is empty until the post-mount injection pass fills it. Attach
      // the absolute path so `injectCustomFolderIcons` can resolve it.
      if (node.iconCustomPath) {
        icon.dataset.iconPath = node.iconCustomPath;
      }
    } else {
      // Catalog hit: look up the inline SVG by stripping the `folder-icon-`
      // prefix and finding the matching FOLDER_ICONS entry. O(N) over a
      // 24-entry array — trivial.
      const id = node.iconClass.slice("folder-icon-".length);
      const def = FOLDER_ICONS.find((d) => d.id === id);
      if (def) {
        icon.innerHTML = wrapSvg(def.svg, 16);
      } else {
        // Defensive: an iconClass we don't recognise should not happen
        // because interpretIconValue() only returns catalog ids that exist.
        // Fall back to the default folder glyph so the row still renders.
        icon.innerHTML = _iconSet.folder(node.name, node.expanded);
      }
    }
  } else {
    icon.className = `tree-node-icon ${
      node.type === "vault" ? "vault-icon" :
      node.type === "directory" ? "folder-icon" : "file-icon"
    }`;
    if (node.type === "vault") {
      icon.innerHTML = wrapSvg(ICON_VAULT, 20).replace("<path ", '<path fill="currentColor" ');
    } else if (node.type === "directory") {
      icon.innerHTML = _iconSet.folder(node.name, node.expanded);
    } else {
      icon.innerHTML = _iconSet.file(node.path);
    }
  }
  li.appendChild(icon);

  /* Label */
  const label = document.createElement("span");
  label.className = "tree-node-label";
  label.textContent = node.type === "file" && node.path.toLowerCase().endsWith(".md")
    ? node.name + ".md"
    : node.name;
  label.title = node.path;
  li.appendChild(label);

  /* Match-count badge for Smart Folder nodes (A-5 / step_04 forward-declaration).
     Rendered as a faint `(12)` suffix. Fires only when both fields are defined
     so regular directory nodes are unaffected. */
  if (node.smartFolderId !== undefined && node.matchCount !== undefined) {
    const suffix = document.createElement("span");
    suffix.className = "tree-node-smart-suffix";
    suffix.textContent = ` (${node.matchCount})`;
    label.appendChild(suffix);
  }
}

/**
 * Build a single tree node <li> element for the given TreeNode.
 *
 * The element structure follows the spec:
 *   <li class="tree-node tree-node-{type}" data-path="..." [aria-expanded="true/false"]>
 *     <span class="tree-node-indent" style="--depth: N"></span>
 *     <span class="tree-node-icon {iconClass}"></span>
 *     <span class="tree-node-label">{name}</span>
 *     [<span class="tree-node-chevron">▶</span>]   (directories and vaults only)
 *   </li>
 *
 * @param node       - The TreeNode to render.
 * @param activeFile - The currently open file path (for .tree-node-active class).
 * @returns The rendered <li> element.
 */
function buildNodeEl(node: TreeNode, activeFile: string | null): HTMLElement {
  const li = document.createElement("li");

  // Empty-hint sentinel: a non-interactive placeholder inside an expanded empty
  // Smart Folder. Rendered with a distinct class and no keyboard/click wiring.
  // The caller (attachNodeListeners) must check for this class and skip wiring.
  if (node.path.endsWith("/__empty__") && isSmartFolderPath(node.path)) {
    li.className = "tree-node smart-folder-empty-hint";
    // No tabIndex — this row is not keyboard-navigable
    const span = document.createElement("span");
    span.className = "tree-node-label";
    span.textContent = "No matches";
    li.appendChild(span);
    return li;
  }

  li.className = `tree-node tree-node-${node.type}`;
  li.setAttribute("data-path", node.path);
  li.setAttribute("data-type", node.type);
  li.setAttribute("data-depth", String(node.depth ?? 0));
  li.tabIndex = 0;

  appendIconAndLabel(li, node);

  /* aria-expanded for CSS chevron rotation */
  if (node.type === "vault" || node.type === "directory") {
    li.setAttribute("aria-expanded", node.expanded ? "true" : "false");
  }

  /*
   * Vault rows keep the vault icon. Mount, Unmount, and Remove from list
   * live on the right-click menu. The name still opens the other-vaults menu.
   */
  if (node.type === "vault") {
    const vm = (window as any).__MARKABLE_VAULT_MANAGER__;
    const mounted = vm?.getActiveVault?.()?.id === node.vaultId;
    if (!mounted) li.classList.add("is-disabled");
    const name = li.querySelector<HTMLElement>(".tree-node-label");
    if (name && node.vaultId) {
      name.classList.add("vault-name-menu");
      const openMenu = (e: Event) => {
        e.stopPropagation();
        e.preventDefault();
        openVaultNameMenu(name, node.vaultId as string);
      };
      name.addEventListener("click", openMenu);
      name.addEventListener("dblclick", (e: Event) => {
        e.stopPropagation();
        e.preventDefault();
      });
    }
    if (node.vaultId) {
      const icon = li.querySelector<HTMLElement>(".vault-icon");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "vault-row-unmount-btn";
      btn.innerHTML = wrapSvg(ICON_UNMOUNT, 16);
      if (mounted) {
        btn.setAttribute("aria-label", `Unmount vault ${node.name}`);
        btn.title = "Unmount";
      } else {
        btn.classList.add("is-mount");
        btn.setAttribute("aria-label", `Mount vault ${node.name}`);
        btn.title = "Mount";
        if (icon) icon.title = "Mount";
      }
      li.appendChild(btn);
    }
  }

  /* Active file highlight — open tab (markdown). */
  if (
    node.type === "file" &&
    (activeFile && node.path === activeFile)
  ) {
    li.classList.add("tree-node-active");
  }

  /* Source-file dimming: binary/media assets (images, PDFs, etc.) are
     view-only — dim them to 50% to signal they open in the media viewer. */
  const lp = node.path.toLowerCase();
  if (node.type === "file" && !lp.endsWith(".md") && !lp.endsWith(".txt")) {
    li.classList.add("tree-node-source-file");
  }

  if (node.vaultId) {
    li.setAttribute("data-vault-id", node.vaultId);
  }

  // Smart Folder: add identifying class, attribute, and gear button.
  if (node.smartFolderId) {
    li.classList.add("tree-node-smart-folder");
    li.setAttribute("data-smart-folder-id", node.smartFolderId);

    const gearBtn = document.createElement("button");
    gearBtn.className = "sf-gear-btn";
    gearBtn.setAttribute("aria-label", "Edit Smart Folder filters");
    gearBtn.setAttribute("title", "Edit filters");
    gearBtn.setAttribute("data-sf-gear", "");
    // Material Symbols: settings (gear)
    gearBtn.innerHTML = wrapSvg(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="m388-80-20-126q-19-7-40-19t-37-25l-118 54-93-164 108-81q-2-9-2.5-20.5T185-482q0-11 .5-21.5T188-523L80-604l93-164 118 54q16-13 37-25t40-18l20-127h184l20 126q19 7 40.5 18.5T669-714l118-54 93 164-108 81q2 10 2.5 21.5t.5 21.5q0 10-.5 21t-2.5 21l108 81-93 164-118-54q-16 13-37.5 25T592-206L572-80H388Zm92-270q54 0 92-38t38-92q0-54-38-92t-92-38q-54 0-92 38t-38 92q0 54 38 92t92 38Z"/></svg>`,
      16,
    );
    li.appendChild(gearBtn);
  }

  return li;
}

/**
 * Recursively render a flat list of <li> elements from a tree of TreeNodes.
 *
 * All nodes are always added to the DOM so that toggleDirectoryNode can show
 * and hide them via display:none without needing a full re-render. Children
 * of collapsed directories start hidden (display:none); children of expanded
 * directories start visible. The hidden flag propagates down — once a parent
 * is hidden, all descendants start hidden regardless of their own expanded state.
 *
 * The search-filtered view passes a flat list of file nodes — in that case all
 * nodes are visible (hidden = false, the default).
 *
 * @param nodes      - The nodes to render (may be filtered).
 * @param activeFile - Currently open file path for highlight detection.
 * @param out        - Accumulator array mutated by this function.
 * @param hidden     - Whether to start this node hidden (parent is collapsed).
 */
function renderNodes(
  nodes: TreeNode[],
  activeFile: string | null,
  out: HTMLElement[],
  hidden = false,
): void {
  for (const node of nodes) {
    const el = buildNodeEl(node, activeFile);
    if (hidden) el.style.display = "none";
    out.push(el);

    if (node.children.length > 0) {
      /* Children are hidden when this directory is collapsed or when the parent
         was already hidden. Vault nodes are always expanded (expanded: true). */
      const childHidden = hidden || (node.type === "directory" && !node.expanded);
      renderNodes(node.children, activeFile, out, childHidden);
    }
  }
}

// ── Search toggle helpers ─────────────────────────────────────────────────────

/**
 * Update the active state of the header-action search toggle button.
 * Called after query changes so the button reflects whether search is in use.
 */
function _updateSearchToggleState(): void {
  if (_searchToggleBtn) {
    _searchToggleBtn.classList.toggle("active", _searchVisible || !!_searchQuery);
  }
}

/**
 * Toggle the search row open/closed. Called by the headerAction onClick.
 * Keeps _searchVisible in sync, shows/hides the DOM row, and clears the
 * query when closing.
 */
function toggleSearch(): void {
  _searchVisible = !_searchVisible;
  _updateSearchToggleState();

  /* Find the search row inside the current panel render */
  const row = _panelContainer?.querySelector<HTMLElement>(".file-browser-search-row");
  const header = _panelContainer?.querySelector<HTMLElement>(".file-browser-header");
  if (!row || !header) return;

  if (_searchVisible) {
    row.classList.remove("hidden");
    header.classList.add("has-search");
    _searchEl?.focus();
  } else {
    row.classList.add("hidden");
    header.classList.remove("has-search");
    if (_searchQuery) {
      _searchQuery = "";
      if (_searchEl) _searchEl.value = "";
      _updateSearchToggleState();
      const wrapper = _panelContainer?.querySelector<HTMLElement>(".file-browser-panel");
      if (wrapper) renderTreeContent(wrapper);
    }
  }
}

// ── Panel rendering ───────────────────────────────────────────────────────────

/**
 * Render the full panel into _panelContainer.
 *
 * Clears the container and rebuilds from scratch. This is the "full render"
 * path, triggered by vault change and panel open. The incremental path
 * (renderIncremental) is used when only a single file changes.
 *
 * This function reads all state from module-level variables so it can be
 * called from multiple paths without parameter threading.
 */
export function renderPanel(): void {
  if (!_panelContainer) return;
  _panelContainer.innerHTML = "";

  const wrapper = document.createElement("div");
  wrapper.className = "file-browser-panel";

  /* ── Header: collapsible search row (shown when _searchVisible is true) ── */
  const header = document.createElement("div");
  header.className = "file-browser-header" + (_searchVisible ? " has-search" : "");

  /* Search input row */
  const searchRow = document.createElement("div");
  searchRow.className = "file-browser-search-row" + (_searchVisible ? "" : " hidden");

  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "file-browser-search";
  searchInput.placeholder = "Search files…";
  searchInput.value = _searchQuery;
  searchInput.setAttribute("aria-label", "Filter files");

  const pinSearch = document.createElement("button");
  pinSearch.type = "button";
  pinSearch.className = "file-browser-search-save";
  pinSearch.title = "Pin this search";
  pinSearch.innerHTML = ICON_PIN;
  pinSearch.hidden = !searchInput.value.trim();
  const bookmarkSearch = document.createElement("button");
  bookmarkSearch.type = "button";
  bookmarkSearch.className = "file-browser-search-save";
  bookmarkSearch.title = "Bookmark this search";
  bookmarkSearch.innerHTML = wrapSvg(ICON_STAR, 16);
  bookmarkSearch.hidden = !searchInput.value.trim();
  const showSearchSaves = (): void => {
    const hasQuery = searchInput.value.trim().length > 0;
    pinSearch.hidden = !hasQuery;
    bookmarkSearch.hidden = !hasQuery;
  };
  pinSearch.addEventListener("click", () => {
    const vaultId = (window as any).__MARKABLE_VAULT_MANAGER__?.getActiveVault?.()?.id as string | undefined;
    if (!vaultId || !searchInput.value.trim()) return;
    _pinItems = addSearchPlace(_pinItems, searchInput.value);
    commitPlaces(vaultId);
  });
  bookmarkSearch.addEventListener("click", () => {
    const vaultId = (window as any).__MARKABLE_VAULT_MANAGER__?.getActiveVault?.()?.id as string | undefined;
    if (!vaultId || !searchInput.value.trim()) return;
    _bookmarkItems = addSearchPlace(_bookmarkItems, searchInput.value);
    commitPlaces(vaultId);
  });

  searchInput.addEventListener("input", () => {
    showSearchSaves();
    if (_searchTimer !== null) clearTimeout(_searchTimer);
    _searchTimer = setTimeout(() => {
      _searchQuery = searchInput.value;
      _updateSearchToggleState();
      renderTreeContent(wrapper);
    }, SEARCH_DEBOUNCE_MS);
  });

  searchRow.append(searchInput, pinSearch, bookmarkSearch);
  header.appendChild(searchRow);
  wrapper.appendChild(header);
  _searchEl = searchInput;

  if (_searchVisible) setTimeout(() => searchInput.focus(), 0);

  renderTreeContent(wrapper);

  _panelContainer.appendChild(wrapper);
}

/**
 * Build and append the index-capped notice bar to the wrapper when needed.
 *
 * Extracted from renderTreeContent to keep that function ≤30 lines.
 * The notice is only rendered when VaultIndex.capped is true (EC-08).
 *
 * @param wrapper     - The panel wrapper to append the notice into.
 * @param vaultIndex  - The current vault index (used for entry counts).
 */
function buildCapNotice(wrapper: HTMLElement, vaultIndex: VaultIndex): void {
  const notice = document.createElement("div");
  notice.className = "file-browser-cap-notice";
  notice.textContent =
    `Showing ${vaultIndex.entries.length} of ${vaultIndex.totalFilesFound} notes. ` +
    `Increase the index limit in Vault Settings.`;
  wrapper.appendChild(notice);
}

/**
 * Build the file tree <ul> from displayNodes and append it to wrapper.
 *
 * Extracted from renderTreeContent to keep that function ≤30 lines.
 * Sets the module-level _treeEl reference so keyboard nav and highlight
 * update functions can find the list without re-querying the DOM.
 *
 * @param wrapper        - The panel wrapper to append the <ul> into.
 * @param displayNodes   - Pre-filtered/sorted tree nodes to render.
 * @param activeFile     - Currently open file path for active highlighting.
 * @param vaultId        - The active vault's ID for listener context.
 * @param folderViewSet  - Set of directory paths that contain _folder.md
 *                         (FR-06). Defaults to empty set when not provided
 *                         (safe for callers that pre-date this parameter).
 */
function buildTreeUl(
  wrapper: HTMLElement,
  displayNodes: TreeNode[],
  activeFile: string | null,
  vaultId: string,
  folderViewSet: Set<string> = new Set(),
): void {
  const card = document.createElement("div");
  card.className = "file-tree-card";

  const ul = document.createElement("ul");
  ul.className = "file-tree";
  ul.setAttribute("role", "tree");
  _treeEl = ul;

  const nodeEls: HTMLElement[] = [];
  renderNodes(displayNodes, activeFile, nodeEls);
  for (const el of nodeEls) {
    ul.appendChild(el);
    // Skip listener wiring for the empty-hint sentinel (non-interactive row, EC-03).
    if (el.classList.contains("smart-folder-empty-hint")) continue;
    // Determine whether this directory node has _folder.md (FR-07, step_02).
    const path = el.getAttribute("data-path") ?? "";
    const hasFolderView =
      el.getAttribute("data-type") === "directory" &&
      folderViewSet.has(path);
    // FR-07: apply CSS class to directories with _folder.md for styling & DOM queries.
    if (hasFolderView) {
      el.classList.add("tree-node-has-folder-view");
      const badge = document.createElement("span");
      badge.className = "tree-node-fv-badge";
      badge.setAttribute("aria-hidden", "true");
      badge.innerHTML = wrapSvg(ICON_VISIBILITY, 16);
      badge.title = "Open dashboard";
      badge.addEventListener("click", (e: MouseEvent) => {
        e.stopPropagation();
        // Folder badge → open the folder view (same as clicking the row).
        // Per the May 2026 migration, this opens _folder.md as a normal tab
        // and pops the CodeBlock modal on its first codefence.
        (window as any).__MARKABLE_OPEN_FOLDER_VIEW_TAB__?.(path);
      });
      el.appendChild(badge);
    }
    // Style _folder.md file entries to visually match their parent folder-view directory.
    if (path.endsWith("/_folder.md") || path.endsWith("\\_folder.md")) {
      el.classList.add("tree-node-is-folder-md");
    }
    // Style view-*.md file entries (view definition files with view-* layout).
    const basename = path.split("/").pop() ?? path.split("\\").pop() ?? "";
    const isNamedViewFile =
      el.getAttribute("data-type") === "file" &&
      (
        (basename.startsWith("view-") && basename.endsWith(".md")) ||
        basename === "_folder.md"
      );
    if (basename.startsWith("view-") && basename.endsWith(".md")) {
      el.classList.add("tree-node-is-view-md");
    }
    const trailing = document.createElement("span");
    trailing.className = "tree-node-trailing";
    if (_bookmarkPaths.has(path)) {
      trailing.appendChild(buildStatusMark(ICON_STAR, "Remove bookmark", () => unbookmarkPath(path, vaultId)));
    }
    if (_pinnedPaths.has(path)) {
      trailing.appendChild(buildStatusMark(ICON_PIN, "Unpin", () => unpinPath(path, vaultId)));
    }
    if (el.getAttribute("data-type") === "file") {
      trailing.appendChild(buildRowAddButton(path, vaultId));
    }
    if (isNamedViewFile) {
      // Visibility eye on `_folder.md` (and the legacy view-*.md naming).
      // Click → open the folder view, same flow as the folder's own badge.
      const viewBadge = document.createElement("span");
      viewBadge.className = "tree-node-fv-badge";
      viewBadge.setAttribute("aria-hidden", "true");
      viewBadge.innerHTML = wrapSvg(ICON_VISIBILITY, 16);
      viewBadge.title = "Open dashboard";
      viewBadge.addEventListener("click", (e: MouseEvent) => {
        e.stopPropagation();
        const sep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
        const parentDir = sep > 0 ? path.slice(0, sep) : "";
        if (parentDir) {
          (window as any).__MARKABLE_OPEN_FOLDER_VIEW_TAB__?.(parentDir, path);
        }
      });
      trailing.appendChild(viewBadge);
    }
    if (trailing.childElementCount > 0) el.appendChild(trailing);
    attachNodeListeners(el, vaultId, hasFolderView);
  }

  card.appendChild(ul);
  card.appendChild(buildAddRow(vaultId));

  card.addEventListener("contextmenu", (e: MouseEvent) => {
    if ((e.target as Element).closest(".tree-node")) return;
    e.preventDefault();
    const vaultManager = (window as any).__MARKABLE_VAULT_MANAGER__;
    const rootPath: string = vaultManager?.getActiveVault?.()?.rootPaths?.[0] ?? "";
    const container = _panelContainer;
    if (!rootPath || !container) return;
    showContextMenu([
      { label: "New File", handler: () => showInlineCreateInput(rootPath, container, vaultId) },
      { label: "New Folder", handler: () => showInlineFolderCreateInput(rootPath, container, vaultId) },
    ], e.clientX, e.clientY);
  });

  if (vaultId) {
    const bookmarks = buildPlaceSection(placeSectionOpts(
      "Bookmarks",
      _bookmarkItems,
      _bookmarksCollapsed,
      activeFile,
      vaultId,
      "bookmarks",
      wrapSvg(ICON_STAR, 16),
      "Remove bookmark",
    ));
    if (bookmarks) wrapper.appendChild(bookmarks);
    const pins = buildPlaceSection(placeSectionOpts(
      "Pinned",
      _pinItems,
      _pinsCollapsed,
      activeFile,
      vaultId,
      "pins",
      wrapSvg(ICON_PIN, 16),
      "Unpin",
    ));
    if (pins) wrapper.appendChild(pins);
  }
  wrapper.appendChild(card);
}

/**
 * Build the "+ Add…" row appended at the bottom of the file-tree card.
 *
 * Clicking shows a context menu with New File / New Folder / New Vault.
 *
 * @param vaultId - Active vault ID used for inline-create context.
 */
function buildAddRow(vaultId: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "file-browser-add-row";
  row.setAttribute("role", "button");
  row.setAttribute("aria-label", "Add…");
  row.innerHTML = `<svg width="12" height="12" viewBox="0 0 12 12" fill="none" xmlns="http://www.w3.org/2000/svg"><line x1="6" y1="1" x2="6" y2="11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><line x1="1" y1="6" x2="11" y2="6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg><span>Add…</span>`;

  row.addEventListener("click", (e) => {
    const vaultManager = (window as any).__MARKABLE_VAULT_MANAGER__;
    const activeVault = vaultManager?.getActiveVault?.();
    const rootPath: string = activeVault?.rootPaths?.[0] ?? "";
    const container = _panelContainer;

    showContextMenu(
      [
        {
          label: "New File",
          handler: () => {
            if (!container || !rootPath) return;
            showInlineCreateInput(rootPath, container, vaultId);
          },
        },
        {
          label: "New Folder",
          handler: () => {
            if (!container || !rootPath) return;
            showInlineFolderCreateInput(rootPath, container, vaultId);
          },
        },
        // FR-22: "New Smart Folder" entry point from the Add row's menu.
        {
          label: "New Smart Folder",
          handler: () => {
            openFilterEditor({ mode: "create", anchorPath: rootPath });
          },
        },
        { separator: true, label: "", handler: null },
        {
          label: "New Vault…",
          /* step_01: open create form directly, bypassing the vault list */
          handler: () => openNewVaultModal(),
        },
      ],
      e.clientX,
      e.clientY,
    );
  });

  return row;
}

/**
 * Render (or re-render) only the tree content area inside the panel wrapper.
 *
 * Called by renderPanel (initial) and by the search debounce handler
 * (filter updates). Does NOT touch the header/search input.
 *
 * Length justification: this function is the central dispatch point for all
 * tree content rendering states (no-vault, loading, no-files, capped, search,
 * and the normal tree path). Each branch delegates to a dedicated helper
 * (buildCapNotice, buildTreeUl, renderEmptyState, renderLoadingState), but the
 * branching logic itself cannot be split further without threading the vault and
 * index values through multiple call sites — which would obscure the intent
 * rather than clarify it. All extracted helpers are ≤30 lines (Step 02a review
 * accepted this as Low-priority because the helper extractions were already
 * maximally applied).
 *
 * @param wrapper - The .file-browser-panel div to update.
 */
function renderTreeContent(wrapper: HTMLElement): void {
  /* Remove any existing tree card / empty-state / loading / cap-notice content */
  wrapper
    .querySelectorAll(".file-tree-card, .file-browser-empty, .file-browser-loading")
    .forEach((el) => el.remove());
  wrapper.querySelector(".file-browser-cap-notice")?.remove();
  wrapper.querySelectorAll(".file-tree-pinned-section").forEach((el) => el.remove());

  const vaultManager = (window as any).__MARKABLE_VAULT_MANAGER__;
  const activeVault: VaultEntry | null = vaultManager?.getActiveVault?.() ?? null;
  const allVaults: VaultEntry[] = vaultManager?.getAllVaults?.() ?? [];

  if (!activeVault) {
    if (allVaults.length === 0) {
      renderEmptyState(wrapper, "no-vault");
      return;
    }
    const nodes = unmountedVaultNodes(allVaults, null);
    sortNodes(nodes);
    _currentTree = nodes;
    buildTreeUl(wrapper, nodes, null, "", new Set());
    return;
  }
  if (_isLoading)   { renderLoadingState(wrapper); return; }

  const vaultIndex = vaultManager?.getVaultIndex?.() as VaultIndex | null;

  const hasContent =
    vaultIndex &&
    (vaultIndex.entries.length > 0 ||
      (vaultIndex.nonMdFiles?.length ?? 0) > 0 ||
      (vaultIndex.directories?.length ?? 0) > 0);
  if (!hasContent) {
    const tree = [
      ...buildTreeFromIndex(
        [],
        activeVault.rootPaths,
        _expandedPaths,
        activeVault,
        [],
        [],
        _folderIconMap,
      ),
      ...unmountedVaultNodes(allVaults, activeVault.id),
    ];
    sortNodes(tree);
    _currentTree = tree;
    const activeFile = (window as any).__MARKABLE_CURRENT_FILE__ as string | null;
    buildTreeUl(wrapper, tree, activeFile, activeVault.id, new Set());
    renderEmptyState(wrapper, "no-files");
    return;
  }

  if (vaultIndex.capped) buildCapNotice(wrapper, vaultIndex);

  /* Merge .md entries with non-Markdown files (images, PDFs, etc.) so the
     tree reflects the vault's full contents, not just notes. */
  const allEntries = [
    ...vaultIndex.entries,
    ...(vaultIndex.nonMdFiles ?? []).map((f) => ({
      path: f.path,
      name: f.name,
      title: f.name,
      outboundLinks: [] as string[],
      tags: [] as string[],
      modified: 0,
      size: 0,
    })),
  ];

  /* Build smart-folder virtual nodes to inject into the tree (step_03).
     Each SmartFolderDef is mapped to a pre-built TreeNode whose children
     are already sorted by modified desc from the evaluator. */
  const entriesByPath = new Map(vaultIndex.entries.map((e) => [e.path, e]));
  const evalResults   = getAllEvaluationResults();
  const sfNodes: TreeNode[] = _smartFolders
    .map((def) => {
      const r = evalResults.get(def.id);
      if (!r) return null;
      // rootDepth=1: smart folder nodes sit at the same level as real subdirs
      return buildSmartFolderNode(def, r, entriesByPath, _expandedPaths, 1);
    })
    .filter((n): n is TreeNode => n !== null);

  // FR-05/FR-06: compute the folder-view set once per render pass.
  // Store in module-level _lastFolderViewSet so context menu handlers can
  // read it without re-scanning the index (step_06).
  // Computed BEFORE buildTreeFromIndex so we can derive the _folder.md paths
  // we need to scan for icon assignments (step_05).
  const folderViewSet = buildFolderViewSet(vaultIndex);
  _lastFolderViewSet = folderViewSet;

  // Step 05 (folder-icon-assignment): kick off the asynchronous icon-map
  // refresh. The current `_folderIconMap` (populated by the previous render's
  // refresh, or empty on first paint) is what this synchronous render uses.
  // When the refresh resolves with a different map, it triggers a re-render
  // via the existing renderPanel pathway. Render hot path stays pure-data
  // (NFR-2).
  void refreshFolderIconMap(folderViewSet, wrapper);

  /* Build, sort, and cache the tree. Smart folder injections are prepended
     inside buildTreeFromIndex; sortNodes then keeps them at the top (AD-6). */
  const tree = [
    ...buildTreeFromIndex(
      allEntries,
      activeVault.rootPaths,
      _expandedPaths,
      activeVault,
      vaultIndex.directories,
      sfNodes,
      _folderIconMap,
    ),
    ...unmountedVaultNodes(allVaults, activeVault.id),
  ];
  sortNodes(tree);
  _currentTree = tree;

  /* Apply search filter (returns original tree reference when query is empty) */
  const displayNodes = _searchQuery.trim() ? filterTree(tree, _searchQuery) : tree;

  if (_searchQuery.trim() && displayNodes.length === 0) {
    renderEmptyState(wrapper, "no-search-results");
    return;
  }

  const activeFile = (window as any).__MARKABLE_CURRENT_FILE__ as string | null;
  buildTreeUl(wrapper, displayNodes, activeFile, activeVault.id, folderViewSet);

  // Step 05 (folder-icon-assignment): inject sanitised custom-SVG bodies into
  // any `.folder-icon-custom[data-icon-path]` slots that the tree just
  // rendered. Fire-and-forget — file reads happen between paint frames so the
  // render hot path is unblocked (NFR-2).
  void injectCustomFolderIcons(wrapper);
}

// ── Folder-icon-assignment helpers (step_05) ──────────────────────────────────

/**
 * Asynchronously refresh `_folderIconMap` from the current folder-view set.
 *
 * Strategy: enumerate every directory that contains a `_folder.md` (the
 * folder-view set is the exact set we need — both the folder-view feature and
 * folder-icon-assignment key off the same sidecar file), batch-read all icon
 * values via the Rust command, and apply the new map to module state. When
 * the map differs from the previous value, trigger a re-render so the UI
 * reflects new assignments (NFR-3 preserves expansion state via the existing
 * pipeline).
 *
 * Concurrency: each call increments `_folderIconMapToken`; a stale response
 * whose token has been superseded is silently discarded. This protects
 * against double-applies when the user switches vaults rapidly.
 *
 * @param folderViewSet - Set of directory paths that contain `_folder.md`.
 * @param wrapper       - Panel wrapper to re-render against if the map changes.
 */
async function refreshFolderIconMap(
  folderViewSet: Set<string>,
  wrapper: HTMLElement,
): Promise<void> {
  const token = ++_folderIconMapToken;
  const paths: string[] = [];
  for (const dir of folderViewSet) paths.push(dir + "/_folder.md");
  const next = await buildFolderIconMap(paths);

  // Discard stale responses (a newer refresh has been issued since).
  if (token !== _folderIconMapToken) return;

  if (mapsEqual(_folderIconMap, next)) return;

  _folderIconMap = next;
  // Re-render to apply the freshly resolved iconClasses. The render path
  // reads the same `_folderIconMap` on the next pass; expansion state /
  // scroll position are preserved by the existing render pipeline (NFR-3).
  renderTreeContent(wrapper);
}

/**
 * Compare two icon maps by entry. Returns true when both have the same keys
 * and the same value for each key. Used to skip pointless re-renders when
 * the bridge resolves with the same data we already have.
 */
function mapsEqual(
  a: Map<string, string>,
  b: Map<string, string>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

/**
 * Walk the rendered tree DOM and inject sanitised inline SVG into every
 * `.folder-icon-custom[data-icon-path]` slot. Runs after `buildTreeUl` so
 * the DOM is mounted; file reads (off the render hot path) populate the
 * `folder-icon-custom-cache` and the cached result is dropped into the slot
 * via `innerHTML`. All reads run concurrently for a fast first paint.
 *
 * EC-16: when the path cannot be resolved (missing on disk or unreadable),
 * remove the `folder-icon-custom` class, restore the generic `folder-icon`,
 * and surface a one-time `console.warn` per missing path per session. We do
 * NOT auto-edit `_folder.md` — the user reassigns manually.
 *
 * @param wrapper - The `.file-browser-panel` element containing the tree.
 */
async function injectCustomFolderIcons(wrapper: HTMLElement): Promise<void> {
  const slots = Array.from(
    wrapper.querySelectorAll<HTMLElement>(".folder-icon-custom"),
  );
  if (slots.length === 0) return;

  await Promise.all(
    slots.map(async (el) => {
      const path = el.dataset.iconPath;
      if (!path) return;
      const sanitised = await getCustomSvg(path);
      if (sanitised) {
        el.innerHTML = sanitised;
        return;
      }
      // EC-16: missing or invalid. Fall back to the default folder glyph and
      // surface a one-time warning (the picker is the primary error surface
      // in step_06; this is a soft signal for the tree).
      el.classList.remove("folder-icon-custom");
      el.classList.add("folder-icon");
      el.innerHTML = _iconSet.folder("", false);
      if (!hasReportedMissingPath(path)) {
        markPathReported(path);
        console.warn(
          `[folder-icon-assignment] custom icon not found: ${path}. Reverting to default.`,
        );
      }
    }),
  );
}

/**
 * Render an empty-state message into the panel wrapper.
 *
 * Three variants:
 *   "no-vault"         — no active vault configured yet.
 *   "no-files"         — vault configured but has no indexed files.
 *   "no-search-results" — search produced no matches.
 *
 * @param wrapper  - The .file-browser-panel div to append the empty state into.
 * @param variant  - Which empty state message to display.
 */
function renderEmptyState(
  wrapper: HTMLElement,
  variant: "no-vault" | "no-files" | "no-search-results",
): void {
  const div = document.createElement("div");
  div.className = "file-browser-empty";

  if (variant === "no-vault") {
    const p = document.createElement("p");
    p.textContent = "Create your first vault to get started.";
    div.appendChild(p);

    const btn = document.createElement("button");
    btn.textContent = "New Vault";
    /* step_01: open create form directly (EC-VUX-07) */
    btn.addEventListener("click", () => openNewVaultModal());
    div.appendChild(btn);
  } else if (variant === "no-files") {
    const p = document.createElement("p");
    p.textContent = "No notes yet. Click the + button to create your first note.";
    div.appendChild(p);
  } else {
    /* no-search-results */
    const p = document.createElement("p");
    const em = document.createElement("em");
    em.textContent = _searchQuery;
    p.appendChild(document.createTextNode("No notes match '"));
    p.appendChild(em);
    p.appendChild(document.createTextNode("'."));
    div.appendChild(p);
  }

  wrapper.appendChild(div);
}

/**
 * Render a "Loading…" placeholder while the vault index is being built.
 *
 * @param wrapper - The .file-browser-panel div to append the loading state into.
 */
function renderLoadingState(wrapper: HTMLElement): void {
  const div = document.createElement("div");
  div.className = "file-browser-empty file-browser-loading";
  const p = document.createElement("p");
  p.textContent = "Loading…";
  div.appendChild(p);
  wrapper.appendChild(div);
}

// ── Node event listeners ──────────────────────────────────────────────────────

/**
 * Build the click activation handler for a tree node.
 *
 * Handles three node types:
 *   file      → open in tab manager.
 *              Special case (FR-05): if path ends with /_folder.md, open in
 *              code view (openFileInTab + exitLayoutView) instead of the
 *              normal file-open path.
 *   vault     → switch vault (no-op when already active)
 *   directory → FR-02: if hasFolderView=true, call
 *              __MARKABLE_OPEN_FOLDER_VIEW_TAB__ to open the layout view tab.
 *              Otherwise (FR-01/hasFolderView=false): toggle expand/collapse.
 *
 * The `hasFolderView` param (previously underscore-prefixed as unused) is now
 * an active branch condition.
 *
 * @param el           - The <li> element being activated.
 * @param vaultId      - Active vault ID for directory toggle persistence.
 * @param hasFolderView - Whether this directory node has _folder.md (FR-02).
 * @returns The event handler function.
 *
 * Length justification: three mutually exclusive node-type branches (file /
 *   vault / directory) each require internal guards and side-effects that
 *   cannot be shared — extracting per-type helpers would not reduce overall
 *   line count and would obscure the single decision point.
 */
function buildActivateHandler(el: HTMLElement, vaultId: string, hasFolderView = false): (e: Event) => void {
  return (e: Event): void => {
    e.stopPropagation();
    const type = el.getAttribute("data-type") as "vault" | "directory" | "file" | null;
    const path = el.getAttribute("data-path") ?? "";

    if (type === "file") {
      // FR-05: _folder.md clicked directly → open in code view.
      // exitLayoutView is called synchronously (not in .then()) to force code
      // view immediately, regardless of whether the tab was previously in layout view.
      if (path.endsWith("/_folder.md") || path.endsWith("\\_folder.md")) {
        void (window as any).__MARKABLE_TAB_MANAGER__?.openFileInTab?.(path);
        (window as any).__MARKABLE_TAB_MANAGER__?.exitLayoutView?.();
        // Ensure code view: _folder.md has no Typora preview state.
        (window as any).__MARKABLE_ENSURE_CODE_VIEW__?.();
        _selectedFolderPath = null;
        window.dispatchEvent(
          new CustomEvent("markable-folder-selected", { detail: { path: null } })
        );
        return;
      }
      // view-*.md files: open directly in view mode (fast path — no frontmatter read needed).
      const fileBasename = path.split("/").pop() ?? path.split("\\").pop() ?? "";
      if (fileBasename.startsWith("view-") && fileBasename.endsWith(".md")) {
        const lastSep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
        const parentDir = lastSep > 0 ? path.slice(0, lastSep) : "";
        if (parentDir) {
          (window as any).__MARKABLE_OPEN_FOLDER_VIEW_TAB__?.(parentDir, path);
        }
        _selectedFolderPath = null;
        window.dispatchEvent(
          new CustomEvent("markable-folder-selected", { detail: { path: null } })
        );
        return;
      }
      // Normal file open path. Use __MARKABLE_OPEN_FILE_IN_TAB__ so that files
      // with a `layout:` YAML field auto-apply their layout on open.
      const lpath = path.toLowerCase();
      if (lpath.endsWith(".md") || lpath.endsWith(".txt")) {
        const openFn = (window as any).__MARKABLE_OPEN_FILE_IN_TAB__;
        if (typeof openFn === "function") openFn(path);
        else void (window as any).__MARKABLE_TAB_MANAGER__?.openFileInTab?.(path);
      } else {
        void (window as any).__MARKABLE_TAB_MANAGER__?.openMediaInTab?.(path);
      }
      _selectedFolderPath = null;
      window.dispatchEvent(
        new CustomEvent("markable-folder-selected", { detail: { path: null } })
      );
    } else if (type === "vault") {
      const nodeVaultId = el.getAttribute("data-vault-id") ?? "";
      const vm = (window as any).__MARKABLE_VAULT_MANAGER__;
      const active: VaultEntry | null = vm?.getActiveVault?.() ?? null;
      if (active?.id === nodeVaultId) {
        toggleDirectoryNode(el, path, vaultId);
      } else {
        void vm?.switchVault?.(nodeVaultId);
      }
      _selectedFolderPath = path;
      window.dispatchEvent(
        new CustomEvent("markable-folder-selected", { detail: { path } })
      );
    } else if (type === "directory") {
      // Row click toggles expand/collapse AND — when the folder has a
      // `_folder.md` — opens that file as a tab so the inline codefence
      // widget renders the layout. We deliberately open _folder.md
      // directly via the tab manager rather than via openFolderViewTab,
      // because the latter ALSO fires __MARKABLE_EDIT_FIRST_CODEBLOCK__
      // which pops the CodeBlock modal — that's the icon-click flow, not
      // the row-click flow. The visibility-eye badge keeps using
      // openFolderViewTab so the icon still opens the modal as expected.
      // The chevron click handler calls stopPropagation, so users who
      // want to expand without opening the view can click the chevron.
      toggleDirectoryNode(el, path, vaultId);
      if (hasFolderView) {
        const folderMdPath = path + "/_folder.md";
        const tabMgr = (window as unknown as {
          __MARKABLE_TAB_MANAGER__?: { openFileInTab?: (p: string) => unknown };
        }).__MARKABLE_TAB_MANAGER__;
        void tabMgr?.openFileInTab?.(folderMdPath);
      }
      _selectedFolderPath = path;
      window.dispatchEvent(
        new CustomEvent("markable-folder-selected", { detail: { path } })
      );
    }
  };
}

/**
 * Attach keyboard arrow-key and Enter handlers to a tree node <li>.
 *
 * Extracted from attachNodeListeners to keep each function ≤30 lines.
 * ArrowRight/Left expand and collapse directory nodes.
 * ArrowDown/Up move focus along the visible node list.
 *
 * @param el           - The <li> element to wire up.
 * @param vaultId      - Active vault ID for directory toggle persistence.
 * @param onActivate   - The activate handler (Enter delegates to this).
 */
function attachKeyboardHandler(
  el: HTMLElement,
  vaultId: string,
  onActivate: (e: Event) => void,
): void {
  el.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") { onActivate(e); return; }
    const type = el.getAttribute("data-type");
    const path = el.getAttribute("data-path") ?? "";
    if (e.key === "ArrowRight" && (type === "directory" || type === "vault") && el.getAttribute("aria-expanded") === "false") {
      toggleDirectoryNode(el, path, vaultId);
    }
    if (e.key === "ArrowLeft" && (type === "directory" || type === "vault") && el.getAttribute("aria-expanded") === "true") {
      toggleDirectoryNode(el, path, vaultId);
    }
    if (e.key === "ArrowDown") { e.preventDefault(); focusAdjacentNode(el, "next"); }
    if (e.key === "ArrowUp")   { e.preventDefault(); focusAdjacentNode(el, "prev"); }
  });
}

/**
 * Wire the unmount button click handler for a vault row.
 *
 * Extracted from attachNodeListeners so all vault-specific event wiring lives
 * in a single helper (≤30 lines rule).
 *
 * Behaviour:
 *   - Mounted vault: Unmount clears the active vault and keeps the saved row.
 *   - Other saved vaults: Mount calls switchVault. One vault is mounted at a time.
 *   - stopPropagation() keeps the button from also firing the row click.
 *
 * @param el - The vault <li> element that contains the unmount button.
 */
/**
 * Open the vault-name menu: other remembered vaults, plus Remove from list.
 *
 * Choosing another vault mounts it. Remove from list drops this vault from
 * the file browser and leaves its folder on disk.
 */
function openVaultNameMenu(anchor: HTMLElement, vaultId: string): void {
  const vm = (window as any).__MARKABLE_VAULT_MANAGER__;
  const all = (vm?.getAllVaults?.() ?? []) as VaultEntry[];
  const items: Array<{ label: string; handler: (() => void) | null; disabled?: boolean; separator?: boolean }> = [];
  for (const vault of all) {
    if (vault.id === vaultId) continue;
    items.push({
      label: vault.name,
      handler: () => { void vm?.switchVault?.(vault.id); },
    });
  }
  if (items.length === 0) {
    items.push({ label: "No other vaults", handler: null, disabled: true });
  }
  items.push({ separator: true, label: "", handler: null });
  items.push({
    label: "Remove from list",
    handler: () => { void vm?.deleteVault?.(vaultId); },
  });
  const rect = anchor.getBoundingClientRect();
  showContextMenu(items, rect.left, rect.bottom + 2);
}

function attachVaultUnmountListener(el: HTMLElement): void {
  const btn = el.querySelector<HTMLButtonElement>(".vault-row-unmount-btn");
  if (!btn) return;

  btn.addEventListener("click", (e: MouseEvent) => {
    /* Prevent vault-switch (or expand/collapse) from firing on the row */
    e.stopPropagation();
    e.preventDefault();
    /*
     * EC-VUX-06: If a context menu is open when the unmount button is clicked,
     * stopPropagation() above prevents the mousedown dismiss listener from
     * reaching the document. Close the menu explicitly here so the two
     * affordances (context menu + unmount button) never conflict.
     */
    closeContextMenu();

    const nodeVaultId = el.getAttribute("data-vault-id") ?? "";
    if (!nodeVaultId) return;

    const vm = (window as any).__MARKABLE_VAULT_MANAGER__;
    const activeVault = vm?.getActiveVault?.();

    if (activeVault?.id === nodeVaultId) {
      void vm?.unmountVault?.(nodeVaultId);
    } else {
      void vm?.switchVault?.(nodeVaultId);
    }
  });
}

/**
 * Wire the double-click inline-rename handler for a vault row (step_03).
 *
 * The dblclick fires after two clicks. The activate handler (single click) may
 * have already run, which is acceptable: if the vault is already active the
 * click is a harmless toggle; if not, the vault switches first, then rename
 * activates on the now-active vault.
 *
 * @param el      - The vault <li> element.
 * @param vaultId - Unused here; kept for API symmetry with other listener helpers.
 */
function attachVaultDblClickListener(el: HTMLElement, _vaultId: string): void {
  el.addEventListener("dblclick", (e: MouseEvent) => {
    e.stopPropagation();
    void startVaultInlineRename(el);
  });
}

/**
 * Activate inline rename for a vault row.
 *
 * Replaces the .tree-node-label span with a text input pre-filled with the
 * current vault name. Enter commits; Escape or blur cancels (EC-VUX-04).
 * Reuses the existing .tree-node-rename-input and .tree-node-inline-error CSS.
 *
 * The commit path calls vm.updateVault() with a partial patch {name} which is
 * sufficient because vault-manager.ts accepts Partial<Pick<VaultEntry, ...>>.
 * After a successful rename, vault-manager fires onVaultChanged → renderPanel
 * re-paints the row with the new name automatically.
 *
 * Length justification: the cancel, commit, blur, and keydown closures all
 * share the same mutable state — the input element, the errSpan, the
 * originalName string, and the labelEl reference. Splitting any of these
 * closures into separate helper functions would require passing five
 * interdependent arguments, producing more indirection than clarity. This is
 * the same irreducible-closure pattern accepted on renderTreeContent (see the
 * length justification in that function's JSDoc above).
 *
 * @param el - The vault <li> element to inline-edit.
 */
export async function startVaultInlineRename(el: HTMLElement): Promise<void> {
  const labelEl = el.querySelector<HTMLElement>(".tree-node-label");
  if (!labelEl) return;

  const nodeVaultId = el.getAttribute("data-vault-id") ?? "";
  if (!nodeVaultId) return;

  const vm = (window as any).__MARKABLE_VAULT_MANAGER__;
  const allVaults = vm?.getAllVaults?.() ?? [];
  const vaultEntry = allVaults.find((v: any) => v.id === nodeVaultId);
  if (!vaultEntry) return;

  const originalName = vaultEntry.name as string;

  const input = document.createElement("input");
  input.type = "text";
  input.className = "tree-node-rename-input";
  input.value = originalName;

  const errSpan = document.createElement("span");
  errSpan.className = "tree-node-inline-error";

  labelEl.replaceWith(input);
  input.insertAdjacentElement("afterend", errSpan);
  input.focus();
  input.select();

  const cancel = (): void => {
    if (document.contains(input)) {
      input.replaceWith(labelEl);
      errSpan.remove();
      el.tabIndex = 0;
    }
  };

  const commit = async (): Promise<void> => {
    const newName = input.value.trim();
    /* EC-VUX-03: duplicate names are allowed; EC-VUX-04: empty/unchanged cancels */
    if (!newName || newName === originalName) { cancel(); return; }
    try {
      await vm.updateVault(nodeVaultId, { name: newName });
      /* vault-manager fires onVaultChanged → renderPanel re-renders the label */
    } catch (err) {
      errSpan.textContent = String(err);
    }
  };

  input.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); void commit(); }
    if (e.key === "Escape") { cancel(); }
  });

  /* EC-VUX-04: blur cancels — defer 100ms so Enter commit runs first */
  input.addEventListener("blur", () => {
    setTimeout(() => { if (document.contains(input)) cancel(); }, 100);
  });

  /* Prevent propagation so a click inside the input does not activate the row */
  input.addEventListener("click", (e: MouseEvent) => e.stopPropagation());
}

/**
 * Attach pointer-events drag-to-reorder for Smart Folder root nodes.
 *
 * Smart folders form a contiguous block at the top of the tree. Dragging one
 * SF node above or below another reorders `_smartFolders`, persists the new
 * order, and re-renders. Regular file-move drag is intentionally NOT triggered
 * for SF nodes — their paths are synthetic and meaningless to the vault FS.
 *
 * @param el      - The SF <li> element.
 * @param vaultId - Active vault id (needed for settings save).
 */
function attachSmartFolderReorderDrag(el: HTMLElement, vaultId: string): void {
  const sfId = el.getAttribute("data-smart-folder-id");
  if (!sfId) return;

  let startX = 0;
  let startY = 0;
  let dragActive = false;
  let activePointerId = -1;
  let ghostEl: HTMLElement | null = null;
  let insertLine: HTMLElement | null = null;

  const cleanup = (): void => {
    ghostEl?.remove(); ghostEl = null;
    insertLine?.remove(); insertLine = null;
    el.classList.remove("is-sf-dragging");
    dragActive = false;
    activePointerId = -1;
    document.body.style.userSelect = "";
    (document.body.style as any).webkitUserSelect = "";
    document.body.style.cursor = "";
  };

  el.addEventListener("pointerdown", (e: PointerEvent) => {
    if (e.button !== 0) return;
    startX = e.clientX; startY = e.clientY;
    dragActive = false;
    activePointerId = e.pointerId;
    try { el.setPointerCapture(e.pointerId); } catch { /* JSDOM */ }
    document.body.style.userSelect = "none";
    (document.body.style as any).webkitUserSelect = "none";
    window.getSelection()?.removeAllRanges();
    e.stopPropagation();
  });

  el.addEventListener("pointermove", (e: PointerEvent) => {
    if (e.pointerId !== activePointerId) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    if (!dragActive) {
      if (Math.hypot(dx, dy) < 6) return;
      dragActive = true;
      el.classList.add("is-sf-dragging");
      document.body.style.cursor = "grabbing";

      ghostEl = document.createElement("div");
      ghostEl.className = "sf-drag-ghost";
      ghostEl.textContent = el.querySelector(".tree-node-label")?.textContent ?? "";
      ghostEl.style.cssText = "position:fixed;pointer-events:none;z-index:9999;opacity:.8;" +
        "background:var(--bg-secondary,#2a2a3c);border-radius:4px;padding:3px 10px;" +
        "font-size:12px;color:var(--text-primary);white-space:nowrap;";
      document.body.appendChild(ghostEl);

      insertLine = document.createElement("div");
      insertLine.className = "sf-drag-insert-line";
      document.body.appendChild(insertLine);
    }

    if (!ghostEl || !insertLine) return;
    ghostEl.style.left = `${e.clientX + 12}px`;
    ghostEl.style.top  = `${e.clientY - 10}px`;

    // Find all SF row rects (excluding self) to determine insertion point
    const sfEls = _treeEl
      ? Array.from(_treeEl.querySelectorAll<HTMLElement>(".tree-node-smart-folder"))
          .filter((n) => n !== el)
      : [];

    let bestIdx = _smartFolders.length; // default: append at end
    let lineY = -1;
    let lineX = 0;
    let lineW = 0;

    for (let i = 0; i < sfEls.length; i++) {
      const r = sfEls[i].getBoundingClientRect();
      lineX = r.left; lineW = r.width;
      if (e.clientY < r.top + r.height / 2) {
        // Insert before this element
        const targetId = sfEls[i].getAttribute("data-smart-folder-id");
        bestIdx = targetId ? _smartFolders.findIndex(d => d.id === targetId) : i;
        lineY = r.top;
        break;
      }
      // Insert after this element
      const targetId = sfEls[i].getAttribute("data-smart-folder-id");
      bestIdx = targetId ? _smartFolders.findIndex(d => d.id === targetId) + 1 : i + 1;
      lineY = r.bottom;
    }

    if (lineY < 0 && sfEls.length === 0) {
      const r = el.getBoundingClientRect();
      lineY = r.bottom; lineX = r.left; lineW = r.width;
    }
    if (lineY >= 0) {
      insertLine.style.left  = `${lineX}px`;
      insertLine.style.top   = `${lineY - 1}px`;
      insertLine.style.width = `${lineW}px`;
      insertLine.style.display = "";
      (insertLine as any)._bestIdx = bestIdx;
    }
  });

  const commit = (e: PointerEvent): void => {
    if (e.pointerId !== activePointerId) return;
    if (!dragActive) { cleanup(); return; }

    const bestIdx: number = (insertLine as any)?._bestIdx ?? _smartFolders.length;
    cleanup();

    const fromIdx = _smartFolders.findIndex(d => d.id === sfId);
    if (fromIdx < 0) return;

    // No-op if position unchanged
    const adjustedIdx = bestIdx > fromIdx ? bestIdx - 1 : bestIdx;
    if (adjustedIdx === fromIdx) return;

    const reordered = [..._smartFolders];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(adjustedIdx, 0, moved);
    _smartFolders = reordered;

    scheduleSettingsSave(vaultId);
    void renderPanel();
  };

  el.addEventListener("pointerup", commit);
  el.addEventListener("pointercancel", cleanup);
}

/**
 * Attach click, keyboard, context menu, and drag-and-drop event listeners to a
 * rendered tree node <li>.
 *
 * Delegates to buildActivateHandler (click logic), attachKeyboardHandler
 * (arrow key / Enter logic), handleContextMenu (right-click), and
 * attachDragDropListeners (drag-and-drop), so each responsibility lives in a
 * helper ≤30 lines.
 *
 * @param el           - The <li> element to wire up.
 * @param vaultId      - The active vault's ID (used for settings persistence on expand/collapse).
 * @param hasFolderView - Whether this directory node has _folder.md (FR-02/FR-03).
 *                        Defaults to false to remain backward-compatible with callers
 *                        that pre-date the folder-view feature (e.g. pinned section).
 */
function attachNodeListeners(el: HTMLElement, vaultId: string, hasFolderView = false): void {
  const handleActivate = buildActivateHandler(el, vaultId, hasFolderView);

  el.addEventListener("click", handleActivate);
  attachKeyboardHandler(el, vaultId, handleActivate);

  // FR-03: for nodes with _folder.md, add a dedicated chevron listener that
  // ONLY toggles expand/collapse and stops propagation so the click never
  // reaches the row activate handler (which would open the folder view tab).
  // This listener is added only when hasFolderView=true (EC-17).
  if (hasFolderView) {
    const chevron = el.querySelector<HTMLElement>(".tree-node-chevron");
    if (chevron) {
      chevron.addEventListener("click", (e: MouseEvent) => {
        // Stop the event here so the row's activate handler is not reached.
        e.stopPropagation();
        const path = el.getAttribute("data-path") ?? "";
        toggleDirectoryNode(el, path, vaultId);
      });
    }
  }

  /* Right-click context menu (Step 02b) */
  el.addEventListener("contextmenu", (e: MouseEvent) => {
    handleContextMenu(e, el, vaultId);
  });

  /* F2 / Delete keyboard handlers for file and directory nodes (FR-3, FR-8, EC-16) */
  el.addEventListener("keydown", (e: KeyboardEvent) => {
    const type = el.getAttribute("data-type");
    const path = el.getAttribute("data-path") ?? "";

    /* F2: inline rename for file and directory nodes (FR-3).
     * Smart folder nodes are excluded — they use context-menu Rename instead. */
    const isSf = !!el.getAttribute("data-smart-folder-id");
    if (!isSf && e.key === "F2" && (type === "file" || type === "directory")) {
      e.preventDefault();
      startInlineRename(el, path, vaultId);
      return; // Explicit return prevents fall-through into Delete handling.
    }

    /* Delete key: delete file or directory (FR-8, EC-16).
     * reloadAndRender is intentionally absent here — deleteFile and deleteDirectory
     * both call reloadVaultIndex internally, which triggers renderPanel via the
     * vault-changed event. A chained reloadAndRender would cause a second redundant
     * reload (NFR Finding 9 / FR-15). */
    if (e.key === "Delete" && !isSf) {
      if (type === "file") {
        e.preventDefault();
        void deleteFile(path, _panelContainer ?? document.createElement("div"));
      } else if (type === "directory") {
        e.preventDefault();
        void deleteDirectory(path, _panelContainer ?? document.createElement("div"));
      }
    }
  });

  /* FR-1: Double-click triggers inline rename for file and directory nodes.
   * Single-click opens the file (handled by buildActivateHandler via click).
   * dblclick fires as a separate browser event — no timer or click-count guard needed.
   * EC-15: the guard excludes vault nodes.
   * Smart folder nodes open the filter editor in edit mode on dblclick. */
  const isSfNode = !!el.getAttribute("data-smart-folder-id");
  if (isSfNode) {
    const openSfEditor = (e: Event): void => {
      e.preventDefault();
      e.stopPropagation();
      const sfId = el.getAttribute("data-smart-folder-id")!;
      const def = _smartFolders.find(d => d.id === sfId);
      if (!def) return;
      openFilterEditor({ mode: "edit", anchorPath: el.getAttribute("data-path") ?? "", def });
    };
    el.addEventListener("dblclick", openSfEditor);
    // Gear button click — prevent it from also triggering expand/collapse on the row.
    const gearBtn = el.querySelector<HTMLElement>("[data-sf-gear]");
    if (gearBtn) {
      gearBtn.addEventListener("click", (e: MouseEvent) => {
        e.stopPropagation();
        openSfEditor(e);
      });
      // Prevent drag starting from the gear button.
      gearBtn.addEventListener("pointerdown", (e: PointerEvent) => e.stopPropagation());
    }
  } else if (el.getAttribute("data-type") === "file" || el.getAttribute("data-type") === "directory") {
    el.addEventListener("dblclick", (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const path = el.getAttribute("data-path") ?? "";
      startInlineRename(el, path, vaultId);
    });
  }

  /* Vault-specific interactions: unmount button (step_02) + dblclick rename (step_03) */
  if (el.getAttribute("data-type") === "vault") {
    attachVaultUnmountListener(el);
    attachVaultDblClickListener(el, vaultId);
  }

  /* Smart folder reorder drag; regular file drag skipped for SF nodes. */
  if (isSfNode) {
    attachSmartFolderReorderDrag(el, vaultId);
  } else {
    attachDragDropListeners(el, vaultId);
  }
}

/**
 * Show or hide the descendant <li> elements of a directory node after toggle.
 *
 * Extracted from toggleDirectoryNode to keep each function ≤30 lines.
 *
 * When expanding (newExpanded = true), shows every descendant whose parent
 * directory is also expanded. When collapsing (newExpanded = false), hides
 * every descendant without checking sub-directory state — a later expand
 * of the parent will re-apply this function and correctly honour inner state.
 *
 * @param allNodes    - Flat ordered list of all .tree-node elements in the tree.
 * @param elIndex     - Index of the toggled directory in allNodes.
 * @param path        - Absolute path of the toggled directory (for child matching).
 * @param newExpanded - Whether the directory is now expanded or collapsed.
 */
function applyDescendantVisibility(
  allNodes: HTMLElement[],
  elIndex: number,
  path: string,
  newExpanded: boolean,
): void {
  // Smart folder nodes use depth-based child detection: their children have
  // real absolute paths that don't share the synthetic "__smart__/<id>/" prefix.
  if (isSmartFolderPath(path)) {
    const parentDepth = parseInt(allNodes[elIndex].getAttribute("data-depth") ?? "0", 10);
    let i = elIndex + 1;
    while (i < allNodes.length) {
      const sibling = allNodes[i];
      const sibDepth = parseInt(sibling.getAttribute("data-depth") ?? "0", 10);
      if (sibDepth <= parentDepth) break;
      sibling.style.display = newExpanded ? "" : "none";
      i++;
    }
    return;
  }

  let i = elIndex + 1;
  while (i < allNodes.length) {
    const sibling = allNodes[i];
    const sibPath = sibling.getAttribute("data-path") ?? "";
    if (!sibPath.startsWith(path + "/")) break;

    sibling.style.display = newExpanded ? "" : "none";

    if (!newExpanded) { i++; continue; }

    /* Expanding: skip over children of collapsed sub-directories */
    const isCollapsedDir =
      sibling.getAttribute("data-type") === "directory" &&
      sibling.getAttribute("aria-expanded") === "false";

    if (isCollapsedDir) {
      i++;
      while (i < allNodes.length) {
        const gcPath = allNodes[i].getAttribute("data-path") ?? "";
        if (!gcPath.startsWith(sibPath + "/")) break;
        i++;
      }
      continue;
    }

    i++;
  }
}

/**
 * Toggle the expanded/collapsed state of a directory node in the live tree.
 *
 * Updates the in-memory expanded-paths set, flips the aria-expanded attribute
 * (CSS drives the chevron rotation), then calls applyDescendantVisibility to
 * show or hide the affected subtree. A full re-render is avoided — only the
 * affected nodes are touched for performance.
 *
 * @param el      - The directory <li> element whose state is being toggled.
 * @param path    - The absolute path of the directory node.
 * @param vaultId - The active vault's ID (for settings persistence).
 */
function toggleDirectoryNode(el: HTMLElement, path: string, vaultId: string): void {
  const newExpanded = el.getAttribute("aria-expanded") !== "true";

  if (newExpanded) {
    _expandedPaths.add(path);
  } else {
    _expandedPaths.delete(path);
  }

  el.setAttribute("aria-expanded", newExpanded ? "true" : "false");

  if (_treeEl) {
    const allNodes = Array.from(_treeEl.querySelectorAll<HTMLElement>(".tree-node"));
    applyDescendantVisibility(allNodes, allNodes.indexOf(el), path, newExpanded);
  }

  /* Persist updated expanded state (debounced) */
  scheduleSettingsSave(vaultId);
}

/**
 * Move keyboard focus to the next or previous visible node in the tree.
 *
 * "Visible" means the <li> element is not hidden via display:none (i.e. its
 * ancestor directory is expanded). Uses DOM traversal rather than index
 * arithmetic so the result is correct after filtering or partial collapse.
 *
 * @param current   - The currently focused node element.
 * @param direction - "next" or "prev" to determine focus movement direction.
 */
function focusAdjacentNode(current: HTMLElement, direction: "next" | "prev"): void {
  if (!_treeEl) return;

  const allNodes = Array.from(
    _treeEl.querySelectorAll<HTMLElement>(".tree-node"),
  ).filter((n) => n.style.display !== "none");

  const idx = allNodes.indexOf(current);
  if (idx === -1) return;

  const target = direction === "next"
    ? allNodes[idx + 1]
    : allNodes[idx - 1];

  target?.focus();
}

// ── Active file highlight ─────────────────────────────────────────────────────

/**
 * Update the active file highlight in the live tree DOM.
 *
 * Removes .tree-node-active from all nodes, then adds it to the node whose
 * data-path matches the current file. Scrolls the active node into view.
 *
 * Called on tab switch and on panel show.
 */
export function updateActiveFileHighlight(): void {
  if (!_treeEl) return;

  const activeFile = (window as any).__MARKABLE_CURRENT_FILE__ as string | null;

  for (const el of _treeEl.querySelectorAll<HTMLElement>(".tree-node")) {
    el.classList.remove("tree-node-active");
    if (activeFile && el.getAttribute("data-path") === activeFile) {
      el.classList.add("tree-node-active");
      el.scrollIntoView({ block: "nearest" });
    }
  }
}

// ── Vault data loading ────────────────────────────────────────────────────────

/**
 * Load or rebuild the index for the active vault and re-render the panel.
 *
 * When vault-manager already has a cached index, a full re-render fires
 * immediately. When no index exists, a loading state is shown and
 * vaultManager.reloadVaultIndex() is called so that vault-manager owns the
 * build_vault_index invoke and keeps its internal state consistent.
 *
 * The onVaultChanged subscription (registered in onEnable) will fire once
 * reloadVaultIndex completes, which triggers a second renderPanel() call.
 * The _isLoading = false + renderPanel() pair after the await is a safety
 * net in case the subscription fires before the await settles.
 */
export async function refreshVaultData(): Promise<void> {
  if (!_enabled) return;

  const vaultManager = (window as any).__MARKABLE_VAULT_MANAGER__;
  const activeVault: VaultEntry | null = vaultManager?.getActiveVault?.() ?? null;

  if (!activeVault) {
    _isLoading = false;
    renderPanel();
    return;
  }

  /*
   * Load expanded paths for this vault from settings so the tree restores
   * the user's last open/close state when the vault changes.
   */
  _pinnedPaths = new Set();
  _pinItems = [];
  _bookmarkItems = [];
  await loadExpandedPaths(activeVault.id);
  _loadedVaultId = activeVault.id;

  /* Fast path: vault-manager already has a loaded index — render immediately */
  const existing = vaultManager?.getVaultIndex?.();
  if (existing) {
    _isLoading = false;
    // FR-29 Trigger A (fast path): vault loaded with cached index — evaluate now.
    // Fire-and-forget: renderPanel will re-run when evaluation resolves.
    void triggerEvaluation().then(() => { if (_enabled) renderPanel(); });
    renderPanel();
    return;
  }

  /*
   * No cached index — show a loading spinner, then delegate the build to
   * vault-manager. We must NOT invoke build_vault_index directly here because
   * that would bypass vault-manager's in-memory state, leaving getVaultIndex()
   * returning null forever even after the build completes (BLOCKING-1).
   *
   * vault-manager.reloadVaultIndex() invokes build_vault_index, stores the
   * result, and emits onVaultChanged — the subscription registered in onEnable
   * will then call renderPanel() with the fresh index.
   */
  _isLoading = true;
  renderPanel();

  try {
    await vaultManager?.reloadVaultIndex?.();
    /* onVaultChanged fires → triggers renderPanel() via subscription */
  } catch (err) {
    console.error("[file-browser] reloadVaultIndex failed:", err);
  }

  _isLoading = false;
  if (_enabled) renderPanel();
}

// ── Smart Folders: eager evaluation trigger ───────────────────────────────────

/**
 * Single entry point for all FR-29 eager evaluation triggers.
 *
 * All three trigger sources (vault changed, index updated, smart folder
 * CRUD) call this function. It is idempotent within the tag-scan TTL (5 s)
 * because scanVaultTagsCached coalesces concurrent calls into a shared
 * Promise (EC-15 / AD-4).
 *
 * EC-12 guard: exits silently when the vault index is not yet available
 * (index still building). The next onIndexUpdated event will succeed.
 *
 * NFR-01 soft warning: logs a console.warn when evaluation exceeds 250 ms.
 */
async function triggerEvaluation(): Promise<void> {
  if (!_enabled) return;
  const vm = (window as any).__MARKABLE_VAULT_MANAGER__;
  const vault: VaultEntry | null = vm?.getActiveVault?.() ?? null;
  if (!vault) return;
  const vaultIndex = vm?.getVaultIndex?.() as VaultIndex | null;
  // EC-12: index still building — skip this pass; next trigger will succeed.
  if (!vaultIndex) return;

  const t0 = performance.now();
  await evaluateAllSmartFolders(_smartFolders, vaultIndex, vault);
  const dt = performance.now() - t0;
  if (dt > 250) {
    console.warn(`[smart-folders] evaluation pass took ${dt.toFixed(0)}ms`);
  }
}

// ── Tab-change detection ──────────────────────────────────────────────────────

/**
 * Handle a tab-changed event by updating the active file highlight.
 *
 * This is the clean path used when the tab manager fires the
 * "markable-tab-changed" custom event on window. The polling fallback
 * (below) handles cases where the event is not fired (e.g. wiki-link
 * navigation that bypasses the event bus).
 */
function onTabChanged(): void {
  if (!_enabled) return;
  const currentFile = (window as any).__MARKABLE_CURRENT_FILE__ as string | null;
  if (currentFile !== _lastKnownFile) {
    _lastKnownFile = currentFile;
    updateActiveFileHighlight();
  }
}

// ── Context menu ──────────────────────────────────────────────────────────────

/**
 * Close and remove the currently visible context menu, if any.
 *
 * Removes both the DOM element and the document-level dismissal listener so
 * the teardown is clean whether triggered by Escape, outside-click, or a menu
 * item activation.
 */
function closeContextMenu(): void {
  _contextMenu?.remove();
  _contextMenu = null;
  if (_contextMenuDismiss) {
    document.removeEventListener("mousedown", _contextMenuDismiss);
    _contextMenuDismiss = null;
  }
  /*
   * Always remove the Escape keydown handler regardless of which code path
   * closed the menu. The handler was previously a local variable inside
   * showContextMenu() so it could only remove itself on Escape — all other
   * close paths (outside click, menu item click, unmount button) leaked the
   * listener. Moving it to _contextMenuEscHandler and clearing here fixes
   * the leak (Finding 4).
   */
  if (_contextMenuEscHandler) {
    document.removeEventListener("keydown", _contextMenuEscHandler);
    _contextMenuEscHandler = null;
  }
}

/**
 * Append a single item to a context menu `<ul>`.
 *
 * @param ul       - The context menu list to append to.
 * @param label    - The display text.
 * @param handler  - Click handler; null when the item is disabled.
 * @param disabled - When true, the item is rendered with `.disabled` class.
 */
function addMenuItem(
  ul: HTMLElement,
  label: string,
  handler: (() => void) | null,
  disabled = false,
): void {
  const li = document.createElement("li");
  li.className = "context-menu-item" + (disabled ? " disabled" : "");
  li.textContent = label;
  if (handler && !disabled) {
    /* Click, not mousedown. Removing the menu on mousedown lets that same
     * gesture hit whatever sits behind the menu and open a second window. */
    li.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    li.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeContextMenu();
      handler();
    });
  }
  ul.appendChild(li);
}

/**
 * Show a context menu at the given viewport coordinates.
 *
 * Clamps the menu position so it never overflows the viewport. Registers a
 * document-level `mousedown` listener that closes the menu on outside click.
 * An Escape keydown listener is also registered for keyboard dismissal.
 *
 * @param items - Array of { label, handler, disabled? } descriptors.
 * @param x     - Desired left position (viewport-relative).
 * @param y     - Desired top position (viewport-relative).
 */
let _lastMenuX = 80;
let _lastMenuY = 80;

function showContextMenu(
  items: Array<{ label: string; handler: (() => void) | null; disabled?: boolean; separator?: boolean }>,
  x: number,
  y: number,
): void {
  _lastMenuX = x;
  _lastMenuY = y;
  closeContextMenu();

  const ul = document.createElement("ul");
  ul.className = "context-menu";
  ul.setAttribute("role", "menu");

  for (const item of items) {
    if (item.separator) {
      const sep = document.createElement("li");
      sep.className = "context-menu-separator";
      sep.setAttribute("role", "separator");
      ul.appendChild(sep);
    } else {
      addMenuItem(ul, item.label, item.handler ?? null, item.disabled ?? false);
    }
  }

  document.body.appendChild(ul);
  _contextMenu = ul;

  /* Clamp to viewport */
  const rect = ul.getBoundingClientRect();
  const clampedX = Math.min(x, window.innerWidth - rect.width - 4);
  const clampedY = Math.min(y, window.innerHeight - rect.height - 4);
  ul.style.left = `${Math.max(0, clampedX)}px`;
  ul.style.top  = `${Math.max(0, clampedY)}px`;

  /* Dismiss on outside click */
  _contextMenuDismiss = (e: MouseEvent) => {
    if (!ul.contains(e.target as Node)) {
      closeContextMenu();
    }
  };
  document.addEventListener("mousedown", _contextMenuDismiss);

  /*
   * Dismiss on Escape — stored in _contextMenuEscHandler (module-level) so
   * closeContextMenu() can remove it on any close path, not just Escape itself.
   * This fixes the listener leak from Finding 4.
   */
  _contextMenuEscHandler = (e: KeyboardEvent) => {
    if (e.key === "Escape") closeContextMenu();
  };
  document.addEventListener("keydown", _contextMenuEscHandler);
}

/**
 * Pin, bookmark, and — for a markdown note — page layout.
 * `hasLayout` null omits the layout item (folders and non-notes).
 */
function rowActionItems(
  path: string,
  vaultId: string,
  hasLayout: boolean | null,
): Array<{ label: string; handler: (() => void) | null; separator?: boolean }> {
  const items: Array<{ label: string; handler: (() => void) | null; separator?: boolean }> = [
    {
      label: _pinnedPaths.has(path) ? "Unpin" : "Pin",
      handler: () => _pinnedPaths.has(path) ? unpinPath(path, vaultId) : pinPath(path, vaultId),
    },
    {
      label: _bookmarkPaths.has(path) ? "Remove Bookmark" : "Bookmark",
      handler: () => _bookmarkPaths.has(path) ? unbookmarkPath(path, vaultId) : bookmarkPath(path, vaultId),
    },
  ];
  if (hasLayout !== null) {
    items.push({
      label: "Pin heading",
      handler: () => { void pinHeadingMenu(path, vaultId); },
    });
  }
  if (hasLayout !== null) {
    items.push({
      label: hasLayout ? "Edit Page Layout" : "Apply Page Layout",
      handler: () => {
        (window as any).__MARKABLE_OPEN_ASSIGN_MODAL__?.(path);
      },
    });
  }
  return items;
}

async function pinHeadingMenu(path: string, vaultId: string): Promise<void> {
  const content = await readFileContentForMenu(path);
  const headings = headingsIn(content ?? "");
  if (headings.length === 0) {
    showContextMenu([{ label: "No headings", handler: null, disabled: true }], _lastMenuX, _lastMenuY);
    return;
  }
  showContextMenu(
    headings.map((heading) => ({
      label: heading,
      handler: () => {
        _pinItems = addHeadingPlace(_pinItems, path, heading);
        commitPlaces(vaultId);
      },
    })),
    _lastMenuX,
    _lastMenuY,
  );
}

/** Notes report whether a layout is already set. Other files omit that item. */
async function layoutFlagForMenu(path: string): Promise<boolean | null> {
  if (!isNotePath(path)) return null;
  const content = await readFileContentForMenu(path);
  return content ? detectLayout(content) : false;
}

/** Star or pin on the right of a row. Clicking it clears that mark. */
function buildStatusMark(icon: string, title: string, onRemove: () => void): HTMLElement {
  const btn = document.createElement("span");
  btn.className = "tree-node-mark";
  btn.setAttribute("role", "button");
  btn.title = title;
  btn.innerHTML = wrapSvg(icon, 16);
  btn.addEventListener("click", (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onRemove();
  });
  return btn;
}

/** Circled plus. Same 18px hover slot the layout grid used. Opens the row menu. */
function buildRowAddButton(path: string, vaultId: string): HTMLElement {
  const btn = document.createElement("span");
  btn.className = "tree-node-add-btn";
  btn.setAttribute("role", "button");
  btn.title = isNotePath(path) ? "Pin, bookmark, or page layout" : "Pin or bookmark";
  btn.innerHTML = wrapSvg(ICON_ADD_CIRCLE, 16);
  btn.addEventListener("click", (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = btn.getBoundingClientRect();
    void layoutFlagForMenu(path).then((hasLayout) => {
      showContextMenu(rowActionItems(path, vaultId, hasLayout), rect.left, rect.bottom + 2);
    });
  });
  return btn;
}

/**
 * Build the context menu items for a file node.
 *
 * @param el           - The node <li> element.
 * @param path         - Absolute path of the file.
 * @param vaultId      - Active vault ID (for context operations).
 */
function buildFileContextMenuItems(
  el: HTMLElement,
  path: string,
  vaultId: string,
  hasCodeblock = false,
  _hasLayout = false,
): Array<{ label: string; handler: (() => void) | null; disabled?: boolean; separator?: boolean }> {
  const parentDir = getParentDir(path);
  const container = _panelContainer;

  return [
    // Codeblock entry point — label flips Insert ↔ Edit based on whether
    // the file already contains a select/sidebar/grid fence. Pin, bookmark,
    // and page layout live on the row's add-circle menu.
    {
      label: hasCodeblock ? "Edit CodeBlock" : "Insert CodeBlock",
      handler: () => {
        const openFn = (window as any).__MARKABLE_OPEN_FILE_IN_TAB__;
        if (typeof openFn === "function") openFn(path);
        else void (window as any).__MARKABLE_TAB_MANAGER__?.openFileInTab?.(path);
      },
    },
    { separator: true, label: "", handler: null },
    {
      label: "New Folder",
      handler: () => {
        if (!container) return;
        showInlineFolderCreateInput(parentDir, container, vaultId);
      },
    },
    {
      label: "New Note",
      handler: () => {
        if (!container) return;
        showInlineCreateInput(parentDir, container, vaultId);
      },
    },
    { separator: true, label: "", handler: null },
    {
      label: "Rename",
      handler: () => startInlineRename(el, path, vaultId),
    },
    {
      label: "Delete",
      // reloadAndRender is intentionally absent — deleteFile calls reloadVaultIndex
      // internally (FR-15). Chaining reloadAndRender would cause a redundant reload.
      // container is passed so Rust errors are surfaced inline (M2).
      handler: () => {
        void deleteFile(path, container ?? document.createElement("div"));
      },
    },
    { separator: true, label: "", handler: null },
    {
      label: "Reveal in Finder",
      handler: () => {
        void (window as any).__TAURI_INTERNALS__?.invoke?.("reveal_in_finder", { path });
      },
    },
  ];
}

/**
 * Build the context menu items for a directory node.
 *
 * When hasFolderView is true, injects "Open Folder View" as the first item
 * above all others (FR-34).
 *
 * When hasFolderView is false, injects "Create Folder View…" between "New Note"
 * and "New Folder" (FR-35).
 *
 * EC-24: Smart Folder nodes never reach this function — they are handled by
 * buildSmartFolderContextMenuItems in the sfId !== null branch of handleContextMenu.
 *
 * @param el           - The node <li> element.
 * @param path         - Absolute path of the directory.
 * @param vaultId      - Active vault ID.
 * @param hasFolderView - Whether this directory currently has _folder.md (FR-34/FR-35).
 */
function buildDirContextMenuItems(
  el: HTMLElement,
  path: string,
  vaultId: string,
  hasFolderView = false,
  hasCodeblock = false,
  hasLayout = false,
): Array<{ label: string; handler: (() => void) | null; disabled?: boolean; separator?: boolean }> {
  const container = _panelContainer;
  const folderMdPath = path + "/_folder.md";

  return [
    // "Folder View" (no _folder.md) → opens the template picker which creates
    // and populates _folder.md. "Remove Folder View" (has _folder.md) → deletes
    // the file (deleteFile shows a confirm prompt).
    hasFolderView
      ? {
          label: "Remove Dashboard",
          handler: () => {
            void deleteFile(folderMdPath, container ?? document.createElement("div"));
          },
        }
      : {
          label: "Dashboard",
          // step_05 (view-modal): replaces the four-template picker with
          // the Unified View Modal (six layout tabs, single config row).
          // The legacy `openFolderViewPicker` is deleted in step_08 once
          // step_05 verifies no other call sites remain.
          handler: () => { void openUnifiedViewModalForFolder(path); },
        },
    // Layout + Codeblock items act on _folder.md, so they only appear when
    // _folder.md exists. Layout comes first (matches the file menu); labels
    // flip based on whether _folder.md already carries a `layout:` YAML key
    // or a fenced codeblock.
    ...(hasFolderView ? [
      {
        label: hasLayout ? "Edit Page Layout" : "Apply Page Layout",
        handler: () => {
          (window as any).__MARKABLE_OPEN_ASSIGN_MODAL__?.(folderMdPath);
        },
      },
      {
        label: hasCodeblock ? "Edit CodeBlock" : "Insert CodeBlock",
        handler: () => { openFolderViewTab(path); },
      },
    ] : []),
    { separator: true, label: "", handler: null },
    {
      label: "New Folder",
      handler: () => {
        if (!container) return;
        showInlineFolderCreateInput(path, container, vaultId);
      },
    },
    {
      label: "New Note",
      handler: () => {
        if (!container) return;
        showInlineCreateInput(path, container, vaultId);
      },
    },
    { separator: true, label: "", handler: null },
    {
      label: "Rename",
      handler: () => startInlineRename(el, path, vaultId),
    },
    {
      label: "Delete",
      // reloadAndRender is intentionally absent — deleteDirectory calls reloadVaultIndex
      // internally (FR-15). Chaining reloadAndRender would cause a redundant reload.
      // container is passed so Rust errors are surfaced inline (M2).
      handler: () => {
        void deleteDirectory(path, container ?? document.createElement("div"));
      },
    },
    {
      label: _pinnedPaths.has(path) ? "Unpin" : "Pin",
      handler: () => _pinnedPaths.has(path) ? unpinPath(path, vaultId) : pinPath(path, vaultId),
    },
    {
      label: "Browse folder",
      handler: () => openFileDashboard(path),
    },
    { separator: true, label: "", handler: null },
    // folder-icon-assignment step_07 — entry for the modal picker.
    // onChange reloads the vault index, which fires onVaultChanged →
    // renderPanel → renderTreeContent → the icon map refresh resolves with
    // the new value and the tree paints with the freshly assigned class.
    // NFR-3: expansion state + scroll position are preserved by the existing
    // render pipeline (the tree rebuild is structurally identical).
    {
      label: "Set folder icon…",
      handler: () => {
        void openFolderIconPicker(path, {
          onChange: () => {
            const vm = (window as any).__MARKABLE_VAULT_MANAGER__;
            void vm?.reloadVaultIndex?.();
          },
        });
      },
    },
    { separator: true, label: "", handler: null },
    // Refactor step_R01 (2026-06-06): the "Make Collection" / "Unmake
    // Collection" entries were removed. Collections is now opted into via
    // the display-options picker on the folder's _folder.md codeblock,
    // mirroring every other folder-view layout (Bookshelf, Cards, etc.).
    {
      label: "Reveal in Finder",
      handler: () => {
        void (window as any).__TAURI_INTERNALS__?.invoke?.("reveal_in_finder", { path });
      },
    },
  ];
}

// ── Unified View Modal helpers (step_05) ─────────────────────────────────────

/** Open an existing dashboard, or the layout dialog when the folder has none. */
function openDashboard(folderPath: string): void {
  const folder = folderPath.replace(/[\\/]+$/, "");
  if (!folder) return;
  const folderMdPath = `${folder}/_folder.md`;
  const entries = (window as any).__MARKABLE_VAULT_MANAGER__?.getVaultIndex?.()?.entries ?? [];
  const indexed = entries.some((entry: { path?: string }) => entry.path === folderMdPath);
  if (indexed || _lastFolderViewSet.has(folder)) {
    openFolderViewTab(folder);
    return;
  }
  void openUnifiedViewModalForFolder(folder);
}

/**
 * Open the Unified View Modal targeting `folderPath` (step_05).
 *
 * Behaviour per spec (`docs/specs/view-modal/00_index.md`):
 *   - If `_folder.md` already exists, opens in **edit** mode with the
 *     existing config prefilled (EC-2). Codeblock-first / frontmatter-
 *     fallback per AD-2.
 *   - Otherwise opens in **create** mode with default state (FR-2).
 *
 * Submit writes the file via `writeFolderMdCodeblock` (step_02) and
 * opens the folder-view tab (FR-4). Migration-on-write is folded into
 * the same atomic write (AD-4 / FR-60 / FR-61).
 */
async function openUnifiedViewModalForFolder(folderPath: string): Promise<void> {
  const folderMdPath = folderPath + "/_folder.md";

  // EC-2 read-compat: read the existing file, prefer the codeblock,
  // fall back to legacy frontmatter projection.
  let mode: ViewModalMode = "create";
  let initial: SelectBuilderInitial | undefined;
  const readRes = await readFile(folderMdPath);
  if (readRes.ok) {
    mode = "edit";
    initial = readFolderMdForBuilder(readRes.value);
  }

  openViewModal(mode, {
    folderPath,
    initial,
    onSubmit: async (state) => {
      const res = await writeFolderMdCodeblock(folderPath, state);
      if (res.ok) {
        // The user just submitted the Create modal; opening the file
        // should NOT re-pop the modal as "Save". Pass `suppressEditModal`
        // so openFolderViewTab skips the auto-modal hook.
        openFolderViewTab(folderPath, undefined, { suppressEditModal: true });
      }
    },
  });
}

/**
 * Project a `_folder.md` file's content into the `SelectBuilderInitial`
 * shape the modal consumes for edit-mode prefill.
 *
 * Read order (AD-2): the body's first `select` codeblock wins; legacy
 * frontmatter is the fallback for files written before step_03.
 */
function readFolderMdForBuilder(content: string): SelectBuilderInitial {
  // Isolate the body text. When frontmatter exists, the body starts
  // four characters past the second `---` (the trailing newline).
  const idx = content.indexOf("\n---\n");
  const body = content.startsWith("---")
    ? idx > 0
      ? content.slice(idx + 5)
      : ""
    : content;
  const cb = extractSelectCodeblockBody(body);
  if (cb !== null) {
    return parseSelectBodyForBuilder(cb);
  }

  // Frontmatter fallback. Project the legacy keys we recognise onto
  // the SelectBuilderInitial shape. A malformed frontmatter falls
  // through to an empty initial, which the modal then renders with
  // create-mode defaults.
  const initial: SelectBuilderInitial = {};
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
  if (fmMatch) {
    const lines = fmMatch[1].split("\n");
    for (const raw of lines) {
      const colon = raw.indexOf(":");
      if (colon === -1) continue;
      const key = raw.slice(0, colon).trim();
      const val = raw.slice(colon + 1).trim();
      if (!val) continue;
      if (key === "layout") {
        // Legacy aliases (`view-cards`, `folder-cards`, etc.) collapse to
        // their canonical slug; the modal's tab strip recognises only the
        // canonical six.
        const canonical = val
          .replace(/^view-/, "")
          .replace(/^folder-/, "");
        initial.display = canonical as SelectBuilderInitial["display"];
      }
      if (key === "path") initial.path = val;
      if (key === "sort") initial.sort = val;
      if (key === "show-modified") initial.showModified = val !== "false";
      if (key === "show-extensions") initial.showExtensions = val !== "false";
      if (key === "show-tags") initial.showTags = val === "true";
      if (key === "preview-pane") initial.previewPane = val === "true";
      if (key === "content-width") {
        if (val === "wide" || val === "full" || val === "normal") {
          initial.contentWidth = val;
        }
      }
    }
  }
  return initial;
}

/** Default _folder.md content written by both create and reset actions. */
const FOLDER_VIEW_STARTER = [
  "# Folder",
  "",
  "Write any markdown here. Embed one or more `select` blocks to display",
  "files from this folder (or any path) using the chosen display type.",
  "",
  "```select",
  "path: ./",
  "display: cards",
  "sort: name-asc",
  "show-modified: true",
  "```",
  "",
].join("\n");

/**
 * Create _folder.md in the given directory with a minimal starter template.
 *
 * FR-35, FR-36, EC-16.
 *
 * EC-16 guard: if _folder.md already exists in the vault index (race condition
 * where the context menu was shown before the index updated), open the existing
 * file in the editor instead of creating a duplicate.
 *
 * Length justification: the function contains three distinct execution paths
 * (EC-16 existing file, write failure with error display, and success with
 * editor open) all sharing the same folderMdPath variable. Extracting the
 * write path would require threading folderMdPath, container, and the Tauri
 * invoke reference — net increase in complexity without clarity gain.
 *
 * @param dirPath   - Absolute path of the target directory.
 * @param container - Panel container element (for error display on failure).
 * @param _vaultId  - Active vault ID (reserved for future settings persistence).
 */
async function createFolderViewFile(
  dirPath: string,
  container: HTMLElement | null,
  _vaultId: string,
): Promise<void> {
  const folderMdPath = dirPath + "/_folder.md";

  // EC-16: check vault index for an existing _folder.md before writing.
  // This guards against the race where the user right-clicked before the
  // index reflected an externally-created _folder.md.
  const vaultManager = (window as any).__MARKABLE_VAULT_MANAGER__;
  const vaultIndex = vaultManager?.getVaultIndex?.();
  const existingEntry = (vaultIndex?.entries ?? []).find(
    (e: any) => e.path === folderMdPath
  );

  if (existingEntry) {
    // EC-16: already exists — open the folder-view layout directly.
    openFolderViewTab(dirPath);
    return;
  }

  // FR-36: write the minimal starter template.
  try {
    await (window as any).__TAURI_INTERNALS__?.invoke?.(
      "write_file",
      { path: folderMdPath, content: FOLDER_VIEW_STARTER },
    );
  } catch (err) {
    if (container) {
      showInlineError(
        container,
        `Could not create _folder.md: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }

  // Force immediate index rebuild so hasFolderView is detected before the next render.
  void vaultManager?.reloadVaultIndex?.();

  // Open the folder-view layout immediately (not the _folder.md editor).
  openFolderViewTab(dirPath);
}

/**
 * Overwrite _folder.md with the default STARTER template after user confirmation.
 *
 * Used by the "Reset Folder View…" context menu item when hasFolderView=true.
 * Presents a native confirm dialog before writing so the user cannot accidentally
 * lose customisations.
 */
async function resetFolderViewFile(
  dirPath: string,
  container: HTMLElement | null,
  _vaultId: string,
): Promise<void> {
  const confirmed = window.confirm(
    "Reset _folder.md to defaults? Your current settings will be overwritten.",
  );
  if (!confirmed) return;

  const folderMdPath = dirPath + "/_folder.md";
  try {
    await (window as any).__TAURI_INTERNALS__?.invoke?.(
      "write_file",
      { path: folderMdPath, content: FOLDER_VIEW_STARTER },
    );
  } catch (err) {
    if (container) {
      showInlineError(
        container,
        `Could not reset _folder.md: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }

  const vaultManager = (window as any).__MARKABLE_VAULT_MANAGER__;
  void vaultManager?.reloadVaultIndex?.();

  // If the _folder.md tab is already the active tab in layout view, refresh it in
  // place so the new STARTER content renders immediately. Otherwise open it fresh.
  const tabMgr = (window as any).__MARKABLE_TAB_MANAGER__;
  const activeTab = tabMgr?.getActiveTab?.();
  if (activeTab?.filePath === folderMdPath && tabMgr?.isActiveTabInLayoutView?.()) {
    tabMgr.refreshLayoutView(buildFolderViewRenderFn(dirPath));
  } else {
    openFolderViewTab(dirPath);
  }
}

/**
 * Build the context menu items for a vault root node (step_04).
 *
 * Items:
 *   Unmount   — mounted row only. Clears the active vault and keeps the record.
 *   Mount     — saved but unmounted row. Calls switchVault.
 *   Rename    — activates inline rename on the row (same as double-click, step_03).
 *   Manage Vaults — opens the Manage Vaults window on this vault's form.
 *   Remove from list — drops the vault from the file browser. The folder stays.
 *
 * Creating vaults is via the "+ Add…" row.
 *
 * @param el      - The vault <li> element (forwarded to startVaultInlineRename).
 * @param _path   - Vault path (unused; kept for API consistency with other builders).
 * @param vaultId - The ID of the vault whose node was right-clicked.
 */
function buildVaultContextMenuItems(
  el: HTMLElement,
  _path: string,
  vaultId: string,
): Array<{ label: string; handler: (() => void) | null; disabled?: boolean; separator?: boolean }> {
  const vm = (window as any).__MARKABLE_VAULT_MANAGER__;
  const activeVault = vm?.getActiveVault?.();
  const rootPath: string = activeVault?.rootPaths?.[0] ?? "";

  return [
    {
      label: "New File",
      handler: () => {
        const container = _panelContainer;
        if (!container || !rootPath) return;
        showInlineCreateInput(rootPath, container, vaultId);
      },
    },
    {
      label: "New Folder",
      handler: () => {
        const container = _panelContainer;
        if (!container || !rootPath) return;
        showInlineFolderCreateInput(rootPath, container, vaultId);
      },
    },
    // FR-22: "New Smart Folder" entry point from vault-root right-click.
    {
      label: "New Smart Folder",
      handler: () => openFilterEditor({ mode: "create", anchorPath: rootPath }),
    },
    { separator: true, label: "", handler: null },
    {
      label: activeVault?.id === vaultId ? "Unmount" : "Mount",
      handler: () => {
        if (activeVault?.id === vaultId) {
          void vm?.unmountVault?.(vaultId);
        } else {
          void vm?.switchVault?.(vaultId);
        }
      },
    },
    {
      label: "Rename",
      /* Delegates to startVaultInlineRename — same behaviour as double-click */
      handler: () => void startVaultInlineRename(el),
    },
    { separator: true, label: "", handler: null },
    {
      label: "Manage Vaults",
      handler: () => openManageVaultsModal(),
    },
    { separator: true, label: "", handler: null },
    {
      label: "Remove from list",
      handler: () => { void vm?.deleteVault?.(vaultId); },
    },
  ];
}

/**
 * Handle a right-click on a tree node: build and display the appropriate
 * context menu based on the node type.
 *
 * @param e       - The contextmenu MouseEvent.
 * @param el      - The clicked <li> element.
 * @param vaultId - Active vault ID.
 */
function handleContextMenu(e: MouseEvent, el: HTMLElement, vaultId: string): void {
  e.preventDefault();
  e.stopPropagation();

  const type = el.getAttribute("data-type") as "vault" | "directory" | "file" | null;
  const path = el.getAttribute("data-path") ?? "";
  // Smart-folder rows carry this attribute (set in buildNodeEl, step_04).
  const sfId = el.getAttribute("data-smart-folder-id");

  /*
   * Update the selected folder path when a context menu is invoked.
   * This allows the find widget to read the right-clicked folder as the
   * current scope target via getSelectedFolderPath() (step_01 contract).
   *
   * File right-clicks clear the folder selection (EC-5).
   * Vault-root right-clicks are treated as valid folder scope (same as
   * the vault-root activate handler above).
   */
  if (type === "directory") {
    _selectedFolderPath = path;
  } else if (type === "file") {
    _selectedFolderPath = null;
  }
  // vault-root: do NOT clear; treat vault root as valid folder scope.

  let items: Array<{ label: string; handler: (() => void) | null; disabled?: boolean; separator?: boolean }>;

  if (sfId !== null) {
    /*
     * Smart Folder row — branch checked BEFORE directory branch because
     * smart-folder rows have data-type="directory" (FR-15 / AD-9).
     */
    const def = _smartFolders.find(d => d.id === sfId);
    if (!def) return;
    const vaultRoot = (window as any).__MARKABLE_VAULT_MANAGER__
      ?.getActiveVault?.()?.rootPaths?.[0] ?? "";

    items = buildSmartFolderContextMenuItems(
      el,
      def,
      vaultRoot,
      // onDelete: purges module state and re-renders (EC-06, FR-25).
      (id: string) => {
        _smartFolders = _smartFolders.filter(d => d.id !== id);
        // Purge expansion state so the synthetic path is not re-created.
        _expandedPaths.delete(smartFolderPath(id));
        // Purge stale evaluation result to prevent phantom node on next render.
        removeEvaluationResult(id);
        // Persist the updated state and re-render.
        scheduleSettingsSave(vaultId);
        renderPanel();
      },
      // onRename: updates name in-place without changing the id (EC-05, FR-24).
      (id: string, newName: string) => {
        const idx = _smartFolders.findIndex(d => d.id === id);
        if (idx < 0) return;
        _smartFolders[idx] = { ..._smartFolders[idx], name: newName };
        scheduleSettingsSave(vaultId);
        renderPanel();
      },
    );
  } else if (type === "file") {
    // .md files have context-sensitive labels for Insert/Edit CodeBlock and
    // Apply/Change Page Layout. Read the file once and pass detection flags
    // into the builder. Non-.md files skip the detection (no relevant items).
    const x = e.clientX, y = e.clientY;
    if (path.toLowerCase().endsWith(".md")) {
      void (async () => {
        const content = await readFileContentForMenu(path);
        const built = buildFileContextMenuItems(
          el, path, vaultId,
          content ? detectCodeblock(content) : false,
          content ? detectLayout(content) : false,
        );
        showContextMenu(built, x, y);
      })();
      return;
    }
    items = buildFileContextMenuItems(el, path, vaultId, false, false);
  } else if (type === "directory") {
    // Directories: when _folder.md exists, the CodeBlock / Layout items act on
    // it, so we read it to derive Insert vs Edit / Apply vs Change labels.
    const hasFolderView = _lastFolderViewSet.has(path);
    const x = e.clientX, y = e.clientY;
    if (hasFolderView) {
      void (async () => {
        const content = await readFileContentForMenu(path + "/_folder.md");
        const built = buildDirContextMenuItems(
          el, path, vaultId, true,
          content ? detectCodeblock(content) : false,
          content ? detectLayout(content) : false,
        );
        showContextMenu(built, x, y);
      })();
      return;
    }
    items = buildDirContextMenuItems(el, path, vaultId, false, false, false);
  } else {
    items = buildVaultContextMenuItems(el, path, vaultId);
  }

  showContextMenu(items, e.clientX, e.clientY);
}

/**
 * Read a file's content via the Tauri bridge for context-menu detection.
 * Returns null on any failure (the menu just renders the "Insert" / "Apply"
 * label as if no codeblock/layout exists).
 */
async function readFileContentForMenu(path: string): Promise<string | null> {
  try {
    const content = await (window as any).__TAURI_INTERNALS__?.invoke?.("read_file", { path });
    return typeof content === "string" ? content : null;
  } catch {
    return null;
  }
}

/** True when the file contains a select/sidebar/grid fenced codeblock. */
function detectCodeblock(content: string): boolean {
  return /^```(?:select|sidebar(?:-left)?|grid(?:-card)?|columns(?:-card)?)\b/m.test(content);
}

/** True when the file's YAML frontmatter has a `layout:` key with a value. */
function detectLayout(content: string): boolean {
  if (!content.startsWith("---")) return false;
  const closeIdx = content.indexOf("\n---", 3);
  if (closeIdx === -1) return false;
  const frontmatter = content.slice(3, closeIdx);
  return /^layout:\s*\S/m.test(frontmatter);
}

// ── Inline rename / create ────────────────────────────────────────────────────

/**
 * Replace the label span of a tree node with an inline `<input>` for renaming.
 *
 * Behaviour:
 *   - Enter → commit rename via renameNode().
 *   - Escape or blur → cancel, restore original label (EC-24).
 *   - Real-time validation on `input` events (EC-17).
 *
 * @param el      - The tree node <li> element to inline-edit.
 * @param path    - Absolute path of the node being renamed.
 * @param vaultId - Active vault ID.
 */
export function startInlineRename(el: HTMLElement, path: string, _vaultId: string): void {
  const labelEl = el.querySelector<HTMLElement>(".tree-node-label");
  if (!labelEl) return;

  const isFile = path.endsWith(".md");
  const currentStem = isFile ? getFileStem(path) : getBasename(path);

  const input = document.createElement("input");
  input.type = "text";
  input.className = "tree-node-rename-input";
  input.value = currentStem;

  const errSpan = document.createElement("span");
  errSpan.className = "tree-node-inline-error";

  labelEl.replaceWith(input);

  /* Insert error span after the input — will be populated on validation fail */
  input.insertAdjacentElement("afterend", errSpan);
  input.focus();
  input.select();

  /* Real-time validation */
  input.addEventListener("input", () => {
    const err = validateFilename(input.value.trim());
    errSpan.textContent = err ?? "";
  });

  const cancel = () => {
    input.replaceWith(labelEl);
    errSpan.remove();
    el.setAttribute("tabIndex", "0");
  };

  const commit = async () => {
    const newName = input.value.trim();
    if (!newName || newName === currentStem) { cancel(); return; }

    const container = _panelContainer;
    if (!container) { cancel(); return; }

    try {
      // Pass nodeType from data-type attribute so renameNode can discriminate
      // directories from extension-less files (H2 fix).
      const nodeType = (el.getAttribute("data-type") ?? "file") as "file" | "directory";
      await renameNode(path, newName, container, nodeType);
      // renameNode calls reloadVaultIndex which triggers onVaultChanged → renderPanel
    } catch (err) {
      errSpan.textContent = String(err);
    }
  };

  input.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); void commit(); }
    if (e.key === "Escape") { cancel(); }
  });

  /* Blur cancels (EC-24) */
  input.addEventListener("blur", () => {
    /* Defer so Enter handler runs first if focus leaves via Enter */
    setTimeout(() => {
      if (document.contains(input)) cancel();
    }, 100);
  });

  /* Prevent node click propagation while input is active */
  input.addEventListener("click", (e: MouseEvent) => e.stopPropagation());
}

/**
 * Show an inline create input at the top of a directory in the tree.
 *
 * Creates a temporary `<li>` with a text input. Enter commits creation via
 * createNote(). Escape or blur removes the input without creating anything.
 *
 * @param dirPath   - Parent directory for the new note.
 * @param container - The panel container (for error display and tree lookup).
 * @param vaultId   - Active vault ID.
 */
function showInlineCreateInput(dirPath: string, container: HTMLElement, vaultId: string): void {
  if (!_treeEl) return;
  const li = buildInlineInputNode(dirPath, container, vaultId, "file");
  const target = _treeEl.querySelector(`[data-path="${CSS.escape(dirPath)}"]`);
  if (target) {
    target.insertAdjacentElement("afterend", li);
  } else {
    _treeEl.prepend(li);
  }
}

/**
 * Show an inline create input for a new folder inside `dirPath`.
 *
 * @param dirPath   - Parent directory for the new folder.
 * @param container - The panel container.
 * @param vaultId   - Active vault ID.
 */
function showInlineFolderCreateInput(dirPath: string, container: HTMLElement, vaultId: string): void {
  if (!_treeEl) return;
  const li = buildInlineInputNode(dirPath, container, vaultId, "directory");
  const target = _treeEl.querySelector(`[data-path="${CSS.escape(dirPath)}"]`);
  if (target) {
    target.insertAdjacentElement("afterend", li);
  } else {
    _treeEl.prepend(li);
  }
}

/**
 * Build a temporary `<li>` with an inline create input.
 *
 * Extracted from showInlineCreateInput / showInlineFolderCreateInput so each
 * remains ≤30 lines.
 *
 * @param dirPath   - Parent directory.
 * @param container - Panel container.
 * @param vaultId   - Vault ID.
 * @param kind      - "file" or "directory".
 * @returns The temporary <li> node.
 */
function buildInlineInputNode(
  dirPath: string,
  container: HTMLElement,
  vaultId: string,
  kind: "file" | "directory",
): HTMLElement {
  const li = document.createElement("li");
  li.className = "tree-node tree-node-" + kind;

  const input = document.createElement("input");
  input.type = "text";
  input.className = "tree-node-rename-input";
  input.placeholder = kind === "file" ? "Note name…" : "Folder name…";

  const errSpan = document.createElement("span");
  errSpan.className = "tree-node-inline-error";

  li.appendChild(input);
  li.appendChild(errSpan);

  input.addEventListener("input", () => {
    const err = validateFilename(input.value.trim());
    errSpan.textContent = err ?? "";
  });

  const cancel = () => li.remove();

  const commit = async () => {
    const name = input.value.trim();
    if (!name) { cancel(); return; }

    if (kind === "file") {
      try {
        await createNote(dirPath, name, container);
      } catch (err) {
        errSpan.textContent = String(err);
        return;
      }
    } else {
      const newDir = (dirPath.endsWith("/") ? dirPath : dirPath + "/") + name;
      try {
        await (window as any).__TAURI_INTERNALS__?.invoke?.("create_directory", { path: newDir });
        _expandedPaths.add(dirPath);
        scheduleSettingsSave(vaultId);
        await (window as any).__MARKABLE_VAULT_MANAGER__?.reloadVaultIndex?.();
      } catch (err) {
        errSpan.textContent = String(err);
        return;
      }
    }

    li.remove();
  };

  input.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); void commit(); }
    if (e.key === "Escape") { cancel(); }
  });

  input.addEventListener("blur", () => {
    setTimeout(() => { if (document.contains(input)) cancel(); }, 100);
  });

  input.addEventListener("click", (e: MouseEvent) => e.stopPropagation());

  /* Focus immediately so the user can start typing */
  setTimeout(() => input.focus(), 0);
  return li;
}

// ── Drag-and-drop ─────────────────────────────────────────────────────────────

/**
 * Pure guard logic for the drag-drop handler, extracted for unit testing.
 *
 * Given the target node's path and type, and the source node's path, returns
 * the directory that `moveNode` should target, or `null` when the drop is a
 * no-op.
 *
 * No-op cases (returns null):
 *   - sourcePath is empty — external drag from OS Finder or browser (EC-17, FR-7)
 *   - targetDir equals sourcePath — dragged directory dropped on its own <li> (EC-4)
 *   - targetDir equals source's parent — dropped into its current parent (EC-3)
 *   - targetDir starts with sourcePath + "/" — cycle: folder dropped into a
 *     descendant of itself (EC-5)
 *
 * File-on-file resolution (EC-2, FR-5):
 *   When the drop target is a file node, the effective targetDir is the file's
 *   parent directory, not the file itself.
 *
 * @param targetPath - data-path of the <li> that received the drop.
 * @param targetType - data-type of the <li> ("file" | "directory" | "vault").
 * @param sourcePath - data-path of the <li> being dragged (from DataTransfer).
 * @returns Resolved target directory, or null when the drop should be ignored.
 *
 * @internal exported for tests only
 */
export function resolveDropTarget(
  targetPath: string,
  targetType: string,
  sourcePath: string,
): string | null {
  // EC-17: external drags carry no markable MIME data; reject them silently.
  if (!sourcePath) return null;

  // Resolve the effective target directory.
  // File nodes represent files, not directories; a drop onto a file node means
  // "move the source into the same folder as this file" (FR-5).
  const targetDir = targetType === "file" ? getParentDir(targetPath) : targetPath;

  // EC-4: the directory node was dropped onto its own <li>.
  if (targetDir === sourcePath) return null;

  // EC-3: the node is already in this directory — the move would be a no-op.
  // This guard applies to all target types, including vault root. If the source
  // is already a direct child of the vault root (e.g. /vault/docs), dropping it
  // on the vault root is also a no-op. EC-20 (a non-child dropped onto vault root)
  // still passes because getParentDir(sourcePath) will differ from the vault root.
  if (targetDir === getParentDir(sourcePath)) return null;

  // EC-5: dropping a directory into one of its own descendants would create a
  // filesystem cycle. Reject by checking whether targetDir starts with the
  // source path followed by a separator.
  if (targetDir.startsWith(sourcePath + "/")) return null;

  return targetDir;
}

/**
 * Attach HTML5 drag-and-drop event handlers to a rendered tree node.
 *
 * File and directory nodes are draggable (vault root is not — EC-1).
 * All node types (file, directory, vault) accept drops.
 * File nodes resolve their drop target to their parent directory (FR-5, EC-2).
 *
 * @param el      - The <li> element to wire up.
 * @param _vaultId - Active vault ID (reserved for future per-vault routing).
 */
function attachDragDropListeners(el: HTMLElement, _vaultId: string): void {
  const type = el.getAttribute("data-type");
  const path = el.getAttribute("data-path") ?? "";

  /* File and directory nodes are draggable via pointer events; vault root is not (EC-1).
   * HTML5 drag+drop (draggable="true") is NOT used because WKWebView on macOS does not
   * reliably fire dragstart. Instead we use pointerdown/pointermove/pointerup which work
   * correctly in Tauri's WebView. The dragend handler is retained so existing tests that
   * dispatch synthetic dragend events continue to exercise the cleanup path. */
  if (type === "file" || type === "directory") {
    let startX = 0;
    let startY = 0;
    let dragActive = false;
    let activePointerId = -1;
    let currentDropTarget: HTMLElement | null = null;
    let ghostEl: HTMLElement | null = null;

    const cleanupDrag = (): void => {
      if (ghostEl) { ghostEl.remove(); ghostEl = null; }
      el.classList.remove("is-dragging");
      currentDropTarget?.classList.remove("drag-over");
      currentDropTarget = null;
      _activeDragPath = null;
      dragActive = false;
      activePointerId = -1;
      _treeEl?.querySelectorAll(".drag-over").forEach((n) => n.classList.remove("drag-over"));
      document.body.style.userSelect = "";
      (document.body.style as any).webkitUserSelect = "";
      document.body.style.cursor = "";
    };

    el.addEventListener("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0) return;
      // Don't capture the pointer when the click originated on an interactive child
      // (badge, assign button, or other button). setPointerCapture would redirect the
      // synthesized click to el, bypassing the child's own click handler entirely.
      if ((e.target as Element).closest(".tree-node-fv-badge,.tree-node-add-btn,.tree-node-mark,button")) return;
      startX = e.clientX;
      startY = e.clientY;
      dragActive = false;
      activePointerId = e.pointerId;
      try { el.setPointerCapture(e.pointerId); } catch { /* JSDOM may not support */ }
      // Suppress text selection immediately so even sub-threshold pointer movement
      // never highlights text. Restored unconditionally in cleanupDrag().
      document.body.style.userSelect = "none";
      (document.body.style as any).webkitUserSelect = "none";
      window.getSelection()?.removeAllRanges();
      e.stopPropagation();
    });

    el.addEventListener("pointermove", (e: PointerEvent) => {
      if (e.pointerId !== activePointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      if (!dragActive) {
        if (Math.hypot(dx, dy) < 6) return;
        dragActive = true;
        _activeDragPath = path;
        el.classList.add("is-dragging");
        // Suppress text selection and set a grabbing cursor across the whole
        // document for the duration of the drag.
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
        // Clear any selection that may have started before the threshold was crossed.
        window.getSelection()?.removeAllRanges();
        ghostEl = document.createElement("div");
        ghostEl.className = "drag-ghost";
        ghostEl.textContent = el.querySelector(".file-name, .dir-name, .vault-name")
          ?.textContent ?? path.split("/").pop() ?? "item";
        ghostEl.style.cssText =
          "position:fixed;z-index:9999;pointer-events:none;padding:3px 8px;" +
          "background:var(--bg-secondary,#2a2a2a);border:1px solid var(--border-color,#444);" +
          "border-radius:4px;font-size:12px;white-space:nowrap;opacity:0.85;";
        document.body.appendChild(ghostEl);
      }

      if (!dragActive) return;

      if (ghostEl) {
        ghostEl.style.left = `${e.clientX + 14}px`;
        ghostEl.style.top = `${e.clientY + 6}px`;
      }

      // Hit-test: find the tree node under the cursor (excluding the dragged node itself).
      el.style.pointerEvents = "none";
      const hitEl = document.elementFromPoint(e.clientX, e.clientY);
      el.style.pointerEvents = "";

      const targetNode =
        (hitEl as HTMLElement | null)?.closest<HTMLElement>("[data-path][data-type]") ?? null;

      if (targetNode !== currentDropTarget) {
        currentDropTarget?.classList.remove("drag-over");
        currentDropTarget = null;
      }
      if (targetNode && targetNode !== el) {
        const tType = targetNode.getAttribute("data-type");
        if (tType === "file" || tType === "directory" || tType === "vault") {
          targetNode.classList.add("drag-over");
          currentDropTarget = targetNode;
        }
      }
    });

    const handlePointerEnd = (e: PointerEvent): void => {
      if (e.pointerId !== activePointerId) {
        // Different pointer — still clear any userSelect lock we set on pointerdown.
        document.body.style.userSelect = "";
        (document.body.style as any).webkitUserSelect = "";
        document.body.style.cursor = "";
        return;
      }
      try { el.releasePointerCapture(e.pointerId); } catch { /* JSDOM may not support */ }

      if (dragActive && currentDropTarget) {
        const targetPath = currentDropTarget.getAttribute("data-path") ?? "";
        const targetType = currentDropTarget.getAttribute("data-type") ?? "";
        const sourcePath = path;
        cleanupDrag();

        const targetDir = resolveDropTarget(targetPath, targetType, sourcePath);
        if (targetDir !== null) {
          void moveNode(sourcePath, targetDir, _panelContainer).catch((err) => {
            console.error("[file-browser] move failed:", err);
            if (_panelContainer) {
              showInlineError(_panelContainer, `Move failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          });
        }
      } else {
        cleanupDrag();
      }
    };

    el.addEventListener("pointerup", handlePointerEnd);
    el.addEventListener("pointercancel", handlePointerEnd);

    // dragend is kept solely so existing tests that dispatch synthetic "dragend"
    // events can exercise the cleanup path without needing pointer-capture support.
    el.addEventListener("dragend", cleanupDrag);
  }

  /* All node types accept drops via the pointer-up path above (source element finds
   * the target via elementFromPoint). The dragover/dragleave/drop listeners below are
   * retained only for test compatibility: test suites dispatch synthetic DragEvents
   * which do not go through the pointer path. They are dead code in the live app. */
  if (type === "file" || type === "directory" || type === "vault") {
    el.addEventListener("dragover", (e: DragEvent) => {
      if (_activeDragPath === null) return;
      e.preventDefault();
      el.classList.add("drag-over");
    });

    el.addEventListener("dragleave", () => {
      el.classList.remove("drag-over");
    });

    el.addEventListener("drop", (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove("drag-over");

      const sourcePath =
        _activeDragPath ?? e.dataTransfer?.getData("text/x-markable-path") ?? "";

      const targetDir = resolveDropTarget(path, type, sourcePath);
      if (targetDir === null) return;

      void moveNode(sourcePath, targetDir, _panelContainer).catch((err) => {
        console.error("[file-browser] move failed:", err);
        if (_panelContainer) {
          showInlineError(_panelContainer, `Move failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    });
  }
}

// ── FS watcher integration ────────────────────────────────────────────────────

/** Resolve Tauri's `listen` from the window globals (the IIFE cannot import it). */
function tauriListen(): ((event: string, handler: (event: any) => void) => Promise<() => void>) | null {
  const globalListen = (window as any).__TAURI__?.event?.listen;
  if (typeof globalListen === "function") return globalListen.bind((window as any).__TAURI__.event);
  const internalsListen = (window as any).__TAURI_INTERNALS__?.event?.listen;
  if (typeof internalsListen === "function") {
    return internalsListen.bind((window as any).__TAURI_INTERNALS__.event);
  }
  return null;
}

/**
 * Make the Rust watcher match the active vault: watch it while the plugin is
 * enabled, move when the vault or its folders change, stop when there is none.
 *
 * Safe to call on every vault-changed event. That event also fires after each
 * reload, so an unchanged vault keeps its watcher and no disk event is lost.
 */
function syncFsWatcher(): Promise<void> {
  _fsWatchQueue = _fsWatchQueue.then(applyFsWatcher).catch((err) => {
    console.warn("[file-browser] watcher update failed:", err);
  });
  return _fsWatchQueue;
}

async function applyFsWatcher(): Promise<void> {
  const vault: VaultEntry | null = _enabled
    ? (window as any).__MARKABLE_VAULT_MANAGER__?.getActiveVault?.() ?? null
    : null;
  await syncFsListener(vault !== null);

  const key = vault ? JSON.stringify([vault.id, vault.rootPaths]) : null;
  if (key === (_watchedVault?.key ?? null)) return;

  const invoke = (window as any).__TAURI_INTERNALS__?.invoke;
  /* Unwatch the vault we started, not whichever vault is active now. */
  const previous = _watchedVault;
  _watchedVault = null;
  if (previous) {
    try {
      await invoke?.("unwatch_vault", { vaultId: previous.id });
    } catch (err) {
      console.warn("[file-browser] unwatch_vault failed:", err);
    }
  }
  if (!vault || !key) return;

  try {
    await invoke?.("watch_vault", { vaultId: vault.id, rootPaths: vault.rootPaths });
    _watchedVault = { id: vault.id, key };
  } catch (err) {
    console.warn("[file-browser] watch_vault failed:", err);
  }
}

/** Hold exactly one `vault-file-changed` subscription while `wanted`. */
async function syncFsListener(wanted: boolean): Promise<void> {
  if (!wanted) {
    try { _fsUnlisten?.(); } catch { /* ignore */ }
    _fsUnlisten = null;
    return;
  }
  if (_fsUnlisten) return;
  try {
    _fsUnlisten = (await tauriListen()?.("vault-file-changed", (event: any) => {
      handleFsEvent(event.payload);
    })) ?? null;
  } catch (err) {
    console.warn("[file-browser] Failed to subscribe to vault-file-changed:", err);
  }
}

/**
 * Handle a `vault-file-changed` payload received from the Rust watcher.
 *
 * Debounces at 300ms so rapid events (e.g. saving multiple files) are batched
 * into a single vault index reload rather than triggering a re-render storm.
 *
 * Ignores events for vaults other than the currently active vault (EC-25).
 *
 * @param payload - The event payload with `vaultId`, `eventType`, and `path`.
 */
function handleFsEvent(payload: { vaultId?: string; eventType?: string; path?: string }): void {
  const activeVault = (window as any).__MARKABLE_VAULT_MANAGER__?.getActiveVault?.();
  if (!activeVault) return;

  /* EC-25: ignore events that are not for the active vault */
  if (payload.vaultId && payload.vaultId !== activeVault.id) return;

  /* Debounce: reset the timer on every incoming event */
  if (_fsDebounceTimer !== null) clearTimeout(_fsDebounceTimer);

  _fsDebounceTimer = setTimeout(() => {
    _fsDebounceTimer = null;
    if (_enabled) void reloadAfterDiskChange();
  }, 300);
}

async function reloadAfterDiskChange(): Promise<void> {
  _diskReloadRunning = true;
  try {
    await (window as any).__MARKABLE_VAULT_MANAGER__?.reloadVaultIndex?.();
  } catch (err) {
    console.error("[file-browser] reload after disk change failed:", err);
  } finally {
    _diskReloadRunning = false;
  }
}

/** True while redrawing the tree would throw away what the user is doing. */
function isTreeBusy(): boolean {
  return _contextMenu !== null ||
    _activeDragPath !== null ||
    !!_panelContainer?.querySelector(".tree-node-rename-input");
}

/**
 * Redraw only the tree after a disk change.
 *
 * Every save of an open note is a disk change too, so this must not disturb
 * the search box, its focus, the selected folder, or a rename in progress.
 */
async function refreshTreeAfterDiskChange(): Promise<void> {
  if (_treeRefreshTimer !== null) { clearTimeout(_treeRefreshTimer); _treeRefreshTimer = null; }
  if (!_enabled) return;
  if (isTreeBusy()) {
    _treeRefreshTimer = setTimeout(() => void refreshTreeAfterDiskChange(), 300);
    return;
  }
  redrawTree();
  clearEvaluationCache();
  await triggerEvaluation();
  if (_enabled && _smartFolders.length > 0 && !isTreeBusy()) redrawTree();
}

function redrawTree(): void {
  const wrapper = _panelContainer?.querySelector<HTMLElement>(".file-browser-panel");
  if (wrapper) renderTreeContent(wrapper);
  else renderPanel();
}

// ── Plugin lifecycle ──────────────────────────────────────────────────────────

/**
 * File Browser plugin definition.
 *
 * onEnable sequence:
 *   1. Store the API reference and set _enabled.
 *   2. Inject CSS.
 *   3. Subscribe to vault-manager events (onVaultChanged, onIndexUpdated).
 *   4. Register the sidebar panel.
 *   5. Start the tab-change detection (event + poll fallback).
 *
 * onDisable sequence (exact reversal):
 *   1. Clear _enabled.
 *   2. Unsubscribe from vault-manager events.
 *   3. Unregister the sidebar panel.
 *   4. Remove event listeners and timers.
 *   5. Remove CSS.
 *   6. Clear all module-level state.
 */
/**
 * Register vault-manager event subscriptions for the plugin.
 *
 * Extracted from onEnable to keep each function ≤30 lines.
 * Populates the module-level _vaultChangedCb and _indexUpdatedCb refs so
 * they can be removed by onDisable.
 *
 * @param vaultManager - The vault manager instance from the window global.
 *
 * Length justification: two closures (_vaultChangedCb / _indexUpdatedCb)
 *   must be assigned to module-level refs so onDisable can unsubscribe them.
 *   _indexUpdatedCb carries the FR-13 layout-refresh logic which closes over
 *   _enabled and cannot be split out without duplicating that guard.
 */
function setupVaultSubscriptions(vaultManager: any): void {
  _vaultChangedCb = (vault: VaultEntry | null) => {
    if (!_enabled) return;
    void syncFsWatcher();
    if (_diskReloadRunning && vault && vault.id === _loadedVaultId) {
      refreshTreeAfterDiskChange().catch((err) =>
        console.warn("[file-browser] tree refresh failed:", err)
      );
      return;
    }
    _searchQuery = "";
    /*
     * Clear the selected folder path on vault change. When the vault switches
     * (or becomes inactive), the previously selected folder is no longer
     * meaningful. The find widget will fall back to "vault" scope (EC-4 / EC-5).
     */
    _selectedFolderPath = null;
    void refreshVaultData();
  };

  _indexUpdatedCb = (_event: VaultFileChangedEvent) => {
    if (!_enabled) return;
    const vm = (window as any).__MARKABLE_VAULT_MANAGER__;
    const activeVault: VaultEntry | null = vm?.getActiveVault?.() ?? null;
    if (!activeVault) return;
    const vaultIndex = vm?.getVaultIndex?.() as VaultIndex | null;
    if (!vaultIndex) return;

    const newTree = buildTreeFromIndex(
      vaultIndex.entries, activeVault.rootPaths, _expandedPaths, activeVault,
    );
    sortNodes(newTree);
    const diff = diffTree(_currentTree, newTree);
    if (diff.toAdd.length > 0 || diff.toRemove.length > 0 || diff.toUpdate.length > 0) {
      _currentTree = newTree;
      renderPanel();
    }

    // FR-29 Trigger B — FS change: fire-and-forget re-evaluation so smart
    // folder children update when a file is added, renamed, or deleted (EC-17).
    void triggerEvaluation();

    // FR-13: refresh layout view when the active _folder.md tab matches the
    // changed file.  Only acts on _folder.md saves (the path guard below).
    // When the active tab is not in layout view, or its filePath does not match
    // the changed _folder.md, we do nothing — the layoutRenderFn stored on the
    // tab reflects the latest index when the tab is next activated via Cmd-E.
    const changedPath = (_event as any)?.path as string | undefined;
    if (
      changedPath &&
      (changedPath.endsWith("/_folder.md") || changedPath.endsWith("\\_folder.md"))
    ) {
      const lastSlash = Math.max(
        changedPath.lastIndexOf("/"),
        changedPath.lastIndexOf("\\"),
      );
      if (lastSlash > 0) {
        const parentDir = changedPath.slice(0, lastSlash);
        const tabMgr = (window as any).__MARKABLE_TAB_MANAGER__;
        const activeTab = tabMgr?.getActiveTab?.();
        if (activeTab?.filePath === changedPath && tabMgr?.isActiveTabInLayoutView?.()) {
          tabMgr.refreshLayoutView(buildFolderViewRenderFn(parentDir));
        }
      }
    }
  };

  vaultManager?.onVaultChanged?.(_vaultChangedCb);
  vaultManager?.onIndexUpdated?.(_indexUpdatedCb);
}

/**
 * Build the SidebarPanelDescriptor for the Files panel.
 *
 * Extracted from onEnable to keep each function ≤30 lines.
 * The descriptor wires panel lifecycle (render / destroy) and the header
 * action that opens the Manage Vaults modal.
 *
 * @returns The fully configured descriptor ready for api.registerSidebarPanel.
 */
function openListedFile(path: string): void {
  const lpath = path.toLowerCase();
  if (lpath.endsWith(".md") || lpath.endsWith(".txt") || lpath.endsWith(".markdown")) {
    const openFn = (window as any).__MARKABLE_OPEN_FILE_IN_TAB__;
    if (typeof openFn === "function") openFn(path);
    else void (window as any).__MARKABLE_TAB_MANAGER__?.openFileInTab?.(path);
    return;
  }
  void (window as any).__MARKABLE_TAB_MANAGER__?.openMediaInTab?.(path);
}

function activeVaultId(): string {
  return (window as any).__MARKABLE_VAULT_MANAGER__?.getActiveVault?.()?.id ?? "";
}

function resolveBrowserFolder(): string {
  if (_selectedFolderPath) return _selectedFolderPath;
  const current = (window as any).__MARKABLE_CURRENT_FILE__ as string | null;
  if (current) return getParentDir(current);
  const root = (window as any).__MARKABLE_VAULT_MANAGER__?.getActiveVault?.()?.rootPaths?.[0];
  return typeof root === "string" ? root : "";
}

function rememberPlaceView(host: HTMLElement, draw: () => void): void {
  _placeRefresh = _placeRefresh.filter((view) => view.host !== host && view.host.isConnected);
  _placeRefresh.push({ host, draw });
}

/**
 * Folder dashboard in the content area. Uses openCustomRenderTab when the
 * plugin API provides it.
 */
function openFileDashboard(folderPath?: string): void {
  const openTab = _api?.openCustomRenderTab;
  if (typeof openTab !== "function") return;
  const start = folderPath || resolveBrowserFolder();
  if (!start) return;
  const vaultId = activeVaultId();
  openTab("Folder", (host) => {
    let current = start;
    const draw = (): void => {
      const vm = (window as any).__MARKABLE_VAULT_MANAGER__;
      const root = (vm?.getActiveVault?.()?.rootPaths?.[0] as string | undefined) ?? "";
      const parent = getParentDir(current);
      const canUp = !!root && current !== root && (parent === root || parent.startsWith(root + "/"));
      renderFileDashboard(host, {
        folderPath: current,
        items: listFolderItems(current, vm?.getVaultIndex?.() ?? null),
        onOpenFile: openListedFile,
        onOpenFolder: (path) => { current = path; draw(); },
        onUp: canUp ? () => { current = parent; draw(); } : undefined,
        onRename: (row, item) => startInlineRename(row, item.path, vaultId),
        onMove: (source, targetPath, targetType) => {
          const dest = resolveDropTarget(targetPath, targetType, source);
          if (!dest) return;
          void moveNode(source, dest, _panelContainer);
        },
        onContextMenu: (event, item, row) => {
          const x = event.clientX;
          const y = event.clientY;
          if (item.kind === "directory") {
            showContextMenu(
              buildDirContextMenuItems(row, item.path, vaultId, _lastFolderViewSet.has(item.path)),
              x,
              y,
            );
            return;
          }
          void layoutFlagForMenu(item.path).then((hasLayout) => {
            showContextMenu(
              [
                ...rowActionItems(item.path, vaultId, hasLayout),
                { separator: true, label: "", handler: null },
                ...buildFileContextMenuItems(row, item.path, vaultId),
              ],
              x,
              y,
            );
          });
        },
      });
    };
    rememberPlaceView(host, draw);
    draw();
  });
}

/** Pin canvas in the content area. Cards are the pinned markdown notes. */
function openPinCanvas(): void {
  const openTab = _api?.openCustomRenderTab;
  if (typeof openTab !== "function") return;
  const vaultId = activeVaultId();
  openTab("Pins", (host) => {
    const draw = (): void => {
      renderPinCanvas(host, {
        paths: Array.from(_pinnedPaths).filter(isNotePath),
        layout: _pinLayouts,
        loadPreview: readNotePreview,
        onOpen: openListedFile,
        onLayout: (layout) => {
          _pinLayouts = layout;
          if (vaultId) scheduleSettingsSave(vaultId);
        },
      });
    };
    rememberPlaceView(host, draw);
    draw();
  });
}

function makePanelDescriptor(): SidebarPanelDescriptor {
  return {
    id: PANEL_ID,
    title: "Files",
    side: "left",
    defaultWidth: 240,
    icon: `<svg xmlns="http://www.w3.org/2000/svg" height="16" viewBox="0 0 24 24" width="16" fill="currentColor"><path d="M13 12h7v1.5h-7zm0-2.5h7V11h-7zm0 5h7V16h-7zM21 4H3C1.9 4 1 4.9 1 6v13c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm-10 15H3V6h8v13zm10 0h-8V6h8v13z"/></svg>`,

    render(container: HTMLElement): void {
      _panelContainer = container;
      _treeEl = null;
      _searchEl = null;
      /*
       * refreshVaultData() is the sole driver of all renderPanel() calls. The
       * _treeEl reference is null here (it is set inside renderPanel → buildTreeUl),
       * so calling updateActiveFileHighlight() at this point would be a no-op because
       * updateActiveFileHighlight() guards on `if (!_treeEl) return`. We therefore
       * omit the call here and rely on the highlight being applied correctly inside
       * buildNodeEl() during the renderPanel() that refreshVaultData() triggers
       * (LOW-1 fix from Step 02a code review).
       */
      void refreshVaultData();
    },

    destroy(container: HTMLElement): void {
      /* Clear DOM before nulling refs — prevents listener leaks (HIGH-1) */
      container.innerHTML = "";
      _panelContainer = null;
      _treeEl = null;
      _searchEl = null;
    },

    headerActions: [
      {
        id: "file-browser-search-btn",
        icon: "",
        iconHTML: `<svg width="13" height="13" viewBox="0 0 14 14" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="5.5" cy="5.5" r="4" stroke="currentColor" stroke-width="1.4"/><line x1="8.7" y1="8.7" x2="12.5" y2="12.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`,
        title: "Search files",
        onClick: toggleSearch,
      },
      {
        /* ⋯ (horizontal ellipsis) matches the spec icon for panel menus */
        id: "file-browser-manage-vaults-btn",
        icon: "⋯",
        title: "Manage Vaults",
        onClick: () => openManageVaultsModal(),
      },
      {
        id: "file-browser-folder-dashboard",
        icon: "",
        iconHTML: `<svg width="13" height="13" viewBox="0 0 14 14" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="1" y="1" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="8" y="1" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="1" y="8" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="8" y="8" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.3"/></svg>`,
        title: "Browse folder",
        onClick: () => openFileDashboard(),
      },
      {
        id: "file-browser-pin-canvas",
        icon: "",
        iconHTML: ICON_PIN,
        title: "Pin canvas",
        onClick: () => openPinCanvas(),
      },
    ],
  };
}

const plugin = {
  id: PLUGIN_ID,
  name: "File Browser",
  version: "1.0.0",
  description: "Browse and open files in the active vault",
  detail:
    "Shows the active vault's file tree in the left sidebar. Supports " +
    "fuzzy search, expand/collapse directories, and active-file highlighting.",
  sidebarPanelId: PANEL_ID,

  onEnable(api: MarkablePluginAPI): void {
    _enabled = true;
    _api = api;

    injectFileBrowserCSS();

    /*
     * step_05: Register the window global so external entry points (Plugin Panel
     * button, vault-manage keybinding) can open the Manage Vaults modal without
     * a direct import dependency on this module. Follows the __MARKABLE_COMMAND_BAR_OPEN__
     * pattern used by other plugins.
     */
    (window as any).__MARKABLE_OPEN_MANAGE_VAULTS__ = openManageVaultsModal;

    /*
     * Expose the folder-selection accessor so the multi-file find widget can
     * read the currently selected folder path synchronously at search time.
     * The pull model (accessor) is used instead of a DOM event because the
     * find widget needs the path at query dispatch time, not reactively.
     *
     * Follows the __MARKABLE_OPEN_MANAGE_VAULTS__ pattern (AD decision in
     * docs/specs/multi-file-find-replace/00_index.md).
     */
    (window as any).__MARKABLE_FILE_BROWSER__ = {
      /**
       * Returns the absolute path of the folder currently highlighted in the
       * file-browser sidebar, or null if no folder is selected or if the
       * plugin is disabled.
       */
      getSelectedFolderPath(): string | null {
        return _selectedFolderPath;
      },

      /**
       * Expand a directory in the file tree and re-render the panel.
       *
       * Called by subfolder cards in Folder View tabs (FR-21 / AD-10).
       * The path is added to _expandedPaths so the re-render shows the
       * directory as expanded.
       *
       * @param path - Absolute path of the directory to expand.
       */
      expandDirectory(path: string): void {
        if (!_enabled) return;
        _expandedPaths.add(path);
        // Persist the updated expanded state on the debounce timer.
        const vaultManager = (window as any).__MARKABLE_VAULT_MANAGER__;
        const activeVault = vaultManager?.getActiveVault?.();
        if (activeVault?.id) scheduleSettingsSave(activeVault.id);
        renderPanel();
      },
    };

    // Register __MARKABLE_OPEN_FOLDER_VIEW_TAB__ so renderer.ts and main.ts can
    // call openFolderViewTab without a direct import (circular dep guard AD-10).
    // Accepts optional second argument: viewFilePath for non-_folder.md view files.
    (window as any).__MARKABLE_OPEN_FOLDER_VIEW_TAB__ = openFolderViewTab;
    (window as any).__MARKABLE_OPEN_DASHBOARD__ = openDashboard;

    setupVaultSubscriptions((window as any).__MARKABLE_VAULT_MANAGER__);

    /*
     * FR-29 Trigger C — Smart folder created/edited via the filter editor.
     *
     * Registers the commit-draft callback so that when the user saves the
     * filter editor, the new or updated SmartFolderDef is persisted and an
     * eager re-evaluation is triggered. Uses the registerCommitDraftCallback
     * pattern (decouples index.ts from the plugin's module-level state).
     */
    registerCommitDraftCallback(async (mode, draft) => {
      const vaultManager = (window as any).__MARKABLE_VAULT_MANAGER__;
      const activeVault: VaultEntry | null = vaultManager?.getActiveVault?.() ?? null;
      if (!activeVault) return;
      if (mode === "create") {
        _smartFolders = [..._smartFolders, draft];
      } else {
        const idx = _smartFolders.findIndex(d => d.id === draft.id);
        if (idx >= 0) {
          _smartFolders = [..._smartFolders];
          _smartFolders[idx] = draft;
        } else {
          _smartFolders = [..._smartFolders, draft];
        }
      }
      scheduleSettingsSave(activeVault.id);
      await triggerEvaluation();
      renderPanel();
    });

    api.registerSidebarPanel(makePanelDescriptor());

    /* Capture the search toggle button reference after the sidebar renders it */
    setTimeout(() => {
      _searchToggleBtn = document.getElementById("file-browser-search-btn") as HTMLButtonElement | null;
    }, 0);

    /* Tab-change via custom event (clean path) */
    _tabChangedListener = () => onTabChanged();
    window.addEventListener("markable-tab-changed", _tabChangedListener);

    /*
     * Polling fallback (500ms) for tab changes that bypass the event bus
     * (e.g. wiki-link navigation that calls openFile directly).
     */
    _pollTimer = setInterval(() => {
      if (!_enabled) return;
      const currentFile = (window as any).__MARKABLE_CURRENT_FILE__ as string | null;
      if (currentFile !== _lastKnownFile) {
        _lastKnownFile = currentFile;
        updateActiveFileHighlight();
      }
    }, 500);

    /* Start the file-system watcher for the active vault (Step 02b) */
    void syncFsWatcher();
  },

  onDisable(api: MarkablePluginAPI): void {
    _enabled = false;

    /* step_05: Unregister the window global so the button is unreachable while disabled */
    (window as any).__MARKABLE_OPEN_MANAGE_VAULTS__ = null;

    /*
     * Null the file-browser global and clear the folder path so any retained
     * accessor references return null after disable (FS-4).
     */
    (window as any).__MARKABLE_FILE_BROWSER__ = null;
    _selectedFolderPath = null;

    /* Close any open context menu so it doesn't linger after disable */
    closeContextMenu();

    /* Stop the file-system watcher (Step 02b) */
    void syncFsWatcher();

    /* Unsubscribe from vault-manager event bus */
    const vaultManager = (window as any).__MARKABLE_VAULT_MANAGER__;
    if (vaultManager) {
      if (_vaultChangedCb) vaultManager.offVaultChanged?.(_vaultChangedCb);
      if (_indexUpdatedCb) vaultManager.offIndexUpdated?.(_indexUpdatedCb);
    }
    _vaultChangedCb = null;
    _indexUpdatedCb = null;

    /* Unregister sidebar panel */
    api.unregisterSidebarPanel(PANEL_ID);
    _searchToggleBtn = null;
    _searchVisible = false;

    /* Remove event listeners */
    if (_tabChangedListener) {
      window.removeEventListener("markable-tab-changed", _tabChangedListener);
      _tabChangedListener = null;
    }

    /* Cancel timers */
    if (_pollTimer !== null) { clearInterval(_pollTimer); _pollTimer = null; }
    if (_searchTimer !== null) { clearTimeout(_searchTimer); _searchTimer = null; }
    if (_settingsSaveTimer !== null) { clearTimeout(_settingsSaveTimer); _settingsSaveTimer = null; }
    if (_fsDebounceTimer !== null) { clearTimeout(_fsDebounceTimer); _fsDebounceTimer = null; }

    /* Remove CSS */
    removeFileBrowserCSS();

    /* Reset all module-level state */
    _api = null;
    _panelContainer = null;
    _treeEl = null;
    _searchEl = null;
    _searchQuery = "";
    _currentTree = [];
    _smartFolders = [];
    _isLoading = false;
    _expandedPaths = new Set();
    _pinnedPaths = new Set();
    _bookmarkPaths = new Set();
    _pinItems = [];
    _bookmarkItems = [];
    _pinsCollapsed = false;
    _bookmarksCollapsed = false;
    _pinLayouts = {};
    _placeRefresh = [];
    _lastKnownFile = null;
    _contextMenu = null;
    _contextMenuDismiss = null;
    _contextMenuEscHandler = null;
    _fsDebounceTimer = null;
    if (_treeRefreshTimer !== null) { clearTimeout(_treeRefreshTimer); _treeRefreshTimer = null; }
    _loadedVaultId = null;
    _activeDragPath = null;
    _lastFolderViewSet = new Set();
    // EC-15: null out the global so renderer card handlers become no-ops after
    // disable. The registry no longer exists (deleted in tab.ts refactor).
    (window as any).__MARKABLE_OPEN_FOLDER_VIEW_TAB__ = null;
    (window as any).__MARKABLE_OPEN_DASHBOARD__ = null;
    /* _selectedFolderPath is already cleared above (after nulling the global). */
  },
};

// ── Test accessor ─────────────────────────────────────────────────────────────

/**
 * Testing-only accessor for module-level state.
 *
 * Allows unit tests to directly inspect and manipulate private state variables
 * without going through the full plugin lifecycle. Never use this in production
 * code outside of the test suite.
 */
export const _testing = {
  /** Set the panel container DOM element. */
  setPanelContainer(el: HTMLElement | null): void {
    _panelContainer = el;
  },
  /** Get the panel container (for assertions). */
  getPanelContainer(): HTMLElement | null {
    return _panelContainer;
  },
  /** Set the tree <ul> element. */
  setTreeEl(el: HTMLElement | null): void {
    _treeEl = el;
  },
  /** Get the tree <ul> element. */
  getTreeEl(): HTMLElement | null {
    return _treeEl;
  },
  /** Get the search input element. */
  getSearchEl(): HTMLInputElement | null {
    return _searchEl;
  },
  /** Set the search query. */
  setSearchQuery(q: string): void {
    _searchQuery = q;
  },
  /** Get the current search query. */
  getSearchQuery(): string {
    return _searchQuery;
  },
  /** Set the loading state flag. */
  setIsLoading(v: boolean): void {
    _isLoading = v;
  },
  /** Get the loading state flag. */
  getIsLoading(): boolean {
    return _isLoading;
  },
  /** Set the current tree. */
  setCurrentTree(nodes: TreeNode[]): void {
    _currentTree = nodes;
  },
  /** Get the current tree. */
  getCurrentTree(): TreeNode[] {
    return _currentTree;
  },
  /** Set expanded paths. */
  setExpandedPaths(paths: Set<string>): void {
    _expandedPaths = paths;
  },
  /** Get expanded paths. */
  getExpandedPaths(): Set<string> {
    return _expandedPaths;
  },
  /** Set pinned paths. */
  setPinnedPaths(paths: Set<string>): void {
    _pinnedPaths = paths;
  },
  /** Get pinned paths. */
  getPinnedPaths(): Set<string> {
    return _pinnedPaths;
  },
  /** Set bookmarked paths for the active vault. */
  setBookmarkPaths(paths: Set<string>): void {
    _bookmarkPaths = paths;
  },
  /** Get bookmarked paths. */
  getBookmarkPaths(): Set<string> {
    return _bookmarkPaths;
  },
  /** Expose buildPinnedSection for testing. */
  buildPinnedSection,
  /** Expose pinPath for testing. */
  pinPath,
  /** Expose unpinPath for testing. */
  unpinPath,
  /** Directly call renderPanel for testing. */
  renderPanel,
  /** Directly call updateActiveFileHighlight for testing. */
  updateActiveFileHighlight,
  /** Expose renderEmptyState for variant testing. */
  renderEmptyState,
  /** Check whether CSS is injected. */
  isCSSInjected(): boolean {
    return typeof document !== "undefined" && !!document.getElementById(STYLE_ID);
  },
  /** Set the enabled flag (needed by tests that call refreshVaultData directly). */
  setEnabled(v: boolean): void {
    _enabled = v;
  },
  /** Get the enabled flag. */
  getEnabled(): boolean {
    return _enabled;
  },
  /** Expose startInlineRename for testing. */
  startInlineRename,
  /** Expose startVaultInlineRename for testing (step_03). */
  startVaultInlineRename,
  /** Expose openNewVaultModal for testing (step_01). */
  openNewVaultModal,
  /** Expose buildVaultContextMenuItems for testing (step_04). */
  buildVaultContextMenuItems,
  /** Expose buildFileContextMenuItems for testing. */
  buildFileContextMenuItems,
  /** Pin, bookmark, and page layout for the row add-circle menu. */
  rowActionItems,
  /** Expose buildDirContextMenuItems for context-menu integration tests (step_06). */
  buildDirContextMenuItems,
  /** Expose handleContextMenu for EC-24 (smart folder exclusion) tests (step_06). */
  handleContextMenu,
  /** Expose createFolderViewFile for context-menu integration tests (step_06). */
  createFolderViewFile,
  /** Expose resetFolderViewFile for reset behaviour tests. */
  resetFolderViewFile,
  /** Expose FOLDER_VIEW_STARTER so tests can assert the exact template content. */
  FOLDER_VIEW_STARTER,
  /** Set _lastFolderViewSet for context-menu integration tests (step_06). */
  setLastFolderViewSet(s: Set<string>): void {
    _lastFolderViewSet = s;
  },
  /** Get _lastFolderViewSet for context-menu integration tests (step_06). */
  getLastFolderViewSet(): Set<string> {
    return _lastFolderViewSet;
  },
  /** Expose showInlineCreateInput for testing. */
  showInlineCreateInput,
  /** Expose showInlineFolderCreateInput for testing. */
  showInlineFolderCreateInput,
  /** Expose buildInlineInputNode for testing. */
  buildInlineInputNode,
  /** Expose attachDragDropListeners for drag-to-move tests (step_02b). */
  attachDragDropListeners,
  /** Expose buildNodeEl for testing (step_02). */
  buildNodeEl,
  /** Expose attachVaultUnmountListener for testing (step_02). */
  attachVaultUnmountListener,
  /** Expose attachNodeListeners for split-click tests (step_03). */
  attachNodeListeners,
  /** Expose buildActivateHandler for split-click tests (step_03). */
  buildActivateHandler,
  /** Expose handleFsEvent for watcher debounce testing. */
  handleFsEvent,
  /**
   * Return the current _indexUpdatedCb closure so tests can invoke it directly
   * (EC-06 positive path, EC-12 null-guard).  Null until setupVaultSubscriptions
   * has been called.
   */
  getIndexUpdatedCb(): ((event: VaultFileChangedEvent) => void) | null {
    return _indexUpdatedCb;
  },
  /**
   * Expose setupVaultSubscriptions so tests can populate _indexUpdatedCb
   * without triggering the full onEnable lifecycle.
   */
  setupVaultSubscriptions,
  // ── Step 01 — Smart Folders settings helpers (exposed for unit tests) ─────
  /** Validate a single raw SmartFolderDef (EC-08, NFR-06). */
  sanitizeDef,
  /** Validate the full raw smartFolders record. */
  sanitizeAll,
  /** Generate a unique sf-prefixed Smart Folder ID (AD-3). */
  generateSmartFolderId,
  /** Load Smart Folders for a vault from settings (EC-02). */
  loadSmartFolders,
  /** Persist Smart Folders for a vault, preserving sibling keys. */
  saveSmartFolders,
  /** Get the current _smartFolders array (for testing step_01 wiring). */
  getSmartFolders(): SmartFolderDef[] {
    return _smartFolders;
  },
  /** Get the current context menu element (null when none is open). */
  getContextMenu(): HTMLElement | null {
    return _contextMenu;
  },
  /** Expose closeContextMenu for testing. */
  closeContextMenu,
  /** Color-dot menu for a bookmark or pin. */
  openPlaceMenu: showPlaceMenu,
  bookmarkPath,
  getBookmarkItems(): PlaceEntry[] {
    return _bookmarkItems;
  },
  /**
   * Expose showContextMenu for testing (EC-VUX-06: verify context menu is closed
   * when unmount button is clicked while the menu is open).
   */
  showContextMenu,
  /** Get the FS debounce timer handle (null when no pending event). */
  getFsDebounceTimer(): ReturnType<typeof setTimeout> | null {
    return _fsDebounceTimer;
  },

  /**
   * Directly set the module-level _selectedFolderPath variable.
   *
   * Used by tests to verify that getSelectedFolderPath() returns a non-null
   * path (FS-6). In production code, this variable is only written by the
   * folder-selection handler; the _testing accessor is the only way to set
   * it directly without simulating a full DOM interaction.
   *
   * @param path - The path to set, or null to clear the selection.
   */
  setSelectedFolderPath(path: string | null): void {
    _selectedFolderPath = path;
  },

  /**
   * Read the current _selectedFolderPath directly (mirrors the public
   * getSelectedFolderPath accessor but available before onEnable).
   */
  getSelectedFolderPath(): string | null {
    return _selectedFolderPath;
  },

  // ── Step 07 — Eager evaluation trigger & testing helpers ──────────────────

  /**
   * Expose triggerEvaluation for integration tests.
   *
   * Allows tests to manually trigger a re-evaluation pass without simulating
   * vault events. Returns the same Promise as the production function.
   */
  triggerEvaluation,

  /**
   * Directly seed the module-level _smartFolders array.
   *
   * Used by integration tests to set up smart folder state without going
   * through the full loadSmartFolders → settings persistence path.
   *
   * @param defs - The SmartFolderDef[] to set as the active smart folders.
   */
  seedSmartFolders(defs: SmartFolderDef[]): void {
    _smartFolders = defs;
  },

  /**
   * Directly set the module-level _panelContainer for testing.
   *
   * Allows integration tests to set a container before calling renderPanel()
   * without having to go through the full sidebar panel lifecycle.
   *
   * @param container - The HTMLElement to use as the panel container.
   */
  setContainer(container: HTMLElement | null): void {
    _panelContainer = container;
  },

};

export default plugin;
