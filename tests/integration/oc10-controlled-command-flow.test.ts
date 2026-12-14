import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import { groupHasMembers, readProcessTable } from "../../src/core/proc.ts";
import { detectSeatbelt } from "../../src/core/seatbelt.ts";
import { cleanupHarness, startDaemon, type DaemonHarness } from "../helpers/oc04-harness.ts";

const availability = detectSeatbelt();
const isolated = { skip: availability.available ? false : `Seatbelt unavailable: ${availability.reason}` };

interface OperationView {
  readonly operationId: string;
  readonly runId: string;
  readonly workspaceId: string;
  readonly payloadHash: string;
  readonly revision: number;
  readonly contentText: string;
  readonly state: string;
  readonly kind: string;
  readonly resultText: string | null;
  readonly decisionSource: string | null;
  readonly approvalRuleId?: string;
}

const example = [
  "import test from 'node:test'", "import assert from 'node:assert/strict'", "import {writeFileSync} from 'node:fs'",
  "test('registered fixture', () => { assert.equal(2 + 3, 5); writeFileSync('built.txt', 'ok\\n') })",
].join("\n");

const longCommandArgs = [
  "-e",
  "require('node:fs').writeFileSync(require('node:path').join(process.env.TMPDIR, 'started.txt'), process.cwd()); " +
    "setInterval(() => {}, 500)",
];

async function configured(
  t: TestContext, options: { args?: string[]; long?: boolean; crashAfterCommandExit?: boolean; exitCode?: number } = {},
): Promise<DaemonHarness> {
  const args = options.args ?? (options.long
    ? longCommandArgs
    : options.exitCode !== undefined
      ? ["-e", `require('node:fs').appendFileSync('built.txt', 'once\\n'); process.exit(${options.exitCode})`]
      : ["--test", "--test-isolation=none", "smoke.test.mjs"]);
  const harness = await startDaemon({
    scenario: "oc10-command-happy", isolationMode: "auto",
    workspaceFiles: { "smoke.test.mjs": example },
    commandPreview: [{ id: "smoke", executable: process.execPath, args, timeoutMs: 12_000 }],
    crashAfterCommandExit: options.crashAfterCommandExit === true,
  });
  t.after(async () => { try { await harness.shutdown(); } finally { cleanupHarness(harness); } });
  return harness;
}

async function request(harness: DaemonHarness): Promise<{ runId: string; proposals: readonly OperationView[] }> {
  const started = await harness.client<{ runId: string; state: string }>("run.start", {
    clientRequestId: "oc10-command-fixture", workspaceSlug: "main", prompt: "提议运行已登记的检查", waitMs: 12_000,
  });
  assert.equal(started.state, "completed");
  await harness.waitFor("模型释放执行槽", async () => (await harness.status())["activeRunId"] === null ? true : null);
  const listed = await harness.operator<{ operations: OperationView[] }>("operation.list", { runId: started.runId });
  return { runId: started.runId, proposals: listed.operations };
}

function approve(harness: DaemonHarness, proposed: OperationView, apply = false) {
  return harness.operator<{ operation: OperationView; applied: OperationView | null }>("operation.approve", {
    operationId: proposed.operationId, payloadHash: proposed.payloadHash, expectedRevision: proposed.revision, apply,
  }, 20_000);
}

async function commandResults(harness: DaemonHarness, runId: string): Promise<string[]> {
  const { artifacts } = await harness.client<{ artifacts: ReadonlyArray<{ label: string; artifactId: string }> }>("run.result", { runId });
  return artifacts.filter(({ label }) => label === "command-result").map(({ artifactId }) => artifactId);
}

async function assertCommandReceipt(harness: DaemonHarness, runId: string, operationId: string, marker: string): Promise<string> {
  const artifacts = await commandResults(harness, runId);
  assert.equal(artifacts.length, 1);
  const artifactId = artifacts[0]!;
  const { page } = await harness.client<{ page: { text: string } }>("artifact.read", { artifactId });
  const lines = page.text.split("\n");
  assert.equal(lines[0], operationId);
  assert.equal(lines[1], "exit:exit=0:signal=none");
  assert.equal(lines[2], "outputTruncated=false");
  assert.equal(lines[4], "stdout");
  const stderr = lines.lastIndexOf("stderr");
  assert.ok(stderr > 5);
  assert.deepEqual(lines.slice(5, stderr).filter((line) => line.includes(marker))
    .map((line) => line.replace(/^# /, "")), [marker]);
  return artifactId;
}

function assertWorkspaceFiles(root: string, expected: Record<string, string>): void {
  assert.deepEqual(readdirSync(root).sort(), Object.keys(expected).sort());
  for (const [name, content] of Object.entries(expected)) {
    assert.equal(readFileSync(join(root, name), "utf8"), content);
  }
}

async function commandStartSignal(harness: DaemonHarness, proposal: OperationView): Promise<{ path: string; cwd: string }> {
  const { operation } = await harness.operator<{ operation: OperationView }>("operation.get", { operationId: proposal.operationId });
  assert.equal(operation.operationId, proposal.operationId);
  assert.equal(operation.runId, proposal.runId);
  const plan = JSON.parse(operation.contentText) as { cwd: string; env: { TMPDIR: string } };
  assert.equal(plan.env.TMPDIR, join(realpathSync.native(harness.dataRoot), "commands", proposal.runId, "tmp"));
  return { path: join(plan.env.TMPDIR, "started.txt"), cwd: plan.cwd };
}

function needsWorkspaceReconciliation(error: unknown): boolean {
  assert.ok(error instanceof ZBridgeError);
  assert.equal(error.code, "PROFILE_NOT_ALLOWED");
  assert.equal(error.details?.["reason"], "workspace_write_reconciliation_required");
  return true;
}

function dispatchCount(harness: DaemonHarness, runId: string): number {
  const db = new DatabaseSync(join(harness.dataRoot, "data", "opencode-bridge.sqlite"), { readOnly: true });
  try {
    return Number(db.prepare("SELECT COUNT(*) AS n FROM dispatch_intents WHERE run_id = ?").get(runId)?.["n"]);
  } finally { db.close(); }
}

test("未登记命令时，模型的命令块不会成为待批操作", async (t) => {
  const harness = await startDaemon({ scenario: "oc10-command-happy" });
  t.after(async () => { try { await harness.shutdown(); } finally { cleanupHarness(harness); } });
  assert.deepEqual((await request(harness)).proposals, []);
});

test("登记给 CodeBuddy 的命令无法由 OpenCode 创建提议", isolated, async (t) => {
  const harness = await startDaemon({
    scenario: "oc10-command-happy", isolationMode: "auto",
    sdkBackends: { codebuddy: { executable: "/usr/bin/true", model: "fake-cb",
      fakeModule: fileURLToPath(new URL("../fixtures/codebuddy-fake-sdk.mjs", import.meta.url)) } },
    commandPreview: [{ id: "smoke", backend: "codebuddy", executable: "/usr/bin/true", args: [], timeoutMs: 1_000 }],
  });
  t.after(async () => { try { await harness.shutdown(); } finally { cleanupHarness(harness); } });
  assert.deepEqual((await request(harness)).proposals, []);
});

test("CodeBuddy 只自动应用本轮明确选择的操作，模型说明中的补丁或命令不可自行触发", isolated, async (t) => {
  const harness = await startDaemon({
    scenario: "text-happy", isolationMode: "auto", defaultBackend: "codebuddy",
    sdkBackends: { codebuddy: { executable: "/usr/bin/true", model: "fake-cb",
      fakeModule: fileURLToPath(new URL("../fixtures/codebuddy-fake-sdk.mjs", import.meta.url)) } },
    commandPreview: [{ id: "smoke", backend: "codebuddy", executable: process.execPath, timeoutMs: 5_000,
      args: ["-e", "require('node:fs').appendFileSync('command.txt', 'ran\\n')"] }],
    codebuddyAutoApproval: { paths: ["seed.txt"], commandIds: ["smoke"] },
  });
  t.after(async () => { try { await harness.shutdown(); } finally { cleanupHarness(harness); } });
  const copy = join(harness.paths.workspacesDir, "main-g1");
  const seed = join(copy, "seed.txt");
  const marker = join(copy, "command.txt");
  const start = async (clientRequestId: string, fields: Record<string, unknown> = {}) => {
    const run = await harness.client<{ runId: string; state: string }>("run.start", {
      workspaceSlug: "main", prompt: "SCENARIO:oc10-auto-operation-examples", clientRequestId, waitMs: 10_000, ...fields,
    });
    assert.equal(run.state, "completed");
    await harness.waitFor("任务释放执行槽", async () => (await harness.status())["activeRunId"] === null ? true : null);
    const { operations } = await harness.operator<{ operations: OperationView[] }>("operation.list", { runId: run.runId });
    return Object.fromEntries(operations.map(({ kind, state, decisionSource }) => [kind, [state, decisionSource]]));
  };

  assert.deepEqual(await start("oc10-examples-only"), { patch_apply: ["proposed", null], shell_exec: ["proposed", null] });
  assert.equal(readFileSync(seed, "utf8"), "seed\n");
  assert.equal(existsSync(marker), false);

  assert.deepEqual(await start("oc10-selected-command", { automaticOperations: { commandId: "smoke" } }), {
    patch_apply: ["proposed", null], shell_exec: ["applied", "static_preauthorization"],
  });
  assert.equal(readFileSync(seed, "utf8"), "seed\n");
  assert.equal(readFileSync(marker, "utf8"), "ran\n");
  assert.equal(existsSync(join(harness.workspaceDir, "command.txt")), false);
});

test("登记命令由 operator 核对完整参数后单次执行，记录真实退出与工件", isolated, async (t) => {
  const harness = await configured(t);
  const { runId, proposals } = await request(harness);
  assert.equal(proposals.length, 1);
  const [proposal] = proposals;
  assert.ok(proposal);
  assert.equal(proposal.kind, "shell_exec");
  const { operation } = await harness.operator<{ operation: OperationView }>("operation.get", { operationId: proposal.operationId });
  const plan = JSON.parse(operation.contentText);
  assert.deepEqual(plan.args, ["--test", "--test-isolation=none", "smoke.test.mjs"]);
  assert.equal(plan.id, "smoke");
  assert.equal(plan.timeoutMs, 12_000);
  assert.match(plan.cwd, /workspaces\/main-g1$/);
  assert.deepEqual(Object.keys(plan.env), ["HOME", "LC_ALL", "PATH", "TMPDIR"]);
  const target = join(plan.cwd, "built.txt");
  assert.equal(existsSync(target), false);
  await assert.rejects(harness.client("operation.apply", { operationId: proposal.operationId }), { code: "UNAUTHORIZED" });
  await assert.rejects(harness.operator("operation.apply", { operationId: proposal.operationId }), { code: "REVISION_CONFLICT" });
  assert.equal(existsSync(target), false);
  const { applied } = await approve(harness, proposal, true);
  assert.equal(applied?.state, "applied");
  assert.equal(applied?.resultText, "exit:exit=0:signal=none");
  assert.equal(readFileSync(target, "utf8"), "ok\n");
  assert.equal(existsSync(join(harness.paths.daemonDir, `${proposal.operationId}.sb.exit`)), false);
  assert.equal(existsSync(join(harness.workspaceDir, "built.txt")), false);
  await assert.rejects(harness.operator("operation.apply", { operationId: proposal.operationId }), { code: "REVISION_CONFLICT" });
  const result = await harness.client<{ artifacts: ReadonlyArray<{ label: string; artifactId: string }> }>("run.result", { runId });
  const artifact = result.artifacts.find(({ label }) => label === "command-result");
  assert.ok(artifact);
  const read = await harness.client<{ page: { text: string } }>("artifact.read", { artifactId: artifact.artifactId });
  assert.match(read.page.text, /registered fixture/);
});

test("始终允许绑定登记命令的完整定义，重启后按本轮选择使用，改参和撤销都恢复待批", isolated, async (t) => {
  const marker = "oc10-registered-command-ran";
  const harness = await configured(t, { args: ["-e", "console.log(" + JSON.stringify(marker) + ")"] });
  const { workspaces } = await harness.operator<{ workspaces: { name: string; workspaceId: string }[] }>("workspace.list");
  const workspaceId = workspaces.find(({ name }) => name === "main")?.workspaceId;
  assert.ok(workspaceId);
  const { runId: initialRunId, proposals: [first] } = await request(harness);
  assert.ok(first);
  assert.deepEqual(await commandResults(harness, initialRunId), []);
  await assert.rejects(harness.client("approval.rules.list"), { code: "UNAUTHORIZED" });
  await assert.rejects(harness.operator("operation.approve", {
    operationId: first.operationId, payloadHash: first.payloadHash, expectedRevision: first.revision + 1, remember: true,
  }), { code: "REVISION_CONFLICT" });
  const list = () => harness.operator<{ commandRules: { ruleId: string; commandId: string }[] }>("approval.rules.list", { workspaceId });
  assert.deepEqual((await list()).commandRules, []);
  assert.deepEqual(await commandResults(harness, initialRunId), []);
  const { applied } = await harness.operator<{ applied: OperationView }>("operation.approve", {
    operationId: first.operationId, payloadHash: first.payloadHash, expectedRevision: first.revision, remember: true, apply: true,
  });
  assert.equal(applied.state, "applied");
  assert.equal(applied.operationId, first.operationId);
  const { commandRules } = await list();
  assert.equal(commandRules.length, 1);
  const rule = commandRules[0]!;
  assert.equal(rule.commandId, "smoke");
  const initialReceipt = await assertCommandReceipt(harness, initialRunId, first.operationId, marker);
  await assert.rejects(harness.operator("operation.apply", { operationId: first.operationId }), { code: "REVISION_CONFLICT" });
  assert.deepEqual(await commandResults(harness, initialRunId), [initialReceipt]);

  let sessionId: string | undefined;
  const start = async (tag: string, selected = true) => {
    const { runId, state } = await harness.client<{ runId: string; state: string }>("run.start", {
      workspaceSlug: "main", prompt: "提议执行已登记的检查", clientRequestId: tag, waitMs: 10_000,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(selected ? { automaticOperations: { commandId: "smoke" } } : {}),
    });
    assert.equal(state, "completed");
    sessionId = (await harness.client<{ sessionId: string }>("run.get", { runId })).sessionId;
    await harness.waitFor("模型和命令执行结束", async () => (await harness.status())["activeRunId"] === null ? true : null);
    const { operations: [operation] } = await harness.operator<{ operations: OperationView[] }>("operation.list", { runId });
    assert.ok(operation);
    return { runId, operation };
  };
  await harness.shutdown();
  await harness.respawn();
  const unselected = await start("rule-unselected", false);
  assert.equal(unselected.operation.state, "proposed");
  assert.deepEqual(await commandResults(harness, unselected.runId), []);
  const automatic = await start("rule-selected");
  assert.equal(automatic.operation.state, "applied");
  assert.equal(automatic.operation.approvalRuleId, rule.ruleId);
  assert.notEqual(automatic.operation.operationId, first.operationId);
  const automaticReceipt = await assertCommandReceipt(harness, automatic.runId, automatic.operation.operationId, marker);
  assert.notEqual(automaticReceipt, initialReceipt);

  await harness.shutdown();
  const originalConfig = readFileSync(harness.configPath, "utf8");
  const config = JSON.parse(originalConfig);
  config.workspaces[0].commandPreview[0].timeoutMs -= 1;
  writeFileSync(harness.configPath, JSON.stringify(config));
  await harness.respawn();
  sessionId = undefined;
  const changed = await start("rule-changed");
  assert.equal(changed.operation.state, "proposed");
  assert.deepEqual(await commandResults(harness, changed.runId), []);

  await harness.shutdown();
  writeFileSync(harness.configPath, originalConfig);
  await harness.respawn();
  sessionId = undefined;
  await harness.operator("approval.rule.remove", { ruleId: rule.ruleId });
  assert.deepEqual((await list()).commandRules, []);
  const revoked = await start("rule-revoked");
  assert.equal(revoked.operation.state, "proposed");
  assert.deepEqual(await commandResults(harness, revoked.runId), []);
  assert.deepEqual(await commandResults(harness, initialRunId), [initialReceipt]);
  assert.deepEqual(await commandResults(harness, automatic.runId), [automaticReceipt]);
  for (const root of [harness.workspaceDir, join(harness.paths.workspacesDir, "main-g1")]) {
    assertWorkspaceFiles(root, { "smoke.test.mjs": example });
  }
});

for (const backend of ["opencode", "codebuddy"] as const) {
  test(`${backend} 按本轮临时参数跑测试，无须预登记参数，改动参数不自动执行`, isolated, async (t) => {
    const harness = await startDaemon({
      scenario: backend === "opencode" ? "temporary-command" : "text-happy", isolationMode: "auto", defaultBackend: backend,
      workspaceFiles: { "smoke.test.mjs": example },
      ...(backend === "codebuddy" ? { sdkBackends: { codebuddy: { executable: "/usr/bin/true", model: "fake-cb",
        fakeModule: fileURLToPath(new URL("../fixtures/codebuddy-fake-sdk.mjs", import.meta.url)) } } } : {}),
      [`${backend}CommandTools`]: [{ id: "node", executable: process.execPath }],
    });
    t.after(async () => { try { await harness.shutdown(); } finally { cleanupHarness(harness); } });
    const args = ["--test", "--test-isolation=none", "smoke.test.mjs"];
    const target = join(harness.paths.workspacesDir, "main-g1", "built.txt");
    let sessionId: string | undefined;

    const run = async (clientRequestId: string, parameters?: string[]) => {
      const input = {
        workspaceSlug: "main", prompt: "SCENARIO:oc11-temporary-command", clientRequestId, waitMs: 10_000,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(parameters === undefined ? {} : { automaticOperations: { temporaryCommand: { tool: "node", parameters, timeoutMs: 5_000 } } }),
      };
      const started = await harness.client<{ runId: string; state: string }>("run.start", input);
      assert.equal(started.state, "completed");
      const waited = await harness.client<{ waitTimedOut: boolean }>("run.wait", { runs: [{ runId: started.runId }], returnWhen: "all_terminal", timeoutMs: 10_000 });
      assert.equal(waited.waitTimedOut, false);
      if (backend === "opencode" && sessionId === undefined) {
        sessionId = (await harness.client<{ sessionId: string }>("run.get", { runId: started.runId })).sessionId;
        assert.ok(sessionId);
      }
      const { operations } = await harness.operator<{ operations: OperationView[] }>("operation.list", { runId: started.runId });
      assert.equal(operations.length, 1);
      return { runId: started.runId, operation: operations[0]!, input };
    };
    const proposed = await run("oc11-temporary-proposed");
    assert.equal(proposed.operation.state, "proposed");
    assert.equal(existsSync(target), false);
    const mismatch = await run("oc11-temporary-mismatch", ["--version"]);
    assert.equal(mismatch.operation.state, "denied");
    assert.equal(existsSync(target), false);
    const applied = await run("oc11-temporary-applied", args);
    assert.equal(applied.operation.state, "applied");
    assert.equal(applied.operation.decisionSource, "static_preauthorization");
    assert.equal(readFileSync(target, "utf8"), "ok\n");
    const result = await harness.client<{ artifacts: { label: string; artifactId: string }[] }>("run.result", { runId: applied.runId });
    assert.ok(result.artifacts.some(({ label }) => label === "command-result"));
    assert.equal(existsSync(join(harness.workspaceDir, "built.txt")), false);
    assert.equal((await harness.client<{ runId: string }>("run.start", applied.input)).runId, applied.runId);
  });
}

test("Qoder review 按本轮选择执行已登记命令与精确临时命令", isolated, async (t) => {
  const parameters = ["--test", "--test-isolation=none", "smoke.test.mjs"];
  const temporaryCommand = { tool: "node", parameters, timeoutMs: 5_000 };
  const exactMarker = "oc10-qoder-exact-ran";
  const registeredMarker = "oc10-qoder-registered-ran";
  const fixture = (marker: string) => [
    "import test from 'node:test'", "import assert from 'node:assert/strict'",
    "test('Qoder command fixture', () => { assert.equal(2 + 3, 5); console.log(" + JSON.stringify(marker) + ") })",
  ].join("\n");
  const workspaceFiles = { "smoke.test.mjs": fixture(exactMarker), "registered.test.mjs": fixture(registeredMarker) };
  const harness = await startDaemon({
    scenario: "text-happy", isolationMode: "auto", defaultBackend: "qoder",
    sdkBackends: { qoder: {
      executable: fileURLToPath(new URL("../fixtures/oc09-fake-qoder-cli.mjs", import.meta.url)),
      fakeModule: fileURLToPath(new URL("../fixtures/qoder-fake-sdk.mjs", import.meta.url)),
      model: "fake-qoder", cliLogin: true, approvalMode: "platform_auto",
    } },
    workspaceFiles,
    qoderCommandTools: [{ id: "node", executable: process.execPath }],
    qoderAutoApproval: { commandIds: ["smoke", "alternate"] },
    commandPreview: [
      { id: "smoke", backend: "qoder", executable: process.execPath, timeoutMs: 5_000,
        args: ["--test", "--test-isolation=none", "registered.test.mjs"] },
      { id: "alternate", backend: "qoder", executable: process.execPath, timeoutMs: 5_000, args: ["--version"] },
    ],
  });
  t.after(async () => { try { await harness.shutdown(); } finally { cleanupHarness(harness); } });
  const copy = join(harness.paths.workspacesDir, "main-g1");
  const { workspaces } = await harness.client<{ workspaces: { name: string; qoderCommandTools?: string[] }[] }>("workspace.list");
  assert.deepEqual(workspaces.find(({ name }) => name === "main")?.qoderCommandTools, ["node"]);
  const input = { workspaceSlug: "main", profile: "review", prompt: "SCENARIO:policy-auto SCENARIO:qoder-temporary-command", waitMs: 10_000 };
  await assert.rejects(harness.client("run.start", {
    ...input, clientRequestId: "qoder-disallow-patch", automaticOperations: { patch: true },
  }), { code: "PROFILE_NOT_ALLOWED" });
  await assert.rejects(harness.client("run.start", {
    ...input, clientRequestId: "qoder-unregistered-tool", automaticOperations: { temporaryCommand: { ...temporaryCommand, tool: "other" } },
  }), { code: "INVALID_ARGUMENT" });

  const run = async (clientRequestId: string, fields: Record<string, unknown> = {}) => {
    const started = await harness.client<{ runId: string; state: string }>("run.start", { ...input, clientRequestId, ...fields });
    assert.equal(started.state, "completed");
    const waited = await harness.client<{ waitTimedOut: boolean }>("run.wait", {
      runs: [{ runId: started.runId }], returnWhen: "all_terminal", timeoutMs: 10_000,
    });
    assert.equal(waited.waitTimedOut, false);
    const { operations } = await harness.operator<{ operations: OperationView[] }>("operation.list", { runId: started.runId });
    assert.equal(operations.length, 1);
    return { runId: started.runId, operation: operations[0]! };
  };

  const unselected = await run("qoder-no-selection");
  assert.equal(unselected.operation.state, "proposed");
  assert.deepEqual(await commandResults(harness, unselected.runId), []);
  const wrongArguments = await run("qoder-wrong-arguments", {
    automaticOperations: { temporaryCommand: { ...temporaryCommand, parameters: ["--version"] } },
  });
  assert.equal(wrongArguments.operation.state, "denied");
  assert.deepEqual(await commandResults(harness, wrongArguments.runId), []);
  const registered = { prompt: "SCENARIO:qoder-registered-command" };
  const wrongCommand = await run("qoder-wrong-command", { ...registered, automaticOperations: { commandId: "alternate" } });
  assert.equal(wrongCommand.operation.state, "denied");
  assert.deepEqual(await commandResults(harness, wrongCommand.runId), []);
  assertWorkspaceFiles(copy, workspaceFiles);

  const exact = { automaticOperations: { temporaryCommand } };
  const applied = await run("qoder-exact-command", exact);
  assert.equal(applied.operation.state, "applied");
  assert.equal(applied.operation.decisionSource, "static_preauthorization");
  assert.equal(applied.operation.resultText, "exit:exit=0:signal=none");
  const exactReceipt = await assertCommandReceipt(harness, applied.runId, applied.operation.operationId, exactMarker);
  assert.deepEqual(await run("qoder-exact-command", exact), applied);
  assert.deepEqual(await commandResults(harness, applied.runId), [exactReceipt]);
  await assert.rejects(harness.client("run.start", {
    ...input, clientRequestId: "qoder-exact-command", automaticOperations: { commandId: "smoke" },
  }), { code: "IDEMPOTENCY_CONFLICT" });
  const fixed = await run("qoder-exact-id", { ...registered, automaticOperations: { commandId: "smoke" } });
  assert.equal(fixed.operation.state, "applied");
  assert.equal(fixed.operation.decisionSource, "static_preauthorization");
  assert.notEqual(fixed.operation.operationId, applied.operation.operationId);
  const registeredReceipt = await assertCommandReceipt(harness, fixed.runId, fixed.operation.operationId, registeredMarker);
  assert.notEqual(registeredReceipt, exactReceipt);
  assert.deepEqual(await commandResults(harness, applied.runId), [exactReceipt]);
  assertWorkspaceFiles(harness.workspaceDir, workspaceFiles);
  assertWorkspaceFiles(copy, workspaceFiles);
  assert.deepEqual((await harness.operator<{ approvals: unknown[] }>("approval.list", {})).approvals, []);
});

test("两个副本的受控命令并行，取消按 operationId 作用于各自进程", isolated, async (t) => {
  const command = {
    id: "smoke", executable: process.execPath,
    args: longCommandArgs, timeoutMs: 20_000,
  };
  const harness = await startDaemon({
    scenario: "oc10-command-happy", isolationMode: "auto", activeRuns: 2,
    commandPreview: [command], altCommandPreview: [command],
    sdkBackends: { codebuddy: { executable: "/usr/bin/true", model: "fake-cb",
      fakeModule: fileURLToPath(new URL("../fixtures/codebuddy-fake-sdk.mjs", import.meta.url)) } },
  });
  t.after(async () => { try { await harness.shutdown(); } finally { cleanupHarness(harness); } });
  const proposal = async (workspaceSlug: string): Promise<OperationView> => {
    const started = await harness.client<{ state: string; runId: string }>("run.start", {
      clientRequestId: `parallel-command-${workspaceSlug}`, workspaceSlug, prompt: "提议登记的检查", waitMs: 12_000,
    });
    assert.equal(started.state, "completed");
    const { operations } = await harness.operator<{ operations: OperationView[] }>("operation.list", { runId: started.runId });
    assert.equal(operations.length, 1);
    assert.equal(operations[0]?.kind, "shell_exec");
    return operations[0]!;
  };
  const proposals = await Promise.all([proposal("main"), proposal("alt")]);
  await harness.waitFor("两个已完成模型任务均释放执行槽", async () =>
    ((await harness.status())["activeRunIds"] as string[]).length === 0 ? true : null);
  const [main, alt] = proposals;
  assert.notEqual(main.operationId, alt.operationId);
  const [mainSignal, altSignal] = await Promise.all([commandStartSignal(harness, main), commandStartSignal(harness, alt)]);
  assert.match(mainSignal.cwd, /\/main-g1$/);
  assert.match(altSignal.cwd, /\/alt-g1$/);
  assert.notEqual(mainSignal.path, altSignal.path);
  assert.equal(existsSync(mainSignal.path), false);
  assert.equal(existsSync(altSignal.path), false);
  const completion = Promise.allSettled(proposals.map((entry) => approve(harness, entry, true)));
  const activeIds = async (): Promise<string[]> =>
    (await harness.operator<{ activeCommandOperationIds: string[] }>("management.status")).activeCommandOperationIds;
  const cancel = (entry: OperationView) => harness.operator<{ operation: OperationView }>("operation.cancel", {
    operationId: entry.operationId,
  });
  try {
    const both = await harness.waitFor("两个隔离命令均已运行", async () => {
      const ids = await activeIds();
      const started = [mainSignal, altSignal].every(({ path, cwd }) =>
        existsSync(path) && readFileSync(path, "utf8") === cwd);
      return ids.length === 2 && started ? ids : null;
    });
    assert.deepEqual(new Set(both), new Set(proposals.map(({ operationId }) => operationId)));
    const mainCancelled = (await cancel(main)).operation;
    assert.equal(mainCancelled.operationId, main.operationId);
    assert.equal(mainCancelled.state, "failed");
    assert.match(mainCancelled.resultText ?? "", /^cancelled:/);
    assert.deepEqual(await activeIds(), [alt.operationId]);
    assert.equal(existsSync(mainSignal.path), false);
    assert.equal(readFileSync(altSignal.path, "utf8"), altSignal.cwd);
    const altQueued = await harness.client<{ runId: string; queued: boolean }>("run.start", {
      workspaceSlug: "alt", backend: "codebuddy", prompt: "SCENARIO:text", clientRequestId: "parallel-command-held-alt",
    });
    assert.equal(altQueued.queued, true);
    const altState = async () => (await harness.client<{ state: string }>("run.get", { runId: altQueued.runId })).state;
    assert.equal(await altState(), "queued");
    assert.equal(dispatchCount(harness, altQueued.runId), 0);
    const mainNext = await harness.client<{ runId: string; state: string }>("run.start", {
      workspaceSlug: "main", backend: "codebuddy", prompt: "SCENARIO:text",
      clientRequestId: "parallel-command-released-main", waitMs: 8_000,
    });
    assert.equal(mainNext.state, "completed");
    assert.equal(dispatchCount(harness, mainNext.runId), 1);
    assert.deepEqual(await activeIds(), [alt.operationId]);
    assert.equal(await altState(), "queued");
    assert.equal(dispatchCount(harness, altQueued.runId), 0);
    const altCancelled = (await cancel(alt)).operation;
    assert.equal(altCancelled.operationId, alt.operationId);
    assert.equal(altCancelled.state, "failed");
    assert.match(altCancelled.resultText ?? "", /^cancelled:/);
    const waited = await harness.client<{ waitTimedOut: boolean }>("run.wait", {
      runs: [{ runId: altQueued.runId }], returnWhen: "all_terminal", timeoutMs: 8_000,
    });
    assert.equal(waited.waitTimedOut, false);
    assert.equal(await altState(), "completed");
    assert.equal(dispatchCount(harness, altQueued.runId), 1);
    assert.deepEqual(await activeIds(), []);
    assertWorkspaceFiles(mainSignal.cwd, { "seed.txt": "seed\n" });
    assertWorkspaceFiles(altSignal.cwd, { "alt.txt": "alt\n" });
    const outcomes = await completion;
    assert.deepEqual(outcomes.map((outcome) => outcome.status === "fulfilled"
      ? [outcome.value.applied?.operationId, outcome.value.applied?.state] : outcome), [
      [main.operationId, "failed"], [alt.operationId, "failed"],
    ]);
  } finally {
    await Promise.allSettled(proposals.map(cancel));
    await completion;
  }
});

test("运行中命令锁住执行槽，operator 取消后才派发后续任务", isolated, async (t) => {
  const harness = await configured(t, { long: true });
  const { proposals } = await request(harness);
  const [proposal] = proposals;
  assert.ok(proposal);
  const apply = approve(harness, proposal, true);
  void apply.catch(() => undefined);
  const signal = await commandStartSignal(harness, proposal);
  await harness.waitFor("命令开始执行", async () =>
    existsSync(signal.path) && readFileSync(signal.path, "utf8") === signal.cwd ? true : null);
  const busy = await harness.operator<Record<string, unknown>>("management.status");
  assert.equal(busy["activeCommandOperationId"], proposal.operationId);
  const queued = await harness.client<{ queued: boolean; runId: string }>("run.start", {
    workspaceSlug: "alt", prompt: "在后续工作区生成说明", clientRequestId: "oc10-command-queue",
  });
  assert.equal(queued.queued, true);
  const before = await harness.client<{ state: string }>("run.get", { runId: queued.runId });
  assert.equal(before.state, "queued");
  const cancelled = await harness.operator<{ operation: OperationView }>("operation.cancel", { operationId: proposal.operationId });
  assert.match(cancelled.operation.resultText ?? "", /^cancelled:/);
  assert.equal((await apply).applied?.state, "failed");
  await harness.waitFor("后续任务收尾", async () => {
    const state = await harness.client<{ state: string }>("run.get", { runId: queued.runId });
    return state.state === "completed" ? true : null;
  });
});

test("排队期间副本出现未归因改动，取消命令后仍拒绝派发", isolated, async (t) => {
  const harness = await configured(t, { long: true });
  const { runId, proposals: [proposal] } = await request(harness);
  assert.ok(proposal);
  const signal = await commandStartSignal(harness, proposal);
  const apply = approve(harness, proposal, true);
  void apply.catch(() => undefined);
  await harness.waitFor("独立临时目录记录命令已开始", async () =>
    existsSync(signal.path) && readFileSync(signal.path, "utf8") === signal.cwd ? true : null);
  // This fixture exposes a single backend session per worker.
  const { sessionId } = await harness.client<{ sessionId: string }>("run.get", { runId });
  assert.ok(sessionId);
  const start = (clientRequestId: string) => harness.client<{ queued: boolean; runId: string }>("run.start", {
    workspaceSlug: "main", sessionId, clientRequestId, prompt: "检查已登记的合成工作区",
  });
  const queued = await start("queued-before-unattributed-change");
  assert.equal(queued.queued, true);
  assert.equal((await harness.client<{ state: string }>("run.get", { runId: queued.runId })).state, "queued");
  assert.equal(dispatchCount(harness, queued.runId), 0);

  const copy = join(harness.paths.workspacesDir, "main-g1");
  assert.equal(signal.cwd, realpathSync.native(copy));
  const unexpected = "unattributed.txt";
  const content = "测试进程造成的未归因变化\n";
  writeFileSync(join(copy, unexpected), content, { flag: "wx" });
  const { operation } = await harness.operator<{ operation: OperationView }>("operation.cancel", { operationId: proposal.operationId });
  assert.equal(operation.operationId, proposal.operationId);
  assert.equal(operation.state, "failed");
  assert.match(operation.resultText ?? "", /^cancelled:/);
  assert.equal((await apply).applied?.operationId, proposal.operationId);

  const waited = await harness.client<{ waitTimedOut: boolean }>("run.wait", {
    runs: [{ runId: queued.runId }], returnWhen: "all_terminal", timeoutMs: 8_000,
  });
  assert.equal(waited.waitTimedOut, false);
  assert.equal((await harness.client<{ state: string }>("run.get", { runId: queued.runId })).state, "cancelled");
  assert.equal(dispatchCount(harness, queued.runId), 0);
  const db = new DatabaseSync(join(harness.dataRoot, "data", "opencode-bridge.sqlite"), { readOnly: true });
  try {
    const generation = db.prepare("SELECT blocked_reason FROM workspace_write_generations WHERE workspace_id = ? AND generation = 1")
      .get(proposal.workspaceId);
    assert.equal(generation?.["blocked_reason"], "copy_manifest_mismatch");
  } finally { db.close(); }
  await assert.rejects(start("refuse-after-unattributed-change"), needsWorkspaceReconciliation);
  assertWorkspaceFiles(harness.workspaceDir, { "smoke.test.mjs": example });
  assertWorkspaceFiles(copy, { "smoke.test.mjs": example, [unexpected]: content });
});

test("命令运行中 daemon 强退，重启保留 unknown，确认进程退出并拒绝重放", isolated, async (t) => {
  const harness = await configured(t, { long: true });
  const [proposal] = (await request(harness)).proposals;
  assert.ok(proposal);
  const apply = approve(harness, proposal, true).catch((error: unknown) => error);
  const signal = await commandStartSignal(harness, proposal);
  await harness.waitFor("命令开始执行", async () =>
    existsSync(signal.path) && readFileSync(signal.path, "utf8") === signal.cwd ? true : null);
  const db = new DatabaseSync(join(harness.dataRoot, "data", "opencode-bridge.sqlite"), { readOnly: true });
  let pgid: number;
  try {
    const row = db.prepare("SELECT pgid FROM worker_processes WHERE run_dir LIKE '%/commands/%' AND status='active'").get();
    assert.ok(row);
    pgid = Number(row["pgid"]);
  } finally { db.close(); }
  assert.equal(harness.daemon.kill("SIGKILL"), true);
  await harness.waitExit();
  assert.ok(await apply instanceof Error);
  await harness.respawn();
  const recovered = await harness.operator<{ operation: OperationView }>("operation.get", { operationId: proposal.operationId });
  assert.equal(recovered.operation.state, "unknown");
  const table = readProcessTable();
  assert.ok(table.ok);
  assert.equal(groupHasMembers(table.rows, pgid), false);
  await assert.rejects(harness.operator("operation.apply", { operationId: proposal.operationId }), { code: "REVISION_CONFLICT" });
  const verified = await harness.operator<{ operation: OperationView }>("operation.verify", { operationId: proposal.operationId });
  assert.equal(verified.operation.state, "unknown");
  assertWorkspaceFiles(signal.cwd, { "smoke.test.mjs": example });
  const { activeCommandOperationIds } = await harness.operator<{ activeCommandOperationIds: string[] }>("management.status");
  assert.deepEqual(activeCommandOperationIds, []);
  await assert.rejects(harness.client("run.start", {
    workspaceSlug: "main", clientRequestId: "refuse-after-command-disconnect", prompt: "检查当前工作区",
  }), needsWorkspaceReconciliation);
  const alt = await harness.client<{ runId: string; state: string }>("run.start", {
    workspaceSlug: "alt", clientRequestId: "unaffected-after-command-disconnect", prompt: "检查另一合成工作区", waitMs: 8_000,
  });
  assert.equal(alt.state, "completed");
  assert.equal(dispatchCount(harness, alt.runId), 1);
});

for (const exitCode of [0, 7]) {
  test(`命令退出 ${exitCode} 后 daemon 强退，重启凭原退出回执核对结果`, isolated, async (t) => {
    const harness = await configured(t, { crashAfterCommandExit: true, exitCode });
    const { runId, proposals } = await request(harness);
    const [proposal] = proposals;
    assert.ok(proposal);
    const operationId = proposal.operationId;
    const target = join(harness.paths.workspacesDir, "main-g1", "built.txt");
    assert.equal(existsSync(target), false);
    await assert.rejects(approve(harness, proposal, true));
    await harness.waitExit();
    assert.equal(harness.daemon.signalCode, "SIGKILL");
    assert.equal(readFileSync(target, "utf8"), "once\n");
    const receipt = join(harness.paths.daemonDir, `${operationId}.sb.exit`);
    assert.equal(statSync(receipt).mode & 0o777, 0o600);
    const contents = readFileSync(receipt, "utf8");
    assert.equal(JSON.parse(contents).exitCode, exitCode);

    await harness.respawn();
    const recovered = await harness.operator<{ operation: OperationView }>("operation.get", { operationId });
    assert.equal(recovered.operation.state, "unknown");
    await assert.rejects(harness.operator("operation.apply", { operationId }), { code: "REVISION_CONFLICT" });
    if (exitCode === 7) {
      writeFileSync(receipt, JSON.stringify({ ...JSON.parse(contents), binding: "wrong" }));
      const invalid = await harness.operator<{ operation: OperationView }>("operation.verify", { operationId });
      assert.equal(invalid.operation.state, "unknown");
      writeFileSync(receipt, contents);
    }
    const checked = await harness.operator<{ operation: OperationView }>("operation.verify", { operationId });
    assert.equal(checked.operation.state, exitCode === 0 ? "applied" : "failed");
    assert.equal(checked.operation.resultText, `recovered:exit=${exitCode}:signal=none`);
    assert.equal(readFileSync(target, "utf8"), "once\n");
    assert.equal(existsSync(join(harness.workspaceDir, "built.txt")), false);
    assert.equal(existsSync(receipt), false);
    const result = await harness.client<{ artifacts: ReadonlyArray<{ label: string; artifactId: string }> }>("run.result", { runId });
    const artifact = result.artifacts.find((item) => item.label === "command-result");
    assert.ok(artifact);
    const read = await harness.client<{ page: { text: string } }>("artifact.read", { artifactId: artifact.artifactId });
    assert.match(read.page.text, /强退前的输出未保存/);
  });
}
