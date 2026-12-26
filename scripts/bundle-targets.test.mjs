// Run with: just test-bundle (node --test scripts/bundle-targets.test.mjs)
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { mainBinaryName, nativeBundles, resolveBundleArgs } from "./bundle-targets.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (rel) => JSON.parse(readFileSync(resolve(root, rel), "utf8"));

/** RFC 7396 merge patch, which Tauri uses for tauri.<platform>.conf.json. */
function mergePatch(target, patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out = target && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

function platformConfig(platform) {
  const base = readJson("src-tauri/tauri.conf.json");
  const file = `src-tauri/tauri.${platform}.conf.json`;
  return existsSync(resolve(root, file)) ? mergePatch(base, readJson(file)) : base;
}

const MAC_CHROME = ["titleBarStyle", "hiddenTitle", "trafficLightPosition"];

test("bundle selects .app on macOS", () => {
  assert.deepEqual(nativeBundles("darwin"), ["app"]);
  assert.deepEqual(resolveBundleArgs(["build", "--bundles", "app"], "darwin"), ["build", "--bundles", "app"]);
});

test("bundle selects .deb and .AppImage on Linux", () => {
  assert.deepEqual(nativeBundles("linux"), ["deb", "appimage"]);
  assert.deepEqual(resolveBundleArgs(["build", "--bundles", "app"], "linux"), ["build", "--bundles", "deb,appimage"]);
  assert.deepEqual(resolveBundleArgs(["build", "--bundles=app"], "linux"), ["build", "--bundles=deb,appimage"]);
});

test("other bundle values pass through unchanged", () => {
  assert.deepEqual(resolveBundleArgs(["build", "--bundles", "dmg"], "linux"), ["build", "--bundles", "dmg"]);
  assert.deepEqual(resolveBundleArgs(["build"], "linux"), ["build"]);
});

test("bundle refuses a platform it is not set up for", () => {
  assert.throws(() => nativeBundles("win32"), /macOS and Linux only/);
  assert.throws(() => resolveBundleArgs(["build", "--bundles", "app"], "win32"), /macOS and Linux only/);
});

test("Linux packages for different flavors install different binaries", () => {
  assert.equal(mainBinaryName("markable", "linux"), undefined);
  assert.equal(mainBinaryName("project", "linux"), "markable-project");
  assert.equal(mainBinaryName("project", "darwin"), undefined);
});

test("just bundle and npm bundle scripts use the same command", () => {
  const justfile = readFileSync(resolve(root, "justfile"), "utf8");
  assert.match(justfile, /^bundle FLAVOR:\n\s+node scripts\/tauri-flavor\.mjs \{\{FLAVOR\}\} build --bundles app$/m);
  const scripts = readJson("package.json").scripts;
  for (const flavor of ["markable", "project"]) {
    assert.equal(scripts[`bundle:${flavor}`], `node scripts/tauri-flavor.mjs ${flavor} build --bundles app`);
  }
});

test("Linux window has a normal title bar", () => {
  for (const win of platformConfig("linux").app.windows) {
    for (const key of MAC_CHROME) assert.equal(key in win, false, `${win.label} sets ${key} on Linux`);
  }
});

test("macOS window keeps the overlay title bar and traffic lights", () => {
  const base = readJson("src-tauri/tauri.conf.json").app.windows;
  const mac = platformConfig("macos").app.windows;
  assert.equal(mac.length, base.length);
  for (const [i, win] of mac.entries()) {
    assert.equal(win.titleBarStyle, "Overlay");
    assert.equal(win.hiddenTitle, true);
    assert.deepEqual(win.trafficLightPosition, { x: 20, y: 18 });
    const rest = Object.fromEntries(Object.entries(win).filter(([k]) => !MAC_CHROME.includes(k)));
    assert.deepEqual(rest, base[i], "macOS window differs from the shared window beyond the chrome");
  }
});

test("GitHub Action runs just bundle for markable and project on macOS and Ubuntu", () => {
  const workflow = yaml.load(readFileSync(resolve(root, ".github/workflows/bundle.yml"), "utf8"));
  const job = workflow.jobs.bundle;
  assert.deepEqual(job.strategy.matrix.flavor, ["markable", "project"]);
  assert.deepEqual(job.strategy.matrix.platform, ["macos", "ubuntu"]);
  const runners = job.strategy.matrix.include.map((row) => row.runner);
  assert.ok(runners.some((r) => r.startsWith("macos")));
  assert.ok(runners.some((r) => r.startsWith("ubuntu")));
  const runs = job.steps.map((step) => step.run).filter(Boolean);
  assert.ok(runs.includes("just bundle ${{ matrix.flavor }}"));
  assert.ok(!runs.some((r) => /tauri(-flavor\.mjs|\s+build)/.test(r)), "the Action must not use a second build path");
});

test("the two required flavors are Markable and Markable-Project", () => {
  assert.equal(readJson("flavors/markable.json").productName, "Markable");
  assert.equal(readJson("flavors/project.json").productName, "Markable-Project");
});
