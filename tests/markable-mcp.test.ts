// @vitest-environment node
/**
 * scripts/markable-mcp.mjs: stdio MCP bridge to the Agent access server.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
// @ts-expect-error — plain .mjs script without type declarations
import * as bridge from "../scripts/markable-mcp.mjs";

let dir: string;
let portFile: string;
let server: http.Server | null = null;
const seen: { method?: string; url?: string; auth?: string; body: string }[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "markable-mcp-"));
  portFile = path.join(dir, "agent-access.json");
  seen.length = 0;
});

afterEach(async () => {
  if (server) await new Promise((resolve) => server!.close(resolve));
  server = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function fakeMarkable(): Promise<void> {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      const result =
        req.url === "/v1/status"
          ? { app: "markable", appId: "com.markable.test" }
          : { theme: { active: "system", cssOverrides: "", graphStyle: "vault" } };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, result }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  fs.writeFileSync(portFile, JSON.stringify({ port, token: "tok", appId: "com.markable.test" }));
}

const env = () => ({ MARKABLE_AGENT_PORT_FILE: portFile });

describe("markable-mcp bridge", () => {
  it("lists exactly the five agent tools", async () => {
    const answer = await bridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, env());
    expect(answer.result.tools.map((t: { name: string }) => t.name)).toEqual([
      "read_index",
      "read_note",
      "write_note",
      "read_settings",
      "write_settings",
    ]);
  });

  it("says the plugin is off when there is no port file", async () => {
    const answer = await bridge.handleMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_index", arguments: {} } },
      env(),
    );
    expect(answer.result.isError).toBe(true);
    expect(answer.result.content[0].text).toBe(bridge.OFF_MESSAGE);
  });

  it("says the plugin is off when the port file is stale", async () => {
    fs.writeFileSync(portFile, JSON.stringify({ port: 1, token: "tok" }));
    await expect(bridge.callTool("read_settings", {}, env())).rejects.toThrow(bridge.OFF_MESSAGE);
  });

  it("forwards a tool call to 127.0.0.1 with the token", async () => {
    await fakeMarkable();
    const answer = await bridge.handleMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "write_settings", arguments: { graphStyle: "" } },
      },
      env(),
    );
    expect(answer.result.isError).toBeUndefined();
    expect(JSON.parse(answer.result.content[0].text).theme.graphStyle).toBe("vault");
    const call = seen.find((s) => s.url === "/v1/write_settings")!;
    expect(call.method).toBe("POST");
    expect(call.auth).toBe("Bearer tok");
    expect(JSON.parse(call.body)).toEqual({ graphStyle: "" });
  });

  it("refuses tools it does not offer", async () => {
    await fakeMarkable();
    await expect(bridge.callTool("run_shell", {}, env())).rejects.toThrow("Unknown tool");
    expect(seen).toHaveLength(0);
  });

  it("reads Content-Length and newline framing and answers in kind", () => {
    const got: [string, string][] = [];
    const read = bridge.createFrameReader((text: string, framing: string) => got.push([text, framing]));
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const framed = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    read(Buffer.from(framed.slice(0, 10)));
    read(Buffer.from(framed.slice(10) + `${body}\n`));
    expect(got).toEqual([
      [body, "content-length"],
      [body, "newline"],
    ]);
    expect(bridge.frame({ a: 1 }, "content-length")).toBe('Content-Length: 7\r\n\r\n{"a":1}');
    expect(bridge.frame({ a: 1 }, "newline")).toBe('{"a":1}\n');
  });

  it("looks for the port file in the app data folder for MARKABLE_APP_ID", () => {
    const [file] = bridge.candidatePortFiles({ MARKABLE_APP_ID: "com.markable.project" });
    expect(file.endsWith(path.join("com.markable.project", "agent-access.json"))).toBe(true);
    expect(bridge.appDataDir("com.x", "darwin", {})).toBe(
      path.join(os.homedir(), "Library", "Application Support", "com.x"),
    );
  });
});
