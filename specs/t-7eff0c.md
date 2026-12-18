---
title: Let an agent customize the app for a user.
status: Ready
priority: P2
assignee: dave
writes: "src/lib/settings.ts, src/settings/, docs/agent-customization.md"
order: 2
---

# Let an agent customize the app for a user.

Done means: the fast gate is green, and an agent can change theme, CSS overrides, and a graph style name without editing a plugin
Writes: src/lib/settings.ts, src/settings/, docs/agent-customization.md
Dev: cd . && npm run tauri dev

Fill every heading below. Replace the HTML comments. Do not leave TODO/TBD.
One-off questions can stay in chat. This file is for a software implementation.

## Problem
We will build several styles of the graph. It should be easily customizable via an agent. The whole app should be compatible with AI agents so users can easily customize aspects of it.

## In scope
- One written list, `docs/agent-customization.md`, of the settings an agent may change for a user: the active theme, the CSS overrides text, and a graph style name.
- Those values stay in the existing settings save. No new Rust field. No chat window inside the app.
- Graph style is a string on the theme settings. The default name is `vault`, which means the graph's current look. Saving another name keeps it. This card does not draw a second style.
- Do not edit `src/plugins/knowledge-graph/`. `t-318525` owns that plugin while it is running. A later card connects the style name to the graph and adds more styles.
## Out of scope
- Stopping or rewriting `t-318525`.
- Building the several graph styles. This card only reserves the name.
- An agent chat inside Markable, a network API, or a write bridge for HTML pages.
- Replacing the existing plugins.
- Color groups, 3D, time-lapse, PageRank, or an AI similarity graph.
## UX / behavior
A person asks an agent to change the theme, the CSS overrides, or the graph style. The agent edits the fields named in `docs/agent-customization.md`. Markable applies the theme and the CSS overrides the way it does now. The graph style name is saved and survives a restart. The graph itself does not change look in this card.
## Tests
- The default graph style name is `vault`.
- Saving a different graph style name keeps the theme and the CSS overrides.
- An empty graph style name is stored as `vault`.
- `docs/agent-customization.md` names the theme, the CSS overrides, and the graph style, and does not name other fields.

Priority: P2
Milestone: -
Owner: dave
Kind: task
Parent: -
