/**
 * Agent access plugin: the local server starts only on enable and stops on disable.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { MarkablePluginAPI } from "../src/plugins/markable-plugin-api";

const invoke = vi.fn();

beforeEach(() => {
  vi.resetModules();
  invoke.mockReset();
  invoke.mockImplementation(async (command: string) =>
    command === "agent_access_start"
      ? { port: 4321, portFile: "/data/agent-access.json", appId: "com.markable.editor" }
      : undefined,
  );
  (window as any).__TAURI_INTERNALS__ = { invoke };
});

afterEach(() => {
  delete (window as any).__TAURI_INTERNALS__;
});

async function loadPlugin() {
  return (await import("../src/plugins/agent-access/agent-access.plugin")).default;
}

describe("agent-access plugin", () => {
  it("does nothing when loaded", async () => {
    const plugin = await loadPlugin();
    expect(plugin.id).toBe("agent-access");
    expect(plugin.name).toBe("Agent access");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("starts the server on enable and stops it on disable", async () => {
    const plugin = await loadPlugin();
    const api = {} as MarkablePluginAPI;

    await plugin.onEnable(api);
    expect(invoke).toHaveBeenCalledWith("agent_access_start", {});

    const on = document.createElement("div");
    plugin.renderDetailExtra(on);
    expect(on.textContent).toContain("127.0.0.1:4321");
    expect(on.textContent).toContain("scripts/markable-mcp.mjs");
    expect(on.textContent).toContain("com.markable.editor");

    await plugin.onDisable(api);
    expect(invoke).toHaveBeenLastCalledWith("agent_access_stop", {});

    const off = document.createElement("div");
    plugin.renderDetailExtra(off);
    expect(off.textContent).toContain("Off");
    expect(off.querySelector("textarea, input")).toBeNull();
  });

  it("fails enable when the server cannot start, so the plugin stays off", async () => {
    invoke.mockRejectedValueOnce("Agent access could not listen on 127.0.0.1");
    const plugin = await loadPlugin();
    await expect(plugin.onEnable({} as MarkablePluginAPI)).rejects.toBeDefined();
  });
});
