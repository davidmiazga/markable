/**
 * npm run tauri dev from this repo.
 *
 * While one card is in Review and its worktree is still on disk, that command
 * opens the worktree so the running app shows the card. Any other tauri
 * command stays on this checkout. After the card is accepted, the worktree is
 * gone and this command is the main checkout again.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

function reviewCheckout() {
  if (args[0] !== "dev") return null;
  const statePath = join(root, ".dm-software-machine", "project-tasks.json");
  if (!existsSync(statePath)) return null;
  let tasks = {};
  try {
    tasks = JSON.parse(readFileSync(statePath, "utf8")).tasks ?? {};
  } catch {
    return null;
  }
  const reviews = Object.values(tasks).filter((task) => {
    if (task?.status !== "reviewed" && task?.status !== "gated") return false;
    if (!task.worktree_path || !task.id) return false;
    const dir = resolve(root, task.worktree_path);
    return (
      existsSync(join(dir, "package.json")) &&
      existsSync(join(dir, "src-tauri", "tauri.conf.json"))
    );
  });
  if (reviews.length !== 1) return null;
  return { id: reviews[0].id, dir: resolve(root, reviews[0].worktree_path) };
}

function freeDevPort() {
  if (args[0] !== "dev") return;
  let stopped = false;
  try {
    const listeners = execFileSync("lsof", ["-nP", "-iTCP:1420", "-sTCP:LISTEN", "-t"], {
      encoding: "utf8",
    });
    for (const pid of listeners.split(/\s+/).filter(Boolean)) {
      try {
        process.kill(Number(pid), "SIGTERM");
        stopped = true;
        console.log("Stopped the dev server already using port 1420");
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* port is free */
  }
  if (!stopped) return;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      execFileSync("lsof", ["-nP", "-iTCP:1420", "-sTCP:LISTEN", "-t"], { stdio: "ignore" });
    } catch {
      break;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

const review = reviewCheckout();
const cwd = review?.dir ?? root;
if (review) {
  console.log(`Review ${review.id}: npm run tauri dev is using ${review.dir}`);
}
freeDevPort();

const tauri = join(root, "node_modules", ".bin", "tauri");
const child = spawn(tauri, args, { cwd, stdio: "inherit" });
child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
