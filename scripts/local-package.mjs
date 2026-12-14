import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = fileURLToPath(new URL("../", import.meta.url));
export const manifest = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
export const panelBuildRoot = process.env.OCBRIDGE_PANEL_BUILD_ROOT ?? join(projectRoot, ".tmp", "panel-build");
export const appName = "CLI MCP Bridge.app";
export const appIdentifier = "org.opencodebridge.panel";
export const panelEntry = "Contents/MacOS/OCBridgePanel";
export const cliEntry = join(projectRoot, "bin", "ocbridge.mjs");
const panelRoot = join(projectRoot, "panel");

export function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, { stdio: "inherit", ...options });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`${executable} exited with ${result.status ?? result.signal}`);
  return result.stdout;
}

export function swiftFlags() {
  return ["--package-path", panelRoot, "--scratch-path", panelBuildRoot, "--manifest-cache", "local"];
}

export function prepareRuntime(destination) {
  mkdirSync(join(destination, "bin"), { recursive: true });
  cpSync(join(projectRoot, "src"), join(destination, "src"), { recursive: true });
  for (const name of ["package.json", "package-lock.json", ...Object.values(manifest.bin), "bin/ocbridge-delete-shell.mjs"]) {
    copyFileSync(join(projectRoot, name), join(destination, name));
  }
  for (const name of Object.values(manifest.bin)) chmodSync(join(destination, name), 0o755);
  run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"], { cwd: destination });
}

export function preparePanelRuntime(destination) {
  if (existsSync(join(destination, "node_modules"))) throw new Error("App runtime staging must be new");
  mkdirSync(join(destination, "bin"), { recursive: true });
  cpSync(join(projectRoot, "src"), join(destination, "src"), { recursive: true });
  for (const name of [...Object.values(manifest.bin), "bin/ocbridge-delete-shell.mjs"]) {
    copyFileSync(join(projectRoot, name), join(destination, name));
  }
  const runtimeManifest = { ...manifest, dependencies: { ...manifest.dependencies } };
  delete runtimeManifest.devDependencies;
  const sourceLock = JSON.parse(readFileSync(join(projectRoot, "package-lock.json"), "utf8"));
  const vendor = new Set(["@tencent-ai/agent-sdk", "@qoder-ai/qoder-agent-sdk"]);
  for (const name of vendor) delete runtimeManifest.dependencies[name];
  const root = { ...sourceLock.packages[""], dependencies: runtimeManifest.dependencies };
  delete root.devDependencies;
  const packages = { "": root };
  const queue = [""];
  for (const owner of queue) {
    const item = packages[owner];
    const optional = item.optionalDependencies ?? {};
    for (const name of Object.keys({ ...item.dependencies, ...item.peerDependencies, ...optional })) {
      if (vendor.has(name)) throw new Error(`App dependencies must not include ${name}`);
      let directory = owner;
      let located;
      for (;;) {
        const key = join(directory, "node_modules", name);
        if (sourceLock.packages[key] && existsSync(join(projectRoot, key, "package.json"))) {
          located = key;
          break;
        }
        if (!directory) break;
        directory = dirname(directory);
        if (directory === ".") directory = "";
      }
      if (!located) {
        if (optional[name] || item.peerDependenciesMeta?.[name]?.optional) continue;
        throw new Error(`Missing installed App build dependency ${name} (required by ${owner || "bridge"})`);
      }
      if (packages[located]) continue;
      const source = join(projectRoot, located);
      const locked = sourceLock.packages[located];
      const actual = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
      if (actual.version !== locked.version) throw new Error(`Unexpected installed version for ${name}`);
      packages[located] = locked;
      queue.push(located);
      cpSync(source, join(destination, located), { recursive: true,
        filter: (path) => path === source || basename(path) !== "node_modules" });
    }
  }
  writeFileSync(join(destination, "package.json"), JSON.stringify(runtimeManifest));
  writeFileSync(join(destination, "package-lock.json"), JSON.stringify({ ...sourceLock, packages }));
}

function buildIcon(resources) {
  const stage = mkdtempSync(join(panelBuildRoot, "icon-"));
  try {
    const iconset = join(stage, "AppIcon.iconset");
    mkdirSync(iconset);
    const source = join(panelRoot, "Assets", "AppIcon.png");
    for (const points of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const pixels = String(points * scale);
        const name = `icon_${points}x${points}${scale === 2 ? "@2x" : ""}.png`;
        run("/usr/bin/sips", ["-z", pixels, pixels, source, "--out", join(iconset, name)], { stdio: ["ignore", "ignore", "inherit"] });
      }
    }
    run("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", join(resources, "AppIcon.icns")]);
  } finally {
    rmSync(stage, { force: true, recursive: true });
  }
}

export function buildPanelBundle(destination, standalone, { prebuiltPanel, prebuiltIcon } = {}) {
  if (process.platform !== "darwin") throw new Error("管理面板需要 macOS 14 或更新版本及 Swift 工具链");
  let panelBinary = prebuiltPanel;
  if (!panelBinary) {
    const flags = swiftFlags();
    run("/usr/bin/swift", ["build", ...flags, "--product", "OCBridgePanel"]);
    const binaryDirectory = run("/usr/bin/swift", ["build", ...flags, "--show-bin-path"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    }).trim();
    panelBinary = join(binaryDirectory, "OCBridgePanel");
  }
  mkdirSync(panelBuildRoot, { recursive: true });
  const contents = join(destination, "Contents");
  const resources = join(contents, "Resources");
  const macOS = join(contents, "MacOS");
  mkdirSync(macOS, { recursive: true });
  mkdirSync(resources, { recursive: true });
  copyFileSync(panelBinary, join(macOS, "OCBridgePanel"));
  copyFileSync(join(panelRoot, "Info.plist"), join(contents, "Info.plist"));
  if (manifest.version !== "0.0.0") {
    run("/usr/bin/plutil", ["-replace", "CFBundleShortVersionString", "-string", manifest.version, join(contents, "Info.plist")]);
  }
  if (prebuiltIcon) copyFileSync(prebuiltIcon, join(resources, "AppIcon.icns"));
  else buildIcon(resources);
  if (standalone) {
    rmSync(join(macOS, "node"), { force: true });
    preparePanelRuntime(join(resources, "runtime"));
  }
  const launchPaths = standalone ? { nodePath: realpathSync(process.execPath), cliPath: "runtime/bin/ocbridge.mjs" }
    : { nodePath: process.execPath, cliPath: cliEntry };
  writeFileSync(join(resources, "Launch.json"), JSON.stringify(launchPaths), { mode: 0o644 });
  if (standalone) run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", destination]);
}
