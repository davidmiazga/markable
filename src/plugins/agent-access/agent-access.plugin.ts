/**
 * Agent access — Chat in the app, plus a local server an outside agent can reach.
 *
 * Turning the plugin on starts the local server and shows Chat in the bottom
 * tray. The person picks an AI, pastes a key when that AI needs one, and
 * clicks Check. Chat stays visible and greyed out until Check succeeds.
 */

import type { MarkablePluginAPI } from "../markable-plugin-api";

const PANEL_ID = "agent-chat";
const CSS_ID = "markable-agent-chat-styles";
const SETTINGS_TITLE = "Agent access settings";
const GEAR_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path fill="currentColor" d="m370-80-16-128q-13-5-24.5-12T307-235l-119 50L78-375l103-78q-1-7-1-13.5v-27q0-6.5 1-13.5L78-585l110-190 119 50q11-8 23-15t24-12l16-128h220l16 128q13 5 24.5 12t22.5 15l119-50 110 190-103 78q1 7 1 13.5v27q0 6.5-2 13.5l103 78-110 190-118-50q-11 8-23 15t-24 12L590-80H370Zm70-80h79l14-106q31-8 57.5-23.5T639-327l99 41 39-68-86-65q5-14 7-29.5t2-31.5q0-16-2-31.5t-7-29.5l86-65-39-68-99 42q-22-23-48.5-38.5T533-694l-13-106h-79l-14 106q-31 8-57.5 23.5T321-633l-99-41-39 68 86 64q-5 15-7 30t-2 32q0 16 2 31t7 30l-86 65 39 68 99-42q22 23 48.5 38.5T427-266l13 106Zm42-180q58 0 99-41t41-99q0-58-41-99t-99-41q-59 0-99.5 41T342-480q0 58 40.5 99t99.5 41Zm-2-140Z"/></svg>`;

type ProviderId = "openrouter" | "claude" | "openai" | "gemini" | "opencode" | "local";

interface ProviderInfo {
  id: ProviderId;
  label: string;
  address: string;
  model: string;
  needsKey: boolean;
  keyHint: string;
}

const PROVIDERS: ProviderInfo[] = [
  {
    id: "openrouter",
    label: "OpenRouter",
    address: "https://openrouter.ai/api/v1",
    model: "openrouter/free",
    needsKey: true,
    keyHint: "Paste the key from OpenRouter. It starts with sk-or-.",
  },
  {
    id: "claude",
    label: "Anthropic/Claude",
    address: "https://api.anthropic.com/v1",
    model: "claude-haiku-5-5",
    needsKey: true,
    keyHint: "Paste the key from Anthropic. It starts with sk-ant-.",
  },
  {
    id: "openai",
    label: "OpenAI/ChatGPT",
    address: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    needsKey: true,
    keyHint: "Paste the key from OpenAI. It starts with sk-.",
  },
  {
    id: "gemini",
    label: "Google/Gemini",
    address: "https://generativelanguage.googleapis.com/v1beta",
    model: "gemini-3.8-flash",
    needsKey: true,
    keyHint: "Paste the key from Google AI Studio. It starts with AQ. or AIza.",
  },
  {
    id: "opencode",
    label: "OpenCode",
    address: "https://opencode.ai/inference/openai/v1",
    model: "glm-5.3",
    needsKey: true,
    keyHint: "Paste the key from OpenCode. It starts with oc_sk_. Use a paid model or Go.",
  },
  {
    id: "local",
    label: "Local",
    address: "http://127.0.0.1:11434/v1",
    model: "llama3.2",
    needsKey: false,
    keyHint: "",
  },
];

interface ConnectionCheck {
  ok: boolean;
  message: string;
}

interface ChatEntry {
  from: "you" | "agent";
  text: string;
  /** A failed send: shown, but not sent back to the AI as a reply. */
  failed?: boolean;
}

interface ConnectionSettings {
  provider: ProviderId;
  address: string;
  apiKey: string;
  model: string;
}

let _api: MarkablePluginAPI | null = null;
let _settings: ConnectionSettings = defaultsFor("openrouter");
let _connected = false;
let _checking = false;
let _checkMessage = "";
let _transcript: ChatEntry[] = [];
let _busy = false;
let _refocus = false;
let _panel: HTMLElement | null = null;
let _details: HTMLElement[] = [];

function tauriInvoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const internals = (window as any).__TAURI_INTERNALS__;
  if (!internals?.invoke) return Promise.reject(new Error("tauri unavailable"));
  return internals.invoke(command, args) as Promise<T>;
}

function providerInfo(id: string): ProviderInfo {
  return PROVIDERS.find((item) => item.id === id) ?? PROVIDERS[0];
}

function defaultsFor(id: ProviderId): ConnectionSettings {
  const info = providerInfo(id);
  return { provider: info.id, address: info.address, apiKey: "", model: info.model };
}

function trimSecret(value: string): string {
  return value.trim().replace(/^['"]+|['"]+$/g, "").trim();
}

function looksLikeProvider(key: string): ProviderId | null {
  if (key.startsWith("sk-or-")) return "openrouter";
  if (key.startsWith("sk-ant-")) return "claude";
  if (key.startsWith("oc_sk_")) return "opencode";
  if (key.startsWith("AIza") || key.startsWith("AQ.")) return "gemini";
  if (key.startsWith("sk-")) return "openai";
  return null;
}

function readStored(stored: Record<string, unknown> | null): ConnectionSettings {
  const provider = PROVIDERS.some((item) => item.id === stored?.provider)
    ? (stored?.provider as ProviderId)
    : "openrouter";
  const base = defaultsFor(provider);
  return {
    provider,
    address: typeof stored?.address === "string" && stored.address.trim() !== "" ? stored.address.trim() : base.address,
    apiKey: typeof stored?.apiKey === "string" ? stored.apiKey : "",
    model: typeof stored?.model === "string" && stored.model.trim() !== "" ? stored.model.trim() : base.model,
  };
}

function connectionArgs(): Record<string, unknown> {
  return {
    provider: _settings.provider,
    address: _settings.address,
    apiKey: _settings.apiKey,
    model: _settings.model,
  };
}

function paragraph(container: HTMLElement, text: string, className?: string): HTMLParagraphElement {
  const p = document.createElement("p");
  p.textContent = text;
  if (className) p.className = className;
  container.appendChild(p);
  return p;
}

function openSettings(): void {
  _api?.openCustomRenderTab(SETTINGS_TITLE, renderDetailExtra);
}

async function persistSettings(): Promise<void> {
  await _api?.saveSettings({
    provider: _settings.provider,
    address: _settings.address,
    apiKey: _settings.apiKey,
    model: _settings.model,
  }).catch(() => undefined);
}

function localCheckMessage(): string | null {
  const info = providerInfo(_settings.provider);
  const key = trimSecret(_settings.apiKey);
  _settings.apiKey = key;
  if (info.needsKey && key === "") return `Paste your ${info.label} key.`;
  if (info.needsKey) {
    const found = looksLikeProvider(key);
    if (found && found !== _settings.provider) {
      const other = providerInfo(found).label;
      const article = /^[AEIOU]/i.test(other) ? "an" : "a";
      return `This looks like ${article} ${other} key. You chose ${info.label}.`;
    }
  }
  if (_settings.model.trim() === "") return "Enter a model name.";
  return null;
}

async function checkConnection(): Promise<void> {
  if (_checking) return;
  const local = localCheckMessage();
  if (local) {
    _connected = false;
    _checkMessage = local;
    renderAll();
    return;
  }
  _checking = true;
  _checkMessage = "Checking…";
  renderAll();
  await persistSettings();
  try {
    const result = await tauriInvoke<ConnectionCheck>("agent_connection_check", connectionArgs());
    _connected = result.ok;
    _checkMessage = result.message;
  } catch (err) {
    _connected = false;
    _checkMessage = String(err);
  }
  _checking = false;
  renderAll();
}

async function sendMessage(text: string): Promise<void> {
  const message = text.trim();
  if (message === "" || _busy || !_connected) return;
  _transcript.push({ from: "you", text: message });
  _busy = true;
  _refocus = true;
  renderPanel();
  const messages = _transcript
    .filter((entry) => !entry.failed)
    .map((entry) => ({ role: entry.from === "you" ? "user" : "assistant", content: entry.text }));
  try {
    const reply = await tauriInvoke<string>("agent_chat_ask", { ...connectionArgs(), messages });
    _transcript.push({ from: "agent", text: reply });
  } catch (err) {
    _transcript.push({ from: "agent", text: String(err), failed: true });
  }
  _busy = false;
  renderAll();
}

async function showSettingsFile(): Promise<void> {
  await persistSettings();
  const path = await tauriInvoke<string>("agent_settings_file");
  await tauriInvoke<void>("reveal_in_finder", { path });
}

function registerChatPanel(api: MarkablePluginAPI): void {
  injectCSS();
  api.registerSidebarPanel({
    id: PANEL_ID,
    title: "Chat",
    side: "bottom",
    headerActions: [
      {
        id: "agent-chat-settings-btn",
        icon: "",
        iconHTML: GEAR_SVG,
        title: "Agent settings",
        onClick: () => openSettings(),
      },
    ],
    render(container: HTMLElement): void {
      _panel = container;
      renderPanel();
    },
    destroy(container: HTMLElement): void {
      _panel = null;
      container.innerHTML = "";
    },
  });
  api.focusSidebarPanel(PANEL_ID);
}

function injectCSS(): void {
  if (document.getElementById(CSS_ID)) return;
  const style = document.createElement("style");
  style.id = CSS_ID;
  style.textContent = `
    .agent-chat {
      display: flex;
      flex-direction: column;
      height: 100%;
      font-family: var(--ui-font, system-ui, sans-serif);
      font-size: 12px;
      color: var(--text-color, inherit);
    }
    .agent-chat-transcript {
      flex: 1;
      overflow-y: auto;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .agent-chat-entry-from {
      font-weight: 600;
      margin-bottom: 2px;
    }
    .agent-chat-entry-text {
      white-space: pre-wrap;
      word-break: break-word;
    }
    .agent-chat-entry-failed .agent-chat-entry-text {
      color: var(--text-muted, #888);
    }
    .agent-chat-form {
      display: flex;
      gap: 6px;
      padding: 8px 10px;
      border-top: 1px solid var(--border-color, #ddd);
    }
    .agent-chat-form input {
      flex: 1;
      min-width: 0;
      height: 26px;
      padding: 0 8px;
      border: 1px solid var(--input-border, var(--border-color, #ddd));
      border-radius: 4px;
      background: var(--input-bg, var(--bg-secondary, #f5f5f5));
      color: var(--text-color, inherit);
      font: inherit;
    }
    .agent-chat-form button {
      height: 26px;
      padding: 0 10px;
      border: 1px solid var(--accent-color, #4c78e8);
      border-radius: 5px;
      background: var(--accent-color, #4c78e8);
      color: var(--btn-primary-text, #fff);
      font: inherit;
      cursor: pointer;
    }
    .agent-chat-form button:disabled {
      cursor: default;
      opacity: 0.4;
    }
    .agent-chat--disabled .agent-chat-transcript,
    .agent-chat--disabled .agent-chat-form {
      opacity: 0.5;
    }
    .agent-chat-notice {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      border-bottom: 1px solid var(--border-color, #ddd);
      color: var(--text-muted, #888);
    }
    .agent-chat-notice span {
      flex: 1;
    }
    .agent-chat-notice button,
    .agent-access-detail button {
      height: 28px;
      padding: 0 12px;
      border: 1px solid var(--link-color, #4c78e8);
      border-radius: 5px;
      background: transparent;
      color: var(--link-color, #4c78e8);
      font: inherit;
      cursor: pointer;
    }
    .agent-access-detail {
      color: var(--text-primary, inherit);
      font-family: var(--ui-font, system-ui, sans-serif);
      font-size: 13px;
      max-width: 420px;
    }
    .agent-access-detail p {
      margin: 0 0 10px;
    }
    .agent-connection-form {
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin: 8px 0 12px;
    }
    .agent-connection-form label {
      display: flex;
      flex-direction: column;
      gap: 4px;
      color: var(--text-primary, inherit);
    }
    .agent-key-row[hidden] {
      display: none;
    }
    .agent-connection-form input,
    .agent-connection-form select {
      height: 28px;
      padding: 0 8px;
      border: 1px solid var(--input-border, var(--border-color, #555));
      border-radius: 4px;
      background: var(--input-bg, var(--bg-secondary, #2a2a2a));
      color: var(--text-color, var(--text-primary, #eee));
      font: inherit;
    }
    .agent-connection-hint {
      color: var(--text-secondary, #aaa);
      font-size: 12px;
    }
    .agent-connection-actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    .agent-connection-actions .agent-check {
      border-color: var(--accent-color, #4c78e8);
      background: var(--accent-color, #4c78e8);
      color: var(--btn-primary-text, #fff);
      font-weight: 500;
    }
    .agent-connection-status {
      margin-top: 4px;
    }
    .agent-connection-status.is-ok {
      color: var(--text-primary, inherit);
    }
    .agent-connection-status.is-bad {
      color: var(--text-primary, inherit);
    }
  `;
  document.head.appendChild(style);
}

function renderTranscript(): HTMLElement {
  const list = document.createElement("div");
  list.className = "agent-chat-transcript";
  for (const entry of _transcript) {
    const item = document.createElement("div");
    item.className = `agent-chat-entry agent-chat-entry-${entry.from}${entry.failed ? " agent-chat-entry-failed" : ""}`;
    const from = document.createElement("div");
    from.className = "agent-chat-entry-from";
    from.textContent = entry.from === "you" ? "You" : "Agent";
    const text = document.createElement("div");
    text.className = "agent-chat-entry-text";
    text.textContent = entry.text;
    item.append(from, text);
    list.appendChild(item);
  }
  return list;
}

function renderNotice(): HTMLElement {
  const notice = document.createElement("div");
  notice.className = "agent-chat-notice";
  const text = document.createElement("span");
  text.textContent = _checkMessage || "Chat needs an AI connection.";
  const open = document.createElement("button");
  open.type = "button";
  open.className = "agent-chat-settings";
  open.textContent = SETTINGS_TITLE;
  open.addEventListener("click", openSettings);
  notice.append(text, open);
  return notice;
}

function renderPanel(): void {
  if (_panel === null) return;
  const draft = _panel.querySelector<HTMLInputElement>(".agent-chat-form input")?.value ?? "";
  const refocus = _refocus || _panel.contains(document.activeElement);
  const enabled = _connected;
  const locked = _busy || !enabled;
  _panel.innerHTML = "";

  const root = document.createElement("div");
  root.className = enabled ? "agent-chat" : "agent-chat agent-chat--disabled";
  root.setAttribute("aria-disabled", String(!enabled));
  const transcript = renderTranscript();

  const form = document.createElement("form");
  form.className = "agent-chat-form";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = _busy ? "Waiting for a reply…" : enabled ? "Message the agent" : "Connect an AI to chat";
  input.setAttribute("aria-label", "Message the agent");
  input.disabled = locked;
  input.value = locked ? "" : draft;
  const send = document.createElement("button");
  send.type = "submit";
  send.textContent = "Send";
  send.disabled = locked;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void sendMessage(input.value);
  });
  form.append(input, send);

  if (!enabled) root.appendChild(renderNotice());
  root.append(transcript, form);
  _panel.appendChild(root);
  transcript.scrollTop = transcript.scrollHeight;
  if (!locked && refocus) {
    _refocus = false;
    input.focus();
  }
}

function renderDetail(): void {
  _details = _details.filter((detail) => detail.isConnected);
  for (const detail of _details) {
    detail.innerHTML = "";
    fillDetail(detail);
  }
}

function renderAll(): void {
  renderPanel();
  renderDetail();
}

function fillDetail(container: HTMLElement): void {
  if (_api === null) {
    paragraph(container, "Turn Agent access on to connect an AI.");
    return;
  }
  paragraph(container, "Choose the AI you use, paste the key if it needs one, then click Check.");
  const form = document.createElement("form");
  form.className = "agent-connection-form";

  const aiLabel = document.createElement("label");
  aiLabel.textContent = "AI";
  const ai = document.createElement("select");
  ai.id = "agent-provider";
  for (const item of PROVIDERS) {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = item.label;
    ai.appendChild(option);
  }
  ai.value = _settings.provider;
  ai.addEventListener("change", () => {
    const next = defaultsFor(ai.value as ProviderId);
    _settings = { ...next, apiKey: _settings.apiKey };
    _connected = false;
    _checkMessage = "";
    renderAll();
  });
  aiLabel.appendChild(ai);

  const info = providerInfo(_settings.provider);
  const keyLabel = document.createElement("label");
  keyLabel.className = "agent-key-row";
  keyLabel.textContent = "Key";
  keyLabel.hidden = !info.needsKey;
  const key = document.createElement("input");
  key.id = "agent-key";
  key.type = "password";
  key.autocomplete = "off";
  key.placeholder = info.needsKey ? `${info.label} API key` : "";
  key.value = _settings.apiKey;
  key.addEventListener("input", () => {
    _settings.apiKey = key.value;
  });
  keyLabel.appendChild(key);
  if (info.needsKey) {
    const hint = document.createElement("span");
    hint.className = "agent-connection-hint";
    hint.textContent = info.keyHint;
    keyLabel.appendChild(hint);
  }

  const modelLabel = document.createElement("label");
  modelLabel.textContent = "Model";
  const model = document.createElement("input");
  model.id = "agent-model";
  model.type = "text";
  model.value = _settings.model;
  model.addEventListener("input", () => {
    _settings.model = model.value;
  });
  modelLabel.appendChild(model);

  const actions = document.createElement("div");
  actions.className = "agent-connection-actions";
  const check = document.createElement("button");
  check.type = "submit";
  check.className = "agent-check";
  check.textContent = _checking ? "Checking…" : "Check";
  check.disabled = _checking;
  const show = document.createElement("button");
  show.type = "button";
  show.className = "agent-show-settings";
  show.textContent = "Show settings file";
  show.addEventListener("click", () => {
    void showSettingsFile();
  });
  actions.append(check, show);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    _settings.provider = ai.value as ProviderId;
    _settings.apiKey = key.value;
    _settings.model = model.value;
    void checkConnection();
  });
  form.append(aiLabel, keyLabel, modelLabel, actions);
  container.appendChild(form);

  if (_checkMessage) {
    paragraph(
      container,
      _checkMessage,
      `agent-connection-status ${_connected ? "is-ok" : "is-bad"}`,
    );
  }
}

function renderDetailExtra(container: HTMLElement): void {
  injectCSS();
  const section = document.createElement("div");
  section.className = "agent-access-detail";
  container.appendChild(section);
  _details = [..._details.filter((detail) => detail.isConnected), section];
  fillDetail(section);
}

export default {
  id: "agent-access",
  name: "Agent access",
  version: "1.0.0",
  description: "Chat with your AI, and let that AI reach this app",
  detail: "Turn this on to show Chat. Open the gear on Chat to connect your AI.",
  renderDetailExtra,

  async onEnable(api: MarkablePluginAPI): Promise<void> {
    await tauriInvoke("agent_access_start");
    _api = api;
    const stored = (await api.loadSettings().catch(() => null)) as Record<string, unknown> | null;
    _settings = readStored(stored);
    _connected = false;
    _checkMessage = "";
    _transcript = [];
    registerChatPanel(api);
    renderAll();
    if (_settings.apiKey.trim() !== "" || _settings.provider === "local") {
      void checkConnection();
    }
  },

  async onDisable(_disabling: MarkablePluginAPI): Promise<void> {
    _api?.unregisterSidebarPanel(PANEL_ID);
    _api = null;
    _panel = null;
    _transcript = [];
    _connected = false;
    _checkMessage = "";
    await tauriInvoke<void>("agent_access_stop");
    renderDetail();
  },
};
