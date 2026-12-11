import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CodebuddyAdapter } from "../../src/backend/codebuddy/adapter.ts";
import { codebuddyControlledPatchEnabled, configTemplate, validateConfigObject } from "../../src/contracts/config.ts";
import { PATCH_BEGIN, PATCH_END, PATCH_MARKER_CLOSE, PATCH_MARKER_OPEN } from "../../src/contracts/patch.ts";

const worker = fileURLToPath(new URL("../../src/backend/codebuddy/worker-main.ts", import.meta.url));
const proposal = [PATCH_MARKER_OPEN, PATCH_BEGIN, "*** Update File: sentinel.txt", "+after", PATCH_END, PATCH_MARKER_CLOSE].join("\n");

test("CodeBuddy controlled patch SDK requires a protected operator configuration", () => {
  const config = configTemplate();
  const codebuddy = {
    adapter: "codebuddy-sdk", enabled: true, pinnedVersion: "2.190.0", executable: "/tmp/codebuddy",
    controlledPatchSdkFile: "/tmp/agent-sdk/lib/index.js",
    auth: { mode: "cli-login" }, approvals: { mode: "operator" },
    models: { default: "deepseek-v4.1-flash", allowed: ["deepseek-v4.1-flash"] },
  };
  const configured = { ...config, defaultBackend: "codebuddy", backends: { codebuddy }, workspaces: [] };
  assert.equal(validateConfigObject(configured).ok, false);
  assert.equal(validateConfigObject({ ...configured, isolation: { mode: "auto" } }).ok, true);
  assert.throws(() => new CodebuddyAdapter({
    executable: process.execPath, stateRoot: "/tmp/state", workspaceRoot: "/tmp/work",
    serverEpoch: 1, controlledPatch: true,
  }), { code: "PROFILE_NOT_ALLOWED" });
});

test("CodeBuddy patch opt-in is independent of SDK path and survives management updates", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cb-patch-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "config.json");
  const data = join(dir, "data");
  const bin = fileURLToPath(new URL("../../bin/ocbridge.mjs", import.meta.url));
  const call = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
  const init = call("config", "init", "--out", config, "--backend", "codebuddy", "--executable", process.execPath,
    "--model", "fixture-model", "--auth", "cli-login", "--controlled-patch", "true");
  assert.equal(init.status, 0, init.stderr + init.stdout);
  const raw = JSON.parse(readFileSync(config, "utf8"));
  const entry = raw.backends.codebuddy;
  assert.equal(entry.controlledPatch, true);
  assert.equal(entry.sdkFile, undefined);
  assert.equal(entry.controlledPatchSdkFile, undefined);
  assert.equal(raw.isolation.mode, "auto");
  assert.equal(entry.approvals.mode, "operator");
  assert.equal(validateConfigObject({ ...raw, isolation: { mode: "off" } }).ok, false);
  for (const [overrides, expected] of [
    [{ controlledPatch: undefined }, false],
    [{ controlledPatch: undefined, sdkFile: "/tmp/explicit-sdk.mjs" }, false],
    [{ controlledPatch: undefined, controlledPatchSdkFile: "/tmp/legacy-sdk.mjs" }, true],
    [{ controlledPatch: false, controlledPatchSdkFile: "/tmp/legacy-sdk.mjs" }, false],
  ] as const) {
    const result = validateConfigObject({ ...raw, backends: { codebuddy: { ...entry, ...overrides } } });
    assert.ok(result.ok);
    const backend = result.config.backends.codebuddy;
    assert.ok(backend?.adapter === "codebuddy-sdk");
    assert.equal(codebuddyControlledPatchEnabled(backend), expected);
  }
  const configure = (...args: string[]) => call("backends", "configure", "codebuddy", "--config", config, "--data-dir", data, ...args);
  entry.pinnedVersion = "99.0.0-fixture";
  writeFileSync(config, JSON.stringify(raw));
  assert.equal(configure().status, 0);
  assert.equal(JSON.parse(readFileSync(config, "utf8")).backends.codebuddy.controlledPatch, true);
  assert.equal(configure("--controlled-patch", "false").status, 0);
  assert.equal(JSON.parse(readFileSync(config, "utf8")).backends.codebuddy.controlledPatch, false);
});

test("CodeBuddy controlled patch worker refuses unknown tools and returns a proposal without writing", { timeout: 12000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cb-patch-worker-"));
  const work = join(root, "work");
  mkdirSync(work);
  const target = join(work, "sentinel.txt");
  writeFileSync(target, "before\n");
  const sdk = join(root, "sdk.mjs");
  writeFileSync(sdk, `
import assert from "node:assert/strict";
export function query({ options }) {
  assert.deepEqual(options.tools, ["Read"]);
  assert.deepEqual(options.plugins, []);
  assert.equal(options.permissionMode, "default");
  assert.equal(options.strictMcpConfig, true);
  return {
    async connect() {},
    async interrupt() {},
    async *[Symbol.asyncIterator]() {
      const before = options.hooks.PreToolUse[0].hooks[0];
      const input = { file_path: ${JSON.stringify(target)} };
      for (const name of ["Write", "Bash", "WebFetch", "Unrecognized"]) {
        assert.equal((await before({ tool_name: name, tool_input: input }, name)).hookSpecificOutput.permissionDecision, "deny");
        assert.equal((await options.canUseTool(name, input, { toolUseID: name })).behavior, "deny");
      }
      assert.equal((await before({ tool_name: "Read", tool_input: { file_path: "/tmp/other-file" } }, "other")).hookSpecificOutput.permissionDecision, "deny");
      assert.equal((await before({ tool_name: "Read", tool_input: input }, "read")).hookSpecificOutput.permissionDecision, "ask");
      assert.equal((await options.canUseTool("Read", input, { toolUseID: "read" })).behavior, "deny");
      yield { type: "result", subtype: "success", is_error: false, result: ${JSON.stringify(proposal)} };
    },
  };
}
`);
  const child = spawn(process.execPath, [worker, "--executable", process.execPath,
    "--exe-binding", join(root, "binding"), "--state-dir", join(root, "state"), "--cwd", work,
    "--sdk-module", sdk, "--controlled-patch"], { stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(child, "close");
  const write = (frame: object): void => { child.stdin.write(JSON.stringify(frame) + "\n"); };
  const requested: string[] = [];
  let outcome = false;
  try {
    const reader = createInterface({ input: child.stdout });
    for await (const line of reader) {
      const report = JSON.parse(line);
      if (report.kind === "ready") write({
        kind: "run", runId: "fixture", prompt: "synthetic patch", model: "deepseek-v4.1-flash",
        deadlineAt: new Date(Date.now() + 8000).toISOString(), attemptId: "fixture", resume: null, sessionId: "fixture",
        policy: { mode: "operator", auditHooks: true, policyVersion: "fixture", disallowedTools: ["Write", "Bash"] },
      });
      if (report.kind === "approval_requested") {
        requested.push(report.toolName);
        write({ kind: "approval_decision", approvalId: report.approvalId, decision: "deny" });
      }
      if (report.kind === "outcome") {
        outcome = report.isError === false && report.resultText === proposal;
        write({ kind: "shutdown" });
        child.stdin.end();
      }
    }
    assert.equal((await closed)[0], 0);
    assert.ok(outcome);
    assert.deepEqual(requested, ["Read"]);
    assert.equal(readFileSync(target, "utf8"), "before\n");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
});
