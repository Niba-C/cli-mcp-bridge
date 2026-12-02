import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { appIdentifier, appName, buildPanelBundle, manifest, prepareRuntime, run } from "./local-package.mjs";

const usage = "npm run install:local -- panel [--applications-dir <目录>] 或 npm run install:local -- cli [--prefix <目录>]";

async function edition() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "applications-dir": { type: "string" }, prefix: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return { mode: "help" };
  let [mode] = positionals;
  if (mode === undefined && process.stdin.isTTY && process.stdout.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const selection = (await prompt.question("1  管理面板（macOS）\n2  命令行工具\n选择安装方式 [1/2] ")).trim();
      mode = { 1: "panel", 2: "cli" }[selection];
    } finally { prompt.close(); }
  }
  if (positionals.length > 1 || (mode !== "panel" && mode !== "cli") ||
      (mode === "panel" && values.prefix !== undefined) || (mode === "cli" && values["applications-dir"] !== undefined)) {
    throw new Error(usage);
  }
  return { mode, values };
}

function installDirectory(destination, build, checkExisting) {
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const stage = mkdtempSync(join(parent, ".cli-mcp-bridge-"));
  const candidate = join(stage, "new", basename(destination));
  const previous = join(stage, "previous");
  let keepBackup = false;
  try {
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (!existing.isDirectory()) throw new Error(`目标已有其他文件 ${destination}`);
      checkExisting(destination);
    }
    build(candidate);
    if (existing !== undefined) renameSync(destination, previous);
    try { renameSync(candidate, destination); } catch (error) {
      if (existing !== undefined) {
        try { renameSync(previous, destination); } catch {
          keepBackup = true;
          throw new Error(`安装失败，可从 ${previous} 恢复原版本`, { cause: error });
        }
      }
      throw error;
    }
  } finally {
    if (!keepBackup) rmSync(stage, { recursive: true, force: true });
  }
}

function installPanel(applications) {
  if (process.platform !== "darwin") throw new Error("管理面板需要 macOS 14 或更新版本及 Swift 工具链");
  const target = join(applications, appName);
  installDirectory(target, (candidate) => {
    buildPanelBundle(candidate, true);
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", candidate]);
  }, (path) => {
    const identifier = run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(path, "Contents", "Info.plist")], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (identifier !== appIdentifier) throw new Error(`目标已有其他应用 ${path}`);
  });
  console.log(`已安装管理面板 ${target}`);
}

function installCli(prefix) {
  const runtime = join(prefix, "lib", "cli-mcp-bridge");
  const bin = join(prefix, "bin");
  const links = Object.entries(manifest.bin).map(([name, entry]) => ({ link: join(bin, name), target: join(runtime, entry) }));
  for (const { link, target } of links) {
    const existing = lstatSync(link, { throwIfNoEntry: false });
    if (existing !== undefined && (!existing.isSymbolicLink() || resolve(bin, readlinkSync(link)) !== target)) {
      throw new Error(`命令路径已被占用 ${link}`);
    }
  }
  installDirectory(runtime, prepareRuntime, (path) => {
    const installed = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
    if (installed.name !== manifest.name) throw new Error(`目标已有其他软件 ${path}`);
  });
  mkdirSync(bin, { recursive: true });
  for (const { link, target } of links) {
    if (!existsSync(link)) symlinkSync(target, link);
  }
  console.log(`已安装命令 ${links.map(({ link }) => link).join("、")}`);
}

try {
  const { mode, values } = await edition();
  if (mode === "panel") installPanel(resolve(values["applications-dir"] ?? "/Applications"));
  else if (mode === "cli") installCli(resolve(values.prefix ?? join(homedir(), ".local")));
  else console.log(usage);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
