#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["pydantic>=2", "pyyaml"]
# ///
"""Brief-first: thin specs cannot be claimed; ready queues a complete spec."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "dm-software-machine" / "scripts" / "dmsm.py"
sys.path.insert(0, str(CLI.parent))
import dmsm  # noqa: E402

COMPLETE_BODY = """
## Problem
Category heading prints twice in Manage Results.

## In scope
Show the word Category once. Values sit under that heading.

## Out of scope
Do not rewrite notes. Do not change other field groups.

## UX / behavior
Results pane has one Category heading. Nested fields still have their own subheads.

## Tests
Assert a single Category heading when the scan has category pairs.
"""


def run(argv: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["uv", "run", str(CLI), *argv],
        cwd=cwd,
        text=True,
        capture_output=True,
        check=False,
    )


def task_id_from(stdout: str) -> str:
    for line in stdout.splitlines():
        if line.startswith("t-"):
            return line.split()[0]
    raise SystemExit(f"no task id\n{stdout}")


def set_require_brief(root: Path, value: bool) -> None:
    path = root / ".dm-software-machine" / "machine.yaml"
    text = dmsm.set_yaml_scalar(path.read_text(), "require_brief", value)
    path.write_text(text)


def fill_spec(root: Path, task_id: str) -> None:
    path = root / "specs" / f"{task_id}.md"
    original = path.read_text()
    title_line = original.splitlines()[0] if original.strip() else f"# {task_id}"
    header = "\n".join(original.splitlines()[:5])
    if not header.startswith("#"):
        header = title_line
    path.write_text(header.rstrip() + "\n" + COMPLETE_BODY)


def test_spec_complete_unit(tmp: Path) -> None:
    missing = tmp / "missing.md"
    ok, reasons = dmsm.spec_complete(missing)
    assert not ok
    assert any("missing spec file" in item for item in reasons)

    thin = tmp / "thin.md"
    thin.write_text("# Title\n\nDone means: x\n")
    ok, reasons = dmsm.spec_complete(thin)
    assert not ok
    assert any("Problem" in item for item in reasons)

    template = tmp / "template.md"
    template.write_text(
        dmsm.render_spec_template(
            title="demo",
            done="done",
            writes=["src/"],
            defaults={"dev_cwd": ".", "dev_command": "npm test"},
        )
    )
    ok, reasons = dmsm.spec_complete(template)
    assert not ok, reasons
    assert any("Problem" in item or "In scope" in item for item in reasons)

    placeholder = tmp / "placeholder.md"
    placeholder.write_text(
        "# Title\n\n"
        "## Problem\nTODO write this\n\n"
        "## In scope\nShow Category once.\n\n"
        "## Out of scope\nDo not rewrite notes.\n\n"
        "## UX / behavior\nOne heading.\n\n"
        "## Tests\nAssert one heading.\n"
    )
    ok, reasons = dmsm.spec_complete(placeholder)
    assert not ok
    assert any("Problem" in item for item in reasons)

    complete = tmp / "complete.md"
    complete.write_text("# Title\n" + COMPLETE_BODY)
    ok, reasons = dmsm.spec_complete(complete)
    assert ok, reasons
    print("spec_complete unit ok")


def test_live_brief_gate() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="sm-brief-"))
    try:
        subprocess.run(["git", "init"], cwd=tmp, check=True, capture_output=True)
        first = run(
            ["init", "--profile", "tauri", "--no-scaffold", "--accept-defaults"],
            tmp,
        )
        if first.returncode != 0:
            raise SystemExit(f"init failed\n{first.stdout}\n{first.stderr}")
        yaml_text = (tmp / ".dm-software-machine" / "machine.yaml").read_text()
        assert "require_brief: false" in yaml_text
        set_require_brief(tmp, True)
        defaults = run(["defaults"], tmp)
        assert defaults.returncode == 0, defaults.stderr
        assert "require_brief True" in defaults.stdout or "require_brief true" in defaults.stdout.lower()

        added = run(["task-add", "--title", "thin wrangler nit"], tmp)
        if added.returncode != 0:
            raise SystemExit(added.stdout + added.stderr)
        assert "briefing" in added.stdout
        add_id = task_id_from(added.stdout)
        add_spec = tmp / "specs" / f"{add_id}.md"
        assert add_spec.is_file()
        assert "## UX / behavior" in add_spec.read_text()

        briefed = run(["task-brief", "--title", "need a clarifying spec"], tmp)
        if briefed.returncode != 0:
            raise SystemExit(briefed.stdout + briefed.stderr)
        assert "briefing" in briefed.stdout
        assert "Translate it into the empty headings." in briefed.stdout
        assert "When the translation is in the file:" in briefed.stdout
        task_id = task_id_from(briefed.stdout)
        spec = tmp / "specs" / f"{task_id}.md"
        assert spec.is_file()
        ok, _ = dmsm.spec_complete(spec)
        assert not ok

        claimed = run(["task-claim", task_id], tmp)
        assert claimed.returncode == 0, claimed.stdout + claimed.stderr
        pointer = (tmp / ".dm-software-machine" / "current-run").read_text().strip()
        state = json.loads(
            (tmp / ".dm-software-machine" / "runs" / pointer / "state.json").read_text()
        )
        assert state["tasks"][task_id]["phase"] == "clarify"
        released = run(["reclaim", "--task", task_id, "--force"], tmp)
        assert released.returncode == 0, released.stdout + released.stderr

        nxt = run(["task-next"], tmp)
        assert nxt.returncode != 0
        assert "no ready tasks" in nxt.stdout

        not_ready = run(["task-ready", task_id], tmp)
        assert not_ready.returncode != 0
        assert "incomplete" in (not_ready.stderr + not_ready.stdout)

        fill_spec(tmp, task_id)
        ready = run(["task-ready", task_id], tmp)
        if ready.returncode != 0:
            raise SystemExit(ready.stdout + ready.stderr)
        assert "queued" in ready.stdout

        claimed_ok = run(["task-claim", task_id], tmp)
        assert claimed_ok.returncode == 0, claimed_ok.stdout + claimed_ok.stderr
        assert task_id in claimed_ok.stdout

        set_require_brief(tmp, False)
        legacy = run(["task-add", "--title", "legacy one-liner still queues"], tmp)
        if legacy.returncode != 0:
            raise SystemExit(legacy.stdout + legacy.stderr)
        assert "briefing" not in legacy.stdout
        legacy_id = task_id_from(legacy.stdout)
        legacy_claim = run(["task-claim", legacy_id, "--force"], tmp)
        assert legacy_claim.returncode == 0, legacy_claim.stdout + legacy_claim.stderr
        print("live brief gate ok")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_ticket_find_or_create() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="sm-ticket-"))
    try:
        subprocess.run(["git", "init"], cwd=tmp, check=True, capture_output=True)
        first = run(
            ["init", "--profile", "tauri", "--no-scaffold", "--accept-defaults"],
            tmp,
        )
        if first.returncode != 0:
            raise SystemExit(f"init failed\n{first.stdout}\n{first.stderr}")
        set_require_brief(tmp, True)

        created = run(
            ["task-ticket", "--title", "Wrangler parent-child drag"],
            tmp,
        )
        if created.returncode != 0:
            raise SystemExit(created.stdout + created.stderr)
        assert "action created" in created.stdout
        assert "Translate it into the empty headings." in created.stdout
        task_id = task_id_from(created.stdout)
        spec = tmp / "specs" / f"{task_id}.md"
        assert spec.is_file()

        found_title = run(
            ["task-ticket", "--title", "Wrangler parent-child drag"],
            tmp,
        )
        assert found_title.returncode == 0, found_title.stdout + found_title.stderr
        assert "action found" in found_title.stdout
        assert task_id in found_title.stdout

        found_id = run(["task-ticket", "--title", task_id], tmp)
        assert found_id.returncode == 0, found_id.stdout + found_id.stderr
        assert "action found" in found_id.stdout
        assert task_id in found_id.stdout

        forced = run(
            ["task-ticket", "--new", "--title", "Wrangler parent-child drag"],
            tmp,
        )
        if forced.returncode != 0:
            raise SystemExit(forced.stdout + forced.stderr)
        assert "action created" in forced.stdout
        other_id = task_id_from(forced.stdout)
        assert other_id != task_id
        print("ticket find-or-create ok")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_writes_overlap_files_and_directories() -> None:
    assert dmsm.writes_overlap(["src/"], ["src/"]) is True
    assert dmsm.writes_overlap(["src/"], ["src/main.ts"]) is True
    assert dmsm.writes_overlap(["src/main.ts"], ["src/main.ts"]) is True
    assert dmsm.writes_overlap(["src/a.ts"], ["src/b.ts"]) is False
    assert dmsm.writes_overlap(["src/a/"], ["src/b/"]) is False
    assert dmsm.writes_overlap(["index.html"], ["index.html"]) is True
    assert dmsm.writes_overlap([], ["src/main.ts"]) is True
    assert dmsm.claim_held({"status": "claimed"}) is False
    assert dmsm.claim_held({"status": "claimed", "claimed_by": "dave", "claim_lease": "t"}) is True
    assert dmsm.claim_held({"status": "queued", "claimed_by": "dave", "claim_lease": "t"}) is False
    assert dmsm.board_lane_action("Claimed", {"status": "queued"}) == "claim"
    assert dmsm.board_lane_action("Claimed", {"status": "claimed", "claimed_by": "dave", "claim_lease": "t"}) is None
    assert dmsm.board_lane_action("Ready", {"status": "briefing"}) is None
    assert dmsm.board_lane_action("Ready", {"status": "briefing"}, spec_ready=True) == "ready"
    assert dmsm.board_lane_action("Ready", {"status": "claimed"}) == "reclaim"
    assert dmsm.board_lane_action("Running", {"status": "claimed"}) == "running"
    assert dmsm.board_lane_action("Review", {"status": "active"}) == "finish"
    assert dmsm.board_lane_action("Done", {"status": "reviewed"}) == "accept"
    assert dmsm.board_lane_action("Done", {"status": "accepted"}) is None
    assert dmsm.stale_gate_message(
        "accept refused: working tree changed since the last green gate\n"
        "Re-run: just sm-finish t-1"
    )
    assert not dmsm.stale_gate_message("accept refused: review is not approved")
    print("writes overlap ok")


def test_card_stays_in_sync_with_ticket() -> None:
    noisy = (
        "frontend_build: `npm run build` exited 2\n"
        "src/plugins/kanban/kanban.plugin.ts(969,69): error TS2304: Cannot find name '_pointer'."
    )
    quoted = dmsm.yaml_quote("a\nb: c")
    assert "\n" not in quoted
    assert dmsm.yaml_unquote(quoted) == "a\nb: c"
    fields = dmsm.card_frontmatter(
        {"title": "Links", "status": "active", "priority": "P1", "reason": noisy},
        {
            "status": "Running",
            "unread": "no",
            "src/plugins/kanban/kanban.plugin.ts(969,69)": "junk",
        },
    )
    note = dmsm.compose_note(fields, "\n# Links\n")
    front = note.split("---", 2)[1]
    assert "\n" not in front.strip().split("reason: ", 1)[-1].split("\n", 1)[0]
    meta, _body = dmsm.split_note(note)
    assert meta["status"] == "Running"
    assert meta["unread"] == "no"
    assert "src/plugins/kanban/kanban.plugin.ts(969,69)" not in meta
    assert "_pointer" in meta["reason"]
    assert "\n" not in meta["reason"]
    assert dmsm.lane_title("gated") == "Review"
    assert dmsm.waits_for_a_person("A person reviews this.") is True
    assert dmsm.waits_for_a_person("Move to Done without a person.") is False
    assert dmsm.waits_for_a_person("move to done without a person") is False
    hidden = dmsm.card_frontmatter(
        {"title": "Keep", "status": "queued", "priority": "P2"},
        {"status": "Ready", "hidden": "yes"},
    )
    assert hidden["hidden"] == "yes"
    kept = Path(tempfile.mkdtemp(prefix="sm-hide-"))
    try:
        specs = kept / "specs"
        specs.mkdir()
        (specs / "t-keep.md").write_text("---\ntitle: Keep\nstatus: Ready\nhidden: yes\n---\n\n# Keep\n", encoding="utf-8")
        store = dmsm.Store(kept)
        store.cfg["specs_dir"] = "specs"
        state = {
            "tasks": {
                "t-keep": {
                    "id": "t-keep",
                    "title": "Keep",
                    "status": "queued",
                    "priority": "P2",
                    "spec_path": "specs/t-keep.md",
                },
                "t-gone": {
                    "id": "t-gone",
                    "title": "Gone",
                    "status": "queued",
                    "priority": "P2",
                    "spec_path": "specs/t-gone.md",
                },
            }
        }
        assert dmsm.drop_missing_notes(store, state) == ["t-gone deleted"]
        assert "t-gone" not in state["tasks"]
        dmsm.write_notes_from_state(store, state)
        assert not (specs / "t-gone.md").exists()
        assert "hidden: yes" in (specs / "t-keep.md").read_text(encoding="utf-8")
    finally:
        shutil.rmtree(kept, ignore_errors=True)
    print("card stays in sync ok")


def test_working_pattern_is_a_live_agent() -> None:
    alive = dmsm.card_frontmatter(
        {"title": "T", "status": "active", "priority": "P2"},
        {"status": "Running", "working": "yes", "agent": str(os.getpid())},
    )
    assert alive["working"] == "yes"
    assert alive["agent"] == str(os.getpid())
    stopped = dmsm.card_frontmatter(
        {"title": "T", "status": "claimed", "priority": "P2"},
        {"status": "Claimed", "working": "yes"},
    )
    assert "working" not in stopped
    assert stopped["reason"] == "The agent stopped."
    plain = dmsm.card_frontmatter(
        {"title": "T", "status": "queued", "priority": "P2"},
        {"status": "Ready"},
    )
    assert "working" not in plain
    assert "reason" not in plain
    print("live agent pattern ok")


def test_claimed_card_starts_agents() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="sm-agent-"))
    assert dmsm.agent_pieces(["src/a.ts", "src/b.ts"]) == [["src/a.ts"], ["src/b.ts"]]
    assert dmsm.agent_pieces(["dm-software-machine/"]) == [["dm-software-machine/"]]
    assert dmsm.agent_pieces(["src/", "src/a.ts"]) == [["src/", "src/a.ts"]]
    claimed = {"id": "t-1", "status": "claimed"}
    assert dmsm.ticket_agent_step(claimed, alive=False, was_working=False) == "start"
    moved = {"id": "t-1", "status": "active"}
    assert dmsm.ticket_agent_step(moved, alive=False, was_working=False) == "start"
    live = {"id": "t-1", "status": "claimed", "agent_pid": "42"}
    assert dmsm.ticket_agent_step(live, alive=True, was_working=True) == "promote"
    working = {"id": "t-1", "status": "active", "agent_pid": "42"}
    assert dmsm.ticket_agent_step(working, alive=True, was_working=True) == "none"
    ended = {"id": "t-1", "status": "active", "agent_pid": "42"}
    assert dmsm.ticket_agent_step(ended, alive=False, was_working=True) == "ended"
    held = {"id": "t-1", "status": "claimed", "agent_stopped": True}
    assert dmsm.ticket_agent_step(held, alive=False, was_working=False) == "hold"
    done = {"id": "t-1", "status": "accepted", "agent_pid": "42"}
    assert dmsm.ticket_agent_step(done, alive=False, was_working=True) == "clear"

    dead = "99999999"
    settled = dmsm.card_frontmatter(
        {"title": "T", "status": "reviewed", "priority": "P2"},
        {"status": "Review", "working": "yes", "agent": dead},
    )
    assert "working" not in settled
    assert "reason" not in settled
    from_task = dmsm.card_frontmatter(
        {"title": "T", "status": "active", "priority": "P2", "agent_pid": str(os.getpid())},
        {"status": "Running"},
    )
    assert from_task["working"] == "yes"
    assert from_task["agent"] == str(os.getpid())

    marker = tmp / "ran.txt"
    script = tmp / "worker.sh"
    script.write_text(f"#!/bin/sh\necho \"$1\" >> {marker}\n")
    script.chmod(0o755)
    os.environ["DMSM_AGENT_CMD"] = str(script)
    first = tmp / "one.prompt"
    second = tmp / "two.prompt"
    first.write_text("one")
    second.write_text("two")
    try:
        code, detail = dmsm.run_commands(
            [dmsm.agent_worker_command(first), dmsm.agent_worker_command(second)],
            parallel=2,
            cwd=tmp,
            log=tmp / "agent.log",
        )
    finally:
        os.environ.pop("DMSM_AGENT_CMD", None)
    assert code == 0, detail
    text = marker.read_text()
    assert str(first) in text and str(second) in text
    ready_lane, ready_reason = dmsm.direction_result(True, None)
    assert ready_lane == "ready" and ready_reason == "Direction is on the card."
    blocked_lane, blocked_reason = dmsm.direction_result(
        False, {"lane": "blocked", "reason": "Which edge?"}
    )
    assert blocked_lane == "blocked" and blocked_reason == "Which edge?"
    review_lane, review_reason = dmsm.direction_result(
        False, {"lane": "ready", "reason": "Page edge on all sides."}
    )
    assert review_lane == "ready" and review_reason == "Page edge on all sides."
    unknown_lane, _unknown_reason = dmsm.direction_result(True, {"lane": "later"})
    assert unknown_lane == "blocked"
    park = tmp / "agent-park.json"
    park.write_text('{"lane": "blocked", "reason": "Need a decision."}\n')
    assert dmsm.read_park(park)["reason"] == "Need a decision."
    shutil.rmtree(tmp, ignore_errors=True)
    print("claimed card starts agents ok")


def main() -> None:
    unit = Path(tempfile.mkdtemp(prefix="sm-brief-unit-"))
    try:
        test_spec_complete_unit(unit)
    finally:
        shutil.rmtree(unit, ignore_errors=True)
    test_writes_overlap_files_and_directories()
    test_card_stays_in_sync_with_ticket()
    test_working_pattern_is_a_live_agent()
    test_claimed_card_starts_agents()
    test_live_brief_gate()
    test_ticket_find_or_create()
    print("brief checks passed")


if __name__ == "__main__":
    main()
