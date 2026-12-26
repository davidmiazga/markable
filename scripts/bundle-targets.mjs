/**
 * The app bundles one `bundle` run makes on each OS.
 *
 * `--bundles app` in `just bundle <flavor>` and `npm run bundle:<flavor>`
 * means "this machine's app": a `.app` on macOS, a `.deb` and an `.AppImage`
 * on Linux. Any other `--bundles` value is passed to Tauri unchanged.
 */

const NATIVE_BUNDLES = {
  darwin: ["app"],
  linux: ["deb", "appimage"],
};

export function nativeBundles(platform = process.platform) {
  const bundles = NATIVE_BUNDLES[platform];
  if (!bundles) {
    throw new Error(`Bundling is set up for macOS and Linux only (this machine is ${platform})`);
  }
  return [...bundles];
}

/**
 * Linux packages install the binary into /usr/bin, so each flavor needs its
 * own name there for the packages to install side by side. macOS keeps
 * `markable` inside each `.app`.
 */
export function mainBinaryName(flavorId, platform = process.platform) {
  if (platform !== "linux" || flavorId === "markable") return undefined;
  return `markable-${flavorId}`;
}

/** Replace `--bundles app` / `--bundles=app` with this OS's app bundles. */
export function resolveBundleArgs(args, platform = process.platform) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === "--bundles" || arg === "-b") && args[i + 1] === "app") {
      out.push(arg, nativeBundles(platform).join(","));
      i++;
      continue;
    }
    if (arg === "--bundles=app") {
      out.push(`--bundles=${nativeBundles(platform).join(",")}`);
      continue;
    }
    out.push(arg);
  }
  return out;
}
