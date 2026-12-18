---
title: Let a person turn on local agent access from the plugins panel.
status: Review
priority: P2
assignee: dave
writes: "src/plugins/agent-access/, src-tauri/src/commands/agent_access.rs, src-tauri/src/commands/mod.rs, src-tauri/src/lib.rs, scripts/markable-mcp.mjs, scripts/build-plugins.mjs, flavors/packs.json, src/lib/settings.ts, src/main.ts, docs/agent-customization.md, tests/agent-access-plugin.test.ts, tests/agent-customization.test.ts, tests/markable-mcp.test.ts, tests/flavor.test.ts, tests/html-dashboard/view.test.ts"
claim-lease: "2026-12-18T18:46:24+00:00"
order: 1
unread: no
---

# Let a person turn on local agent access from the plugins panel.

Done means: the fast gate is green, and Agent access is off until a person turns the plugin on
Writes: src/plugins/agent-access/, src-tauri/src/commands/agent_access.rs, src-tauri/src/commands/mod.rs, src-tauri/src/lib.rs, scripts/markable-mcp.mjs, scripts/build-plugins.mjs, flavors/packs.json, src/lib/settings.ts, src/main.ts, docs/agent-customization.md, tests/agent-access-plugin.test.ts, tests/agent-customization.test.ts, tests/markable-mcp.test.ts, tests/flavor.test.ts, tests/html-dashboard/view.test.ts
Dev: cd . && npm run tauri dev

Fill every heading below. Replace the HTML comments. Do not leave TODO/TBD.
One-off questions can stay in chat. This file is for a software implementation.

## Problem
Agent access should follow the plugin architecture so users are not forced into it. The local server starts only when the plugin is on, and stops when it is off. It reads the vault index, reads one note, writes one named note, and reads and writes the named theme settings. No model key, no chat pane, and no terminal.

## In scope
- Agent access is a core plugin in the Base pack and is off on first run for every flavor.
- Turning it on starts a server on 127.0.0.1 only. Turning it off stops the server and removes the port file. Quitting the app stops it too. App startup does not start it.
- The tools are read_index, read_note, write_note, read_settings, and write_settings.
- read_note and write_note accept a markdown or HTML file inside an active vault folder. They refuse a path that escapes that folder.
- write_settings changes only theme.active, theme.cssOverrides, and theme.graphStyle. An empty graph style is stored as vault. The open window applies the theme and the CSS overrides.
- scripts/markable-mcp.mjs is the stdio bridge an outside agent runs. It reads the port file for the running app. If the plugin is off, the tool call says to turn Agent access on.

## Out of scope
- A chat pane, a terminal pane, or a model API key inside Markable.
- A write method on window.markable. Custom views stay HTML notes.
- Drawing a new graph style. The graph style name is only stored.
- Search, rename, and creating a folder.
- Linux and Windows installers.

## UX / behavior
The plugin is in the plugins panel, named Agent access, and starts off. The detail shows whether it is listening, the port, the port file, and an MCP config snippet that names scripts/markable-mcp.mjs. If the server cannot start, the toggle stays off. There is no chat box and no terminal.

## Tests
- The plugin is off for Markable on first run.
- Enabling it calls the start command. Disabling it calls the stop command. Importing the plugin does not start the server.
- A note path outside the active vault folder is refused, including a symlink that leads outside and a hidden file.
- write_settings keeps every other settings field and stores a blank graph style as vault.
- The bridge says Agent access is off when nothing is listening.
- window.markable exposes getNote, getVaultIndex, and onVaultChange only.

Priority: P2
Milestone: -
Owner: dave
Kind: task
Parent: -

## History
Moved from Ready to Claimed.
