import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [appPath, mode = "delayed", appearance] = process.argv.slice(2);
if (!appPath || !["delayed", "baseline", "real", "versions", "baseline-versions"].includes(mode) ||
    (appearance !== undefined && appearance !== "light")) {
  console.error("用法 node panel/UITests/run.mjs <App 路径> [delayed|baseline|real|versions|baseline-versions] [light]");
  process.exit(2);
}
const root = mkdtempSync("/private/tmp/zcode-native-panel.");
const source = dirname(fileURLToPath(import.meta.url));
const app = join(root, "Daily.app");
const data = join(root, mode === "real" ? "real-run" : "test-data");
const usesRealVersions = mode === "versions" || mode === "baseline-versions";
const config = join(root, "fixture.json");
const node = process.execPath;
const action = (command, args, options = {}) => execFileSync(command, args, { stdio: "inherit", ...options });

console.log(`测试结果目录 ${root}`);
for (const file of ["PanelCheck.xcodeproj", "PanelCheckUITests.swift", "fixture.mjs", "real-cli.mjs"]) {
  cpSync(join(source, file), join(root, file), { recursive: true });
}
action("/usr/bin/ditto", [realpathSync(appPath), app]);
const plist = join(app, "Contents", "Info.plist");
action("/usr/bin/plutil", ["-replace", "CFBundleIdentifier", "-string", `org.opencodebridge.panel.smoke.${root.split(".").at(-1)}`, plist]);
if (appearance === "light") {
  action("/usr/bin/plutil", ["-replace", "NSRequiresAquaSystemAppearance", "-bool", "YES", plist]);
}
action("/usr/bin/codesign", ["--force", "--sign", "-", app]);
mkdirSync(data);
mkdirSync(join(root, "error-data"));
writeFileSync(join(root, "error-data", "fail-status"), "");
mkdirSync(join(root, "initial-error-data"));
writeFileSync(join(root, "initial-error-data", "fail-initial-status"), "");
const opencode = usesRealVersions ? realpathSync(process.env.PANEL_TEST_OPENCODE ?? "/opt/homebrew/bin/opencode") : null;
const codebuddy = usesRealVersions ? realpathSync(process.env.PANEL_TEST_CODEBUDDY ?? join(dirname(node), "codebuddy")) : null;
const badVersion = join(root, "bad-version");
const failedProbeConfig = join(root, "failed-probe.json");
const failedProbeData = join(root, "failed-probe-data");
const executable = join(root, "test-backend");
writeFileSync(executable, "#!/bin/sh\nprintf '%s\\n' 'CodeBuddy Code 2.173.0'\n", { mode: 0o700 });
const settings = {
  schemaVersion: 3, mode: "personal", defaultBackend: "codebuddy",
  backends: {
    codebuddy: {
      adapter: "codebuddy-sdk", enabled: true, executable: codebuddy ?? executable, pinnedVersion: "2.173.0",
      auth: { mode: "cli-login" },
      models: { default: "fixture-model", allowed: ["fixture-model"] },
    },
    ...(usesRealVersions ? { opencode: {
      adapter: "opencode-http", enabled: true, executable: opencode, pinnedVersion: "2.4.3",
      modelProfiles: { default: { providerID: "fixture", modelID: "offline" } },
    } } : {}),
  },
  workspaces: [], limits: { activeRuns: 1 }, transport: { stdio: true, http: { enabled: false, bind: "127.0.0.1" } },
};
writeFileSync(config, JSON.stringify(settings), { mode: 0o600 });
if (usesRealVersions) {
  mkdirSync(failedProbeData);
  writeFileSync(badVersion, "#!/bin/sh\nprintf '%s\\n' 'version unavailable'\n", { mode: 0o700 });
  const brokenSettings = structuredClone(settings);
  brokenSettings.backends.opencode.executable = badVersion;
  writeFileSync(failedProbeConfig, JSON.stringify(brokenSettings), { mode: 0o600 });
}
const cli = usesRealVersions ? null : join(root, mode === "real" ? "real-cli.mjs" : "fixture.mjs");
writeFileSync(join(root, "test-target.json"), JSON.stringify({
  app, node, cli, config, data, failedProbeConfig, failedProbeData,
  openCodeVersion: process.env.PANEL_TEST_OPENCODE_VERSION ?? "2.4.6",
  codeBuddyVersion: process.env.PANEL_TEST_CODEBUDDY_VERSION ?? "2.190.0",
}));

const cases = {
  "baseline": ["testNavigationWhileStarting"],
  "delayed": ["testNavigationWhileStarting", "testRefreshErrorKeepsPages", "testInitialStatusErrorKeepsPages"],
  "real": ["testRealServiceWindow"],
  "versions": ["testRealVersions"],
  "baseline-versions": ["testBaselineVersions"],
}[mode];
try {
  action("/usr/bin/xcodebuild", [
    "test", "-quiet", "-project", join(root, "PanelCheck.xcodeproj"), "-scheme", "PanelCheckUITests",
    "-derivedDataPath", join(root, "build"), "-resultBundlePath", join(root, "panel.xcresult"),
    "-destination", "platform=macOS", "-parallel-testing-enabled", "NO",
    ...cases.map(name => `-only-testing:PanelCheckUITests/PanelCheckUITests/${name}`),
  ]);
} catch (error) {
  process.exitCode = error.status ?? 1;
} finally {
  if (mode === "real") {
    const stopped = spawnSync(node, [join(app, "Contents/Resources/runtime/bin/ocbridge.mjs"), "stop", "--data-dir", data, "--json"],
                              { stdio: "inherit" });
    if (stopped.status !== 0) process.exitCode ||= 1;
  }
}
