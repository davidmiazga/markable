# Agent Instructions

> **Start with [docs/GOALS-v1.0.md](docs/GOALS-v1.0.md).** It holds the current goals (2026-12-07): (1) the markable kanban as the Folia replacement, with macro and micro boards, (2) a full Mac/Linux/Windows build later, (3) smdm as the single task authority.
> Old requirements and plans are archived in `docs/_archive-2026-12-07/` and `planning/old/`. They are not current work. Beads was removed from this repo on 2026-11-19.

Task tracking is **smdm / dm-software-machine**, the single task authority (built-in project store; the board folder of markdown notes is opened in Markable-Project). New work is a smdm ticket, not a loose md file. Markable-Project is board-first: sidebars start closed for every user.

```bash
just sm-prime          # Resume: queue, deps, next step
just sm-board          # Open the ticket notes in Markable-Project
just sm-ticket "…"     # New work is a briefing ticket (require_brief is on)
```

Config: `.dm-software-machine/machine.yaml`. `tracker: none`. `app_folder: .`

## Non-Interactive Shell Commands

**ALWAYS use non-interactive flags** with file operations to avoid hanging on confirmation prompts.

Shell commands like `cp`, `mv`, and `rm` may be aliased to include `-i` (interactive) mode on some systems, causing the agent to hang indefinitely waiting for y/n input.

**Use these forms instead:**
```bash
# Force overwrite without prompting
cp -f source dest           # NOT: cp source dest
mv -f source dest           # NOT: mv source dest
rm -f file                  # NOT: rm file

# For recursive operations
rm -rf directory            # NOT: rm -r directory
cp -rf source dest          # NOT: cp -r source dest
```

**Other commands that may prompt:**
- `scp` - use `-o BatchMode=yes` for non-interactive
- `ssh` - use `-o BatchMode=yes` to fail instead of prompting
- `apt-get` - use `-y` flag
- `brew` - use `HOMEBREW_NO_AUTO_UPDATE=1` env var
