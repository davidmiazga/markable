/**
 * knowledge-graph.plugin.ts
 *
 * IIFE plugin: Knowledge Graph sidebar panel for Markable 2.0.
 *
 * Renders a D3 force-directed SVG graph of notes and wiki-link connections
 * in the active vault. Features:
 *   - Node circles scaled by connection count (hub notes are larger).
 *   - Edge lines with directional arrows; bidirectional edges are thicker.
 *   - Ghost nodes (dashed outline) for broken wiki-link targets.
 *   - Click a node → open that note in the editor.
 *   - Hover a node → tooltip, and light that note plus its linked notes
 *     (rest of the graph dims), matching Obsidian's graph hover.
 *   - Drag a node → pin it at the dragged position (click again to unpin).
 *   - Mouse-wheel / two-finger zoom + pan. The camera frames every node
 *     when the layout settles, and again on a double-click of the background.
 *   - Sidebar controls are an arrow (opens the content-area graph) and a
 *     bottom add-on for search and filters. Zoom is the trackpad. Fit is
 *     only on the large graph.
 *   - Vault / Open note mode. Open note depth is 1, 2, or 3 links.
 *   - Filters: hide orphans; show or hide tag nodes.
 *   - Notes are colored by their folder. Labels stay hidden until hover
 *     or until the view is zoomed in.
 *   - Layout persisted per vault in plugin settings.
 *   - Incremental updates on index changes without full graph rebuild.
 *
 * IIFE constraints:
 *   - D3 packages are bundled by Rollup at build time (they are NOT in the
 *     @codemirror/* external list, so Rollup includes them in the IIFE output).
 *   - No @codemirror/* imports (those are externals).
 *   - Vault state via window.__MARKABLE_VAULT_MANAGER__.
 *   - Tab navigation via window.__MARKABLE_TAB_MANAGER__.
 *   - CSS injected as <style id="knowledge-graph-css"> in onEnable, removed in onDisable.
 *
 * @module knowledge-graph.plugin
 */

// D3 sub-package imports — Rollup bundles these into the IIFE at build time.
import { forceSimulation, forceManyBody, forceLink, forceCenter, forceCollide } from "d3-force";
import { select } from "d3-selection";
import { zoom, zoomIdentity } from "d3-zoom";
import { drag } from "d3-drag";

// Type-only imports — erased by tsc, safe for IIFE context.
import type { MarkablePluginAPI } from "../markable-plugin-api";
import type { VaultEntry, VaultFileChangedEvent, VaultIndexEntry } from "../../lib/vault-types";
import type { SidebarPanelDescriptor } from "../markable-plugin-api";

// Pure utility modules — bundled inline by Rollup.
import {
  buildViewGraphData,
  getHoverHighlightIds,
  mergeNodeUpdate,
  type GraphNode,
  type GraphEdge,
  type GraphData,
  type GraphViewMode,
  type GraphFilterOptions,
} from "./graph-builder";

import {
  serializeLayout,
  applyPersistedLayout,
  isLayoutValid,
  type PersistedLayout,
} from "./graph-layout";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Style tag id — used to guard against duplicate injection. */
const STYLE_ID = "knowledge-graph-css";

/** Simulation alpha decay for smooth initial layout. */
const ALPHA_DECAY_NORMAL = 0.02;

/** Faster alpha decay when node count is high (> 300). */
const ALPHA_DECAY_FAST = 0.05;

/** Max elapsed milliseconds before the simulation is force-stopped (FR-03.3). */
const SIM_MAX_MS = 5000;

/** Minimum node radius in pixels. */
const NODE_MIN_R = 5;

/** Maximum node radius in pixels. */
const NODE_MAX_R = 18;

/** Zoom level at which every label becomes visible. Below this, only the hovered note is labeled. */
const LABEL_ZOOM_THRESHOLD = 1;

/** Folder colors. Root notes share the first color; each folder name hashes into the rest. */
const FOLDER_COLORS = ["#6b93e0", "#3d9a6a", "#d4a017", "#c46bdb", "#d4766a", "#3aa6a0", "#7a8cff"];

/** Debounce ms for layout save after drag end. */
const SAVE_DEBOUNCE_MS = 2000;

/** Search input debounce ms. */
const SEARCH_DEBOUNCE_MS = 150;

// ── Inline CSS ────────────────────────────────────────────────────────────────

/*
 * The full style rules also live in knowledge-graph.css for authoring.
 * This string is a verbatim copy injected at runtime so the IIFE is
 * self-contained (no runtime <link> dependency).
 */
const KNOWLEDGE_GRAPH_CSS = `
.graph-panel { display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--ui-font); }
.graph-expand { position: absolute; z-index: 5; top: 6px; right: 6px; width: 28px; height: 28px; padding: 0; border: none; border-radius: 6px; background: transparent; color: var(--muted-text, var(--text-muted)); cursor: pointer; display: flex; align-items: center; justify-content: center; }
.graph-expand:hover { color: var(--text-color); background: var(--button-hover-bg, var(--bg-tertiary)); }
.graph-expand svg, .graph-hud-btn svg { display: block; }
.graph-addon { position: relative; display: flex; align-items: center; gap: 2px; height: 32px; padding: 0 4px; flex-shrink: 0; border-top: 1px solid var(--border-color, rgba(128,128,128,.18)); }
.graph-hud-btn { background: transparent; border: none; border-radius: 6px; width: 26px; height: 26px; padding: 0; cursor: pointer; color: var(--muted-text, var(--text-muted)); display: flex; align-items: center; justify-content: center; }
.graph-hud-btn:hover, .graph-hud-btn.is-active { background: var(--button-hover-bg, var(--bg-tertiary)); color: var(--text-color); }
.graph-fit { margin-left: auto; border: none; background: transparent; color: var(--muted-text, var(--text-muted)); font-family: var(--ui-font); font-size: 11px; height: 26px; padding: 0 8px; border-radius: 6px; cursor: pointer; }
.graph-fit:hover { color: var(--text-color); background: var(--button-hover-bg, var(--bg-tertiary)); }
.graph-search { display: none; flex: 1; min-width: 0; background: var(--input-bg, var(--bg-secondary)); border: 1px solid var(--input-border, var(--border-color)); border-radius: 6px; padding: 3px 8px; font-family: var(--ui-font); font-size: 12px; color: var(--text-color); }
.graph-search.is-open { display: block; }
.graph-search:focus { outline: none; border-color: var(--accent-color); }
.graph-filter-menu { display: none; position: absolute; z-index: 6; left: 8px; bottom: calc(100% + 4px); width: 168px; padding: 8px; background: var(--menu-bg, var(--bg-secondary)); border: 1px solid var(--border-color, rgba(128,128,128,.25)); border-radius: 8px; box-shadow: 0 2px 8px var(--shadow-color, rgba(0,0,0,.12)); }
.graph-filter-menu.is-open { display: flex; flex-direction: column; gap: 8px; }
.graph-mode-toggle { display: flex; border: 1px solid var(--border-color, rgba(128,128,128,.2)); border-radius: 4px; overflow: hidden; }
.graph-mode-btn { flex: 1; background: transparent; border: none; padding: 4px 6px; font-family: var(--ui-font); font-size: 11px; color: var(--muted-text, var(--text-muted)); cursor: pointer; }
.graph-mode-btn.is-active { background: var(--button-hover-bg, var(--bg-tertiary)); color: var(--text-color); font-weight: 600; }
.graph-depth { display: flex; align-items: center; gap: 6px; font-family: var(--ui-font); font-size: 11px; color: var(--muted-text, var(--text-muted)); }
.graph-depth[hidden] { display: none; }
.graph-depth input { flex: 1; min-width: 0; }
.graph-filter-menu label { display: flex; align-items: center; gap: 6px; font-family: var(--ui-font); font-size: 11px; color: var(--text-color); cursor: pointer; user-select: none; }
.graph-filter-menu input[type="checkbox"] { margin: 0; }
.graph-container { flex: 1; position: relative; overflow: hidden; }
.graph-svg { width: 100%; height: 100%; display: block; }
.graph-node { cursor: pointer; transition: opacity 0.15s ease; }
.graph-node-ghost { cursor: default; transition: opacity 0.15s ease; }
.graph-node-tag { cursor: default; }
.node-selected { stroke: var(--accent-color) !important; stroke-width: 2.5px !important; stroke-dasharray: none !important; }
.graph-node-dimmed, .graph-edge-dimmed, .graph-label-dimmed { opacity: 0.15; }
.graph-node-lit, .graph-edge-lit, .graph-label-lit { opacity: 1; }
.graph-edge { pointer-events: none; transition: opacity 0.15s ease; }
.graph-label { font-size: 11px; font-family: var(--ui-font); fill: var(--text-color); pointer-events: none; opacity: 0; transition: opacity 0.15s ease; user-select: none; }
.graph-labels-visible .graph-label { opacity: 0.92; }
.graph-labels-visible .graph-label-dimmed { opacity: 0.15; }
.graph-label-lit { opacity: 1; }
.graph-tooltip { position: absolute; background: var(--tooltip-bg, var(--menu-bg, var(--bg-secondary))); border: 1px solid var(--border-color, rgba(128,128,128,.2)); border-radius: 6px; padding: 8px 12px; font-family: var(--ui-font); font-size: 12px; pointer-events: none; z-index: 100; max-width: 200px; color: var(--text-color); line-height: 1.5; box-shadow: 0 2px 8px var(--shadow-color, rgba(0,0,0,.12)); }
.graph-tooltip strong { display: block; font-weight: 600; margin-bottom: 2px; }
.graph-tooltip span, .graph-tooltip em { display: block; color: var(--muted-text, var(--text-muted)); font-size: 11px; }
.graph-loading, .graph-empty, .graph-empty-vault, .graph-empty-local { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; padding: 24px; color: var(--muted-text, var(--text-muted)); font-family: var(--ui-font); font-size: 13px; line-height: 1.6; gap: 8px; pointer-events: none; }
.graph-no-connections { position: absolute; left: 16px; right: 16px; top: 50%; transform: translateY(-50%); text-align: center; background: none; border: none; padding: 0; font-family: var(--ui-font); font-size: 12px; line-height: 1.5; color: var(--muted-text, var(--text-muted)); pointer-events: none; white-space: normal; z-index: 4; }
.graph-stage { height: 100%; min-height: 0; display: flex; flex-direction: column; }
.graph-stage .graph-container { flex: 1; min-height: 0; }
body.has-custom-tab #custom-tab-host:has(.graph-stage) { padding: 0; overflow: hidden; display: flex; flex-direction: column; }
`;

// ── Module-level state ────────────────────────────────────────────────────────

/** Currently active API reference (set during onEnable, cleared on onDisable). */
let _api: MarkablePluginAPI | null = null;

/** The DOM container the panel is rendered into (set in render, cleared in destroy). */
let _panelContainer: HTMLElement | null = null;

/** Content-area graph, when the arrow has opened it. */
let _stageRoot: HTMLElement | null = null;

/** While opening the content-area graph, paint that surface instead of the sidebar. */
let _forceRoot: HTMLElement | null = null;

/** D3 force simulation instance. */
let _simulation: ReturnType<typeof forceSimulation> | null = null;

/** Current graph data snapshot (what the SVG is rendering). */
let _graphData: GraphData = { nodes: [], edges: [] };

/** Vault graph vs local (open-note) graph. */
let _viewMode: GraphViewMode = "vault";

/** Display filters (orphans / tags). */
let _filters: GraphFilterOptions = { hideOrphans: false, showTags: false };

/** Open-note hop count. 1, 2, or 3. */
let _localDepth = 1;

/** Live zoom behaviour so the HUD buttons can scale without rebinding. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _zoomBehavior: any = null;

/** Live SVG selection used to apply a zoom transform. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _svgSelection: any = null;

/** True after the person pans or zooms, so the camera stops reframing. */
let _userAdjustedZoom = false;

/** Closes search and the filter menu when a click lands outside them. */
let _popoverListener: ((event: PointerEvent) => void) | null = null;

/** Last known open-note path (for local mode + tab-change detection). */
let _activeFilePath: string | null = null;

/** Tab-changed listener registered on window. */
let _tabChangedListener: (() => void) | null = null;

/**
 * Live node array mutated by D3 force simulation.
 *
 * `renderGraph` creates a shallow copy of `_graphData.nodes` and passes it
 * to `forceSimulation`. D3 mutates x/y/vx/vy on that copy directly. This
 * module-level reference points to that D3-mutated copy so that
 * `saveLayoutDebounced` can read the live positions. Reset to [] after
 * simulation teardown or plugin disable.
 */
let _simNodes: GraphNode[] = [];

/**
 * Vault manager from window global.
 * Typed as `any` because the window global is set at runtime and the IIFE
 * has no compile-time knowledge of the vault-manager module's export shape.
 * The consumed API surface is: getActiveVault(), getVaultIndex(),
 * onVaultChanged(), offVaultChanged(), onIndexUpdated(), offIndexUpdated().
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _vaultManager: any = null;

/** Settings loaded during onEnable (stores persisted layouts). */
let _settings: Record<string, unknown> = {};

/** Timer handle for the simulation time cap (FR-03.3). */
let _simTimeCapHandle: ReturnType<typeof setTimeout> | null = null;

/** Whether the panel is currently shown (used to decide whether to animate). */
let _panelVisible = false;

/** Handlers stored so we can unsubscribe them in onDisable. */
let _handleVaultChanged: ((vault: VaultEntry | null) => void) | null = null;
let _handleIndexUpdated: ((event: VaultFileChangedEvent) => void) | null = null;

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Sanitize HTML special characters to prevent XSS in tooltip innerHTML.
 * Used for all user-provided strings in the tooltip.
 *
 * @param s - Raw string to escape.
 * @returns HTML-safe string.
 */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Create a debounced version of a function.
 * Calls fn at most once per `wait` milliseconds regardless of how many times
 * it is invoked. The final invocation within the quiet period fires.
 *
 * @param fn   - Function to debounce.
 * @param wait - Quiet period in milliseconds.
 * @returns Debounced function.
 */
function debounce<T extends (...args: unknown[]) => void>(fn: T, wait: number): T {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return function (this: unknown, ...args: unknown[]) {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn.apply(this, args); }, wait);
  } as T;
}

/**
 * Calculate the radius for a graph node based on its connection count.
 * Uses sqrt scaling to avoid hub nodes dominating the visual space.
 * Range: [NODE_MIN_R, NODE_MAX_R].
 *
 * @param node - The GraphNode to calculate radius for.
 * @returns Radius in pixels.
 */
function nodeRadius(node: GraphNode): number {
  return Math.max(NODE_MIN_R, Math.min(NODE_MAX_R, NODE_MIN_R + Math.sqrt(node.connectionCount) * 2));
}

/**
 * Color a note by the folder it lives in. Notes in the vault root share one color.
 * Ghosts and tags keep their own treatment in the renderer.
 */
function folderColor(path: string): string {
  const parts = path.split("/").filter((part) => part.length > 0);
  const folder = parts.length >= 2 ? parts[parts.length - 2] : "";
  if (!folder) return FOLDER_COLORS[0];
  let hash = 0;
  for (const ch of folder) hash = (hash * 33 + ch.charCodeAt(0)) >>> 0;
  return FOLDER_COLORS[hash % FOLDER_COLORS.length];
}

/**
 * Zoom transform that fits every node inside the panel, with padding.
 * Scale is capped so a single note does not fill the panel.
 */
function frameTransform(nodes: GraphNode[], width: number, height: number) {
  const pad = 28;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    const x = node.x ?? 0;
    const y = node.y ?? 0;
    const r = nodeRadius(node) + 8;
    minX = Math.min(minX, x - r);
    maxX = Math.max(maxX, x + r);
    minY = Math.min(minY, y - r);
    maxY = Math.max(maxY, y + r);
  }
  if (!Number.isFinite(minX) || width < 40 || height < 40) return zoomIdentity;
  const boundsWidth = Math.max(maxX - minX, 1);
  const boundsHeight = Math.max(maxY - minY, 1);
  const scale = Math.max(
    0.05,
    Math.min((width - pad * 2) / boundsWidth, (height - pad * 2) / boundsHeight, 1.6)
  );
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  return zoomIdentity.translate(width / 2 - cx * scale, height / 2 - cy * scale).scale(scale);
}

/** Frame the current nodes unless the person has already moved the camera. */
function frameGraph(): void {
  if (_userAdjustedZoom || !_zoomBehavior || !_svgSelection) return;
  const svgEl = _svgSelection.node() as SVGSVGElement | null;
  if (!svgEl) return;
  const next = frameTransform(_simNodes, svgEl.clientWidth || 300, svgEl.clientHeight || 400);
  _svgSelection.transition().duration(350).call(_zoomBehavior.transform, next);
}

/**
 * Position a tooltip so it stays within the panel's viewport.
 * Default position is (clientX + 12, clientY - 8). If the tooltip would
 * overflow the panel's right or bottom edge, it is nudged inward.
 *
 * @param tooltip   - The tooltip element to position.
 * @param clientX   - Mouse x coordinate (from the event).
 * @param clientY   - Mouse y coordinate (from the event).
 * @param container - The panel container element used to measure bounds.
 */
function positionTooltip(
  tooltip: HTMLElement,
  clientX: number,
  clientY: number,
  container: HTMLElement
): void {
  const panelRect = container.getBoundingClientRect();
  const ttRect = tooltip.getBoundingClientRect();
  let x = clientX - panelRect.left + 12;
  let y = clientY - panelRect.top - 8;

  // Clamp to avoid right overflow.
  if (x + ttRect.width > panelRect.width) {
    x = panelRect.width - ttRect.width - 8;
  }
  // Clamp to avoid bottom overflow.
  if (y + ttRect.height > panelRect.height) {
    y = panelRect.height - ttRect.height - 8;
  }

  tooltip.style.left = `${Math.max(0, x)}px`;
  tooltip.style.top = `${Math.max(0, y)}px`;
}

/**
 * Simple fuzzy match: returns true if every character in query appears in
 * the target string in order (not necessarily consecutively).
 * Case-insensitive. Used for the search filter.
 *
 * @param target - The string to search within (lowercase).
 * @param query  - The query string (lowercase).
 * @returns True if query characters appear in target in order.
 */
function fuzzyMatch(target: string, query: string): boolean {
  let qi = 0;
  for (let i = 0; i < target.length && qi < query.length; i++) {
    if (target[i] === query[qi]) qi++;
  }
  return qi === query.length;
}

// ── CSS injection ─────────────────────────────────────────────────────────────

/** Inject the plugin's CSS into the document (idempotent). */
function injectCss(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = KNOWLEDGE_GRAPH_CSS;
  document.head.appendChild(style);
}

/** Remove the plugin's CSS from the document. */
function removeCss(): void {
  document.getElementById(STYLE_ID)?.remove();
}

// ── DOM construction ──────────────────────────────────────────────────────────

/**
 * Build the panel DOM structure inside `container`.
 *
 * Returns references to the key elements needed by the rendering and
 * interaction code. This function only creates the skeleton — actual SVG
 * nodes are added in renderGraph().
 *
 * @param container - The sidebar panel container element.
 * @returns An object with references to key DOM elements.
 */
const SEARCH_ICON = `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M15 15 L20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
const FILTER_ICON = `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
const EXPAND_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M7 17 L17 7" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/><path d="M10 7 H17 V14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** The surface that should show the live graph: the content area when it is open, otherwise the sidebar. */
function graphSurface(): HTMLElement | null {
  if (_forceRoot?.isConnected) return _forceRoot;
  if (_stageRoot?.isConnected && document.body.classList.contains("has-custom-tab")) return _stageRoot;
  return _panelContainer;
}

function filterMenuMarkup(): string {
  return `
    <button type="button" class="graph-hud-btn graph-search-toggle" title="Search" aria-label="Search">${SEARCH_ICON}</button>
    <button type="button" class="graph-hud-btn graph-filter-toggle" title="Filters" aria-label="Filters">${FILTER_ICON}</button>
    <input class="graph-search" placeholder="Search notes\u2026" type="search" />
    <div class="graph-filter-menu">
      <div class="graph-mode-toggle" role="group" aria-label="Graph scope">
        <button type="button" class="graph-mode-btn" data-mode="vault">Vault</button>
        <button type="button" class="graph-mode-btn" data-mode="local">Open note</button>
      </div>
      <label class="graph-depth" hidden>Depth
        <input type="range" class="graph-depth-slider" min="1" max="3" step="1" value="1" />
        <span class="graph-depth-value">1</span>
      </label>
      <label><input type="checkbox" class="graph-filter-orphans" /> Hide orphans</label>
      <label><input type="checkbox" class="graph-filter-tags" /> Tags</label>
    </div>
  `;
}

function syncFilterControls(container: HTMLElement): void {
  syncModeToggleUi(container);
  const orphans = container.querySelector<HTMLInputElement>(".graph-filter-orphans");
  const tags = container.querySelector<HTMLInputElement>(".graph-filter-tags");
  if (orphans) orphans.checked = _filters.hideOrphans;
  if (tags) tags.checked = _filters.showTags;
  const depthSlider = container.querySelector<HTMLInputElement>(".graph-depth-slider");
  const depthValue = container.querySelector<HTMLElement>(".graph-depth-value");
  if (depthSlider) depthSlider.value = String(_localDepth);
  if (depthValue) depthValue.textContent = String(_localDepth);
}

function buildPanelDom(container: HTMLElement): {
  searchInput: HTMLInputElement;
  graphContainer: HTMLElement;
  svgEl: SVGSVGElement;
  edgesG: SVGGElement;
  nodesG: SVGGElement;
  labelsG: SVGGElement;
  tooltip: HTMLElement;
  loadingEl: HTMLElement;
  emptyEl: HTMLElement;
  emptyVaultEl: HTMLElement;
  emptyLocalEl: HTMLElement;
} {
  // Justification: this function is longer than 30 lines because it builds the
  // complete panel DOM skeleton — mode toggle, filters, SVG with defs/markers,
  // and overlay divs — then returns typed element references. The function is
  // purely declarative (no branching logic).
  container.innerHTML = `
    <div class="graph-panel">
      <div class="graph-container">
        <svg class="graph-svg" width="100%" height="100%">
          <defs>
            <marker id="arrow" markerWidth="6" markerHeight="6"
              refX="5" refY="3" orient="auto" markerUnits="strokeWidth">
              <path d="M0,0 L0,6 L6,3 z" fill="var(--graph-edge-color, rgba(128,128,128,.5))" />
            </marker>
            <marker id="arrow-bidir" markerWidth="6" markerHeight="6"
              refX="1" refY="3" orient="auto-start-reverse" markerUnits="strokeWidth">
              <path d="M0,0 L0,6 L6,3 z" fill="var(--graph-edge-color, rgba(128,128,128,.5))" />
            </marker>
          </defs>
          <g class="graph-g">
            <g class="edges-g"></g>
            <g class="nodes-g"></g>
            <g class="labels-g"></g>
          </g>
        </svg>
        <button type="button" class="graph-expand" title="Open in the content area" aria-label="Open in the content area">${EXPAND_ICON}</button>
        <div class="graph-tooltip" style="display:none"></div>
        <div class="graph-loading" style="display:none">Building graph\u2026</div>
        <div class="graph-empty" style="display:none">No connections yet. Add [[wiki-links]] to connect notes.</div>
        <div class="graph-empty-vault" style="display:none">Activate a vault to see the graph.</div>
        <div class="graph-empty-local" style="display:none">Open a note to see its local graph.</div>
        <div class="graph-no-connections" style="display:none">No connections found. Add [[wiki-links]] to connect notes.</div>
      </div>
      <div class="graph-addon">
        ${filterMenuMarkup()}
      </div>
    </div>
  `;

  return {
    searchInput:   container.querySelector<HTMLInputElement>(".graph-search")!,
    graphContainer: container.querySelector<HTMLElement>(".graph-container")!,
    svgEl:         container.querySelector<SVGSVGElement>(".graph-svg")!,
    edgesG:        container.querySelector<SVGGElement>(".edges-g")!,
    nodesG:        container.querySelector<SVGGElement>(".nodes-g")!,
    labelsG:       container.querySelector<SVGGElement>(".labels-g")!,
    tooltip:       container.querySelector<HTMLElement>(".graph-tooltip")!,
    loadingEl:     container.querySelector<HTMLElement>(".graph-loading")!,
    emptyEl:       container.querySelector<HTMLElement>(".graph-empty")!,
    emptyVaultEl:  container.querySelector<HTMLElement>(".graph-empty-vault")!,
    emptyLocalEl:  container.querySelector<HTMLElement>(".graph-empty-local")!,
  };
}

// ── State overlay helpers ─────────────────────────────────────────────────────

/** Show / hide the named overlay divs. Only one full overlay is visible at a time. */
function showOverlay(
  container: HTMLElement,
  which: "loading" | "empty" | "emptyVault" | "emptyLocal" | "none"
): void {
  const loadingEl    = container.querySelector<HTMLElement>(".graph-loading");
  const emptyEl      = container.querySelector<HTMLElement>(".graph-empty");
  const emptyVault   = container.querySelector<HTMLElement>(".graph-empty-vault");
  const emptyLocal   = container.querySelector<HTMLElement>(".graph-empty-local");
  const noConnEl     = container.querySelector<HTMLElement>(".graph-no-connections");
  const svgEl        = container.querySelector<SVGSVGElement>(".graph-svg");

  if (loadingEl)  loadingEl.style.display  = which === "loading"    ? "flex" : "none";
  if (emptyEl)    emptyEl.style.display    = which === "empty"      ? "flex" : "none";
  if (emptyVault) emptyVault.style.display = which === "emptyVault" ? "flex" : "none";
  if (emptyLocal) emptyLocal.style.display = which === "emptyLocal" ? "flex" : "none";
  // Clear the no-connections notice whenever an overlay changes.
  if (noConnEl)   noConnEl.style.display   = "none";
  if (svgEl)      svgEl.style.visibility   = which === "none" ? "visible" : "hidden";
}

/**
 * Show or hide the "no connections" notice banner (EC-39).
 *
 * This is a non-blocking notice shown over the SVG (not replacing it) when
 * the graph has 2+ nodes but 0 edges. Nodes are still rendered and interactive.
 */
function setNoConnectionsNotice(container: HTMLElement, visible: boolean): void {
  const el = container.querySelector<HTMLElement>(".graph-no-connections");
  if (el) el.style.display = visible ? "flex" : "none";
}

// ── D3 rendering ──────────────────────────────────────────────────────────────

/**
 * Render the full D3 force graph from scratch into the SVG element.
 *
 * This function is the main rendering entry point. It:
 *   1. Reads panel dimensions.
 *   2. Sets up zoom/pan behaviour.
 *   3. Binds node and edge data to SVG elements.
 *   4. Attaches drag, click, and hover handlers.
 *   5. Starts the force simulation.
 *
 * Justification: this function is longer than 30 lines because it coordinates
 * the entire D3 lifecycle — zoom setup, data binding for three element types
 * (edges, nodes, labels), three interaction handlers per node (drag, click,
 * hover), and the simulation tick/end hooks. Splitting into sub-functions would
 * require passing the same 8+ SVG element references to each helper, which is
 * no cleaner. Key sub-operations are marked with inline section comments.
 *
 * @param container  - The panel container element (the sidebar panel root).
 * @param graphData  - The data to render.
 * @param savedLayout - Optional persisted layout to restore positions from.
 */
function renderGraph(
  container: HTMLElement,
  graphData: GraphData,
  savedLayout: PersistedLayout | null
): void {
  const svgEl   = container.querySelector<SVGSVGElement>(".graph-svg");
  const graphG  = container.querySelector<SVGGElement>(".graph-g");
  const edgesG  = container.querySelector<SVGGElement>(".edges-g");
  const nodesG  = container.querySelector<SVGGElement>(".nodes-g");
  const labelsG = container.querySelector<SVGGElement>(".labels-g");
  const tooltip = container.querySelector<HTMLElement>(".graph-tooltip");

  if (!svgEl || !graphG || !edgesG || !nodesG || !labelsG || !tooltip) return;

  // Stop any existing simulation before starting a new one.
  if (_simulation) {
    _simulation.stop();
    _simulation = null;
  }
  if (_simTimeCapHandle) {
    clearTimeout(_simTimeCapHandle);
    _simTimeCapHandle = null;
  }

  // ── Section: clear existing SVG content ──────────────────────────────────
  select(edgesG).selectAll("*").remove();
  select(nodesG).selectAll("*").remove();
  select(labelsG).selectAll("*").remove();

  const nodes: GraphNode[] = graphData.nodes.map((n) => ({ ...n }));
  const edges: GraphEdge[] = graphData.edges.map((e) => ({ ...e }));

  // Store the live D3-mutated copy so saveLayoutDebounced reads real positions.
  _simNodes = nodes;

  // Apply persisted positions so the graph looks the same on reopen.
  // Use the active vault's id (not savedLayout.vaultId) to prevent cross-vault
  // layout application if a stale layout were returned (EC-36 guard).
  const activeVaultId = _vaultManager?.getActiveVault?.()?.id ?? "";
  if (savedLayout && isLayoutValid(savedLayout, activeVaultId)) {
    applyPersistedLayout(nodes, savedLayout);
  } else {
    // Random starting positions for fresh layout.
    nodes.forEach((n) => {
      n.x = Math.random() * 400 - 200;
      n.y = Math.random() * 400 - 200;
    });
  }

  // ── Section: panel dimensions ─────────────────────────────────────────────
  const width  = svgEl.clientWidth  || 300;
  const height = svgEl.clientHeight || 400;

  // ── Section: zoom / pan setup ─────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svgSel = select(svgEl) as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const graphGSel = select(graphG) as any;

  // Casting zoomHandler to `any` here because the generic type parameters of
  // zoom<SVGSVGElement, unknown> conflict with d3-selection's .call() overload
  // resolution when both packages are in the same module. At runtime this is
  // always a valid D3 ZoomBehavior and the cast is safe.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  _userAdjustedZoom = false;
  const zoomHandler: any = zoom<SVGSVGElement, unknown>()
    .scaleExtent([0.05, 4])
    .on("zoom", (event: { sourceEvent: Event | null; transform: { k: number; x: number; y: number } }) => {
      if (event.sourceEvent) _userAdjustedZoom = true;
      graphGSel.attr("transform", `translate(${event.transform.x},${event.transform.y}) scale(${event.transform.k})`);
      svgEl.classList.toggle("graph-labels-visible", event.transform.k >= LABEL_ZOOM_THRESHOLD);
    });

  svgSel.call(zoomHandler);
  _zoomBehavior = zoomHandler;
  _svgSelection = svgSel;

  // Double-click the background frames every node. This view has no Fit button.
  svgSel.on("dblclick.zoom", () => {
    _userAdjustedZoom = false;
    frameGraph();
  });

  // ── Section: bind edge data ───────────────────────────────────────────────
  const edgeSel = select(edgesG)
    .selectAll<SVGLineElement, GraphEdge>("line")
    .data(edges)
    .join("line")
    .attr("class", "graph-edge")
    .attr("stroke", (d) => d.isAmbiguous
      ? "var(--graph-ambiguous-edge, orange)"
      : "var(--graph-edge-color, rgba(128,128,128,.5))")
    .attr("stroke-width", (d) => (d.isBidirectional ? 2 : 1) + Math.log(Math.max(1, d.weight)))
    .attr("stroke-dasharray", (d) => {
      // Ghost edges (connecting to ghost nodes) get a dashed stroke.
      const targetNode = nodes.find((n) => n.id === d.target);
      return targetNode?.isGhost ? "4,2" : "none";
    })
    .attr("marker-end", (d) => d.isBidirectional ? "url(#arrow-bidir)" : "url(#arrow)");

  // ── Section: bind node data ───────────────────────────────────────────────
  const nodeSel = select(nodesG)
    .selectAll<SVGCircleElement, GraphNode>("circle")
    .data(nodes)
    .join("circle")
    .attr("class", (d) => {
      if (d.isTag) return "graph-node graph-node-tag";
      if (d.isGhost) return "graph-node graph-node-ghost";
      return "graph-node";
    })
    .attr("r", nodeRadius)
    .attr("fill", (d) => {
      if (d.isGhost) return "transparent";
      if (d.isTag) return "var(--graph-tag-color, var(--muted-text, rgba(128,128,128,.55)))";
      return folderColor(d.path);
    })
    .attr("stroke", (d) => d.isGhost ? "var(--muted-text, rgba(128,128,128,.5))" : "none")
    .attr("stroke-dasharray", (d) => d.isGhost ? "3,2" : "none")
    .attr("stroke-width", (d) => d.isGhost ? 1.5 : 0);

  // ── Section: bind label data ──────────────────────────────────────────────
  const labelSel = select(labelsG)
    .selectAll<SVGTextElement, GraphNode>("text")
    .data(nodes)
    .join("text")
    .attr("class", "graph-label")
    .text((d) => d.label);

  // Snapshot used for hover neighbor lookup (string edge ids, pre-D3 mutation).
  const hoverGraph: GraphData = {
    nodes: nodes.map((n) => ({ ...n })),
    edges: edges.map((e) => ({ ...e })),
  };

  /**
   * Light the hovered node and every node sharing an edge with it; dim the rest.
   * Clears highlight classes when `nodeId` is null.
   */
  function applyHoverHighlight(nodeId: string | null): void {
    const lit = nodeId ? getHoverHighlightIds(hoverGraph, nodeId) : null;
    nodeSel
      .classed("graph-node-lit", (d) => lit !== null && lit.has(d.id))
      .classed("graph-node-dimmed", (d) => lit !== null && !lit.has(d.id));
    labelSel
      .classed("graph-label-lit", (d) => lit !== null && lit.has(d.id))
      .classed("graph-label-dimmed", (d) => lit !== null && !lit.has(d.id));
    edgeSel
      .classed("graph-edge-lit", (d) => {
        if (!lit) return false;
        const src = typeof d.source === "string" ? d.source : (d.source as unknown as GraphNode).id;
        const tgt = typeof d.target === "string" ? d.target : (d.target as unknown as GraphNode).id;
        return lit.has(src) && lit.has(tgt);
      })
      .classed("graph-edge-dimmed", (d) => {
        if (!lit) return false;
        const src = typeof d.source === "string" ? d.source : (d.source as unknown as GraphNode).id;
        const tgt = typeof d.target === "string" ? d.target : (d.target as unknown as GraphNode).id;
        return !(lit.has(src) && lit.has(tgt));
      });
  }

  // ── Section: node click handler ───────────────────────────────────────────
  nodeSel.on("click", function (event: MouseEvent, d: GraphNode) {
    event.stopPropagation(); // prevent background reset handler
    if (d.isGhost || d.isTag) return; // ghosts and tags are not openable

    // Open the file in the editor.
    const tabManager = (window as unknown as Record<string, { openFileInTab: (p: string) => Promise<boolean> }>).__MARKABLE_TAB_MANAGER__;
    if (tabManager) void tabManager.openFileInTab(d.path);

    // Toggle pinned state: clicking a pinned node unpins it.
    if (d.fx !== null && d.fx !== undefined) {
      d.fx = null;
      d.fy = null;
    }

    // Update the selection ring.
    select(nodesG).selectAll<SVGCircleElement, GraphNode>(".node-selected")
      .classed("node-selected", false);
    select(this as SVGCircleElement).classed("node-selected", true);
  });

  // ── Section: node hover tooltip + neighborhood highlight ──────────────────
  nodeSel.on("mouseenter", function (event: MouseEvent, d: GraphNode) {
    applyHoverHighlight(d.id);
    tooltip.innerHTML = [
      `<strong>${escapeHtml(d.label)}</strong>`,
      `<span>${d.connectionCount} connection${d.connectionCount !== 1 ? "s" : ""}</span>`,
      d.isGhost ? "<em>Broken link</em>" : "",
      d.isTag ? "<em>Tag</em>" : "",
    ].join("");
    positionTooltip(tooltip, event.clientX, event.clientY, container);
    tooltip.style.display = "block";
  });

  nodeSel.on("mouseleave", () => {
    applyHoverHighlight(null);
    tooltip.style.display = "none";
  });

  // ── Section: drag handler ─────────────────────────────────────────────────
  // Casting dragHandler to `any` for the same reason as zoomHandler: the D3
  // drag generic types conflict with d3-selection's .call() overload resolution.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dragHandler: any = drag<SVGCircleElement, GraphNode>()
    .on("start", (event: { active: boolean }, d: GraphNode) => {
      if (!event.active && _simulation) _simulation.alphaTarget(0.3).restart();
      d.fx = d.x;
      d.fy = d.y;
    })
    .on("drag", (event: { x: number; y: number }, d: GraphNode) => {
      d.fx = event.x;
      d.fy = event.y;
    })
    .on("end", (event: { active: boolean }) => {
      if (!event.active && _simulation) _simulation.alphaTarget(0);
      // Node stays pinned after drag. User clicks to unpin.
      saveLayoutDebounced();
    });

  nodeSel.call(dragHandler);

  // ── Section: force simulation ─────────────────────────────────────────────
  // Casting to `any` here because D3's SimulationLinkDatum generic requires
  // edges to have { source: NodeType | string; target: NodeType | string }
  // which GraphEdge satisfies at runtime, but the TypeScript overload resolution
  // fails because GraphEdge.source/target are plain strings while D3 expects
  // SimulationNodeDatum references. This cast is safe — D3's forceLink resolves
  // string references against the simulation nodes via the .id() accessor.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const simEdges: any[] = edges;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const simNodes: any[] = nodes;
  _simulation = forceSimulation(simNodes)
    .force("charge", forceManyBody().strength(-120))
    .force("link",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (forceLink(simEdges) as any)
        .id((d: unknown) => (d as GraphNode).id)
        .distance(80)
        .strength(0.5)
    )
    .force("center", forceCenter(width / 2, height / 2))
    .force("collide", forceCollide().radius((d: unknown) => nodeRadius(d as GraphNode) + 4));

  // Performance guard: faster convergence for large graphs.
  if (nodes.length > 300) {
    (_simulation as ReturnType<typeof forceSimulation>).alphaDecay(ALPHA_DECAY_FAST);
  } else {
    (_simulation as ReturnType<typeof forceSimulation>).alphaDecay(ALPHA_DECAY_NORMAL);
  }

  // Tick: update SVG element positions from simulation node coordinates.
  (_simulation as ReturnType<typeof forceSimulation>).on("tick", () => {
    edgeSel
      .attr("x1", (d) => ((d.source as unknown as GraphNode).x ?? 0).toString())
      .attr("y1", (d) => ((d.source as unknown as GraphNode).y ?? 0).toString())
      .attr("x2", (d) => ((d.target as unknown as GraphNode).x ?? 0).toString())
      .attr("y2", (d) => ((d.target as unknown as GraphNode).y ?? 0).toString());

    nodeSel
      .attr("cx", (d) => (d.x ?? 0).toString())
      .attr("cy", (d) => (d.y ?? 0).toString());

    labelSel
      .attr("x", (d) => (d.x ?? 0).toString())
      .attr("y", (d) => ((d.y ?? 0) + nodeRadius(d) + 12).toString())
      .attr("text-anchor", "middle");
  });

  // Simulation end: layout has stabilised → frame it, then save it.
  (_simulation as ReturnType<typeof forceSimulation>).on("end", () => {
    frameGraph();
    saveLayoutDebounced();
  });

  // Time cap: stop the simulation after SIM_MAX_MS even if not converged (FR-03.3).
  // The start time is captured locally (no module-level tracking needed).
  _simTimeCapHandle = setTimeout(() => {
    if (_simulation) {
      _simulation.stop();
      frameGraph();
      saveLayoutDebounced();
    }
  }, SIM_MAX_MS);

  // ── Section: search filter ────────────────────────────────────────────────
  const searchInput = container.querySelector<HTMLInputElement>(".graph-search");
  if (searchInput) {
    const applySearch = debounce(() => {
      const query = searchInput.value.trim().toLowerCase();
      nodeSel.style("opacity", (d: GraphNode) => {
        if (!query) return "1";
        const matches = fuzzyMatch(d.label.toLowerCase(), query);
        (d as GraphNode & { dimmed?: boolean }).dimmed = !matches;
        return matches ? "1" : "0.2";
      });
      labelSel.style("opacity", null);
      edgeSel.style("opacity", (d: GraphEdge) => {
        if (!query) return "0.6";
        const src = (d.source as unknown as GraphNode & { dimmed?: boolean });
        const tgt = (d.target as unknown as GraphNode & { dimmed?: boolean });
        return (src.dimmed || tgt.dimmed) ? "0.1" : "0.6";
      });
    }, SEARCH_DEBOUNCE_MS);

    searchInput.oninput = () => applySearch();
  }
}

// ── Layout persistence ────────────────────────────────────────────────────────

/**
 * Save the current graph layout to plugin settings (debounced).
 * The debounce prevents excessive writes during simulation ticks.
 */
const saveLayoutDebounced = debounce(() => {
  if (!_api || !_simulation) return;
  const vault = _vaultManager?.getActiveVault?.();
  if (!vault) return;

  // Use _simNodes (D3-mutated copy) so we read real simulation positions,
  // not the static _graphData.nodes which D3 never writes back to.
  const layout = serializeLayout(vault.id, _simNodes);

  const existingLayouts = (_settings.layouts as Record<string, unknown>) ?? {};
  _api.saveSettings({
    ..._settings,
    layouts: { ...existingLayouts, [vault.id]: layout },
  }).catch((err: unknown) => {
    console.warn("[knowledge-graph] saveSettings failed:", err);
  });
}, SAVE_DEBOUNCE_MS);

/**
 * Retrieve the persisted layout for a given vault from settings.
 *
 * @param vaultId - The vault id to look up.
 * @returns The PersistedLayout or null if none exists.
 */
function getPersistedLayout(vaultId: string): PersistedLayout | null {
  const layouts = _settings.layouts as Record<string, unknown> | undefined;
  if (!layouts) return null;
  const raw = layouts[vaultId];
  if (!raw || typeof raw !== "object") return null;
  return raw as PersistedLayout;
}

// ── Graph build and display ───────────────────────────────────────────────────

/**
 * Resolve the currently open note path from tab manager / current-file global.
 */
function resolveActiveFilePath(): string | null {
  const win = window as unknown as {
    __MARKABLE_TAB_MANAGER__?: { getActiveFilePath?: () => string | null };
    __MARKABLE_CURRENT_FILE__?: string | null;
  };
  const fromTabs = win.__MARKABLE_TAB_MANAGER__?.getActiveFilePath?.() ?? null;
  if (fromTabs) return fromTabs;
  return win.__MARKABLE_CURRENT_FILE__ ?? null;
}

/**
 * Sync mode-toggle button active state with `_viewMode`.
 */
function syncModeToggleUi(container: HTMLElement): void {
  container.querySelectorAll<HTMLButtonElement>(".graph-mode-btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.mode === _viewMode);
  });
  const depth = container.querySelector<HTMLElement>(".graph-depth");
  if (depth) depth.hidden = _viewMode !== "local";
}

/**
 * Wire Vault / Open note, orphan, and tag controls once after the panel DOM
 * is built. Rebuilding the graph reuses the same listeners.
 */
function attachGraphControls(container: HTMLElement): void {
  const searchToggle = container.querySelector<HTMLButtonElement>(".graph-search-toggle");
  const searchInput = container.querySelector<HTMLInputElement>(".graph-search");
  const filterToggle = container.querySelector<HTMLButtonElement>(".graph-filter-toggle");
  const filterMenu = container.querySelector<HTMLElement>(".graph-filter-menu");

  searchToggle?.addEventListener("click", () => {
    const open = searchInput?.classList.toggle("is-open") ?? false;
    searchToggle.classList.toggle("is-active", open);
    if (open) searchInput?.focus();
  });

  filterToggle?.addEventListener("click", () => {
    const open = filterMenu?.classList.toggle("is-open") ?? false;
    filterToggle.classList.toggle("is-active", open);
  });

  if (_popoverListener) window.removeEventListener("pointerdown", _popoverListener);
  _popoverListener = (event: PointerEvent) => {
    const target = event.target as Element | null;
    if (!target) return;
    if (target.closest?.(".graph-search-toggle, .graph-search, .graph-filter-toggle, .graph-filter-menu, .graph-expand, .graph-fit")) return;
    document.querySelectorAll(".graph-search.is-open, .graph-filter-menu.is-open").forEach((el) => {
      el.classList.remove("is-open");
    });
    document.querySelectorAll(".graph-search-toggle.is-active, .graph-filter-toggle.is-active").forEach((el) => {
      el.classList.remove("is-active");
    });
  };
  window.addEventListener("pointerdown", _popoverListener);

  container.querySelector<HTMLButtonElement>(".graph-expand")?.addEventListener("click", () => openGraphStage());
  container.querySelector<HTMLButtonElement>(".graph-fit")?.addEventListener("click", () => {
    _userAdjustedZoom = false;
    frameGraph();
  });

  container.querySelectorAll<HTMLButtonElement>(".graph-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode as GraphViewMode | undefined;
      if (!mode || mode === _viewMode) return;
      _viewMode = mode;
      syncModeToggleUi(container);
      rebuildGraph();
    });
  });

  const depthSlider = container.querySelector<HTMLInputElement>(".graph-depth-slider");
  const depthValue = container.querySelector<HTMLElement>(".graph-depth-value");
  depthSlider?.addEventListener("input", () => {
    const next = Number(depthSlider.value);
    _localDepth = next === 2 || next === 3 ? next : 1;
    if (depthValue) depthValue.textContent = String(_localDepth);
    if (_viewMode === "local") rebuildGraph();
  });

  const orphans = container.querySelector<HTMLInputElement>(".graph-filter-orphans");
  orphans?.addEventListener("change", () => {
    _filters = { ..._filters, hideOrphans: orphans.checked };
    rebuildGraph();
  });

  const tags = container.querySelector<HTMLInputElement>(".graph-filter-tags");
  tags?.addEventListener("change", () => {
    _filters = { ..._filters, showTags: tags.checked };
    rebuildGraph();
  });
}

/**
 * Trigger a full graph rebuild from the current vault index.
 *
 * Shows a loading overlay, builds graph data, then calls renderGraph().
 * Called on vault switch, mode/filter changes, and manual refresh.
 */
function rebuildGraph(): void {
  // Justification: this function is longer than 30 lines because it handles
  // vault/local empty states, filter options, overlay decisions (EC-39), and
  // the renderGraph call. Each guard is a single early-return path.
  const surface = graphSurface();
  if (!surface) return;
  if (_panelContainer) syncFilterControls(_panelContainer);
  if (_stageRoot?.isConnected) syncFilterControls(_stageRoot);

  const vault = _vaultManager?.getActiveVault?.();
  if (!vault) {
    showOverlay(surface, "emptyVault");
    return;
  }

  const vaultIndex = _vaultManager?.getVaultIndex?.();
  if (!vaultIndex || vaultIndex.entries.length === 0) {
    showOverlay(surface, "empty");
    return;
  }

  _activeFilePath = resolveActiveFilePath();

  if (_viewMode === "local" && !_activeFilePath) {
    _graphData = { nodes: [], edges: [] };
    showOverlay(surface, "emptyLocal");
    return;
  }

  // Show loading while graph data is prepared.
  showOverlay(surface, "loading");

  _graphData = buildViewGraphData(
    vaultIndex.entries,
    _viewMode,
    _activeFilePath,
    _filters,
    _localDepth
  );

  // Local mode with an open note that is not in the index → empty local.
  if (_viewMode === "local" && _graphData.nodes.length === 0) {
    showOverlay(surface, "emptyLocal");
    return;
  }

  // Vault: fewer than 2 notes keeps the existing empty state. Local: a lone
  // open note (no links) still renders as the center of the local graph.
  if (_viewMode === "vault" && _graphData.nodes.length < 2) {
    showOverlay(surface, "empty");
    return;
  }

  if (_graphData.nodes.length === 0) {
    showOverlay(surface, "empty");
    return;
  }

  // Nodes present: render (EC-39 — nodes show even with 0 edges).
  showOverlay(surface, "none");
  const layout = getPersistedLayout(vault.id);
  renderGraph(surface, _graphData, layout);

  // EC-39: show the no-connections notice as a non-blocking banner when there
  // are nodes but no edges. The graph still renders (nodes spaced by repulsion).
  setNoConnectionsNotice(surface, _graphData.edges.length === 0);
}

/**
 * Open the same graph in the content area. The sidebar keeps the arrow and
 * the bottom add-on. Fit lives only on this larger surface.
 */
function openGraphStage(): void {
  if (!_api?.openCustomRenderTab) return;
  _api.openCustomRenderTab("Graph", (host) => {
    host.replaceChildren();
    const root = document.createElement("div");
    root.className = "graph-stage";
    root.innerHTML = `
      <div class="graph-container">
        <svg class="graph-svg" width="100%" height="100%">
          <g class="graph-g">
            <g class="edges-g"></g>
            <g class="nodes-g"></g>
            <g class="labels-g"></g>
          </g>
        </svg>
        <div class="graph-tooltip" style="display:none"></div>
        <div class="graph-loading" style="display:none">Building graph\u2026</div>
        <div class="graph-empty" style="display:none">No connections yet. Add [[wiki-links]] to connect notes.</div>
        <div class="graph-empty-vault" style="display:none">Activate a vault to see the graph.</div>
        <div class="graph-empty-local" style="display:none">Open a note to see its local graph.</div>
        <div class="graph-no-connections" style="display:none">No connections found. Add [[wiki-links]] to connect notes.</div>
      </div>
      <div class="graph-addon">
        ${filterMenuMarkup()}
        <button type="button" class="graph-fit" title="Fit">Fit</button>
      </div>
    `;
    host.appendChild(root);
    _stageRoot = root;
    _forceRoot = root;
    syncFilterControls(root);
    attachGraphControls(root);
    rebuildGraph();
    _forceRoot = null;
    requestAnimationFrame(() => {
      _userAdjustedZoom = false;
      frameGraph();
    });
  });
}

// ── Plugin panel lifecycle ────────────────────────────────────────────────────

/**
 * Initialise the graph panel inside `container`.
 *
 * This is called by the SidebarPanelDescriptor.render callback when the sidebar
 * first shows the panel. It builds the DOM skeleton and triggers the initial
 * graph render.
 *
 * @param container - The sidebar panel container element.
 */
function initGraph(container: HTMLElement): void {
  _panelContainer = container;
  _panelVisible = true;
  buildPanelDom(container);
  syncModeToggleUi(container);
  const orphans = container.querySelector<HTMLInputElement>(".graph-filter-orphans");
  const tags = container.querySelector<HTMLInputElement>(".graph-filter-tags");
  if (orphans) orphans.checked = _filters.hideOrphans;
  if (tags) tags.checked = _filters.showTags;
  const depthSlider = container.querySelector<HTMLInputElement>(".graph-depth-slider");
  const depthValue = container.querySelector<HTMLElement>(".graph-depth-value");
  if (depthSlider) depthSlider.value = String(_localDepth);
  if (depthValue) depthValue.textContent = String(_localDepth);
  attachGraphControls(container);
  rebuildGraph();
}

/**
 * Tear down the graph panel from `container`.
 *
 * Called by SidebarPanelDescriptor.destroy when the sidebar removes the panel.
 * Stops the simulation and saves a partial layout.
 *
 * @param container - The sidebar panel container element.
 */
function teardownGraph(container: HTMLElement): void {
  _panelVisible = false;
  if (_popoverListener) {
    window.removeEventListener("pointerdown", _popoverListener);
    _popoverListener = null;
  }
  _zoomBehavior = null;
  _svgSelection = null;
  _stageRoot = null;
  _forceRoot = null;
  if (_simulation) {
    _simulation.stop();
  }
  // Save partial layout (EC-37: panel closed before simulation converges).
  saveLayoutDebounced();
  container.innerHTML = "";
  _panelContainer = null;
}

// ── Incremental update ────────────────────────────────────────────────────────

/**
 * Handle an incremental index update event by updating the graph data and
 * DOM without a full rebuild.
 *
 * For simple added/removed nodes this avoids resetting the positions of all
 * existing nodes. For more complex changes (e.g. bulk modifications) the
 * fallback is a full rebuild.
 *
 * @param event - The VaultFileChangedEvent from the file watcher.
 */
function handleIndexUpdated(event: VaultFileChangedEvent): void {
  if (!_panelContainer || !_panelVisible) return;

  // Local mode, filters, and tags need a full rebuild from the index so the
  // 1-hop neighborhood and tag nodes stay correct after edits.
  if (_viewMode === "local" || _filters.hideOrphans || _filters.showTags) {
    rebuildGraph();
    return;
  }

  // Retrieve the updated entry from the vault index (if available).
  const vaultIndex = _vaultManager?.getVaultIndex?.();
  const updatedEntry = vaultIndex?.entries.find((e: VaultIndexEntry) => e.path === event.path);

  // Merge the event into the current graph data.
  const newGraphData = mergeNodeUpdate(_graphData, event, updatedEntry);
  _graphData = newGraphData;

  // Debounce the re-render to coalesce rapid events.
  debouncedIncrementalRender();
}

const debouncedIncrementalRender = debounce(() => {
  if (!_panelContainer) return;
  const vault = _vaultManager?.getActiveVault?.();
  if (!vault) return;
  const layout = getPersistedLayout(vault.id);
  showOverlay(_panelContainer, "none");
  renderGraph(_panelContainer, _graphData, layout);
}, 300);

/**
 * Refresh the local graph when the open note changes.
 */
function handleTabChanged(): void {
  if (!_panelContainer || !_panelVisible) return;
  const nextPath = resolveActiveFilePath();
  if (nextPath === _activeFilePath && _viewMode !== "local") {
    _activeFilePath = nextPath;
    return;
  }
  _activeFilePath = nextPath;
  if (_viewMode === "local") {
    rebuildGraph();
  }
}

// ── Graph settings placeholder ────────────────────────────────────────────────

/**
 * Open the graph settings panel.
 * Deferred to a future phase — logs intent for now.
 */
function openGraphSettings(): void {
  console.log("[knowledge-graph] Graph settings not yet implemented.");
}

// ── Plugin export ─────────────────────────────────────────────────────────────

const knowledgeGraphPlugin = {
  id: "knowledge-graph",
  name: "Knowledge Graph",
  description: "Force-directed graph of notes and wiki-link connections in the active vault.",
  version: "1.0.0",

  /**
   * Called when the plugin is enabled. Sets up the sidebar panel, subscribes
   * to vault manager events, and loads persisted settings.
   *
   * @param api - The MarkablePluginAPI provided by the plugin host.
   */
  async onEnable(api: MarkablePluginAPI): Promise<void> {
    _api = api;
    injectCss();

    // Load persisted settings (contains layouts per vault).
    const saved = await api.loadSettings();
    _settings = saved ?? {};

    // Resolve the vault manager from the window global.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _vaultManager = (window as any).__MARKABLE_VAULT_MANAGER__ ?? null;

    // Define event handlers so we can unsubscribe them in onDisable.
    _handleVaultChanged = (_vault: VaultEntry | null) => {
      // Full graph rebuild whenever the active vault changes.
      rebuildGraph();
    };

    _handleIndexUpdated = (event: VaultFileChangedEvent) => {
      handleIndexUpdated(event);
    };

    if (_vaultManager) {
      _vaultManager.onVaultChanged(_handleVaultChanged);
      _vaultManager.onIndexUpdated(_handleIndexUpdated);
    }

    _tabChangedListener = () => handleTabChanged();
    window.addEventListener("markable-tab-changed", _tabChangedListener);

    const descriptor: SidebarPanelDescriptor = {
      id: "knowledge-graph",
      title: "Graph",
      side: "right",
      defaultWidth: 300,
      render(container: HTMLElement) {
        initGraph(container);
      },
      destroy(container: HTMLElement) {
        teardownGraph(container);
      },
      headerActions: [
        {
          id: "graph-refresh-btn",
          icon: "",
          iconHTML:
            `<svg width="18" height="18" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">` +
            `<path d="M13.2 8a5.2 5.2 0 1 1-1.4-3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>` +
            `<path d="M12.2 2.2v3.1H9.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>` +
            `</svg>`,
          title: "Refresh",
          onClick: () => rebuildGraph(),
        },
        {
          id: "graph-settings-btn",
          icon: "",
          iconHTML:
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path fill="currentColor" d="m370-80-16-128q-13-5-24.5-12T307-235l-119 50L78-375l103-78q-1-7-1-13.5v-27q0-6.5 1-13.5L78-585l110-190 119 50q11-8 23-15t24-12l16-128h220l16 128q13 5 24.5 12t22.5 15l119-50 110 190-103 78q1 7 1 13.5v27q0 6.5-2 13.5l103 78-110 190-118-50q-11 8-23 15t-24 12L590-80H370Zm70-80h79l14-106q31-8 57.5-23.5T639-327l99 41 39-68-86-65q5-14 7-29.5t2-31.5q0-16-2-31.5t-7-29.5l86-65-39-68-99 42q-22-23-48.5-38.5T533-694l-13-106h-79l-14 106q-31 8-57.5 23.5T321-633l-99-41-39 68 86 64q-5 15-7 30t-2 32q0 16 2 31t7 30l-86 65 39 68 99-42q22 23 48.5 38.5T427-266l13 106Zm42-180q58 0 99-41t41-99q0-58-41-99t-99-41q-59 0-99.5 41T342-480q0 58 40.5 99t99.5 41Zm-2-140Z"/></svg>`,
          title: "Graph settings",
          onClick: () => openGraphSettings(),
        },
      ],
    };

    api.registerSidebarPanel(descriptor);
  },

  /**
   * Called when the plugin is disabled. Stops the simulation, saves the layout,
   * and cleans up event subscriptions and DOM.
   *
   * @param api - The MarkablePluginAPI provided by the plugin host.
   */
  async onDisable(api: MarkablePluginAPI): Promise<void> {
    // Stop simulation before destroying.
    if (_simulation) {
      _simulation.stop();
      _simulation = null;
    }
    if (_simTimeCapHandle) {
      clearTimeout(_simTimeCapHandle);
      _simTimeCapHandle = null;
    }

    // Save layout synchronously (best-effort) before removing the panel.
    if (_api && _vaultManager) {
      const vault = _vaultManager.getActiveVault?.();
      if (vault && _simNodes.length > 0) {
        const layout = serializeLayout(vault.id, _simNodes);
        const existingLayouts = (_settings.layouts as Record<string, unknown>) ?? {};
        await api.saveSettings({
          ..._settings,
          layouts: { ...existingLayouts, [vault.id]: layout },
        }).catch((err: unknown) => {
          console.warn("[knowledge-graph] onDisable saveSettings failed:", err);
        });
      }
    }

    // Unsubscribe from vault manager events.
    if (_vaultManager && _handleVaultChanged) {
      _vaultManager.offVaultChanged(_handleVaultChanged);
    }
    if (_vaultManager && _handleIndexUpdated) {
      _vaultManager.offIndexUpdated(_handleIndexUpdated);
    }

    api.unregisterSidebarPanel("knowledge-graph");
    removeCss();

    if (_tabChangedListener) {
      window.removeEventListener("markable-tab-changed", _tabChangedListener);
      _tabChangedListener = null;
    }

    // Reset module state.
    _api = null;
    _panelContainer = null;
    _stageRoot = null;
    _forceRoot = null;
    _simulation = null;
    _graphData = { nodes: [], edges: [] };
    _simNodes = [];
    _vaultManager = null;
    _settings = {};
    _handleVaultChanged = null;
    _handleIndexUpdated = null;
    _panelVisible = false;
    _viewMode = "vault";
    _filters = { hideOrphans: false, showTags: false };
    _localDepth = 1;
    _zoomBehavior = null;
    _svgSelection = null;
    _userAdjustedZoom = false;
    if (_popoverListener) {
      window.removeEventListener("pointerdown", _popoverListener);
      _popoverListener = null;
    }
    _activeFilePath = null;
  },

  /**
   * Testing accessor for test isolation. Returns references to the current
   * module-level state so tests can inspect internal state without
   * going through the DOM.
   */
  get _testing() {
    return {
      getContainer:   () => _panelContainer,
      getSimulation:  () => _simulation,
      getGraphData:   () => _graphData,
      getSettings:    () => _settings,
      getViewMode:    () => _viewMode,
      getFilters:     () => ({ ..._filters }),
      setViewMode:    (mode: GraphViewMode) => { _viewMode = mode; },
      setFilters:     (filters: GraphFilterOptions) => { _filters = { ...filters }; },
      triggerRebuild: () => rebuildGraph(),
      handleTabChanged: () => handleTabChanged(),
    };
  },
};

export default knowledgeGraphPlugin;
