/**
 * Agent access plugin: the local server starts only on enable and stops on
 * disable; Chat sits in the bottom tray and stays greyed out until Check
 * succeeds.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { MarkablePluginAPI } from "../src/plugins/markable-plugin-api";

const invoke = vi.fn();

beforeEach(() => {
  vi.resetModules();
  invoke.mockReset();
  invoke.mockImplementation(async (command: string) => {
    if (command === "agent_access_start") {
      return {
        port: 4321,
        portFile: "/data/agent-access.json",
        appId: "com.markable.editor",
        bridgeScript: "/repo/scripts/markable-mcp.mjs",
      };
    }
    if (command === "agent_connection_check") {
      return { ok: true, message: "Connected. Chat is ready." };
    }
    if (command === "agent_chat_ask") return "4";
    if (command === "agent_settings_file") {
      return "/data/plugins/agent-access/settings.json";
    }
    return undefined;
  });
  (window as any).__TAURI_INTERNALS__ = { invoke };
});

afterEach(() => {
  delete (window as any).__TAURI_INTERNALS__;
});

async function loadPlugin() {
  return (await import("../src/plugins/agent-access/agent-access.plugin")).default;
}

interface Panel {
  id: string;
  title: string;
  side: string;
  headerActions?: Array<{ id?: string; title: string; onClick: () => void }>;
  render(container: HTMLElement): void;
  destroy(container: HTMLElement): void;
}

function fakeApi(settings: Record<string, unknown> | null = null) {
  const panels = new Map<string, Panel>();
  const api = {
    loadSettings: vi.fn(async () => settings),
    saveSettings: vi.fn(async () => undefined),
    registerSidebarPanel: vi.fn((panel: Panel) => panels.set(panel.id, panel)),
    unregisterSidebarPanel: vi.fn((id: string) => panels.delete(id)),
    focusSidebarPanel: vi.fn(),
    openCustomRenderTab: vi.fn(),
  };
  return { api: api as unknown as MarkablePluginAPI, mock: api, panels };
}

function detail(plugin: { renderDetailExtra(container: HTMLElement): void }): HTMLElement {
  const container = document.createElement("div");
  plugin.renderDetailExtra(container);
  return container;
}

function renderChat(panels: Map<string, Panel>): HTMLElement {
  const container = document.createElement("div");
  panels.get("agent-chat")!.render(container);
  return container;
}

function chatInput(container: HTMLElement): HTMLInputElement {
  return container.querySelector<HTMLInputElement>(".agent-chat-form input")!;
}

function send(container: HTMLElement, text: string): void {
  chatInput(container).value = text;
  container.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
}

const STORED = {
  provider: "openrouter",
  apiKey: "sk-or-test",
  model: "openrouter/free",
  address: "https://openrouter.ai/api/v1",
};

describe("agent-access plugin", () => {
  it("does nothing when loaded", async () => {
    const plugin = await loadPlugin();
    expect(plugin.id).toBe("agent-access");
    expect(plugin.name).toBe("Agent access");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("starts the server on enable and stops it on disable", async () => {
    const plugin = await loadPlugin();
    const { api } = fakeApi();

    await plugin.onEnable(api);
    expect(invoke).toHaveBeenCalledWith("agent_access_start", {});

    const on = detail(plugin);
    expect(on.querySelector("#agent-provider")).not.toBeNull();
    expect(on.querySelector("#agent-key")).not.toBeNull();
    expect(on.querySelector("#agent-model")).not.toBeNull();
    expect(on.textContent).toContain("Check");
    expect(on.textContent).toContain("Show settings file");
    expect(on.textContent).not.toContain("127.0.0.1");
    expect(on.textContent).not.toContain("Copy MCP config");
    expect(on.querySelector("#agent-command")).toBeNull();

    await plugin.onDisable(api);
    expect(invoke).toHaveBeenLastCalledWith("agent_access_stop", {});
  });

  it("fails enable when the server cannot start, so the plugin stays off", async () => {
    invoke.mockRejectedValueOnce("Agent access could not listen on 127.0.0.1");
    const plugin = await loadPlugin();
    await expect(plugin.onEnable(fakeApi().api)).rejects.toBeDefined();
  });

  it("registers no Chat panel while the plugin is off", async () => {
    const plugin = await loadPlugin();
    const { mock } = fakeApi({ provider: "openrouter", apiKey: "sk-or-test" });
    detail(plugin);
    expect(mock.registerSidebarPanel).not.toHaveBeenCalled();
  });

  it("registers Chat in the bottom tray on enable even with no key", async () => {
    const plugin = await loadPlugin();
    const { api, mock, panels } = fakeApi();
    await plugin.onEnable(api);

    expect(panels.get("agent-chat")?.title).toBe("Chat");
    expect(panels.get("agent-chat")?.side).toBe("bottom");
    expect(panels.get("agent-chat")?.headerActions?.[0]?.title).toBe("Agent settings");
    expect(mock.focusSidebarPanel).toHaveBeenCalledWith("agent-chat");
  });

  it("opens Agent access settings from the Chat gear", async () => {
    const plugin = await loadPlugin();
    const { api, mock, panels } = fakeApi();
    await plugin.onEnable(api);
    panels.get("agent-chat")!.headerActions![0].onClick();
    expect(mock.openCustomRenderTab).toHaveBeenCalledWith("Agent access settings", expect.any(Function));
  });

  it("greys out Chat with no connection and offers a button that opens the settings", async () => {
    const plugin = await loadPlugin();
    const { api, mock, panels } = fakeApi();
    await plugin.onEnable(api);
    const chat = renderChat(panels);

    expect(chat.querySelector(".agent-chat--disabled")).not.toBeNull();
    expect(chatInput(chat).disabled).toBe(true);
    expect(chat.textContent).toContain("Chat needs an AI connection.");

    const open = chat.querySelector<HTMLButtonElement>(".agent-chat-settings")!;
    expect(open.textContent).toBe("Agent access settings");
    open.click();
    expect(mock.openCustomRenderTab).toHaveBeenCalledWith("Agent access settings", expect.any(Function));
  });

  it("says to paste the key when Check is clicked with an empty key", async () => {
    const plugin = await loadPlugin();
    const { api } = fakeApi();
    await plugin.onEnable(api);
    const view = detail(plugin);
    view.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(detail(plugin).textContent).toContain("Paste your OpenRouter key."));
    expect(invoke).not.toHaveBeenCalledWith("agent_connection_check", expect.anything());
  });

  it("says when the pasted key looks like another service", async () => {
    const plugin = await loadPlugin();
    const { api } = fakeApi();
    await plugin.onEnable(api);
    const view = detail(plugin);
    view.querySelector<HTMLInputElement>("#agent-key")!.value = "sk-ant-test";
    view.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() =>
      expect(detail(plugin).textContent).toContain("This looks like an Anthropic/Claude key. You chose OpenRouter."),
    );
  });

  it("shows the service rejection line when Check fails", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "agent_access_start") return { port: 1, portFile: "", appId: "com.markable.app" };
      if (command === "agent_connection_check") {
        return { ok: false, message: "OpenRouter did not accept this key. Copy the whole key and paste it again." };
      }
      return undefined;
    });
    const plugin = await loadPlugin();
    const { api, panels } = fakeApi();
    await plugin.onEnable(api);
    const view = detail(plugin);
    view.querySelector<HTMLInputElement>("#agent-key")!.value = "sk-or-bad";
    view.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() =>
      expect(detail(plugin).textContent).toContain("OpenRouter did not accept this key."),
    );
    expect(chatInput(renderChat(panels)).disabled).toBe(true);
  });

  it("enables Chat after a successful Check", async () => {
    const plugin = await loadPlugin();
    const { api, mock, panels } = fakeApi();
    await plugin.onEnable(api);
    const view = detail(plugin);
    view.querySelector<HTMLInputElement>("#agent-key")!.value = "sk-or-test";
    view.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(chatInput(renderChat(panels)).disabled).toBe(false));

    expect(mock.saveSettings).toHaveBeenCalledWith({
      provider: "openrouter",
      address: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test",
      model: "openrouter/free",
    });
    expect(detail(plugin).textContent).toContain("Connected. Chat is ready.");
  });

  it("lists the AI choices in the clear order", async () => {
    const plugin = await loadPlugin();
    const { api } = fakeApi();
    await plugin.onEnable(api);
    const labels = [...detail(plugin).querySelectorAll("#agent-provider option")].map((option) => option.textContent);
    expect(labels).toEqual([
      "OpenRouter",
      "Anthropic/Claude",
      "OpenAI/ChatGPT",
      "Google/Gemini",
      "OpenCode",
      "Local",
    ]);
  });

  it("hides the key field when Local is chosen", async () => {
    const plugin = await loadPlugin();
    const { api } = fakeApi();
    await plugin.onEnable(api);
    const view = detail(plugin);
    const ai = view.querySelector<HTMLSelectElement>("#agent-provider")!;
    ai.value = "local";
    ai.dispatchEvent(new Event("change"));
    const again = detail(plugin);
    document.body.appendChild(again);
    expect(again.querySelector<HTMLElement>(".agent-key-row")?.hidden).toBe(true);
    expect(getComputedStyle(again.querySelector<HTMLElement>(".agent-key-row")!).display).toBe("none");
    again.remove();
  });

  it("enables Chat on enable when stored credentials pass Check", async () => {
    const plugin = await loadPlugin();
    const { api, panels } = fakeApi(STORED);
    await plugin.onEnable(api);
    await vi.waitFor(() => expect(chatInput(renderChat(panels)).disabled).toBe(false));
    expect(invoke).toHaveBeenCalledWith("agent_connection_check", {
      provider: "openrouter",
      address: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test",
      model: "openrouter/free",
    });
  });

  it("puts a sent message and then the reply in the transcript", async () => {
    const plugin = await loadPlugin();
    const { api, panels } = fakeApi(STORED);
    await plugin.onEnable(api);
    const container = document.createElement("div");
    panels.get("agent-chat")!.render(container);
    await vi.waitFor(() => expect(chatInput(container).disabled).toBe(false));

    send(container, "What is 2 plus 2?");
    await vi.waitFor(() => expect(container.querySelector(".agent-chat-entry-agent")?.textContent).toContain("4"));
    expect(container.querySelector(".agent-chat-entry-you")?.textContent).toContain("What is 2 plus 2?");
    expect(invoke).toHaveBeenCalledWith(
      "agent_chat_ask",
      expect.objectContaining({
        provider: "openrouter",
        messages: [{ role: "user", content: "What is 2 plus 2?" }],
      }),
    );

    send(container, "And times 3?");
    await vi.waitFor(() => expect(container.querySelectorAll(".agent-chat-entry-agent")).toHaveLength(2));
    expect(invoke).toHaveBeenLastCalledWith(
      "agent_chat_ask",
      expect.objectContaining({
        messages: [
          { role: "user", content: "What is 2 plus 2?" },
          { role: "assistant", content: "4" },
          { role: "user", content: "And times 3?" },
        ],
      }),
    );
  });

  it("shows a failed send in the transcript and keeps Chat usable", async () => {
    const plugin = await loadPlugin();
    const { api, panels } = fakeApi(STORED);
    await plugin.onEnable(api);
    const container = document.createElement("div");
    panels.get("agent-chat")!.render(container);
    await vi.waitFor(() => expect(chatInput(container).disabled).toBe(false));

    invoke.mockImplementationOnce(async () => {
      throw "OpenRouter did not answer in time. Try again.";
    });
    send(container, "hello");
    await vi.waitFor(() =>
      expect(container.querySelector(".agent-chat-entry-failed")?.textContent).toContain("did not answer in time"),
    );
    expect(chatInput(container).disabled).toBe(false);
  });

  it("shows the key field and fills the address and model for each AI that needs a key", async () => {
    const plugin = await loadPlugin();
    const { api } = fakeApi();
    await plugin.onEnable(api);
    const expected: Record<string, [string, string, string]> = {
      openrouter: ["https://openrouter.ai/api/v1", "openrouter/free", "sk-or-x"],
      claude: ["https://api.anthropic.com/v1", "claude-haiku-5-5", "sk-ant-x"],
      openai: ["https://api.openai.com/v1", "gpt-6-luna", "sk-x"],
      gemini: ["https://generativelanguage.googleapis.com/v1beta", "gemini-3.8-flash", "AQ.x"],
      opencode: ["https://opencode.ai/inference/openai/v1", "glm-5.3", "oc_sk_x"],
    };
    for (const [id, [address, model, key]] of Object.entries(expected)) {
      const ai = detail(plugin).querySelector<HTMLSelectElement>("#agent-provider")!;
      ai.value = id;
      ai.dispatchEvent(new Event("change"));
      const view = detail(plugin);
      expect(view.querySelector<HTMLElement>(".agent-key-row")?.hidden).toBe(false);
      expect(view.querySelector<HTMLInputElement>("#agent-key")).not.toBeNull();
      expect(view.querySelector<HTMLInputElement>("#agent-model")?.value).toBe(model);

      view.querySelector<HTMLInputElement>("#agent-key")!.value = key;
      view.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenLastCalledWith("agent_connection_check", expect.objectContaining({ provider: id, address, model })),
      );
      await vi.waitFor(() => expect(detail(plugin).textContent).toContain("Connected. Chat is ready."));
    }
  });

  it("reveals the settings file", async () => {
    const plugin = await loadPlugin();
    const { api } = fakeApi();
    await plugin.onEnable(api);
    detail(plugin).querySelector<HTMLButtonElement>(".agent-show-settings")!.click();
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("reveal_in_finder", {
        path: "/data/plugins/agent-access/settings.json",
      }),
    );
  });

  it("removes the Chat panel when the plugin is turned off", async () => {
    const plugin = await loadPlugin();
    const { api, panels } = fakeApi();
    await plugin.onEnable(api);
    expect(panels.has("agent-chat")).toBe(true);

    await plugin.onDisable(api);
    expect(panels.has("agent-chat")).toBe(false);
  });
});
