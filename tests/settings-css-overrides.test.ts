/**
 * Settings → CSS Overrides.
 *
 * A sidebar section lists Text, Background, Primary, Secondary, Links, and
 * Hover, then a Custom CSS text area. Empty leaves no style element. A filled
 * field and the specifics text are injected after the theme.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: vi.fn(() => ({
    maximize: vi.fn(),
    setSize: vi.fn(),
    setPosition: vi.fn(),
    center: vi.fn(),
    setFullscreen: vi.fn(),
  })),
}));
vi.mock("@tauri-apps/api/dpi", () => ({
  PhysicalPosition: vi.fn(),
  PhysicalSize: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));
vi.mock("../src/lib/bridge", () => ({
  getSettings: vi.fn(() => ({ ok: true, value: {} })),
  saveSettings: vi.fn(() => ({ ok: true })),
  updateRecentFilesMenu: vi.fn(),
}));
vi.mock("../src/tabs", () => ({
  tabManager: {
    setMode: vi.fn(),
  },
}));

import {
  createSettingsPanel,
  openSettingsPanel,
  closeSettingsPanel,
} from "../src/settings/settings-panel";
import {
  applyCssOverrides,
  CSS_OVERRIDES_STYLE_ID,
  cssOverrideSheet,
  emptyCssOverrideBasics,
  getCurrentSettings,
  updateSettings,
} from "../src/lib/settings";

const THEME_STYLE_ID = "markable-custom-theme";
const SAMPLE_SPECIFICS = "a { color: red; }";

function overridesStyle(): HTMLStyleElement | null {
  return document.getElementById(CSS_OVERRIDES_STYLE_ID) as HTMLStyleElement | null;
}

function fieldInput(key: string): HTMLInputElement | null {
  return document.querySelector(`#settings-css-override-${key}`);
}

function injectThemeStyle(css: string): HTMLStyleElement {
  document.getElementById(THEME_STYLE_ID)?.remove();
  const style = document.createElement("style");
  style.id = THEME_STYLE_ID;
  style.textContent = css;
  document.head.appendChild(style);
  return style;
}

beforeEach(async () => {
  document.querySelector("#settings-overlay")?.remove();
  document.getElementById(CSS_OVERRIDES_STYLE_ID)?.remove();
  document.getElementById(THEME_STYLE_ID)?.remove();
  await updateSettings((s) => ({
    ...s,
    theme: {
      ...s.theme,
      cssOverrideBasics: emptyCssOverrideBasics(),
      cssOverrides: "",
    },
  }));
  applyCssOverrides(emptyCssOverrideBasics(), "");
});

afterEach(() => {
  closeSettingsPanel();
  document.querySelector("#settings-overlay")?.remove();
  document.getElementById(CSS_OVERRIDES_STYLE_ID)?.remove();
  document.getElementById(THEME_STYLE_ID)?.remove();
});

describe("Settings → CSS Overrides", () => {
  it("is its own section and lists the six fields, then Custom CSS", () => {
    createSettingsPanel();
    openSettingsPanel("css-overrides");

    const appearance = document.querySelector(
      '.settings-section[data-section="appearance"]',
    ) as HTMLElement;
    const section = document.querySelector(
      '.settings-section[data-section="css-overrides"]',
    ) as HTMLElement;
    expect(appearance.querySelector("#settings-css-overrides")).toBeNull();
    expect(section.querySelector(".settings-label")?.textContent).toBe("CSS Overrides");

    const labels = ["Text", "Background", "Primary", "Secondary", "Links", "Hover"];
    for (const label of labels) {
      const input = section.querySelector(
        `input[aria-label="${label}"]`,
      ) as HTMLInputElement | null;
      expect(input).toBeTruthy();
      expect(input!.value).toBe("");
    }

    const specifics = section.querySelector("#settings-css-overrides") as HTMLTextAreaElement;
    expect(specifics.tagName).toBe("TEXTAREA");
    expect(section.querySelector('label[for="settings-css-overrides"]')?.textContent).toBe(
      "Custom CSS",
    );
    const text = fieldInput("text")!;
    expect(
      text.compareDocumentPosition(specifics) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("does not leave an override style element when everything is empty", () => {
    applyCssOverrides(emptyCssOverrideBasics(), "");
    expect(overridesStyle()).toBeNull();
    expect(cssOverrideSheet(emptyCssOverrideBasics(), "   ")).toBe("");
  });

  it("applies a filled field after the theme and keeps it after a theme change", () => {
    const basics = { ...emptyCssOverrideBasics(), text: "#ff0000" };
    const theme = injectThemeStyle(":root { --text-primary: #111; }");
    applyCssOverrides(basics, "");

    const override = overridesStyle();
    expect(override).not.toBeNull();
    expect(override!.textContent).toContain("--text-primary: #ff0000;");
    expect(
      theme.compareDocumentPosition(override!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const nextTheme = injectThemeStyle(":root { --text-primary: #222; }");
    applyCssOverrides(basics, "");
    const still = overridesStyle();
    expect(still!.textContent).toContain("--text-primary: #ff0000;");
    expect(
      nextTheme.compareDocumentPosition(still!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("places specifics text after the field rules", () => {
    const basics = { ...emptyCssOverrideBasics(), links: "#3573d2" };
    applyCssOverrides(basics, SAMPLE_SPECIFICS);
    const text = overridesStyle()!.textContent ?? "";
    expect(text.indexOf("--link-color: #3573d2;")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf(SAMPLE_SPECIFICS)).toBeGreaterThan(text.indexOf("--link-color: #3573d2;"));
  });

  it("clearing the fields and specifics removes the override and saves empty values", async () => {
    createSettingsPanel();
    const basics = { ...emptyCssOverrideBasics(), background: "#000000" };
    await updateSettings((s) => ({
      ...s,
      theme: { ...s.theme, cssOverrideBasics: basics, cssOverrides: SAMPLE_SPECIFICS },
    }));
    applyCssOverrides(basics, SAMPLE_SPECIFICS);
    openSettingsPanel("css-overrides");

    expect(fieldInput("background")!.value).toBe("#000000");
    const specifics = document.querySelector("#settings-css-overrides") as HTMLTextAreaElement;
    expect(specifics.value).toBe(SAMPLE_SPECIFICS);

    fieldInput("background")!.value = "";
    fieldInput("background")!.dispatchEvent(new Event("blur"));
    specifics.value = "";
    specifics.dispatchEvent(new Event("blur"));

    await vi.waitFor(() => {
      const theme = getCurrentSettings().theme;
      expect(theme.cssOverrideBasics?.background).toBe("");
      expect(theme.cssOverrides).toBe("");
      expect(overridesStyle()).toBeNull();
    });
  });
});
