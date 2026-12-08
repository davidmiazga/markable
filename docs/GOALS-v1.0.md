# Markable goals v1.0

Version 1.0 · 2026-12-07 · PM · Job 26DM-003-markdownAppRewrite (markable)

**Read this file first.** It replaces older requirements and plans in this repo as the statement of what to work on. Old requirements are archived in [`docs/_archive-2026-12-07/`](_archive-2026-12-07/README.md) and `planning/old/`.

## Current goals (David, 2026-12-07), in priority order

### 1. The markable kanban becomes the Folia replacement: macro and micro boards

- **Macro board:** one card per job. It sits above the jobs, in `_commonAssets` (the Folia vault `/Volumes/WORK/_commonAssets/_ProjectTracking/`). PERSONAL jobs may be listed there, since that view shows no personal detail.
- **Micro board:** all tickets for one job. It lives inside that job (the job’s smdm `specs/` folder when sm is installed, otherwise `jobWorking/board/`).
- Each macro card has an **“Open micro board”** button. On the first click, it creates the micro board from a template.
- **Scripts** keep both boards in step whenever either changes. Ticket status is owned by the micro board. The job lane is owned by David / PM. Ticket counts on the macro card are derived.
- Dragging a ticket to Done on a micro board accepts it.
- The 003 micro board is `specs/` in this repo: `dmsm-workingTasks-board.md` plus one note per ticket.

Spec: `/Users/dave/Documents/web-local-dev/26DM-020-SoftwareMachine/in/macro-micro-board-spec-v1.0.md`

Gaps to fix (from the assessment):
- G1. The kanban does not read `Done/` and `old/` subfolders.
- G2. Opening a board runs a cleanup pass that rewrites notes. Opening should be read-only.
- G3. Raw lane labels such as “backlog” instead of “Inactive”.
- G4. `done` and `Done` become two lanes.
- G5. `_context.md` and stray notes show up as cards.
- G6. Where the Hermes excludes for PERSONAL cards live is unconfirmed (IT).
- G7. Folia stays live during the trial, which runs on a copy.

Assessment: `/Users/dave/Desktop/kanban-folia-markable-assessment-v1.0.md`

### 2. A full Mac / Linux / Windows build comes later

Only after the kanban trial. Open items: code signing (Mac notarization, a Windows certificate), the Mac-only PDF export, and reveal-in-Finder on Windows and Linux. Tauri builds each OS on that OS. GitHub Actions would need David’s OK. See Q2 of the assessment.

### 3. One task authority: smdm (26DM-020)

Tasks are tracked through **smdm**, the software machine in 26DM-020-SoftwareMachine, and this repo’s smdm board (`specs/`). Do not start a second tracker. Beads was removed from this repo on 2026-11-19.

## Existing board tickets (left in place)

`specs/` is the live smdm micro board, so no ticket there was archived.

| Ticket | Title | Store status | Note |
|---|---|---|---|
| t-8b3778 | Add Excalidraw support beside the existing Mermaid diagrams | briefing (Ready) | Older feature idea. Not one of the new goals |
| t-a0ab8c | Read and write Microsoft Office files | briefing (Ready) | Older feature idea. Not one of the new goals |
| t-9efb16 | Show a page edge around the note, like a word processor | briefing (Ready) | Older feature idea. Not one of the new goals |
| t-b24170 | Add slide or presentation support for notes | briefing (Ready) | Older feature idea. Not one of the new goals |
| t-8e169c | Sync notes instead of only storing a sync service name | briefing (Ready) | Older feature idea. Not one of the new goals |
| t-244ec1, t-3dbb63, t-46de77, t-54d496, t-8de25e | Kanban card fixes (trash icon, hide/delete, review before Done) | accepted | Done |
| t-b1a49d, t-ed0fa2, t-bd1aa8 | Working-pattern cards, link color | accepted | Done. Their note files are missing from `specs/` (see below) |

The macro/micro work has no ticket in `specs/` yet. Add it through smdm (`just sm-ticket "…"`), not as a loose md file.

Pre-existing working-tree change, not made by this cleanup: `specs/t-b1a49d.md` and `specs/t-ed0fa2.md` are deleted but not committed. `specs/t-bd1aa8.md` was deleted in commit `e26338b`. All three are accepted in `.dm-software-machine/project-tasks.json`.

## Where to read next

| Need | Read |
|---|---|
| Goals and priorities | this file |
| Macro/micro spec | `/Users/dave/Documents/web-local-dev/26DM-020-SoftwareMachine/in/macro-micro-board-spec-v1.0.md` |
| Gaps | `/Users/dave/Desktop/kanban-folia-markable-assessment-v1.0.md` |
| How the machine and board work | `.dm-software-machine/SKILL.md`, `dm-software-machine/SKILL.md` |
| Code structure and conventions | `CLAUDE.md`, `planning/ARCHITECTURE.md` |
| Build and test commands | `README.md`, `docs/testing.md`, `flavors/README.md` |
| App family / flavors (background) | `planning/APP_FAMILY.md`, `planning/SeparateApp-CXrequirements-v1.0.md` |
| Archived history | `docs/_archive-2026-12-07/`, `planning/old/` |
