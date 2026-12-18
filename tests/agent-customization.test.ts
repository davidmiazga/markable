/**
 * Agent customization: the active theme, the CSS overrides text, and a graph
 * style name are the settings an agent may change, and the doc lists only those.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  getSettings: vi.fn(),
  saveSettings: vi.fn(async () => ({ ok: true, value: undefined })),
  settingsFileExisted: vi.fn(async () => ({ ok: true, value: true })),
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: vi.fn(),
}));
vi.mock("@tauri-apps/api/dpi", () => ({
  PhysicalPosition: vi.fn(),
  PhysicalSize: vi.fn(),
}));
vi.mock("../src/lib/bridge", () => bridge);

import {
  DEFAULT_SETTINGS,
  getCurrentSettings,
  loadSettings,
  mergeAgentThemeFields,
  normalizeGraphStyle,
  saveAgentThemeFields,
  type MarkableSettings,
  type ThemeSettings,
} from "../src/lib/settings";

const BASICS = {
  text: "#ff0000",
  background: "",
  primary: "",
  secondary: "",
  links: "",
  hover: "",
};
const SPECIFICS = "a { color: red; }";

function diskSettings(theme: Record<string, unknown>): Partial<MarkableSettings> {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    productLine: "markable",
    theme: theme as unknown as ThemeSettings,
  };
}

async function loadFromDisk(theme: Record<string, unknown>): Promise<void> {
  bridge.getSettings.mockResolvedValueOnce({ ok: true, value: diskSettings(theme) });
  await loadSettings();
}

function lastSavedTheme(): ThemeSettings | undefined {
  const calls = bridge.saveSettings.mock.calls as unknown as Array<[MarkableSettings]>;
  return calls.at(-1)?.[0].theme;
}

beforeEach(() => {
  bridge.saveSettings.mockClear();
});

describe("graph style name", () => {
  it("defaults to vault", async () => {
    expect(DEFAULT_SETTINGS.theme.graphStyle).toBe("vault");
    expect(normalizeGraphStyle(undefined)).toBe("vault");

    await loadFromDisk({ active: "default-light", fallback: "default-light" });
    expect(getCurrentSettings().theme.graphStyle).toBe("vault");
    expect(getCurrentSettings().theme.active).toBe("default-light");
  });

  it("saving another name keeps the theme and the CSS overrides", async () => {
    await loadFromDisk({
      active: "custom:nord.css",
      fallback: "default-dark",
      cssOverrideBasics: BASICS,
      cssOverrides: SPECIFICS,
      graphStyle: "vault",
    });

    await saveAgentThemeFields({ graphStyle: "constellation" });

    const expected = {
      active: "custom:nord.css",
      fallback: "default-dark",
      cssOverrideBasics: BASICS,
      cssOverrides: SPECIFICS,
      graphStyle: "constellation",
    };
    expect(getCurrentSettings().theme).toEqual(expected);
    expect(lastSavedTheme()).toEqual(expected);
  });

  it("stores an empty name as vault", async () => {
    await loadFromDisk({ active: "default-dark", fallback: "default-dark", graphStyle: "" });
    expect(getCurrentSettings().theme.graphStyle).toBe("vault");

    await saveAgentThemeFields({ graphStyle: "constellation" });
    await saveAgentThemeFields({ graphStyle: "   " });
    expect(getCurrentSettings().theme.graphStyle).toBe("vault");
    expect(lastSavedTheme()?.graphStyle).toBe("vault");
  });

  it("keeps a saved name when settings load again", async () => {
    await loadFromDisk({ active: "default-dark", fallback: "default-dark", graphStyle: "constellation" });
    expect(getCurrentSettings().theme.graphStyle).toBe("constellation");
  });

  it("changes only the agent fields and ignores a blank theme name", () => {
    const theme: ThemeSettings = {
      active: "default-dark",
      fallback: "default-dark",
      cssOverrideBasics: BASICS,
      cssOverrides: SPECIFICS,
      graphStyle: "vault",
    };
    expect(mergeAgentThemeFields(theme, { active: "  ", cssOverrides: "" })).toEqual({
      ...theme,
      cssOverrides: "",
    });
    expect(mergeAgentThemeFields(theme, { active: "system" })).toEqual({
      ...theme,
      active: "system",
    });
  });
});

describe("docs/agent-customization.md", () => {
  const doc = readFileSync(resolve(__dirname, "../docs/agent-customization.md"), "utf8");
  const AGENT_KEYS = ["active", "cssOverrides", "graphStyle"];

  it("names the theme, the CSS overrides, and the graph style", () => {
    for (const key of AGENT_KEYS) {
      expect(doc).toContain(`\`theme.${key}\``);
    }
    const themeKeys = [...doc.matchAll(/`theme\.([A-Za-z]+)`/g)].map((match) => match[1]);
    expect(new Set(themeKeys)).toEqual(new Set(AGENT_KEYS));
  });

  it("does not name other settings fields", () => {
    const optionalTopLevel = [
      "plugins",
      "sidebar",
      "tabMode",
      "openFiles",
      "activeTabIndex",
      "vaults",
      "activeVaultId",
      "findWidgetScope",
      "collections",
      "pluginsCopiedForVersion",
    ];
    const otherKeys = [
      ...Object.keys(DEFAULT_SETTINGS).filter((key) => key !== "theme"),
      ...optionalTopLevel,
      ...Object.keys(DEFAULT_SETTINGS.theme).filter((key) => !AGENT_KEYS.includes(key)),
    ];
    for (const key of otherKeys) {
      expect(doc).not.toContain(`\`${key}\``);
      expect(doc).not.toContain(`\`theme.${key}\``);
      expect(doc).not.toContain(`"${key}"`);
    }
  });

  it("does not mention a chat, an API key, or the vault", () => {
    const lower = doc.toLowerCase();
    expect(lower).not.toContain("chat");
    expect(lower).not.toContain("api key");
    expect(lower).not.toContain("vault");
  });
});
