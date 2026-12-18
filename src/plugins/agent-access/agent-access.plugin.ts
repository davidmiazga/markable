/**
 * Agent access — lets an agent the user already runs reach this app.
 *
 * Turning the plugin on starts a local server in the app (127.0.0.1 only);
 * turning it off stops the server and removes its port file. The agent talks
 * to it through the stdio MCP bridge `scripts/markable-mcp.mjs`. Markable
 * holds no model and no API key.
 */

import type { MarkablePluginAPI } from "../markable-plugin-api";

const BRIDGE_SCRIPT = "scripts/markable-mcp.mjs";
const TOOL_NAMES = ["read_index", "read_note", "write_note", "read_settings", "write_settings"];

interface AgentAccessStatus {
  port: number;
  portFile: string;
  appId: string;
}

let _status: AgentAccessStatus | null = null;

function tauriInvoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const internals = (window as any).__TAURI_INTERNALS__;
  if (!internals?.invoke) return Promise.reject(new Error("tauri unavailable"));
  return internals.invoke(command, args) as Promise<T>;
}

function bridgeConfig(appId: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        markable: {
          command: "node",
          args: [`<markable repo>/${BRIDGE_SCRIPT}`],
          env: { MARKABLE_APP_ID: appId },
        },
      },
    },
    null,
    2,
  );
}

function paragraph(container: HTMLElement, text: string): void {
  const p = document.createElement("p");
  p.textContent = text;
  container.appendChild(p);
}

function renderDetailExtra(container: HTMLElement): void {
  if (_status) {
    paragraph(container, `On. Listening on 127.0.0.1:${_status.port} only.`);
    paragraph(container, `Port file: ${_status.portFile}`);
  } else {
    paragraph(container, "Off. Nothing is listening.");
  }
  paragraph(container, `Point your agent's MCP settings at ${BRIDGE_SCRIPT}:`);
  const pre = document.createElement("pre");
  pre.textContent = bridgeConfig(_status?.appId ?? "<bundle id>");
  container.appendChild(pre);
}

export default {
  id: "agent-access",
  name: "Agent access",
  version: "1.0.0",
  description: "Let an agent you run read the vault and change named notes and theme settings",
  detail:
    `Starts a local server on this computer only (127.0.0.1) while the plugin is on. ` +
    `An agent connects through the MCP bridge ${BRIDGE_SCRIPT}. ` +
    `Tools: ${TOOL_NAMES.join(", ")}. ` +
    `Markable stores no model and no API key.`,
  renderDetailExtra,

  async onEnable(_api: MarkablePluginAPI): Promise<void> {
    _status = await tauriInvoke<AgentAccessStatus>("agent_access_start");
  },

  async onDisable(_api: MarkablePluginAPI): Promise<void> {
    _status = null;
    await tauriInvoke<void>("agent_access_stop");
  },
};
