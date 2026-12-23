/**
 * Unit tests for src/sidebar/sidebar-manager.ts — Sidebar Panel System.
 *
 * Covers the public API (init, register, unregister, toggleSide,
 * restoreFromSettings) and all edge cases enumerated in the architecture spec
 * (EC-1 through EC-23 where testable in happy-dom).
 *
 * Tauri IPC and settings persistence are mocked so no Tauri bridge is needed.
 * The CSS import inside sidebar-manager.ts is a no-op in the Vite/happy-dom
 * test environment.
 *
 * Between each test:
 *   1. The DOM is reset to a minimal scaffold (beforeEach).
 *   2. The module-level state is reset via _resetForTests() (beforeEach).
 *   3. The settings mock is re-initialised to its default state.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";

const SIDEBAR_ICON_STATE_CSS = readFileSync(
  join(process.cwd(), "src/sidebar/sidebar.css"),
  "utf8",
);

// ── Module-level mocks — must be defined BEFORE the module under test is imported ──

// Mock Tauri APIs required transitively by settings.ts
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: vi.fn(),
}));
vi.mock("@tauri-apps/api/dpi", () => ({
  PhysicalPosition: vi.fn(),
  PhysicalSize: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

// Mock the settings module to avoid real Tauri invoke() calls.
// Each test may re-configure getCurrentSettings via the mockReturnValue helper.
vi.mock("../src/lib/settings", () => ({
  getCurrentSettings: vi.fn(() => ({ sidebar: undefined })),
  updateSettings: vi.fn(() => Promise.resolve()),
  updateSettingsInMemory: vi.fn(),
  saveSettingsDebounced: vi.fn(),
  DEFAULT_SIDEBAR_SLOT: { open: false, activeTabId: null, width: 220, panels: {} },
}));

// ── Import AFTER mocking so the module picks up the mock ──

import {
  init,
  register,
  unregister,
  toggleSide,
  restoreFromSettings,
  movePanel,
  movePanelToSide,
  iconizeNonPinnedOrToggle,
  isPanelPositionsLocked,
  setPanelPositionsLocked,
  togglePanelPositionsLock,
  getPanelLocationPresets,
  savePanelLocationPreset,
  applyPanelLocationPreset,
  deletePanelLocationPreset,
  resetPanelLocationsToDefault,
  _resetForTests,
} from "../src/sidebar/sidebar-manager";

import {
  getCurrentSettings,
  updateSettings,
  updateSettingsInMemory,
  saveSettingsDebounced,
} from "../src/lib/settings";

// Cast mocked functions for convenient spy access.
const mockGetCurrentSettings = getCurrentSettings as ReturnType<typeof vi.fn>;
const mockUpdateSettings = updateSettings as ReturnType<typeof vi.fn>;
const mockUpdateSettingsInMemory = updateSettingsInMemory as ReturnType<typeof vi.fn>;
const mockSaveSettingsDebounced = saveSettingsDebounced as ReturnType<typeof vi.fn>;

// ── Helper: build a minimal valid panel descriptor ──────────────────────────

function makeDescriptor(
  id: string,
  side: "left" | "right" = "right",
  overrides: Partial<{
    title: string;
    render: (c: HTMLElement) => void;
    destroy: (c: HTMLElement) => void;
    defaultWidth: number;
  }> = {}
) {
  return {
    id,
    title: overrides.title ?? id,
    side,
    render: overrides.render ?? vi.fn(),
    destroy: overrides.destroy ?? vi.fn(),
    ...(overrides.defaultWidth !== undefined ? { defaultWidth: overrides.defaultWidth } : {}),
  };
}

// ── DOM scaffold and module reset ────────────────────────────────────────────

beforeEach(() => {
  // Minimal app shell matching the expected DOM structure.
  document.body.innerHTML = `
    <div id="titlebar"></div>
    <div id="app">
      <div id="editor"></div>
      <div id="statusbar" class="hidden"></div>
    </div>
  `;

  // Reset module-level state so each test starts from a clean slate.
  _resetForTests();

  // Reset settings mock to the default "no sidebar settings" state.
  mockGetCurrentSettings.mockReturnValue({ sidebar: undefined });
  mockUpdateSettings.mockResolvedValue(undefined);
  mockUpdateSettingsInMemory.mockReturnValue(undefined);
  mockSaveSettingsDebounced.mockReturnValue(undefined);

  // NOTE: Tests that need the sidebar slots to exist MUST call init() themselves.
  // With the eager-slot design, init() creates both #sidebar-left and #sidebar-right
  // immediately (display:none) — the slots exist before any panel is registered.
  // Tests that assert "slot exists but is hidden" should call init() and then
  // check that the slot exists with style.display === "none".
});

afterEach(() => {
  vi.clearAllMocks();
});

// ── describe: init ───────────────────────────────────────────────────────────

describe("SidebarManager — init", () => {
  it("creates #app-row and moves #editor into it", () => {
    init();

    const appRow = document.getElementById("app-row");
    expect(appRow).not.toBeNull();

    const editor = document.getElementById("editor");
    expect(editor?.parentElement?.id).toBe("app-row");
  });

  it("is idempotent — calling init twice does not create duplicate #app-row elements", () => {
    init();
    init();

    const appRows = document.querySelectorAll("#app-row");
    expect(appRows.length).toBe(1);
  });

  it("places #app-row before #statusbar when statusbar exists", () => {
    init();

    const app = document.getElementById("app")!;
    const children = Array.from(app.children).map((c) => c.id);
    const appRowIdx = children.indexOf("app-row");
    const statusbarIdx = children.indexOf("statusbar");

    // #app-row must come before #statusbar.
    expect(appRowIdx).toBeLessThan(statusbarIdx);
  });

  it("creates #sidebar-left, #sidebar-right, #sidebar-top, and #sidebar-bottom eagerly at init() time", () => {
    // Eager-slot design: all four slots are created before any panels are registered.
    // They start hidden (display:none) and become visible when a plugin is enabled,
    // moved into them, or the user toggles the slot.
    init();

    const leftEl = document.getElementById("sidebar-left") as HTMLElement;
    const rightEl = document.getElementById("sidebar-right") as HTMLElement;
    const topEl = document.getElementById("sidebar-top") as HTMLElement;
    const bottomEl = document.getElementById("sidebar-bottom") as HTMLElement;

    expect(leftEl).not.toBeNull();
    expect(rightEl).not.toBeNull();
    expect(topEl).not.toBeNull();
    expect(bottomEl).not.toBeNull();
    // All four must start hidden; top/bottom default to 200px height.
    expect(leftEl.style.display).toBe("none");
    expect(rightEl.style.display).toBe("none");
    expect(topEl.style.display).toBe("none");
    expect(bottomEl.style.display).toBe("none");
    expect(topEl.style.height).toBe("200px");
    expect(bottomEl.style.height).toBe("200px");
  });

  it("places #sidebar-left before #editor and #editor before #sidebar-right in #app-row", () => {
    init();

    const appRow = document.getElementById("app-row")!;
    const children = Array.from(appRow.children).map((c) => c.id);
    const leftIdx  = children.indexOf("sidebar-left");
    const topIdx   = children.indexOf("sidebar-top");
    const editorIdx = children.indexOf("editor");
    const bottomIdx = children.indexOf("sidebar-bottom");
    const rightIdx = children.indexOf("sidebar-right");

    expect(leftIdx).toBeLessThan(editorIdx);
    expect(topIdx).toBeLessThan(editorIdx);
    expect(editorIdx).toBeLessThan(bottomIdx);
    expect(editorIdx).toBeLessThan(rightIdx);
  });
});

// ── describe: register ───────────────────────────────────────────────────────

describe("SidebarManager — register", () => {
  it("creates #sidebar-right when first right-side panel is registered", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    expect(document.getElementById("sidebar-right")).not.toBeNull();
  });

  it("creates #sidebar-left when first left-side panel is registered", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "left"));

    expect(document.getElementById("sidebar-left")).not.toBeNull();
  });

  it("calls descriptor.render(container) immediately on registration", () => {
    init();
    const renderSpy = vi.fn();
    register("plugin-a", makeDescriptor("panel-1", "right", { render: renderSpy }));

    expect(renderSpy).toHaveBeenCalledOnce();
    // The container passed should be a div with class sidebar-panel-content.
    const [container] = renderSpy.mock.calls[0] as [HTMLElement];
    expect(container.className).toBe("sidebar-panel-content");
  });

  it("does not render a tab bar for a single panel", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const tabBar = document.querySelector(".sidebar-tab-bar");
    expect(tabBar).toBeNull();
  });

  it("does NOT render a tab bar when two panels are registered (stacked mode)", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    register("plugin-b", makeDescriptor("panel-2", "right"));

    // Stacked mode: no shared tab bar — each panel shows its own header.
    const tabBar = document.querySelector(".sidebar-tab-bar");
    expect(tabBar).toBeNull();
  });

  it("does NOT create tab buttons in stacked mode", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right", { title: "Alpha" }));
    register("plugin-b", makeDescriptor("panel-2", "right", { title: "Beta" }));

    const tabs = document.querySelectorAll(".sidebar-tab");
    expect(tabs.length).toBe(0);
  });

  it("shows ALL non-iconized panels stacked when multiple are registered", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    register("plugin-b", makeDescriptor("panel-2", "right"));

    const wrappers = document.querySelectorAll(".sidebar-panel-wrapper");
    expect(wrappers.length).toBe(2);

    // Stacked mode: both wrappers visible (display !== "none").
    expect((wrappers[0] as HTMLElement).style.display).not.toBe("none");
    expect((wrappers[1] as HTMLElement).style.display).not.toBe("none");
  });

  it("logs a warning and rejects duplicate panel ids (EC-12)", () => {
    init();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    register("plugin-a", makeDescriptor("panel-1", "right"));
    const renderSpy2 = vi.fn();
    register("plugin-a", makeDescriptor("panel-1", "right", { render: renderSpy2 }));

    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy.mock.calls[0][0]).toContain("panel-1");
    // Second render() must not have been called.
    expect(renderSpy2).not.toHaveBeenCalled();

    warnSpy.mockRestore();
  });

  it("shows an error placeholder when render() throws (EC-13)", () => {
    init();
    const throwingRender = () => { throw new Error("boom"); };
    register("plugin-a", makeDescriptor("panel-1", "right", { render: throwingRender }));

    const errorEl = document.querySelector(".sidebar-panel-error");
    expect(errorEl).not.toBeNull();
    expect(errorEl?.textContent).toBe("Panel failed to load");
  });

  it("accordion defaults to expanded (contentEl.style.display is not 'none')", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const content = document.querySelector(".sidebar-panel-content") as HTMLElement;
    expect(content.style.display).not.toBe("none");
  });
});

// ── describe: unregister ─────────────────────────────────────────────────────

describe("SidebarManager — unregister", () => {
  it("calls descriptor.destroy(container) before removing from DOM", () => {
    init();
    const destroySpy = vi.fn();
    register("plugin-a", makeDescriptor("panel-1", "right", { destroy: destroySpy }));

    // The container should still exist at this point (call is before removal).
    unregister("plugin-a", "panel-1");

    expect(destroySpy).toHaveBeenCalledOnce();
    const [container] = destroySpy.mock.calls[0] as [HTMLElement];
    expect(container.className).toBe("sidebar-panel-content");
  });

  it("calls destroy even when accordion is collapsed (EC-6)", () => {
    init();
    const destroySpy = vi.fn();
    register("plugin-a", makeDescriptor("panel-1", "right", { destroy: destroySpy }));

    // Collapse the accordion by clicking the toggle button.
    const toggleBtn = document.querySelector(".sidebar-accordion-toggle") as HTMLElement;
    toggleBtn.click();

    // Verify that the content is now collapsed.
    const content = document.querySelector(".sidebar-panel-content") as HTMLElement;
    expect(content.style.display).toBe("none");

    // Unregister must still call destroy.
    unregister("plugin-a", "panel-1");
    expect(destroySpy).toHaveBeenCalledOnce();
  });

  it("proceeds with DOM removal even when destroy() throws (EC-14)", () => {
    init();
    const throwingDestroy = () => { throw new Error("destroy failed"); };
    register("plugin-a", makeDescriptor("panel-1", "right", { destroy: throwingDestroy }));

    // Should not throw.
    expect(() => unregister("plugin-a", "panel-1")).not.toThrow();

    // Wrapper must be removed from DOM.
    const wrapper = document.querySelector(".sidebar-panel-wrapper");
    expect(wrapper).toBeNull();
  });

  it("removes the panel wrapper from the DOM", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    unregister("plugin-a", "panel-1");

    const wrapper = document.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]');
    expect(wrapper).toBeNull();
  });

  it("slot stays in DOM (hidden) when last panel is unregistered — eager-slot design", () => {
    // With the eager-slot design the DOM element is never removed.
    // When the last panel unregisters, the slot element stays in the DOM
    // (display:none) with no panel wrappers inside it.
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    unregister("plugin-a", "panel-1");

    // Slot must still exist in the DOM (not removed).
    const sidebarEl = document.getElementById("sidebar-right") as HTMLElement;
    expect(sidebarEl).not.toBeNull();

    // No panel wrappers should remain.
    expect(sidebarEl.querySelectorAll(".sidebar-panel-wrapper").length).toBe(0);
  });

  it("switches active tab to next panel when active panel is unregistered (EC-4)", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right", { title: "Panel 1" }));
    register("plugin-b", makeDescriptor("panel-2", "right", { title: "Panel 2" }));

    // panel-1 is active (first registered). Unregister it.
    // panel-2 (the only remaining panel) should become active.
    unregister("plugin-a", "panel-1");

    const remaining = document.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-2"]') as HTMLElement;
    expect(remaining.style.display).not.toBe("none");
  });

  it("is a no-op when panelId was not registered", () => {
    init();
    // Should not throw.
    expect(() => unregister("plugin-a", "nonexistent-panel")).not.toThrow();
  });

  it("is a no-op when pluginId does not match owning plugin (EC-19)", () => {
    init();
    const destroySpy = vi.fn();
    register("plugin-a", makeDescriptor("panel-1", "right", { destroy: destroySpy }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    unregister("plugin-b", "panel-1"); // wrong pluginId

    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy.mock.calls[0][0]).toContain("plugin-b");
    expect(destroySpy).not.toHaveBeenCalled();

    // Panel must still be in the DOM.
    expect(document.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();
    warnSpy.mockRestore();
  });

  it("never has a tab bar in stacked mode regardless of panel count", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    register("plugin-b", makeDescriptor("panel-2", "right"));

    // No tab bar with 2 panels (stacked mode).
    expect(document.querySelector(".sidebar-tab-bar")).toBeNull();

    unregister("plugin-b", "panel-2");

    // Still no tab bar after dropping to 1 panel.
    expect(document.querySelector(".sidebar-tab-bar")).toBeNull();
  });
});

// ── describe: toggleSide ─────────────────────────────────────────────────────

describe("SidebarManager — toggleSide", () => {
  it("toggleSide works even when no panels are registered — eager-slot design", () => {
    // With the eager-slot design, toggleSide always works because the slot
    // element exists from init() time. The old EC-8 no-op guard is removed.
    init();
    // No panels registered — slot is present but hidden. toggleSide should
    // show it (since the default open state is false → next state is true).
    expect(() => toggleSide("right")).not.toThrow();

    // Slot must exist (created eagerly by init).
    const sidebarEl = document.getElementById("sidebar-right") as HTMLElement;
    expect(sidebarEl).not.toBeNull();

    // toggleSide should have made the slot visible (display !== "none").
    // The initial closed state (from DEFAULT_SIDEBAR_SLOT / undefined settings)
    // means getCurrentSettings().sidebar?.right?.open === undefined → false,
    // so nextOpen = !false = true → display is set to "".
    expect(sidebarEl.style.display).toBe("");
  });

  it("hides the sidebar element when currently open", () => {
    // Simulate an open sidebar in persisted settings.
    mockGetCurrentSettings.mockReturnValue({
      sidebar: { right: { open: true, activeTabId: null, width: 220, panels: {} } },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    // toggleSide() now reads the DOM display property as the source of truth
    // (not settings). The DOM starts closed (display:none) after init(); set it
    // to "" (visible) here to match the "currently open" scenario under test.
    const sidebarEl = document.getElementById("sidebar-right") as HTMLElement;
    sidebarEl.style.display = "";

    toggleSide("right");

    expect(sidebarEl.style.display).toBe("none");
  });

  it("shows the sidebar element when currently hidden", () => {
    // Simulate a closed sidebar in persisted settings.
    mockGetCurrentSettings.mockReturnValue({
      sidebar: { right: { open: false, activeTabId: null, width: 220, panels: {} } },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    toggleSide("right");

    const sidebarEl = document.getElementById("sidebar-right") as HTMLElement;
    expect(sidebarEl.style.display).toBe("");
  });

  it("calls updateSettings with open: false when hiding", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: { right: { open: true, activeTabId: null, width: 220, panels: {} } },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    // toggleSide() reads DOM display as source of truth. Set display to ""
    // (visible) to represent the "sidebar is currently open" precondition
    // before calling toggleSide(), which should then hide it (open: false).
    (document.getElementById("sidebar-right") as HTMLElement).style.display = "";

    mockUpdateSettings.mockClear();

    toggleSide("right");

    expect(mockUpdateSettings).toHaveBeenCalledOnce();
    // Extract the updater function and call it to inspect the result.
    const updater = mockUpdateSettings.mock.calls[0][0] as (s: object) => object;
    const result = updater({ sidebar: { right: { open: true } } }) as {
      sidebar: { right: { open: boolean } };
    };
    expect(result.sidebar.right.open).toBe(false);
  });

  it("calls updateSettings with open: true when showing", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: { right: { open: false, activeTabId: null, width: 220, panels: {} } },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    mockUpdateSettings.mockClear();

    toggleSide("right");

    expect(mockUpdateSettings).toHaveBeenCalledOnce();
    const updater = mockUpdateSettings.mock.calls[0][0] as (s: object) => object;
    const result = updater({ sidebar: { right: { open: false } } }) as {
      sidebar: { right: { open: boolean } };
    };
    expect(result.sidebar.right.open).toBe(true);
  });
});

// ── describe: accordion ──────────────────────────────────────────────────────

describe("SidebarManager — accordion", () => {
  it("collapses content area on chevron click (display: none)", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const toggleBtn = document.querySelector(".sidebar-accordion-toggle") as HTMLElement;
    toggleBtn.click();

    const content = document.querySelector(".sidebar-panel-content") as HTMLElement;
    expect(content.style.display).toBe("none");
  });

  it("expands content area on second chevron click", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const toggleBtn = document.querySelector(".sidebar-accordion-toggle") as HTMLElement;
    toggleBtn.click(); // collapse
    toggleBtn.click(); // expand

    const content = document.querySelector(".sidebar-panel-content") as HTMLElement;
    expect(content.style.display).toBe("");
  });

  it("persists accordion state via updateSettings", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    mockUpdateSettings.mockClear();

    const toggleBtn = document.querySelector(".sidebar-accordion-toggle") as HTMLElement;
    toggleBtn.click(); // collapse

    // updateSettings should have been called to persist accordionExpanded: false.
    expect(mockUpdateSettings).toHaveBeenCalled();
    const updater = mockUpdateSettings.mock.calls[0][0] as (s: object) => {
      sidebar: { right: { panels: { "panel-1": { accordionExpanded: boolean } } } };
    };
    const result = updater({ sidebar: {} });
    expect(result.sidebar.right.panels["panel-1"].accordionExpanded).toBe(false);
  });

  it("restores collapsed state from settings on register", () => {
    // Persist collapsed accordion state for panel-1.
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        right: {
          open: false,
          activeTabId: "panel-1",
          width: 220,
          panels: { "panel-1": { accordionExpanded: false } },
        },
      },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const content = document.querySelector(".sidebar-panel-content") as HTMLElement;
    expect(content.style.display).toBe("none");
  });
});

// ── describe: restoreFromSettings ────────────────────────────────────────────

describe("SidebarManager — restoreFromSettings", () => {
  it("does not make sidebar visible if open: true but no panels registered (EC-11, EC-23)", () => {
    // Eager-slot design: #sidebar-right exists in the DOM after init() but starts
    // hidden. restoreFromSettings() must NOT show an empty sidebar even when
    // settings.sidebar.right.open === true.
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        right: { open: true, activeTabId: null, width: 220, panels: {} },
      },
    });

    init();
    // No panel registered — sidebar-right exists but must remain hidden.
    restoreFromSettings();

    const sidebarEl = document.getElementById("sidebar-right") as HTMLElement;
    expect(sidebarEl).not.toBeNull(); // slot exists (eager)
    expect(sidebarEl.style.display).toBe("none"); // but must stay hidden (no panels)
  });

  it("applies open: false to hide the sidebar slot", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        right: { open: false, activeTabId: null, width: 220, panels: {} },
      },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    restoreFromSettings();

    const sidebarEl = document.getElementById("sidebar-right") as HTMLElement;
    expect(sidebarEl.style.display).toBe("none");
  });

  it("applies open: true to show the sidebar slot when panels are registered", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        right: { open: true, activeTabId: "panel-1", width: 220, panels: {} },
      },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    restoreFromSettings();

    const sidebarEl = document.getElementById("sidebar-right") as HTMLElement;
    expect(sidebarEl.style.display).toBe("");
  });

  it("shows all non-iconized panels regardless of persisted activeTabId (stacked mode)", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        right: {
          open: true,
          activeTabId: "panel-2",
          width: 220,
          panels: {},
        },
      },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right", { title: "P1" }));
    register("plugin-b", makeDescriptor("panel-2", "right", { title: "P2" }));

    restoreFromSettings();

    // Stacked mode: both panels visible, activeTabId is just a settings record.
    const w1 = document.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]') as HTMLElement;
    const w2 = document.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-2"]') as HTMLElement;
    expect(w1.style.display).not.toBe("none");
    expect(w2.style.display).not.toBe("none");
  });
});

// ── describe: toggle cycle stability (NFR-3) ─────────────────────────────────

describe("SidebarManager — toggle cycle stability (NFR-3)", () => {
  it("register → unregister → register produces one sidebar slot, one panel, no duplicate listeners", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    unregister("plugin-a", "panel-1");

    // Re-register the same panel.
    const renderSpy = vi.fn();
    register("plugin-a", makeDescriptor("panel-1", "right", { render: renderSpy }));

    // Exactly one #sidebar-right.
    expect(document.querySelectorAll("#sidebar-right").length).toBe(1);

    // Exactly one panel wrapper.
    expect(document.querySelectorAll(".sidebar-panel-wrapper").length).toBe(1);

    // render() was called once for the second registration.
    expect(renderSpy).toHaveBeenCalledOnce();
  });
});

// ── describe: settings writes (NFR-4) ────────────────────────────────────────

describe("SidebarManager — settings writes (NFR-4)", () => {
  it("uses updateSettings (immediate) for accordion toggle", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    mockUpdateSettings.mockClear();

    const toggleBtn = document.querySelector(".sidebar-accordion-toggle") as HTMLElement;
    toggleBtn.click();

    // Immediate updateSettings — not in-memory only.
    expect(mockUpdateSettings).toHaveBeenCalledOnce();
    expect(mockUpdateSettingsInMemory).not.toHaveBeenCalled();
  });

  it("uses updateSettingsInMemory during drag and saveSettingsDebounced on drag end", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    // Use the right sidebar's handle specifically. With eager-slot init() there
    // are two resize handles (one per sidebar), so we must be explicit.
    const sidebarEl = document.getElementById("sidebar-right") as HTMLElement;
    const handle = sidebarEl.querySelector(".sidebar-resize-handle") as HTMLElement;

    // Simulate a pointerdown → pointermove → pointerup sequence using pointer
    // capture. The SidebarManager resize handler uses hasPointerCapture() to
    // guard both pointermove and pointerup processing.
    //
    // happy-dom supports setPointerCapture; we call it directly to ensure the
    // handler's `hasPointerCapture` check returns true for our synthetic events.
    handle.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 1, clientX: 400, bubbles: true })
    );
    // Manually capture so hasPointerCapture(1) returns true for subsequent events.
    handle.setPointerCapture(1);

    handle.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 1, clientX: 380, bubbles: true })
    );

    // updateSettingsInMemory should be called during drag.
    expect(mockUpdateSettingsInMemory).toHaveBeenCalled();

    handle.dispatchEvent(
      new PointerEvent("pointerup", { pointerId: 1, bubbles: true })
    );

    // saveSettingsDebounced should be called on drag end.
    expect(mockSaveSettingsDebounced).toHaveBeenCalled();
  });

  it("uses updateSettings (immediate) for open/closed toggle", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: { right: { open: false, activeTabId: null, width: 220, panels: {} } },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    mockUpdateSettings.mockClear();

    toggleSide("right");

    expect(mockUpdateSettings).toHaveBeenCalledOnce();
    expect(mockUpdateSettingsInMemory).not.toHaveBeenCalledWith(
      expect.anything()
    );
  });
});

// ── describe: eager render (Blocking Item 2) ─────────────────────────────────

describe("SidebarManager — eager render", () => {
  it("render callback is called immediately when panel is registered", () => {
    // All panels must be rendered eagerly at registration time. There is no
    // lazy-render path; the render() call happens synchronously inside
    // register() before the function returns.
    init();
    const renderSpy = vi.fn();
    register("plugin-a", makeDescriptor("panel-1", "right", { render: renderSpy }));

    // render() must have been called exactly once, synchronously, at registration.
    expect(renderSpy).toHaveBeenCalledOnce();
  });
});

// ── describe: resize clamp (EC-15, EC-16) ────────────────────────────────────

describe("SidebarManager — resize clamp", () => {
  // Right sidebar drag math (right sidebar grows leftward):
  //   delta = startX - e.clientX
  //   newWidth = clamp(MIN=150, MAX=600, startWidth + delta)
  //
  // NOTE: happy-dom does not perform CSS layout, so slotEl.offsetWidth is always 0
  // (startWidth=0). The clientX values below are chosen so the computed newWidth
  // overflows the clamp boundaries even with startWidth=0.
  //
  // Minimum clamp: startX=400, clientX=700 → delta=-300, newWidth = 0+(-300)=-300 → 150
  // Maximum clamp: startX=700, clientX=0   → delta=700,  newWidth = 0+700=700      → 600

  it("clamps sidebar width to 150px minimum when drag would produce a narrower width (EC-15)", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const sidebarEl = document.getElementById("sidebar-right") as HTMLElement;
    // With eager-slot init(), both sidebars have resize handles. Select the
    // handle specifically from #sidebar-right to avoid ambiguity.
    const handle = sidebarEl.querySelector(".sidebar-resize-handle") as HTMLElement;

    // Set a known starting width so the clamp math is deterministic.
    sidebarEl.style.width = "300px";

    // pointerdown: capture drag start position.
    handle.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 1, clientX: 400, bubbles: true })
    );
    // Manually apply pointer capture so hasPointerCapture returns true in pointermove.
    handle.setPointerCapture(1);

    // pointermove to clientX=700: delta = 400 - 700 = -300, width = 0 → clamp to 150.
    handle.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 1, clientX: 700, bubbles: true })
    );

    expect(sidebarEl.style.width).toBe("150px");
  });

  it("clamps sidebar width to 600px maximum when drag would produce a wider width (EC-16)", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const sidebarEl = document.getElementById("sidebar-right") as HTMLElement;
    // With eager-slot init(), both sidebars have resize handles. Select the
    // handle specifically from #sidebar-right to avoid ambiguity.
    const handle = sidebarEl.querySelector(".sidebar-resize-handle") as HTMLElement;

    // happy-dom does not perform layout, so offsetWidth is always 0 (startWidth=0).
    // We therefore choose clientX values such that:
    //   delta = startX - clientX = 700 - 0 = 700
    //   newWidth = 0 + 700 = 700  → clamped to 600
    sidebarEl.style.width = "300px"; // visual hint for readers; offsetWidth stays 0 in happy-dom

    // pointerdown: capture drag start at clientX=700.
    handle.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 1, clientX: 700, bubbles: true })
    );
    // Manually apply pointer capture so hasPointerCapture returns true in pointermove.
    handle.setPointerCapture(1);

    // pointermove to clientX=0: delta = 700 - 0 = 700, newWidth = 0+700 = 700 → clamp to 600.
    handle.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 1, clientX: 0, bubbles: true })
    );

    expect(sidebarEl.style.width).toBe("600px");
  });
});

// ── describe: movePanel ───────────────────────────────────────────────────────

describe("SidebarManager — movePanel", () => {
  it("moves panel from right to left side", () => {
    // Both sidebars exist from init() time (eager-slot design).
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    // Right sidebar must exist and contain the panel; left sidebar also exists
    // (both slots are created eagerly) but the panel is not in it yet.
    expect(document.getElementById("sidebar-right")).not.toBeNull();
    expect(document.getElementById("sidebar-left")).not.toBeNull();

    // Panel wrapper must be inside #sidebar-right before the move.
    const rightEl = document.getElementById("sidebar-right")!;
    expect(rightEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();

    // Perform the move: panel should migrate to the left slot.
    movePanel("panel-1");

    // Panel wrapper must now be inside #sidebar-left.
    const leftEl = document.getElementById("sidebar-left");
    expect(leftEl).not.toBeNull();
    const wrapper = leftEl!.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]');
    expect(wrapper).not.toBeNull();

    // Panel wrapper must no longer be inside #sidebar-right.
    expect(rightEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).toBeNull();
  });

  it("persists panelSides to settings after movePanel", () => {
    init();
    register("plugin-a", makeDescriptor("auto-toc", "right"));
    mockUpdateSettings.mockClear();

    movePanel("auto-toc");

    // At least one updateSettings call must include panelSides["auto-toc"] === "left".
    // We find the relevant call by running every updater and checking the result.
    const calls = mockUpdateSettings.mock.calls as Array<[(s: object) => { sidebar: { panelSides?: Record<string, string> } }]>;
    const panelSideValues = calls
      .map(([updater]) => updater({ sidebar: { left: {}, right: {}, panelSides: {} } }))
      .map((result) => result.sidebar?.panelSides?.["auto-toc"]);

    expect(panelSideValues).toContain("left");
  });

  it("respects persisted panelSides on re-register (panel lands on overridden side)", () => {
    // Pre-configure settings so that "test-panel" has been previously moved to
    // the left side, even though its descriptor declares side: "right".
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        left:  { open: false, activeTabId: null, width: 220, panels: {} },
        right: { open: false, activeTabId: null, width: 220, panels: {} },
        panelSides: { "test-panel": "left" },
      },
    });

    init();
    // Register with side: "right" — the persisted override should win.
    register("plugin-a", makeDescriptor("test-panel", "right"));

    // The panel wrapper must be inside #sidebar-left, not #sidebar-right.
    const leftEl = document.getElementById("sidebar-left");
    expect(leftEl).not.toBeNull();
    const wrapper = leftEl!.querySelector('.sidebar-panel-wrapper[data-panel-id="test-panel"]');
    expect(wrapper).not.toBeNull();

    // #sidebar-right exists (eager-slot design) but must NOT contain the panel.
    const rightEl = document.getElementById("sidebar-right");
    expect(rightEl).not.toBeNull();
    expect(rightEl!.querySelector('.sidebar-panel-wrapper[data-panel-id="test-panel"]')).toBeNull();
  });

  it("header has no dock icon; dragging the name is how a panel moves", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const wrapper = document.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]');
    expect(wrapper).not.toBeNull();
    expect(wrapper!.querySelector(".sidebar-move-btn")).toBeNull();
    expect(wrapper!.querySelector(".sidebar-panel-drag-handle")).not.toBeNull();
  });

  it("header is a chevron and a name, with option icons in the row under the name", () => {
    init();
    register("plugin-a", {
      ...makeDescriptor("panel-1", "right"),
      headerActions: [
        { icon: "S", title: "Search", onClick: () => {} },
        { icon: "P", title: "Pin", onClick: () => {} },
      ],
    });

    const header = document.querySelector(
      '.sidebar-panel-wrapper[data-panel-id="panel-1"] .sidebar-panel-header'
    );
    expect(header).not.toBeNull();
    expect(header!.querySelector(".sidebar-panel-icon")).toBeNull();

    const toggle = header!.querySelector(".sidebar-accordion-toggle")!;
    const title = header!.querySelector(".sidebar-panel-title")!;
    expect(
      toggle.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    const titleRow = header!.querySelector(".sidebar-panel-title-row")!;
    expect(titleRow.querySelector(".sidebar-title-action")).toBeNull();
    const actions = header!.querySelector(".sidebar-panel-actions")!;
    expect(
      Array.from(actions.querySelectorAll(".sidebar-header-action-btn")).map((el) => el.getAttribute("aria-label"))
    ).toEqual(["Search", "Pin"]);
    expect(header!.querySelector(".sidebar-move-btn")).toBeNull();
  });

  it("a single header icon sits on the right of the title", () => {
    init();
    register("plugin-a", {
      ...makeDescriptor("panel-1", "right"),
      headerActions: [{ icon: "+", title: "Choose schema file", onClick: () => {} }],
    });

    const header = document.querySelector(
      '.sidebar-panel-wrapper[data-panel-id="panel-1"] .sidebar-panel-header'
    )!;
    const corner = header.querySelector(".sidebar-panel-title-row .sidebar-title-action");
    expect(corner?.getAttribute("aria-label")).toBe("Choose schema file");
    expect(header.querySelector(".sidebar-panel-actions")).toBeNull();
  });

  it("an ellipsis or gear sits on the right of the title and the other icons stay below", () => {
    init();
    register("plugin-a", {
      ...makeDescriptor("panel-1", "right"),
      headerActions: [
        { icon: "S", title: "Search", onClick: () => {} },
        { icon: "⋯", title: "Manage Vaults", onClick: () => {} },
        { icon: "P", title: "Pin", onClick: () => {} },
      ],
    });
    register("plugin-b", {
      ...makeDescriptor("panel-2", "right"),
      headerActions: [
        { icon: "↻", title: "Refresh", onClick: () => {} },
        { icon: "⚙", title: "Graph settings", onClick: () => {} },
      ],
    });

    const files = document.querySelector(
      '.sidebar-panel-wrapper[data-panel-id="panel-1"] .sidebar-panel-header'
    )!;
    expect(files.querySelector(".sidebar-title-action")?.getAttribute("aria-label")).toBe("Manage Vaults");
    expect(
      Array.from(files.querySelectorAll(".sidebar-panel-actions .sidebar-header-action-btn")).map((el) =>
        el.getAttribute("aria-label")
      )
    ).toEqual(["Search", "Pin"]);

    const graph = document.querySelector(
      '.sidebar-panel-wrapper[data-panel-id="panel-2"] .sidebar-panel-header'
    )!;
    expect(graph.querySelector(".sidebar-title-action")?.getAttribute("aria-label")).toBe("Graph settings");
    expect(
      graph.querySelector(".sidebar-panel-actions .sidebar-header-action-btn")?.getAttribute("aria-label")
    ).toBe("Refresh");
  });

  it("movePanelToSide places a panel on the top dock and then the bottom dock", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    movePanelToSide("panel-1", "top");
    const topEl = document.getElementById("sidebar-top")!;
    expect(topEl.style.display).toBe("");
    expect(topEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();

    movePanelToSide("panel-1", "bottom");
    const bottomEl = document.getElementById("sidebar-bottom")!;
    expect(bottomEl.style.display).toBe("");
    expect(bottomEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();
    expect(topEl.style.display).toBe("none");
  });

  it("is a no-op for unknown panelId — does not throw", () => {
    init();
    expect(() => movePanel("nonexistent")).not.toThrow();
  });

  it("old slot stays in DOM (empty) when last panel moves away — eager-slot design", () => {
    // Eager-slot design: the slot DOM element is never removed.
    // When the last panel moves away from a side, the slot stays in the DOM
    // (empty, hidden) — only settings are updated to reflect open: false.
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    // Confirm right sidebar exists before the move.
    expect(document.getElementById("sidebar-right")).not.toBeNull();

    movePanel("panel-1");

    // Right sidebar must STILL exist in the DOM (not torn down).
    const rightEl = document.getElementById("sidebar-right") as HTMLElement;
    expect(rightEl).not.toBeNull();

    // No panel wrappers should remain in the right slot.
    expect(rightEl.querySelectorAll(".sidebar-panel-wrapper").length).toBe(0);

    // Left sidebar exists and contains the panel.
    const leftEl = document.getElementById("sidebar-left");
    expect(leftEl).not.toBeNull();
    expect(leftEl!.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();
  });

  it("saves accordion state to new side slot after movePanel", () => {
    // This test verifies that _setAccordionState uses panel.effectiveSide
    // (not panel.descriptor.side) when persisting accordion state. After a
    // movePanel() call the panel's effectiveSide is "left", but
    // descriptor.side remains "right". Clicking the accordion toggle must
    // write accordionExpanded to sidebar.left.panels["panel-1"], not to
    // sidebar.right.panels["panel-1"].

    init();
    // Register a panel on the right (descriptor.side = "right").
    register("plugin-a", makeDescriptor("panel-1", "right"));

    // Move the panel to the left. effectiveSide is now "left".
    movePanel("panel-1");

    // Clear all prior updateSettings calls so only the accordion call is captured.
    mockUpdateSettings.mockClear();

    // Click the accordion toggle to collapse the panel.
    // The toggle button lives inside the wrapper that is now in #sidebar-left.
    const wrapper = document.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]') as HTMLElement;
    const toggleBtn = wrapper.querySelector(".sidebar-accordion-toggle") as HTMLElement;
    toggleBtn.click();

    // updateSettings must have been called at least once (for the accordion persist).
    expect(mockUpdateSettings).toHaveBeenCalled();

    // Run every captured updater and find the one that writes the accordion state.
    // The correct updater will produce sidebar.left.panels["panel-1"].accordionExpanded.
    const calls = mockUpdateSettings.mock.calls as Array<[(s: object) => {
      sidebar: {
        left?: { panels?: Record<string, { accordionExpanded?: boolean }> };
        right?: { panels?: Record<string, { accordionExpanded?: boolean }> };
      };
    }]>;

    // Provide a base settings object that mirrors the state after movePanel:
    // left side exists (panel has been moved there), right side is empty.
    const baseSettings = {
      sidebar: {
        left:  { open: true, activeTabId: "panel-1", width: 220, panels: {} },
        right: { open: false, activeTabId: null, width: 220, panels: {} },
        panelSides: { "panel-1": "left" },
      },
    };

    // Look for an updater whose result places accordionExpanded on the LEFT side.
    const accordionValues = calls
      .map(([updater]) => updater(baseSettings))
      .map((result) => result.sidebar?.left?.panels?.["panel-1"]?.accordionExpanded);

    // Panel starts expanded; clicking once collapses it → accordionExpanded: false.
    expect(accordionValues).toContain(false);

    // Verify the RIGHT side was not written to — would indicate the bug is present.
    const wrongSideValues = calls
      .map(([updater]) => updater(baseSettings))
      .map((result) => result.sidebar?.right?.panels?.["panel-1"]?.accordionExpanded);

    expect(wrongSideValues).not.toContain(false);
  });
});

// ── describe: movePanelToSide ─────────────────────────────────────────────────

describe("SidebarManager — movePanelToSide", () => {
  it("moves panel to the specified side", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    // Panel is currently on the right. Move explicitly to left.
    movePanelToSide("panel-1", "left");

    const leftEl = document.getElementById("sidebar-left")!;
    expect(leftEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();

    const rightEl = document.getElementById("sidebar-right")!;
    expect(rightEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).toBeNull();
  });

  it("movePanelToSide to same side is a no-op — panel stays, no extra updateSettings calls", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    // Clear the calls made by register() before testing the same-side no-op.
    mockUpdateSettings.mockClear();

    // Calling movePanelToSide with the current side must be a no-op.
    movePanelToSide("panel-1", "right");

    // No settings writes should have occurred.
    expect(mockUpdateSettings).not.toHaveBeenCalled();

    // Panel must still be in #sidebar-right.
    const rightEl = document.getElementById("sidebar-right")!;
    expect(rightEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();
  });

  it("is a no-op for an unknown panelId — does not throw", () => {
    init();
    expect(() => movePanelToSide("nonexistent", "left")).not.toThrow();
  });

  it("persists panelSides override to settings after movePanelToSide", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    mockUpdateSettings.mockClear();

    movePanelToSide("panel-1", "left");

    // At least one updateSettings call must include panelSides["panel-1"] === "left".
    const calls = mockUpdateSettings.mock.calls as Array<
      [(s: object) => { sidebar: { panelSides?: Record<string, string> } }]
    >;
    const panelSideValues = calls
      .map(([updater]) => updater({ sidebar: { left: {}, right: {}, panelSides: {} } }))
      .map((result) => result.sidebar?.panelSides?.["panel-1"]);

    expect(panelSideValues).toContain("left");
  });

  it("moves panel to top and bottom docks, opens the target slot, and persists panelSides", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    mockUpdateSettings.mockClear();

    movePanelToSide("panel-1", "top");

    const topEl = document.getElementById("sidebar-top")!;
    expect(topEl.style.display).toBe("");
    expect(topEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();

    const topCalls = mockUpdateSettings.mock.calls as Array<
      [(s: object) => { sidebar: { panelSides?: Record<string, string> } }]
    >;
    expect(
      topCalls
        .map(([u]) => u({ sidebar: { left: {}, right: {}, panelSides: {} } }))
        .map((r) => r.sidebar?.panelSides?.["panel-1"])
    ).toContain("top");

    mockUpdateSettings.mockClear();
    movePanelToSide("panel-1", "bottom");

    const bottomEl = document.getElementById("sidebar-bottom")!;
    expect(bottomEl.style.display).toBe("");
    expect(bottomEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();
    expect(topEl.style.display).toBe("none");
  });

  it("clamps vertical resize height on top and bottom docks to [120, 450]", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    movePanelToSide("panel-1", "top");

    const topEl = document.getElementById("sidebar-top") as HTMLElement;
    const topHandle = topEl.querySelector(".sidebar-resize-handle") as HTMLElement;
    topEl.style.height = "200px";

    // Shrink past minimum (startY=300, clientY=100 → delta=-200 → 0 → clamped to 120).
    topHandle.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 1, clientY: 300, bubbles: true })
    );
    topHandle.setPointerCapture(1);
    topHandle.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 1, clientY: 100, bubbles: true })
    );
    expect(topEl.style.height).toBe("120px");
    topHandle.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, bubbles: true }));

    // Grow past maximum (startY=100, clientY=600 → delta=+500 → 620 → clamped to 450).
    topHandle.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 2, clientY: 100, bubbles: true })
    );
    topHandle.setPointerCapture(2);
    topHandle.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 2, clientY: 600, bubbles: true })
    );
    expect(topEl.style.height).toBe("450px");
    topHandle.dispatchEvent(new PointerEvent("pointerup", { pointerId: 2, bubbles: true }));
  });

  it("supports cross-dock drag-and-drop from panel header to Top or Bottom dock edge", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const dragHandle = document.querySelector(
      '.sidebar-panel-wrapper[data-panel-id="panel-1"] .sidebar-panel-drag-handle'
    ) as HTMLElement;
    expect(dragHandle).not.toBeNull();

    // Start dragging from center-right (x=500, y=300) and move to the top edge (x=500, y=10).
    dragHandle.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 1, button: 0, clientX: 500, clientY: 300, bubbles: true })
    );
    dragHandle.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 1, clientX: 500, clientY: 10, bubbles: true })
    );

    // All 4 drop zones should be rendered while dragging, with top highlighted
    // and each drop zone wrapping its label in `.panel-dock-drop-zone-label`.
    const dropZones = document.querySelectorAll(".panel-dock-drop-zone");
    expect(dropZones.length).toBe(4);
    for (const zone of dropZones) {
      const label = zone.querySelector(".panel-dock-drop-zone-label");
      expect(label).not.toBeNull();
      expect(label?.textContent).toMatch(/^(Left|Right|Top|Bottom) Dock$/);
    }
    const topZone = document.querySelector('.panel-dock-drop-zone[data-dock-side="top"]');
    expect(topZone?.classList.contains("is-active")).toBe(true);

    // Drop on the top edge → panel moves to #sidebar-top and opens it.
    dragHandle.dispatchEvent(
      new PointerEvent("pointerup", { pointerId: 1, clientX: 500, clientY: 10, bubbles: true })
    );

    const topEl = document.getElementById("sidebar-top")!;
    expect(topEl.style.display).toBe("");
    expect(topEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();
    expect(document.querySelector(".panel-dock-drop-zones")).toBeNull();
  });
});

// ── describe: icon strip ──────────────────────────────────────────────────────

describe("SidebarManager — icon strip", () => {
  it("register() appends an icon button to the icon strip", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const sidebarEl = document.getElementById("sidebar-right")!;
    const strip = sidebarEl.querySelector(".sidebar-icon-strip");
    expect(strip).not.toBeNull();

    const btn = strip!.querySelector(".sidebar-icon-btn");
    expect(btn).not.toBeNull();
  });

  it("icon button uses descriptor.icon when provided", () => {
    init();
    register("plugin-a", { ...makeDescriptor("panel-1", "right", { title: "Explorer" }), icon: "📁" });

    const btn = document.querySelector(".sidebar-icon-btn")!;
    expect(btn.textContent).toBe("📁");
  });

  it("icon button falls back to title.charAt(0) when icon is absent", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right", { title: "Files" }));

    const btn = document.querySelector(".sidebar-icon-btn")!;
    expect(btn.textContent).toBe("F");
  });

  it("unregister() removes the icon button from the strip", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    expect(document.querySelector(".sidebar-icon-btn")).not.toBeNull();

    unregister("plugin-a", "panel-1");

    expect(document.querySelector(".sidebar-icon-btn")).toBeNull();
  });

  it("clicking icon on iconized panel un-iconizes and activates it", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    // Pre-iconize by simulating persisted state: set is-iconized on wrapper.
    const wrapper = document.querySelector<HTMLElement>(".sidebar-panel-wrapper")!;
    wrapper.classList.add("is-iconized");
    wrapper.style.display = "none";

    const btn = document.querySelector<HTMLButtonElement>(".sidebar-icon-btn")!;
    btn.click();

    // Panel should be un-iconized and visible.
    expect(wrapper.classList.contains("is-iconized")).toBe(false);
    expect(wrapper.style.display).not.toBe("none");
  });

  it("icon button is full strength when the panel is shown and greyed when hidden", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    register("plugin-b", makeDescriptor("panel-2", "right", { title: "Second" }));

    const style = document.createElement("style");
    style.textContent = SIDEBAR_ICON_STATE_CSS;
    document.head.appendChild(style);

    const strip = document.querySelector<HTMLElement>("#sidebar-right .sidebar-icon-strip")!;
    strip.classList.add("is-expanded");

    const shown = strip.querySelector<HTMLButtonElement>('[data-panel-id="panel-1"]')!;
    const hidden = strip.querySelector<HTMLButtonElement>('[data-panel-id="panel-2"]')!;

    expect(shown.classList.contains("is-active")).toBe(true);
    expect(hidden.classList.contains("is-active")).toBe(true);
    expect(getComputedStyle(shown).opacity).toBe("1");

    hidden.click();

    expect(hidden.classList.contains("is-active")).toBe(false);
    expect(getComputedStyle(hidden).opacity).toBe("0.4");
    expect(getComputedStyle(shown).opacity).toBe("1");

    hidden.click();

    expect(hidden.classList.contains("is-active")).toBe(true);
    expect(getComputedStyle(hidden).opacity).toBe("1");
  });

  it("a panel restored as hidden starts with a greyed icon button", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        right: {
          open: true,
          activeTabId: "panel-1",
          width: 220,
          panels: { "panel-1": { accordionExpanded: true, iconized: true } },
        },
      },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const style = document.createElement("style");
    style.textContent = SIDEBAR_ICON_STATE_CSS;
    document.head.appendChild(style);

    const strip = document.querySelector<HTMLElement>("#sidebar-right .sidebar-icon-strip")!;
    strip.classList.add("is-expanded");
    const btn = strip.querySelector<HTMLButtonElement>(".sidebar-icon-btn")!;

    expect(btn.classList.contains("is-active")).toBe(false);
    expect(getComputedStyle(btn).opacity).toBe("0.4");
  });

  it("clicking icon on non-pinned expanded panel iconizes it", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const wrapper = document.querySelector<HTMLElement>(".sidebar-panel-wrapper")!;
    expect(wrapper.classList.contains("is-iconized")).toBe(false);

    const btn = document.querySelector<HTMLButtonElement>(".sidebar-icon-btn")!;
    btn.click();

    expect(wrapper.classList.contains("is-iconized")).toBe(true);
    expect(wrapper.style.display).toBe("none");
  });

  it("clicking icon on pinned panel is a no-op", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        right: {
          open: true,
          activeTabId: "panel-1",
          width: 220,
          panels: { "panel-1": { accordionExpanded: true, pinned: true } },
        },
      },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const wrapper = document.querySelector<HTMLElement>(".sidebar-panel-wrapper")!;
    const btn = document.querySelector<HTMLButtonElement>(".sidebar-icon-btn")!;
    btn.click();

    // Pinned panel must not become iconized.
    expect(wrapper.classList.contains("is-iconized")).toBe(false);
  });

  it("contentAreaEl is hidden when all panels on a side are iconized", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const contentArea = document.querySelector<HTMLElement>("#sidebar-right .sidebar-content-area")!;

    // Click icon to iconize the single panel.
    const btn = document.querySelector<HTMLButtonElement>(".sidebar-icon-btn")!;
    btn.click();

    expect(contentArea.style.display).toBe("none");
  });

  it("contentAreaEl is restored when a panel is un-iconized", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const contentArea = document.querySelector<HTMLElement>("#sidebar-right .sidebar-content-area")!;
    const btn = document.querySelector<HTMLButtonElement>(".sidebar-icon-btn")!;

    btn.click(); // iconize
    expect(contentArea.style.display).toBe("none");

    btn.click(); // un-iconize
    expect(contentArea.style.display).toBe("");
  });

  it("panel header right-click context menu shows Pin panel option", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const header = document.querySelector<HTMLElement>(".sidebar-panel-header")!;
    header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 100, clientY: 100 }));

    const menu = document.querySelector(".sidebar-panel-ctx-menu");
    expect(menu).not.toBeNull();
    expect(menu!.textContent).toContain("Pin panel");

    // Cleanup
    menu!.remove();
  });

  it("panel header right-click → Pin panel → persists pinned state and adds is-pinned to icon button", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    mockUpdateSettings.mockClear();

    const header = document.querySelector<HTMLElement>(".sidebar-panel-header")!;
    header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 100, clientY: 100 }));

    const menuItem = document.querySelector<HTMLElement>(".sidebar-panel-ctx-menu li")!;
    menuItem.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));

    // updateSettings should have been called with pinned: true
    expect(mockUpdateSettings).toHaveBeenCalled();
    const calls = mockUpdateSettings.mock.calls as Array<[(s: object) => {
      sidebar: { right: { panels: { "panel-1": { pinned?: boolean } } } };
    }]>;
    const results = calls.map(([updater]) => updater({
      sidebar: { right: { open: true, activeTabId: "panel-1", width: 220, panels: {} } },
    }));
    expect(results.some((r) => r.sidebar?.right?.panels?.["panel-1"]?.pinned === true)).toBe(true);

    // Icon button should have is-pinned class
    const iconBtn = document.querySelector<HTMLButtonElement>(".sidebar-icon-btn")!;
    expect(iconBtn.classList.contains("is-pinned")).toBe(true);

    // Panel wrapper should also have is-pinned (drives the header red dot)
    const wrapper = document.querySelector<HTMLElement>(".sidebar-panel-wrapper")!;
    expect(wrapper.classList.contains("is-pinned")).toBe(true);
  });

  it("iconizeNonPinnedOrToggle iconizes only non-pinned panels", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        right: {
          open: true,
          activeTabId: "panel-1",
          width: 220,
          panels: {
            "panel-1": { accordionExpanded: true, pinned: true },
            "panel-2": { accordionExpanded: true, pinned: false },
          },
        },
      },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right", { title: "P1" }));
    register("plugin-b", makeDescriptor("panel-2", "right", { title: "P2" }));

    iconizeNonPinnedOrToggle("right");

    const w1 = document.querySelector<HTMLElement>('.sidebar-panel-wrapper[data-panel-id="panel-1"]')!;
    const w2 = document.querySelector<HTMLElement>('.sidebar-panel-wrapper[data-panel-id="panel-2"]')!;

    // panel-1 is pinned — must NOT be iconized.
    expect(w1.classList.contains("is-iconized")).toBe(false);
    // panel-2 is not pinned — must be iconized.
    expect(w2.classList.contains("is-iconized")).toBe(true);
  });

  it("iconizeNonPinnedOrToggle falls back to toggleSide when all panels are pinned", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        right: {
          open: true,
          activeTabId: "panel-1",
          width: 220,
          panels: { "panel-1": { accordionExpanded: true, pinned: true } },
        },
      },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    // Set slot to visible so toggleSide can close it.
    document.getElementById("sidebar-right")!.style.display = "";

    iconizeNonPinnedOrToggle("right");

    // toggleSide would have toggled the slot visibility.
    expect(document.getElementById("sidebar-right")!.style.display).toBe("none");
  });

  it("restoreFromSettings hides contentAreaEl when all panels are iconized", () => {
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        right: {
          open: true,
          activeTabId: "panel-1",
          width: 220,
          panels: { "panel-1": { accordionExpanded: true, iconized: true } },
        },
      },
    });

    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    restoreFromSettings();

    const contentArea = document.querySelector<HTMLElement>("#sidebar-right .sidebar-content-area")!;
    expect(contentArea).not.toBeNull();
    expect(contentArea.style.display).toBe("none");
  });

  describe("top and bottom trays", () => {
    function injectSidebarCss(): void {
      const style = document.createElement("style");
      style.textContent = SIDEBAR_ICON_STATE_CSS;
      document.head.appendChild(style);
    }

    it("left and right sidebars keep a visible icon strip", () => {
      init();
      register("plugin-a", makeDescriptor("panel-l", "left"));
      register("plugin-b", makeDescriptor("panel-r", "right"));
      injectSidebarCss();

      for (const side of ["left", "right"]) {
        const strip = document.querySelector<HTMLElement>(`#sidebar-${side} .sidebar-icon-strip`);
        expect(strip).not.toBeNull();
        expect(getComputedStyle(strip!).display).not.toBe("none");
      }
    });

    it("a panel on the top tray has no visible icon strip", () => {
      init();
      register("plugin-a", { ...makeDescriptor("panel-1"), side: "top" as const });
      injectSidebarCss();

      const strip = document.querySelector<HTMLElement>("#sidebar-top .sidebar-icon-strip");
      expect(strip === null || getComputedStyle(strip).display === "none").toBe(true);
    });

    it("Chat on the bottom tray shows the panel and no icon strip", () => {
      mockGetCurrentSettings.mockReturnValue({
        sidebar: {
          bottom: { open: true, activeTabId: "chat", height: 200, panels: {} },
        },
      });
      init();
      register("chat-plugin", { ...makeDescriptor("chat", "right", { title: "Chat" }), side: "bottom" as const });
      restoreFromSettings();
      injectSidebarCss();

      const strip = document.querySelector<HTMLElement>("#sidebar-bottom .sidebar-icon-strip");
      expect(strip === null || getComputedStyle(strip).display === "none").toBe(true);

      const wrapper = document.querySelector<HTMLElement>('#sidebar-bottom .sidebar-panel-wrapper[data-panel-id="chat"]')!;
      const contentArea = document.querySelector<HTMLElement>("#sidebar-bottom .sidebar-content-area")!;
      expect(wrapper).not.toBeNull();
      expect(wrapper.classList.contains("is-iconized")).toBe(false);
      expect(wrapper.style.display).not.toBe("none");
      expect(contentArea.style.display).not.toBe("none");
      expect(document.getElementById("sidebar-bottom")!.style.display).not.toBe("none");
    });

    it.each(["top", "bottom"] as const)(
      "a panel restored onto the %s tray is shown even if saved as iconized",
      (side) => {
        mockGetCurrentSettings.mockReturnValue({
          sidebar: {
            [side]: {
              open: true,
              activeTabId: "panel-1",
              height: 200,
              panels: { "panel-1": { accordionExpanded: true, iconized: true } },
            },
          },
        });
        init();
        register("plugin-a", { ...makeDescriptor("panel-1"), side });
        restoreFromSettings();

        const wrapper = document.querySelector<HTMLElement>(`#sidebar-${side} .sidebar-panel-wrapper`)!;
        const contentArea = document.querySelector<HTMLElement>(`#sidebar-${side} .sidebar-content-area`)!;
        expect(wrapper.classList.contains("is-iconized")).toBe(false);
        expect(wrapper.style.display).not.toBe("none");
        expect(contentArea.style.display).not.toBe("none");
      },
    );

    it("an iconized panel moved onto the bottom tray is shown", () => {
      init();
      register("plugin-a", makeDescriptor("panel-1", "right"));
      document.querySelector<HTMLButtonElement>(".sidebar-icon-btn")!.click();
      const wrapper = document.querySelector<HTMLElement>('.sidebar-panel-wrapper[data-panel-id="panel-1"]')!;
      expect(wrapper.classList.contains("is-iconized")).toBe(true);

      movePanelToSide("panel-1", "bottom");

      expect(wrapper.closest("#sidebar-bottom")).not.toBeNull();
      expect(wrapper.classList.contains("is-iconized")).toBe(false);
      expect(wrapper.style.display).not.toBe("none");
      expect(document.querySelector<HTMLElement>("#sidebar-bottom .sidebar-content-area")!.style.display).not.toBe("none");
    });

    it("iconizeNonPinnedOrToggle on the bottom tray toggles the tray instead of iconizing", () => {
      init();
      register("plugin-a", { ...makeDescriptor("panel-1"), side: "bottom" as const });
      const slot = document.getElementById("sidebar-bottom")!;
      slot.style.display = "";

      iconizeNonPinnedOrToggle("bottom");

      const wrapper = document.querySelector<HTMLElement>('.sidebar-panel-wrapper[data-panel-id="panel-1"]')!;
      expect(wrapper.classList.contains("is-iconized")).toBe(false);
      expect(slot.style.display).toBe("none");
    });
  });

  it("panel wrapper is inside .sidebar-content-area, not directly in the slot root", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));

    const sidebarEl = document.getElementById("sidebar-right")!;
    // Direct children of slot root should NOT include panel wrapper.
    const directWrapper = Array.from(sidebarEl.children).find(
      (c) => c.classList.contains("sidebar-panel-wrapper")
    );
    expect(directWrapper).toBeUndefined();

    // Panel wrapper must be inside .sidebar-content-area.
    const contentArea = sidebarEl.querySelector(".sidebar-content-area")!;
    expect(contentArea.querySelector(".sidebar-panel-wrapper")).not.toBeNull();
  });
});

// ── describe: Lock Panel Positions & Workspace Panel-Locations (t-684a) ──────

describe("SidebarManager — Lock Panel Positions & Workspace Panel-Locations (t-684a)", () => {
  it("when sidebar.locked is true, pointer drag on .sidebar-panel-drag-handle and .sidebar-resize-handle are inert, while .sidebar-accordion-toggle still expands/collapses", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    register("plugin-b", makeDescriptor("panel-2", "right"));

    const rightEl = document.getElementById("sidebar-right") as HTMLElement;
    rightEl.style.width = "260px";

    setPanelPositionsLocked(true);
    expect(isPanelPositionsLocked()).toBe(true);
    expect(document.getElementById("app-row")?.classList.contains("is-panels-locked")).toBe(true);

    // 1. Pointer drag on .sidebar-panel-drag-handle is inert (no ghost/drop-zones, does not move to top dock).
    const dragHandle = document.querySelector(
      '.sidebar-panel-wrapper[data-panel-id="panel-1"] .sidebar-panel-drag-handle'
    ) as HTMLElement;
    dragHandle.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 1, button: 0, clientX: 500, clientY: 300, bubbles: true })
    );
    dragHandle.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 1, clientX: 500, clientY: 10, bubbles: true })
    );
    expect(document.querySelector(".panel-dock-drop-zones")).toBeNull();
    expect(document.querySelector(".panel-drag-ghost")).toBeNull();
    dragHandle.dispatchEvent(
      new PointerEvent("pointerup", { pointerId: 1, clientX: 500, clientY: 10, bubbles: true })
    );
    expect(rightEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();
    expect(document.getElementById("sidebar-top")!.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).toBeNull();

    // 2. Pointer drag on .sidebar-resize-handle is inert.
    mockUpdateSettingsInMemory.mockClear();
    const resizeHandle = rightEl.querySelector(".sidebar-resize-handle") as HTMLElement;
    resizeHandle.dispatchEvent(
      new PointerEvent("pointerdown", { pointerId: 2, clientX: 400, bubbles: true })
    );
    resizeHandle.setPointerCapture(2);
    resizeHandle.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 2, clientX: 250, bubbles: true })
    );
    resizeHandle.dispatchEvent(
      new PointerEvent("pointerup", { pointerId: 2, bubbles: true })
    );
    expect(rightEl.style.width).toBe("260px");
    expect(mockUpdateSettingsInMemory).not.toHaveBeenCalled();

    // 4. .sidebar-accordion-toggle still expands and collapses while locked.
    const toggleBtn = document.querySelector(
      '.sidebar-panel-wrapper[data-panel-id="panel-1"] .sidebar-accordion-toggle'
    ) as HTMLButtonElement;
    const contentEl = document.querySelector(
      '.sidebar-panel-wrapper[data-panel-id="panel-1"] .sidebar-panel-content'
    ) as HTMLElement;
    expect(contentEl.style.display).not.toBe("none");
    toggleBtn.click();
    expect(contentEl.style.display).toBe("none");
    toggleBtn.click();
    expect(contentEl.style.display).toBe("");

    // Unlocking clears the lock. Dragging the name is how a panel moves.
    togglePanelPositionsLock();
    expect(isPanelPositionsLocked()).toBe(false);
    expect(document.querySelector(".sidebar-move-btn")).toBeNull();
  });

  it("saving a Workspace Panel-Locations preset captures panelSides and all four slot states; applying that preset after moving panels restores their dock sides, order, open states, and dimensions", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "left"));
    register("plugin-b", makeDescriptor("panel-2", "right"));
    register("plugin-c", makeDescriptor("panel-3", "right"));

    // Arrange custom layout: move panel-3 to top dock, set custom dimensions.
    // Register no longer forces docks open — open the ones this preset needs.
    movePanelToSide("panel-3", "top");
    const leftEl = document.getElementById("sidebar-left") as HTMLElement;
    const rightEl = document.getElementById("sidebar-right") as HTMLElement;
    const topEl = document.getElementById("sidebar-top") as HTMLElement;
    const bottomEl = document.getElementById("sidebar-bottom") as HTMLElement;
    leftEl.style.display = "";
    rightEl.style.display = "";
    topEl.style.display = "";
    bottomEl.style.display = "none";
    leftEl.style.width = "280px";
    rightEl.style.width = "310px";
    topEl.style.height = "180px";
    mockGetCurrentSettings.mockReturnValue({
      sidebar: {
        left: { open: true, activeTabId: "panel-1", width: 280, panels: {} },
        right: { open: true, activeTabId: "panel-2", width: 310, panels: {} },
        top: { open: true, activeTabId: "panel-3", width: 220, height: 180, panels: {} },
        bottom: { open: false, activeTabId: null, width: 220, height: 200, panels: {} },
        panelSides: {
          "panel-1": "left",
          "panel-2": "right",
          "panel-3": "top",
        },
      },
    });

    const saved = savePanelLocationPreset("Writing Focus");
    expect(saved).not.toBeNull();
    expect(saved!.name).toBe("Writing Focus");
    expect(saved!.panelSides).toEqual({
      "panel-1": "left",
      "panel-2": "right",
      "panel-3": "top",
    });
    expect(saved!.slots.left.open).toBe(true);
    expect(saved!.slots.left.width).toBe(280);
    expect(saved!.slots.right.open).toBe(true);
    expect(saved!.slots.right.width).toBe(310);
    expect(saved!.slots.top.open).toBe(true);
    expect(saved!.slots.top.height).toBe(180);
    expect(saved!.slots.bottom.open).toBe(false);

    // Scramble layout: move panels around, resize docks, close left dock.
    movePanelToSide("panel-1", "bottom");
    movePanelToSide("panel-3", "right");
    leftEl.style.width = "160px";
    rightEl.style.width = "420px";
    topEl.style.height = "300px";
    expect(bottomEl.style.display).toBe("");
    expect(topEl.style.display).toBe("none");

    // Apply the saved preset and verify everything is restored.
    const applied = applyPanelLocationPreset("Writing Focus");
    expect(applied).toBe(true);

    expect(leftEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();
    expect(rightEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-2"]')).not.toBeNull();
    expect(topEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-3"]')).not.toBeNull();
    expect(bottomEl.querySelectorAll(".sidebar-panel-wrapper").length).toBe(0);

    expect(leftEl.style.display).toBe("");
    expect(rightEl.style.display).toBe("");
    expect(topEl.style.display).toBe("");
    expect(bottomEl.style.display).toBe("none");

    expect(leftEl.style.width).toBe("280px");
    expect(rightEl.style.width).toBe("310px");
    expect(topEl.style.height).toBe("180px");
  });

  it("resetting to default clears panelSides overrides, returns panels to Left/Right, and hides Top and Bottom docks", () => {
    init();
    register("plugin-a", makeDescriptor("panel-left", "left", { defaultWidth: 240 }));
    register("plugin-b", makeDescriptor("panel-right", "right", { defaultWidth: 260 }));

    // Move panels into Top and Bottom docks and alter sizes.
    movePanelToSide("panel-left", "top");
    movePanelToSide("panel-right", "bottom");

    const leftEl = document.getElementById("sidebar-left") as HTMLElement;
    const rightEl = document.getElementById("sidebar-right") as HTMLElement;
    const topEl = document.getElementById("sidebar-top") as HTMLElement;
    const bottomEl = document.getElementById("sidebar-bottom") as HTMLElement;

    expect(topEl.style.display).toBe("");
    expect(bottomEl.style.display).toBe("");

    mockUpdateSettings.mockClear();
    resetPanelLocationsToDefault();

    // Panels are back on their default Left/Right sides.
    expect(leftEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-left"]')).not.toBeNull();
    expect(rightEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-right"]')).not.toBeNull();
    expect(topEl.querySelectorAll(".sidebar-panel-wrapper").length).toBe(0);
    expect(bottomEl.querySelectorAll(".sidebar-panel-wrapper").length).toBe(0);

    // Top and Bottom docks are hidden; Left and Right are visible with default widths.
    expect(topEl.style.display).toBe("none");
    expect(bottomEl.style.display).toBe("none");
    expect(leftEl.style.display).toBe("");
    expect(rightEl.style.display).toBe("");
    expect(leftEl.style.width).toBe("240px");
    expect(rightEl.style.width).toBe("260px");

    // Settings persisted with empty panelSides and closed top/bottom.
    expect(mockUpdateSettings).toHaveBeenCalled();
    const updater = mockUpdateSettings.mock.calls[mockUpdateSettings.mock.calls.length - 1][0] as (s: object) => {
      sidebar: {
        panelSides: Record<string, string>;
        top: { open: boolean };
        bottom: { open: boolean };
      };
    };
    const result = updater({ sidebar: { panelSides: { "panel-left": "top" } } });
    expect(result.sidebar.panelSides).toEqual({});
    expect(result.sidebar.top.open).toBe(false);
    expect(result.sidebar.bottom.open).toBe(false);
  });

  it("deleting a saved Workspace Panel-Locations preset removes it from settings without affecting the active layout", () => {
    init();
    register("plugin-a", makeDescriptor("panel-1", "right"));
    movePanelToSide("panel-1", "top");

    savePanelLocationPreset("Top Layout");
    savePanelLocationPreset("Secondary Layout");
    expect(getPanelLocationPresets().map((p) => p.name)).toEqual(["Top Layout", "Secondary Layout"]);

    const topEl = document.getElementById("sidebar-top") as HTMLElement;
    expect(topEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();
    expect(topEl.style.display).toBe("");

    const deleted = deletePanelLocationPreset("Top Layout");
    expect(deleted).toBe(true);
    expect(getPanelLocationPresets().map((p) => p.name)).toEqual(["Secondary Layout"]);

    // Active layout is unaffected: panel-1 remains in #sidebar-top and visible.
    expect(topEl.querySelector('.sidebar-panel-wrapper[data-panel-id="panel-1"]')).not.toBeNull();
    expect(topEl.style.display).toBe("");
  });
});
