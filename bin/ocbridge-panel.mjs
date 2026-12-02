#!/usr/bin/env node
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { appName, buildPanelBundle, cliEntry, panelBuildRoot, panelEntry, run, swiftFlags } from "../scripts/local-package.mjs";

const { values: flags } = parseArgs({
  options: {
    config: { type: "string" },
    "data-dir": { type: "string" },
    "build-only": { type: "boolean" },
    standalone: { type: "boolean" },
    smoke: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

if (flags.help) {
  console.log("npm run panel -- [--config <路径>] [--data-dir <目录>] [--build-only] [--standalone] [--smoke]");
  process.exit(0);
}
if (process.platform !== "darwin") {
  console.error("管理面板需要 macOS 14 或更新版本及 Swift 工具链。");
  process.exit(2);
}

const runtimeFlags = [
  ...(flags.config === undefined ? [] : ["--config", resolve(flags.config)]),
  ...(flags["data-dir"] === undefined ? [] : ["--data-dir", resolve(flags["data-dir"])]),
];

try {
  if (flags.smoke) {
    run("/usr/bin/swift", ["run", ...swiftFlags(), "OCBridgePanel", "--node", process.execPath, "--cli", cliEntry, ...runtimeFlags, "--smoke"]);
  } else {
    const bundle = join(panelBuildRoot, flags.standalone ? appName : "OCBridgePanel.app");
    rmSync(bundle, { recursive: true, force: true });
    buildPanelBundle(bundle, flags.standalone === true);
    if (flags["build-only"]) console.log(bundle);
    else run(join(bundle, panelEntry), runtimeFlags);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
