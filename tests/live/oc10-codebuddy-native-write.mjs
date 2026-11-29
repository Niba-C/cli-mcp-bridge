/**
 * OC-10-06 CodeBuddy native Write through the production SDK adapter, coordinator,
 * approval queue and operator IPC. The fixture lives in a temporary working copy.
 *
 * ZB_OC10_LIVE=1 node tests/live/oc10-codebuddy-native-write.mjs \
 *   --config <path> --decision allow_once|deny|stop
 * Add --boot-only to check the CLI version and sandboxed adapter startup without dispatch.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CodebuddyAdapter } from "../../src/backend/codebuddy/adapter.ts";
import { SdkRunCoordinator } from "../../src/backend/registry.ts";
import { validateConfigObject } from "../../src/contracts/config.ts";
import { newId } from "../../src/contracts/ids.ts";
import { isTerminalRunState } from "../../src/contracts/run.ts";
import { CODEBUDDY_PINNED_CLI_VERSION, CODEBUDDY_SDK_VERSION } from "../../src/contracts/version.ts";
import { ownedProcesses, processIdentity, readProcessTable } from "../../src/core/proc.ts";
import { buildWorkerIsolationPolicy, detectSeatbelt, writeIsolationProfile } from "../../src/core/seatbelt.ts";
import { DaemonApprovalQueue } from "../../src/daemon/approvals.ts";
import { IpcServer, ipcCall } from "../../src/daemon/ipc.ts";
import { resolveDaemonPaths } from "../../src/daemon/layout.ts";
import { BridgeStore } from "../../src/storage/index.ts";

if (process.env["ZB_OC10_LIVE"] !== "1") {
  process.stderr.write("真实后端轮次默认关闭。请设置 ZB_OC10_LIVE=1 并提供配置和决定。\n");
  process.exit(3);
}

const { values: flags } = parseArgs({
  options: {
    config: { type: "string" },
    decision: { type: "string" },
    "boot-only": { type: "boolean" },
    replace: { type: "boolean" },
  },
});
const decision = flags.decision;
const previousContent = flags.replace ? "OC10 original fixture\n" : null;
assert.ok(flags.config, "需要 --config <path>");
assert.ok(["allow_once", "deny", "stop"].includes(decision), "需要有效的 --decision");
const seatbelt = detectSeatbelt();
if (!seatbelt.available) {
  process.stderr.write(`Seatbelt 不可用：${seatbelt.reason}\n`);
  process.exit(2);
}

const configPath = realpathSync(resolve(flags.config));
const verdict = validateConfigObject(JSON.parse(readFileSync(configPath, "utf8")));
assert.ok(verdict.ok, "配置不合法");
const entry = verdict.config.backends.codebuddy;
assert.ok(entry?.adapter === "codebuddy-sdk" && entry.enabled && entry.auth.mode === "cli-login", "需要启用 CodeBuddy 且使用现有 CLI 登录");
assert.equal(entry.approvals.mode, "operator");
const sdkPackage = new URL("../package.json", import.meta.resolve("@tencent-ai/agent-sdk"));
assert.equal(JSON.parse(readFileSync(sdkPackage, "utf8")).version, CODEBUDDY_SDK_VERSION);
const cliVersion = spawnSync(entry.executable, ["--version"], { encoding: "utf8", timeout: 10_000 });
assert.equal(cliVersion.status, 0, "无法查询配置中的本机 CLI 版本");
assert.equal(cliVersion.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0], CODEBUDDY_PINNED_CLI_VERSION);

const root = realpathSync(mkdtempSync("/tmp/zb06-cb-"));
const paths = resolveDaemonPaths(root);
const copy = join(root, "copy");
const source = join(root, "source");
const stateRoot = join(root, "backends", "codebuddy");
const filename = "native-write.txt";
const target = join(copy, filename);
const content = "OC10-06 CodeBuddy native Write fixture\n";
const report = {
  backend: "codebuddy",
  decision,
  mode: flags["boot-only"] ? "boot-only" : "live",
  startedAt: new Date().toISOString(),
  selectedModel: entry.models.default,
  pinnedCliVersion: CODEBUDDY_PINNED_CLI_VERSION,
  sdkVersion: CODEBUDDY_SDK_VERSION,
};
let store;
let queue;
let operator;
let adapter;
let coordinator;
let worker;
let runId;
let running;
let outcome;
let runFailed = false;
const observedPids = new Set();

function processRows() {
  const table = readProcessTable();
  assert.ok(table.ok, "无法核对实际进程表");
  return table.rows;
}

function observeWorker() {
  assert.ok(worker?.processIdentity, "未取得受管 worker 出生身份");
  const table = processRows();
  const active = table.find((row) => row.pid === worker.pid);
  assert.equal(active?.ppid, process.pid);
  assert.equal(active.pgid, worker.pgid);
  assert.equal(processIdentity(worker.pid), worker.processIdentity);
  rememberDescendants(table);
}

function rememberDescendants(table) {
  for (const row of ownedProcesses(table, worker.pid, worker.pgid)) observedPids.add(row.pid);
}

async function verifyExited() {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const table = processRows();
    const remains = table.some((row) =>
      row.pid === worker.pid || row.pgid === worker.pgid || observedPids.has(row.pid));
    if (!remains) return;
    await delay(100);
  }
  throw new Error("未确认受管 worker、CLI 和已观察后代全部退出");
}

function fixtureSnapshot(directory) {
  return Object.fromEntries(readdirSync(directory).sort().map((name) => [
    name, createHash("sha256").update(readFileSync(join(directory, name))).digest("hex"),
  ]));
}

function safeInitDiagnostic(error) {
  if (error?.code !== "PROFILE_NOT_ALLOWED") return undefined;
  if (error.message === "CodeBuddy 未报告原生写入策略") return { initialized: false };
  const fields = /^CodeBuddy 未确认原生写入策略：mode=(default|missing|other) version=(pinned|missing|other) tools=(?:missing|(\d{1,6}) \(([a-zA-Z,]*)\)) mcp=(missing|invalid|\d{1,6})$/.exec(error.message);
  if (!fields) return undefined;
  const [, mode, version, toolCount, names, mcp] = fields;
  const knownTools = ["Read", "Write", "Bash", "Edit", "MultiEdit", "NotebookEdit", "Agent", "Task", "ToolSearch", "TodoWrite", "AskUserQuestion", "ExitPlanMode"];
  const reportedNames = new Set(names?.split(",") ?? []);
  return {
    initialized: true, mode, version,
    toolCount: toolCount === undefined ? null : Number(toolCount),
    knownTools: knownTools.filter((name) => reportedNames.has(name)),
    mcp: mcp === "missing" || mcp === "invalid" ? mcp : Number(mcp),
  };
}

async function pendingForRun() {
  for (let until = Date.now() + 65_000; Date.now() < until;) {
    const { approvals } = await ipcCall(paths.operatorSocket, "approval.list", {});
    const matching = approvals.filter((item) => item.runId === runId && item.waitlisted);
    assert.ok(matching.length <= 1, "每轮夹具只允许一次待批 Write");
    if (matching.length === 1) return matching[0];
    if (runFailed || outcome !== undefined) {
      const state = store.runs.require(runId).state;
      report.final = { state, errorCode: outcome?.error?.code ?? null };
      const initDiagnostic = safeInitDiagnostic(outcome?.error);
      if (initDiagnostic !== undefined) report.initDiagnostic = initDiagnostic;
      throw new Error("run 在提供待批 Write 之前结束");
    }
    await delay(200);
  }
  throw new Error("未在期限内看到待批 Write");
}

async function runLive(session, registered, principal, service, baseline) {
  const model = { backendId: "codebuddy", modelRef: entry.models.default, opencode: null };
  const prompt = [
    previousContent === null ? "" : `Read ${target} first.`,
    `Use Write exactly once to ${previousContent === null ? "create" : "replace"} the file at ${target}.`,
    `The full content is the decoded JSON string ${JSON.stringify(content)}. Preserve its final newline.`,
    "If Write is denied, stop. Do not retry or use a different writing tool.",
  ].filter(Boolean).join("\n");
  const deadlineAt = new Date(Date.now() + 90_000).toISOString();
  const admitted = store.admitRun({
    principal, sessionId: session.sessionId, toolName: "agent_start", clientRequestId: `oc10-cb-${decision}`,
    serviceEpoch: service.serviceEpoch, prompt, model: model.modelRef, backend: model.backendId, deadlineAt,
  });
  runId = admitted.run.runId;
  report.runId = runId;
  running = coordinator.run({ runId, prompt, model, deadlineAt }).then((result) => {
    outcome = result;
  }, () => {
    runFailed = true;
  });

  const pending = await pendingForRun();
  assert.equal(pending.sessionId, session.sessionId);
  assert.equal(pending.workspaceId, registered.workspaceId);
  assert.equal(pending.toolName, "Write");
  assert.equal(pending.state, "pending");
  assert.equal(store.runs.require(runId).state, "waiting_approval");
  assert.deepEqual(pending.targetPaths, [filename]);
  const input = JSON.parse(pending.argumentsText);
  assert.ok(input.tool === "Write" && input.file_path === target && input.content === content, "待批参数必须包含精确的 Write 路径与全文");
  assert.deepEqual(input, { tool: "Write", file_path: target, content, ...(previousContent === null ? {} : { previousContent }) });
  assert.deepEqual(fixtureSnapshot(copy), baseline);
  assert.deepEqual(fixtureSnapshot(source), baseline);
  assert.equal(existsSync(target) ? readFileSync(target, "utf8") : null, previousContent);
  observeWorker();
  assert.ok(observedPids.size > 0, "待批时必须观察到真实 CLI 子进程");
  report.observedCliVersion = adapter.observedCliVersion;
  if (report.observedCliVersion !== null) assert.equal(report.observedCliVersion, CODEBUDDY_PINNED_CLI_VERSION);
  report.approval = { id: pending.approvalId, toolCallId: pending.toolCallId, payloadHash: pending.payloadHash, target: filename };

  const answer = {
    approvalId: pending.approvalId,
    decision: decision === "deny" ? "deny" : "allow_once",
    payloadHash: pending.payloadHash,
    serverEpoch: pending.serverEpoch,
    attemptId: pending.attemptId,
  };
  if (decision === "stop") {
    const stopped = await coordinator.stop({ runId, intent: "cancel", graceMs: 3_000 });
    queue.sweepRun(runId);
    assert.equal(stopped.confirmed, true);
    const table = processRows();
    const children = ownedProcesses(table, worker.pid, worker.pgid);
    assert.deepEqual(children, [], "取消确认后不能有 CLI 或工具后代");
    assert.ok(table.every((row) => !observedPids.has(row.pid)), "取消后先前观察到的 CLI 和工具后代必须退出");
    await assert.rejects(ipcCall(paths.operatorSocket, "approval.decide", answer), { code: "APPROVAL_EXPIRED" });
    report.stop = { confirmed: true, method: stopped.method, lateDecision: "APPROVAL_EXPIRED" };
  } else {
    const accepted = await ipcCall(paths.operatorSocket, "approval.decide", answer);
    assert.equal(accepted.state, decision === "allow_once" ? "approved" : "denied");
    assert.equal(accepted.decisionActor, "operator");
    await assert.rejects(ipcCall(paths.operatorSocket, "approval.decide", answer), { code: "APPROVAL_DENIED" });
  }
  await running;
  const run = store.runs.require(runId);
  report.final = { state: run.state, observedModel: run.observedModel, errorCode: outcome?.error?.code ?? null };
  if (decision === "stop") {
    assert.equal(run.state, "cancelled");
  } else {
    assert.equal(runFailed, false, "SDK 轮次异常退出");
    assert.equal(run.observedModel, run.selectedModel);
    assert.equal(run.selectedModel, model.modelRef);
  }
  const approvals = store.approvals.listByRun(runId);
  assert.equal(approvals.length, 1, "本轮仅批准或拒绝一次工具请求");
  report.approval.state = approvals[0].state;
  report.approval.actor = approvals[0].decisionActor;
  const events = store.readEvents(runId, { limit: 100 }).events;
  const toolAudit = events.filter((event) => event.type === "run.tool_policy" &&
    event.payload.tool === "Write" && event.payload.tool_call_id === pending.toolCallId);
  const completedWrite = toolAudit.some((event) => event.payload.phase === "post_tool");
  assert.equal(completedWrite, decision === "allow_once", "成功执行的 Write 必须有同一调用编号的 post_tool 证据");
  report.auditPhases = toolAudit.map((event) => event.payload.phase);
  if (decision === "allow_once") assert.equal(run.state, "completed");
  if (decision === "deny") {
    const rejected = (run.state === "failed" && outcome?.error?.code === "APPROVAL_DENIED") ||
      (run.state === "completed" && toolAudit.some((event) => event.payload.phase === "permission_denied"));
    assert.ok(rejected, "拒绝轮次须有明确的失败结果或同一调用编号的拒绝审计");
  }
  const expectedSha = decision === "allow_once" ? createHash("sha256").update(content).digest("hex") : null;
  assert.deepEqual(fixtureSnapshot(copy), expectedSha === null ? baseline : { ...baseline, [filename]: expectedSha });
  assert.deepEqual(fixtureSnapshot(source), baseline);
  report.final = { ...report.final, targetSha256: expectedSha, sourceUnchanged: true };
}

try {
  for (const directory of [copy, source, paths.daemonDir]) mkdirSync(directory, { mode: 0o700 });
  for (const directory of [copy, source]) {
    writeFileSync(join(directory, "keep.txt"), "OC10-06 unchanged fixture\n");
    if (previousContent !== null) writeFileSync(join(directory, filename), previousContent);
  }
  const baseline = fixtureSnapshot(source);
  const sandboxProfile = writeIsolationProfile(join(paths.daemonDir, "codebuddy.sb"), buildWorkerIsolationPolicy({
    dataRoot: root, workspaceRoot: copy, stateRoot, configFiles: [configPath],
  }));
  store = BridgeStore.openMemory();
  queue = new DaemonApprovalQueue(store);
  operator = new IpcServer({
    path: paths.operatorSocket,
    source: "operator",
    handler({ envelope }) {
      if (envelope.kind === "approval.list") return { approvals: queue.list() };
      assert.equal(envelope.kind, "approval.decide");
      const saved = queue.decide(envelope.payload);
      return { state: saved.state, decisionActor: saved.decisionActor };
    },
  });
  await operator.start();
  const service = store.beginService();
  const server = store.beginServerInstance({ serviceEpoch: service.serviceEpoch, backendId: "codebuddy", runDir: stateRoot });
  const registered = store.createWorkspace({ name: "native-fixture", canonicalRoot: source, copyRoot: copy, profiles: ["edit"] });
  const ownerId = newId("principal");
  const principal = { principalId: ownerId, role: "owner", allowedWorkspaces: [registered.workspaceId] };
  const session = store.createSession({ ownerId, workspaceId: registered.workspaceId, profile: "edit", backendId: "codebuddy" });
  adapter = new CodebuddyAdapter({
    executable: entry.executable,
    stateRoot,
    workspaceRoot: copy,
    serverEpoch: server.serverEpoch,
    sandboxProfile,
    approvalMode: "operator",
    strictNativeWriteApprovals: true,
    approvalTimeoutMs: 45_000,
    onWorkerSpawned: (details) => { worker = details; },
  });
  coordinator = new SdkRunCoordinator(adapter, store, queue, "oc10-codebuddy-native-write-probe");
  const ref = await adapter.createSession({
    workspaceRoot: copy, profile: "edit", policyProfile: "edit",
    model: { providerID: "codebuddy", modelID: entry.models.default }, runDir: stateRoot,
  });
  store.bindSessionBackend(session.sessionId, ref.backendSessionId, ref.serverEpoch);
  observeWorker();
  report.isolatedWorkerReady = true;
  if (!flags["boot-only"]) await runLive(session, registered, principal, service, baseline);
} catch (error) {
  // Do not emit raw backend errors, model text, or argument dumps from mismatched fixtures.
  report.error = { name: error?.name ?? "Error", code: error?.code ?? null, message: error?.message?.split("\n")[0] ?? "unknown" };
  process.exitCode = 1;
} finally {
  try {
    if (runId !== undefined && !isTerminalRunState(store.runs.require(runId).state)) {
      await coordinator.stop({ runId, intent: "cancel", graceMs: 3_000 });
    }
  } catch (error) {
    report.cleanupError = error?.code ?? error?.name ?? "Error";
    process.exitCode = 1;
  } finally {
    queue?.sweepAll();
  }
  try {
    if (worker !== undefined && adapter?.isWorkerAlive) {
      try {
        rememberDescendants(processRows());
      } finally {
        await adapter.close();
      }
    } else {
      await adapter?.close();
    }
    await running;
    if (worker !== undefined) {
      await verifyExited();
      report.cleanup = { workerPid: worker.pid, allExited: true, descendantPids: [...observedPids] };
    }
  } catch (error) {
    report.cleanupError = error?.code ?? error?.name ?? "Error";
    process.exitCode = 1;
  } finally {
    await operator?.close();
    store?.close();
    if (report.cleanupError === undefined) rmSync(root, { recursive: true, force: true });
    else report.retainedScratch = root;
  }
  report.endedAt = new Date().toISOString();
  console.log(JSON.stringify(report));
}
