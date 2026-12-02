import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { groupHasMembers, readProcessTable } from "../../src/core/proc.ts";
import { detectSeatbelt } from "../../src/core/seatbelt.ts";
import { cleanupHarness, startDaemon, type DaemonHarness } from "../helpers/oc04-harness.ts";

const availability = detectSeatbelt();
const isolated = { skip: availability.available ? false : `Seatbelt unavailable: ${availability.reason}` };

interface OperationView {
  readonly operationId: string;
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

async function configured(
  t: TestContext, options: { long?: boolean; crashAfterCommandExit?: boolean; exitCode?: number } = {},
): Promise<DaemonHarness> {
  const args = options.long
    ? ["-e", "require('node:fs').writeFileSync('started.txt', ''); setInterval(() => {}, 500)"]
    : options.exitCode !== undefined
      ? ["-e", `require('node:fs').appendFileSync('built.txt', 'once\\n'); process.exit(${options.exitCode})`]
      : ["--test", "--test-isolation=none", "smoke.test.mjs"];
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
  const harness = await configured(t, { exitCode: 0 });
  const { workspaces } = await harness.operator<{ workspaces: { name: string; workspaceId: string }[] }>("workspace.list");
  const workspaceId = workspaces.find(({ name }) => name === "main")?.workspaceId;
  assert.ok(workspaceId);
  const { proposals: [first] } = await request(harness);
  assert.ok(first);
  await assert.rejects(harness.client("approval.rules.list"), { code: "UNAUTHORIZED" });
  await assert.rejects(harness.operator("operation.approve", {
    operationId: first.operationId, payloadHash: first.payloadHash, expectedRevision: first.revision + 1, remember: true,
  }), { code: "REVISION_CONFLICT" });
  const list = () => harness.operator<{ commandRules: { ruleId: string; commandId: string }[] }>("approval.rules.list", { workspaceId });
  assert.deepEqual((await list()).commandRules, []);
  const { applied } = await harness.operator<{ applied: OperationView }>("operation.approve", {
    operationId: first.operationId, payloadHash: first.payloadHash, expectedRevision: first.revision, remember: true, apply: true,
  });
  assert.equal(applied.state, "applied");
  const { commandRules: [rule] } = await list();
  assert.equal(rule?.commandId, "smoke");
  const target = join(harness.paths.workspacesDir, "main-g1", "built.txt");
  assert.equal(readFileSync(target, "utf8"), "once\n");

  let sessionId: string | undefined;
  const start = async (tag: string, selected = true): Promise<OperationView> => {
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
    return operation;
  };
  await harness.shutdown();
  await harness.respawn();
  assert.equal((await start("rule-unselected", false)).state, "proposed");
  const automatic = await start("rule-selected");
  assert.equal(automatic.state, "applied");
  assert.equal(automatic.approvalRuleId, rule?.ruleId);
  assert.equal(readFileSync(target, "utf8"), "once\nonce\n");

  await harness.shutdown();
  const config = JSON.parse(readFileSync(harness.configPath, "utf8"));
  config.workspaces[0].commandPreview[0].timeoutMs -= 1;
  writeFileSync(harness.configPath, JSON.stringify(config));
  await harness.respawn();
  sessionId = undefined;
  assert.equal((await start("rule-changed")).state, "proposed");
  await harness.operator("approval.rule.remove", { ruleId: rule?.ruleId });
  assert.deepEqual((await list()).commandRules, []);
  assert.equal((await start("rule-revoked")).state, "proposed");
  assert.equal(readFileSync(target, "utf8"), "once\nonce\n");
  assert.equal(existsSync(join(harness.workspaceDir, "built.txt")), false);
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
  const harness = await startDaemon({
    scenario: "text-happy", isolationMode: "auto", defaultBackend: "qoder",
    sdkBackends: { qoder: {
      executable: fileURLToPath(new URL("../fixtures/oc09-fake-qoder-cli.mjs", import.meta.url)),
      fakeModule: fileURLToPath(new URL("../fixtures/qoder-fake-sdk.mjs", import.meta.url)),
      model: "fake-qoder", cliLogin: true, approvalMode: "platform_auto",
    } },
    workspaceFiles: { "smoke.test.mjs": example, "registered.test.mjs": example.replace("built.txt", "registered.txt") },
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

  assert.equal((await run("qoder-no-selection")).operation.state, "proposed");
  const wrongArguments = await run("qoder-wrong-arguments", {
    automaticOperations: { temporaryCommand: { ...temporaryCommand, parameters: ["--version"] } },
  });
  assert.equal(wrongArguments.operation.state, "denied");
  const registered = { prompt: "SCENARIO:qoder-registered-command" };
  const wrongCommand = await run("qoder-wrong-command", { ...registered, automaticOperations: { commandId: "alternate" } });
  assert.equal(wrongCommand.operation.state, "denied");
  assert.equal(existsSync(join(copy, "built.txt")), false);
  assert.equal(existsSync(join(copy, "registered.txt")), false);

  const exact = { automaticOperations: { temporaryCommand } };
  const applied = await run("qoder-exact-command", exact);
  assert.equal(applied.operation.state, "applied");
  assert.equal(applied.operation.decisionSource, "static_preauthorization");
  assert.equal(applied.operation.resultText, "exit:exit=0:signal=none");
  assert.deepEqual(await run("qoder-exact-command", exact), applied);
  await assert.rejects(harness.client("run.start", {
    ...input, clientRequestId: "qoder-exact-command", automaticOperations: { commandId: "smoke" },
  }), { code: "IDEMPOTENCY_CONFLICT" });
  const fixed = await run("qoder-exact-id", { ...registered, automaticOperations: { commandId: "smoke" } });
  assert.equal(fixed.operation.state, "applied");
  assert.equal(fixed.operation.decisionSource, "static_preauthorization");
  for (const name of ["built.txt", "registered.txt"]) {
    assert.equal(readFileSync(join(copy, name), "utf8"), "ok\n");
    assert.equal(existsSync(join(harness.workspaceDir, name)), false);
  }
  const result = await harness.client<{ artifacts: { label: string }[] }>("run.result", { runId: applied.runId });
  assert.ok(result.artifacts.some(({ label }) => label === "command-result"));
  assert.deepEqual((await harness.operator<{ approvals: unknown[] }>("approval.list", {})).approvals, []);
});

test("两个副本的受控命令并行，取消按 operationId 作用于各自进程", isolated, async (t) => {
  const command = {
    id: "smoke", executable: process.execPath,
    args: ["-e", "require('node:fs').writeFileSync('started.txt', ''); setInterval(() => {}, 500)"],
    timeoutMs: 20_000,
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
    assert.ok(operations[0]);
    return operations[0];
  };
  const proposals = await Promise.all([proposal("main"), proposal("alt")]);
  await harness.waitFor("两个已完成模型任务均释放执行槽", async () =>
    ((await harness.status())["activeRunIds"] as string[]).length === 0 ? true : null);
  const completion = Promise.allSettled(proposals.map((entry) => approve(harness, entry, true)));
  const [main, alt] = proposals;
  const activeIds = async (): Promise<string[]> =>
    (await harness.operator<{ activeCommandOperationIds: string[] }>("management.status")).activeCommandOperationIds;
  const cancel = (entry: OperationView) => harness.operator<{ operation: OperationView }>("operation.cancel", {
    operationId: entry.operationId,
  });
  try {
    const both = await harness.waitFor("两个隔离命令均已运行", async () => {
      const ids = await activeIds();
      const started = ["main-g1", "alt-g1"].every((directory) =>
        existsSync(join(harness.paths.workspacesDir, directory, "started.txt")));
      return ids.length === 2 && started ? ids : null;
    });
    assert.deepEqual(new Set(both), new Set(proposals.map(({ operationId }) => operationId)));
    assert.equal((await cancel(main)).operation.state, "failed");
    assert.deepEqual(await activeIds(), [alt.operationId]);
    const altQueued = await harness.client<{ runId: string; queued: boolean }>("run.start", {
      workspaceSlug: "alt", backend: "codebuddy", prompt: "SCENARIO:text", clientRequestId: "parallel-command-held-alt",
    });
    assert.equal(altQueued.queued, true);
    const mainNext = await harness.client<{ state: string }>("run.start", {
      workspaceSlug: "main", backend: "codebuddy", prompt: "SCENARIO:text",
      clientRequestId: "parallel-command-released-main", waitMs: 8_000,
    });
    assert.equal(mainNext.state, "completed");
    assert.deepEqual(await activeIds(), [alt.operationId]);
    assert.equal((await cancel(alt)).operation.state, "failed");
    const waited = await harness.client<{ waitTimedOut: boolean }>("run.wait", {
      runs: [{ runId: altQueued.runId }], returnWhen: "all_terminal", timeoutMs: 8_000,
    });
    assert.equal(waited.waitTimedOut, false);
    assert.equal((await harness.client<{state: string}>("run.get", { runId: altQueued.runId })).state, "completed");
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
  await harness.waitFor("命令开始执行", async () => existsSync(join(harness.paths.workspacesDir, "main-g1", "started.txt")) ? true : null);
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

test("命令运行中 daemon 强退，重启保留 unknown，确认进程退出并拒绝重放", isolated, async (t) => {
  const harness = await configured(t, { long: true });
  const [proposal] = (await request(harness)).proposals;
  assert.ok(proposal);
  const apply = approve(harness, proposal, true).catch((error: unknown) => error);
  await harness.waitFor("命令开始执行", async () => existsSync(join(harness.paths.workspacesDir, "main-g1", "started.txt")) ? true : null);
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
