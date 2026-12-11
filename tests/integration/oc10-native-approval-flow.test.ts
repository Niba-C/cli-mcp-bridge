/**
 * OC-10-04 平台原生审批接线（integration）：真实子进程边界 + fake SDK + 内存库。
 *
 * 覆盖任务书要求的三件事：
 * 1. **策略真的下发到后端**：`permissionMode` 由配置驱动、静态禁用清单恒非空
 *    （CodeBuddy 曾经是空数组，一旦切 auto 就没有执行前限制）、hooks 已注册。
 * 2. **平台放行有审计、但不伪造审批**：auto 下只产生 `policy` 事件，
 *    不产生 `approval_requested`，也不在 approvals 表里留一行「已批准」。
 * 3. **降级不静默**：配了 auto 但平台仍回调时，告警 → 转人工，回调仍走 operator。
 *
 * fake SDK 只模拟「平台会怎么调我们」，不是平台行为的证据；平台行为以
 * OC-10-01B 的实测报告为准。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CodebuddyAdapter } from "../../src/backend/codebuddy/adapter.ts";
import { QoderAdapter } from "../../src/backend/qoder/adapter.ts";
import { decodeQoderReport, type QoderWorkerCommand } from "../../src/backend/qoder/protocol.ts";
import { SdkRunCoordinator, type ManagedAdapter } from "../../src/backend/registry.ts";
import type {
  ApprovalAnswer,
  BackendApprovalRequest,
  BackendEvent,
  BackendEventSink,
  TurnOutcome,
  TurnSpec,
} from "../../src/contracts/backend.ts";
import { BridgeStore } from "../../src/storage/index.ts";
import type { RunId } from "../../src/contracts/ids.ts";
import { DEADLINE, T0, T1, admit, bootstrap, type Fixture } from "../helpers/storage-fixture.ts";

const QODER_CLI = fileURLToPath(new URL("../fixtures/oc09-fake-qoder-cli.mjs", import.meta.url));
const QODER_FAKE = fileURLToPath(new URL("../fixtures/qoder-fake-sdk.mjs", import.meta.url));
const CODEBUDDY_FAKE = fileURLToPath(new URL("../fixtures/codebuddy-fake-sdk.mjs", import.meta.url));

interface Collected {
  readonly events: BackendEvent[];
  readonly approvals: BackendApprovalRequest[];
}

function sinkWith(decision: ApprovalAnswer = { decision: "deny", actor: "operator" }): { sink: BackendEventSink; collected: Collected } {
  const collected: Collected = { events: [], approvals: [] };
  return {
    collected,
    sink: {
      emit(event) {
        collected.events.push(event);
      },
      requestApproval(request) {
        collected.approvals.push(request);
        return Promise.resolve(decision);
      },
      requestInput() {
        return Promise.resolve("unsupported" as const);
      },
    },
  };
}

function qoderSpec(prompt: string): TurnSpec {
  return {
    runId: "run_00000000-0000-4000-8000-0000000000q4" as TurnSpec["runId"],
    session: { backendSessionId: "qd-test-session", serverEpoch: 1, backendVersion: null },
    prompt,
    model: { backendId: "qoder", modelRef: "qoder-max", opencode: null },
    deadlineAt: new Date(Date.now() + 30_000).toISOString(),
    attemptId: "att_qd_oc10_04",
  };
}

function codebuddySpec(prompt: string): TurnSpec {
  return {
    runId: "run_00000000-0000-4000-8000-0000000000c4" as TurnSpec["runId"],
    session: { backendSessionId: "cb-test-session", serverEpoch: 1, backendVersion: null },
    prompt,
    model: { backendId: "codebuddy", modelRef: "glm-5.3", opencode: null },
    deadlineAt: new Date(Date.now() + 30_000).toISOString(),
    attemptId: "att_cb_oc10_04",
  };
}

function policyEvents(events: readonly BackendEvent[]): Extract<BackendEvent, { type: "policy" }>[] {
  return events.filter((event): event is Extract<BackendEvent, { type: "policy" }> => event.type === "policy");
}

function warnings(events: readonly BackendEvent[]): Extract<BackendEvent, { type: "warning" }>[] {
  return events.filter((event): event is Extract<BackendEvent, { type: "warning" }> => event.type === "warning");
}

function readLog(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function cleanup(root: string): void {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // 受限环境拒删临时目录属环境噪声，不是用例结论。
  }
}

test("Qoder platform_auto：模式下发为 auto、静态禁用非空、平台放行只留审计不留审批", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-qd-auto-"));
  const stateRoot = join(root, "state");
  const adapter = new QoderAdapter({
    executable: QODER_CLI,
    stateRoot,
    workspaceRoot: root,
    serverEpoch: 1,
    authFile: null,
    authMode: "cli-login",
    sdkModuleId: QODER_FAKE,
    approvalMode: "platform_auto",
  });
  const { sink, collected } = sinkWith();
  try {
    const outcome = await adapter.execute(qoderSpec("SCENARIO:policy-auto"), sink);
    assert.equal(outcome.kind, "completed", `终态应为 completed，收到 ${JSON.stringify(outcome.error)}`);

    const log = readLog(join(stateRoot, "fake-qoder-sdk.json"));
    assert.equal(log["permissionMode"], "auto", "配置了 platform_auto 就必须把 auto 交给平台");
    const disallowed = log["disallowedTools"];
    assert.ok(Array.isArray(disallowed) && disallowed.length > 0, "auto 下必须带非空静态禁用清单");
    for (const tool of ["Bash", "Write", "Edit"]) assert.ok(disallowed.includes(tool), `缺少禁用工具 ${tool}`);
    assert.deepEqual(
      [...(log["hookEvents"] as string[])].sort(),
      ["PermissionDenied", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "PreToolUse"],
      "审计 hooks 必须全部注册",
    );

    // auto 下平台不回调：不能出现审批请求，否则「平台自行放行」这个口径就错了。
    assert.equal(collected.approvals.length, 0, "platform_auto 下不应产生审批请求");

    const audits = policyEvents(collected.events);
    const pre = audits.find((event) => event.audit.phase === "pre_tool");
    const post = audits.find((event) => event.audit.phase === "post_tool");
    assert.ok(pre !== undefined, "必须记录 pre_tool（auto 下唯一能看到参数与工具名的地方）");
    assert.equal(pre.audit.toolName, "Read");
    assert.match(pre.audit.argumentsPreview ?? "", /src\/a\.ts/);
    assert.ok(post !== undefined, "必须记录 post_tool（执行确实发生）");
    assert.equal(post.audit.decisionSource, "platform_native", "没有接入方回调就执行 → 平台原生放行");
    assert.equal(post.audit.toolUseId, "tu_qd_auto_1");
    assert.equal(post.audit.policyVersion, "oc10-native-v1:qoder:platform_auto");
    // 没有平台 verdict 时不编造理由。
    assert.equal(post.audit.reasonText, null);
  } finally {
    await adapter.close().catch(() => undefined);
    cleanup(root);
  }
});

test("Qoder 未验证运行时的 platform_auto 在 SDK query 前关闭", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-qd-unverified-auto-"));
  const stateRoot = join(root, "state");
  const adapter = new QoderAdapter({
    executable: process.execPath, stateRoot, workspaceRoot: root, serverEpoch: 1, authFile: null,
    authMode: "cli-login", sdkModuleId: QODER_FAKE, approvalMode: "platform_auto",
  });
  const { sink, collected } = sinkWith();
  try {
    const outcome = await adapter.execute(qoderSpec("SCENARIO:policy-auto"), sink);
    assert.equal(outcome.error?.code, "PROFILE_NOT_ALLOWED");
    assert.equal(existsSync(join(stateRoot, "fake-qoder-sdk.json")), false);
    assert.deepEqual(collected.approvals, []);
  } finally {
    await adapter.close();
    cleanup(root);
  }
});

for (const backend of ["codebuddy", "qoder"] as const) {
  test(`相同 SDK 版本缺失中断接口时 ${backend} 拒绝任务`, async () => {
    const root = mkdtempSync(join(tmpdir(), "oc09-sdk-interface-"));
    const sdkModuleId = join(root, "sdk.mjs");
    const marker = join(root, "sdk-started");
    const authFile = join(root, "auth.json");
    writeFileSync(authFile, JSON.stringify({ accessToken: "offline-fixture" }), { mode: 0o600 });
    writeFileSync(join(root, "package.json"), JSON.stringify({
      name: "sdk-fixture", version: backend === "codebuddy" ? "0.3.291" : "1.0.56",
    }));
    writeFileSync(sdkModuleId, `
import { writeFileSync } from "node:fs";
const start = () => writeFileSync(${JSON.stringify(marker)}, "started");
export function accessToken() { return {}; }
export function query() { return { async connect() { start(); }, async *[Symbol.asyncIterator]() { start(); } }; }
`);
    const options = { executable: backend === "codebuddy"
      ? fileURLToPath(new URL("../fixtures/oc09-fake-codebuddy-cli.mjs", import.meta.url)) : QODER_CLI,
    workspaceRoot: root, stateRoot: join(root, "state"), serverEpoch: 1, sdkModuleId };
    const adapter = backend === "codebuddy" ? new CodebuddyAdapter(options) : new QoderAdapter({ ...options, authFile });
    const { sink, collected } = sinkWith();
    try {
      const spec = backend === "codebuddy" ? codebuddySpec("offline") : qoderSpec("offline");
      const outcome = await adapter.execute(spec, sink);
      assert.notEqual(outcome.kind, "completed");
      assert.equal(existsSync(marker), false);
      assert.deepEqual(collected.approvals, []);
    } finally {
      await adapter.close();
      cleanup(root);
    }
  });
}

test("CodeBuddy 未验证版本的独立复核在加载 SDK 前退回人工", () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-review-unverified-"));
  try {
    const marker = join(root, "sdk-loaded");
    const sdk = join(root, "sdk.mjs");
    writeFileSync(sdk, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "loaded");`);
    const worker = fileURLToPath(new URL("../../src/backend/codebuddy/review-worker.ts", import.meta.url));
    const run = spawnSync(process.execPath, [worker, process.execPath, "model", root, sdk], {
      cwd: root, encoding: "utf8", timeout: 3_000,
      input: JSON.stringify({ ticket: randomUUID(), operation: {
        operation: "edit", area: "source", beforeBytes: 10, addedBytes: 5, removedBytes: 5, replacements: 1,
      } }),
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { verdict: "defer", reason: "unavailable" });
    assert.equal(existsSync(marker), false);
  } finally {
    cleanup(root);
  }
});

test("Qoder 原生 Edit 离线协议：只在批准后写入", async (t) => {
  for (const scenario of ["bad-init", "deny", "allow_once", "cancel"] as const) {
    const badInit = scenario === "bad-init";
    await t.test(scenario, { timeout: 10_000 }, async () => {
      const root = mkdtempSync(join(tmpdir(), "oc10-qd-native-protocol-"));
      const target = join(root, "status.txt");
      const content = "status=draft\n";
      writeFileSync(target, content);
      const sdk = join(root, "sdk.mjs");
      writeFileSync(sdk, `
import * as fixture from ${JSON.stringify(pathToFileURL(QODER_FAKE).href)};
export { startDaemon, qodercliAuth, accessToken } from ${JSON.stringify(pathToFileURL(QODER_FAKE).href)};
export function query(args) {
  const query = fixture.query(args);
  if (${badInit}) {
    const messages = query[Symbol.asyncIterator].bind(query);
    query[Symbol.asyncIterator] = async function* () {
      for await (const message of { [Symbol.asyncIterator]: messages }) {
        yield message.subtype === "init" ? { ...message, tools: ["Read"] } : message;
      }
    };
  }
  return query;
}
`);
      const worker = fileURLToPath(new URL("../../src/backend/qoder/worker-main.ts", import.meta.url));
      const child = spawn(process.execPath, [worker, "--executable", QODER_CLI, "--cwd", root,
        "--state-dir", join(root, "state"), "--sdk-module", sdk, "--auth-mode", "cli-login", "--native-write-preview"],
      { stdio: ["pipe", "pipe", "ignore"] });
      const stopped = once(child, "close");
      const channel = createInterface({ input: child.stdout });
      const send = (frame: QoderWorkerCommand) => child.stdin.write(JSON.stringify(frame) + "\n");
      let approvals = 0;
      let failureCode: string | undefined;
      const deadline = setTimeout(() => child.kill("SIGKILL"), 8_000);
      try {
        for await (const line of channel) {
          const report = decodeQoderReport(line);
          if (report?.kind === "ready") send({
            kind: "run", runId: "fixture-run", attemptId: "fixture-attempt", resume: null, authFile: null,
            deadlineAt: new Date(Date.now() + 5_000).toISOString(), model: "qoder-max", prompt: "SCENARIO:native-edit-approved",
          });
          if (report?.kind === "approval_requested") {
            approvals += 1;
            assert.equal(report.toolName, "Edit");
            assert.deepEqual(report.targetPaths, ["status.txt"]);
            assert.equal(readFileSync(target, "utf8"), content);
            if (scenario === "cancel") send({ kind: "cancel", runId: "fixture-run" });
            send({ kind: "approval_decision", approvalId: report.approvalId,
              decision: scenario === "deny" ? "deny" : "allow_once", expiresAt: new Date(Date.now() + 3_000).toISOString() });
          }
          if (report?.kind === "outcome") {
            failureCode = report.failureCode;
            send({ kind: "shutdown" });
            break;
          }
        }
        const expectedFailure = { "bad-init": "PROFILE_NOT_ALLOWED", deny: "APPROVAL_DENIED", allow_once: undefined, cancel: "APPROVAL_EXPIRED" };
        assert.equal(failureCode, expectedFailure[scenario]);
        assert.equal(approvals, badInit ? 0 : 1);
        assert.equal(readFileSync(target, "utf8"), scenario === "allow_once" ? "status=ready\n" : content);
      } finally {
        channel.close();
        child.stdin.end();
        await stopped;
        clearTimeout(deadline);
        cleanup(root);
      }
    });
  }
});

test("Qoder 策略降级：配了 auto 仍在回调 → 告警并按 operator 处理，审批路径保留", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-qd-fallback-"));
  const stateRoot = join(root, "state");
  const adapter = new QoderAdapter({
    executable: QODER_CLI,
    stateRoot,
    workspaceRoot: root,
    serverEpoch: 1,
    authFile: null,
    authMode: "cli-login",
    sdkModuleId: QODER_FAKE,
    approvalMode: "platform_auto",
  });
  const { sink, collected } = sinkWith();
  try {
    const outcome = await adapter.execute(qoderSpec("SCENARIO:policy-fallback"), sink);
    assert.equal(outcome.kind, "completed");

    const fallback = warnings(collected.events).find((event) => event.code === "native_policy_fallback");
    assert.ok(fallback !== undefined, "降级必须告警，不能静默当成全部允许");
    assert.match(fallback.message, /operator/);

    // 回调确实发生了 → 走了一次性审批队列（这里由 sink 返回 deny）。
    assert.equal(collected.approvals.length, 1);
    assert.equal(collected.approvals[0]?.toolName, "Read");

    const post = policyEvents(collected.events).find((event) => event.audit.phase === "post_tool");
    assert.ok(post !== undefined);
    assert.equal(post.audit.decisionSource, "callback", "该 toolUseID 发生过回调，不能记成平台放行");
  } finally {
    await adapter.close().catch(() => undefined);
    cleanup(root);
  }
});

test("Qoder 平台拒绝：PermissionDenied 文案原样进审计，不合成 verdict", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-qd-denied-"));
  const stateRoot = join(root, "state");
  const adapter = new QoderAdapter({
    executable: QODER_CLI,
    stateRoot,
    workspaceRoot: root,
    serverEpoch: 1,
    authFile: null,
    authMode: "cli-login",
    sdkModuleId: QODER_FAKE,
    approvalMode: "platform_auto",
  });
  const { sink, collected } = sinkWith();
  try {
    await adapter.execute(qoderSpec("SCENARIO:policy-denied"), sink);
    const denied = policyEvents(collected.events).find((event) => event.audit.phase === "permission_denied");
    assert.ok(denied !== undefined, "平台拒绝必须留下审计");
    assert.equal(denied.audit.toolName, "Write");
    assert.equal(denied.audit.decisionSource, "platform_native");
    assert.match(denied.audit.reasonText ?? "", /blocked by classifier/);
    assert.equal(collected.approvals.length, 0, "平台拒绝不是人工拒绝，不能造一条审批记录");
  } finally {
    await adapter.close().catch(() => undefined);
    cleanup(root);
  }
});

test("CodeBuddy operator 基线：静态禁用清单不再为空，模式仍是 default", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-cb-operator-"));
  const stateRoot = join(root, "state");
  const adapter = new CodebuddyAdapter({
    executable: process.execPath,
    stateRoot,
    workspaceRoot: root,
    serverEpoch: 1,
    sdkModuleId: CODEBUDDY_FAKE,
  });
  const { sink, collected } = sinkWith();
  try {
    const spec = codebuddySpec("SCENARIO:text");
    const modelRef = "vendor/model:CB@revision";
    const outcome = await adapter.execute({ ...spec, model: { ...spec.model, modelRef } }, sink);
    assert.equal(outcome.kind, "completed");

    const log = readLog(join(stateRoot, "fake-sdk.json"));
    assert.equal(log["model"], modelRef);
    assert.equal(log["permissionMode"], "default", "默认模式不能被 04 顺手改成 auto");
    const disallowed = log["disallowedTools"];
    assert.ok(Array.isArray(disallowed) && disallowed.length > 0, "曾经是空数组，切 auto 就没有执行前限制了");
    for (const tool of ["Bash", "Write", "Edit"]) assert.ok(disallowed.includes(tool), `缺少禁用工具 ${tool}`);
    assert.equal((log["hookEvents"] as string[]).length, 5, "operator 模式同样接审计 hooks（补只读工具的观测缺口）");
    assert.equal(policyEvents(collected.events).length, 0, "没有工具调用就不产生审计事件");
  } finally {
    await adapter.close().catch(() => undefined);
    cleanup(root);
  }
});

test("CodeBuddy 拒绝 platform_auto：未验证组合在构造期就失败，不会带病运行", () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-cb-reject-"));
  try {
    assert.throws(
      () =>
        new CodebuddyAdapter({
          executable: process.execPath,
          stateRoot: join(root, "state"),
          workspaceRoot: root,
          serverEpoch: 1,
          sdkModuleId: CODEBUDDY_FAKE,
          approvalMode: "platform_auto",
        }),
      /platform_auto/,
    );
  } finally {
    cleanup(root);
  }
});

test("Qoder PermissionRequest：input 没有 tool_use_id 时用 hook 第二参数兜底编号", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-qd-perm-"));
  const stateRoot = join(root, "state");
  const adapter = new QoderAdapter({
    executable: process.execPath,
    stateRoot,
    workspaceRoot: root,
    serverEpoch: 1,
    authFile: null,
    authMode: "cli-login",
    sdkModuleId: QODER_FAKE,
  });
  const { sink, collected } = sinkWith();
  try {
    const spec = qoderSpec("SCENARIO:policy-permission");
    const modelRef = "vendor/model:QD@revision";
    const outcome = await adapter.execute({ ...spec, model: { ...spec.model, modelRef } }, sink);
    assert.equal(outcome.kind, "completed");
    assert.equal(readLog(join(stateRoot, "fake-qoder-sdk.json"))["model"], modelRef);
    const request = policyEvents(collected.events).find((event) => event.audit.phase === "permission_request");
    assert.ok(request !== undefined, "PermissionRequest 必须留下审计");
    // 回归点：PermissionRequest 的 input 里没有 tool_use_id，编号只能来自 hook 第二参数。
    assert.equal(request.audit.toolUseId, "tu_qd_perm_1", "不能用 null 丢掉调用编号");
    assert.equal(request.audit.decisionSource, "callback");
    assert.equal(request.audit.toolName, "Read");
  } finally {
    await adapter.close().catch(() => undefined);
    cleanup(root);
  }
});

test("Qoder PostToolUseFailure：错误原文与 is_interrupt 透传到审计", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-qd-failure-"));
  const stateRoot = join(root, "state");
  const adapter = new QoderAdapter({
    executable: QODER_CLI,
    stateRoot,
    workspaceRoot: root,
    serverEpoch: 1,
    authFile: null,
    authMode: "cli-login",
    sdkModuleId: QODER_FAKE,
    approvalMode: "platform_auto",
  });
  const { sink, collected } = sinkWith();
  try {
    await adapter.execute(qoderSpec("SCENARIO:policy-failure"), sink);
    const failed = policyEvents(collected.events).find((event) => event.audit.phase === "post_tool_failure");
    assert.ok(failed !== undefined, "工具失败必须留下审计");
    // 回归点：以前只读 denial_reason，失败原因与中断标记全丢。
    assert.match(failed.audit.errorText ?? "", /ENOENT/);
    assert.equal(failed.audit.interrupted, true);
    assert.equal(failed.audit.toolUseId, "tu_qd_fail_1");
    assert.equal(failed.audit.decisionSource, "platform_native");
    // 失败相位没有 denial_reason，不能把 error 塞进 reasonText 冒充平台拒绝理由。
    assert.equal(failed.audit.reasonText, null);
  } finally {
    await adapter.close().catch(() => undefined);
    cleanup(root);
  }
});

test("CodeBuddy 同样两类字段：编号兜底与失败详情都不能丢", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-cb-fields-"));
  const permissionRoot = join(root, "perm");
  const failureRoot = join(root, "fail");
  const permissionAdapter = new CodebuddyAdapter({
    executable: process.execPath,
    stateRoot: permissionRoot,
    workspaceRoot: root,
    serverEpoch: 1,
    sdkModuleId: CODEBUDDY_FAKE,
  });
  const failureAdapter = new CodebuddyAdapter({
    executable: process.execPath,
    stateRoot: failureRoot,
    workspaceRoot: root,
    serverEpoch: 1,
    sdkModuleId: CODEBUDDY_FAKE,
  });
  const permissionRun = sinkWith();
  const failureRun = sinkWith();
  try {
    await permissionAdapter.execute(codebuddySpec("SCENARIO:policy-permission"), permissionRun.sink);
    const request = policyEvents(permissionRun.collected.events).find((event) => event.audit.phase === "permission_request");
    assert.ok(request !== undefined);
    assert.equal(request.audit.toolUseId, "tu_perm_1");

    await failureAdapter.execute(codebuddySpec("SCENARIO:policy-failure"), failureRun.sink);
    const failed = policyEvents(failureRun.collected.events).find((event) => event.audit.phase === "post_tool_failure");
    assert.ok(failed !== undefined);
    assert.match(failed.audit.errorText ?? "", /ENOENT/);
    assert.equal(failed.audit.interrupted, true);
    // operator 模式下没有回调就不猜决定来源。
    assert.equal(failed.audit.decisionSource, "unknown");
  } finally {
    await permissionAdapter.close().catch(() => undefined);
    await failureAdapter.close().catch(() => undefined);
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 落库层

const MODEL = {
  backendId: "opencode" as const,
  modelRef: "minimax/MiniMax-M3.1-Flash",
  opencode: { providerID: "minimax", modelID: "MiniMax-M3.1-Flash" },
};

/** 只负责发出「平台审计 / 告警 / 文本」三种事件的受控 adapter。 */
class AuditAdapter {
  readonly backendId = "opencode" as const;
  readonly isWorkerAlive = true;
  readonly workerPid: number | null = null;
  readonly sawApproval = { value: false };

  ownedProcessIds(): readonly number[] {
    return [];
  }

  probe(): never {
    throw new Error("integration 用例不探测能力");
  }

  createSession(): never {
    throw new Error("integration 用例由 fixture 直接绑定会话");
  }

  loadSession(ref: never): Promise<never> {
    return Promise.resolve(ref);
  }

  async execute(_spec: TurnSpec, sink: BackendEventSink): Promise<TurnOutcome> {
    sink.emit({
      type: "policy",
      audit: {
        phase: "post_tool",
        toolName: "Read",
        toolUseId: "tu_auto_1",
        decisionSource: "platform_native",
        reasonText: null,
        policyVersion: "oc10-native-v1:qoder:platform_auto",
      },
    });
    sink.emit({
      type: "policy",
      audit: {
        phase: "post_tool_failure",
        toolName: "Bash",
        toolUseId: "tu_fail_1",
        decisionSource: "platform_native",
        reasonText: null,
        policyVersion: "oc10-native-v1:qoder:platform_auto",
        errorText: "ENOENT: no such file or directory",
        interrupted: true,
      },
    });
    sink.emit({ type: "warning", code: "native_policy_fallback", message: "fake 降级告警" });
    sink.emit({ type: "message", text: "完成", final: true });
    return {
      kind: "completed",
      stopReason: "turn_complete",
      serverEpoch: 1,
      terminalObservedAfterStop: false,
      agentReported: "完成",
      observedModel: MODEL.modelRef,
      usage: { source: "unavailable", inputTokens: null, outputTokens: null },
      error: null,
      startedAt: T0,
      endedAt: T1,
    };
  }

  async stop(): Promise<never> {
    throw new Error("integration 用例不触发停止");
  }

  async close(): Promise<void> {
    // 无独立进程。
  }
}

interface World {
  readonly store: BridgeStore;
  readonly coordinator: SdkRunCoordinator;
  readonly runId: RunId;
  readonly fixture: Fixture;
  readonly baseDir: string;
  cleanup(): void;
}

function createWorld(): World {
  const baseDir = mkdtempSync(join(tmpdir(), "oc10-policy-flow-"));
  const store = BridgeStore.openMemory({ now: () => T0 });
  const fixture = bootstrap(store);
  const admitted = admit(store, fixture, { clientRequestId: "oc10-policy" });
  store.transitionRun(admitted.run.runId, "starting", { at: T1 });
  const adapter = new AuditAdapter() as unknown as ManagedAdapter;
  const coordinator = new SdkRunCoordinator(adapter, store, null, "oc10-test-policy", () => undefined);
  return {
    store,
    coordinator,
    runId: admitted.run.runId,
    fixture,
    baseDir,
    cleanup: () => {
      store.close();
      cleanup(baseDir);
    },
  };
}

test("落库：平台审计写成 run.tool_policy 事件，approvals 表不新增任何行", async () => {
  const world = createWorld();
  try {
    await world.coordinator.run({ runId: world.runId, prompt: "只读轮次", deadlineAt: DEADLINE, model: MODEL });
    const page = world.store.readEvents(world.runId, { limit: 100 });
    const policyEvent = page.events.find((event) => event.type === "run.tool_policy");
    assert.ok(policyEvent !== undefined, `缺少 run.tool_policy，实际事件：${page.events.map((e) => e.type).join(",")}`);
    assert.equal(policyEvent.payload["tool"], "Read");
    assert.equal(policyEvent.payload["phase"], "post_tool");
    assert.equal(policyEvent.payload["decision_source"], "platform_native");
    assert.equal(policyEvent.payload["policy_version"], "oc10-native-v1:qoder:platform_auto");
    assert.equal(policyEvent.payload["reason"], null);

    // 失败相位单独一条：错误原文与中断标记必须进事件载荷，否则事后无法区分「被拒」与「执行出错」。
    const failureEvent = page.events.find(
      (event) => event.type === "run.tool_policy" && event.payload["phase"] === "post_tool_failure",
    );
    assert.ok(failureEvent !== undefined, "post_tool_failure 必须落库");
    assert.match(String(failureEvent.payload["error"]), /ENOENT/);
    assert.equal(failureEvent.payload["interrupted"], true);
    assert.equal(failureEvent.payload["tool_call_id"], "tu_fail_1");

    // 关键口径：平台放行不是用户批准，approvals 表必须干净。
    assert.deepEqual(world.store.approvals.listByRun(world.runId), []);

    const warning = page.events.find((event) => event.type === "run.warning");
    assert.ok(warning !== undefined, "降级告警必须进事件流");
    assert.equal(warning.payload["code"], "native_policy_fallback");
  } finally {
    world.cleanup();
  }
});
