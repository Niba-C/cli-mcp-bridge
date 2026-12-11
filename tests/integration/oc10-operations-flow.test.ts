/**
 * OC-10-03 受控补丁闭环（integration）：真实临时工作副本 + 内存库 + 受控 adapter。
 *
 * 覆盖任务书要求的顺序与边界：
 *   补丁落库（run 未终态）→ run completed → 人工批准 → daemon 应用 → 回执
 * 以及：重复应用、期限失效、基线变化、工作区忙碌、unknown 核对、已结算回放被拒。
 *
 * 这里**不启动任何真实后端**：adapter 只负责吐出带补丁的模型文本，
 * 用来验证产品侧的契约，不能当成真实模型行为的证据。
 */
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { BackendEventSink } from "../../src/contracts/backend.ts";
import type { TurnOutcome, TurnSpec } from "../../src/contracts/backend.ts";
import { configTemplate } from "../../src/contracts/config.ts";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import type { RunId } from "../../src/contracts/ids.ts";
import { PATCH_BEGIN, PATCH_END, PATCH_MARKER_CLOSE, PATCH_MARKER_OPEN } from "../../src/contracts/patch.ts";
import { applyPatch, sha256OfText } from "../../src/core/patch-apply.ts";
import { planWorkspacePatch, renderWorkspacePatch } from "../../src/core/workspace-patch.ts";
import { SdkRunCoordinator, type ManagedAdapter } from "../../src/backend/registry.ts";
import { ArtifactManager } from "../../src/daemon/artifacts.ts";
import { OperationService } from "../../src/daemon/operations.ts";
import { WorkspaceWriteLedger } from "../../src/daemon/workspace-write-ledger.ts";
import { BridgeStore } from "../../src/storage/index.ts";
import { DEADLINE, T0, T1, T2, T3, admit, bootstrap, type Fixture } from "../helpers/storage-fixture.ts";

const MODEL = {
  backendId: "opencode" as const,
  modelRef: "minimax/MiniMax-M3.1-Flash",
  opencode: { providerID: "minimax", modelID: "MiniMax-M3.1-Flash" },
};

function patchBlock(body: readonly string[]): string {
  return [PATCH_MARKER_OPEN, ...body, PATCH_MARKER_CLOSE].join("\n");
}

/** 只负责「把给定文本当作模型回答」的受控 adapter。 */
class ScriptedAdapter {
  readonly backendId = "opencode" as const;
  readonly isWorkerAlive = true;
  readonly workerPid: number | null = null;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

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
    sink.emit({ type: "message", text: this.text, final: true });
    return {
      kind: "completed",
      stopReason: "turn_complete",
      serverEpoch: 1,
      terminalObservedAfterStop: false,
      agentReported: this.text,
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
    // 无独立进程需要回收。
  }
}

interface World {
  readonly store: BridgeStore;
  readonly service: OperationService;
  readonly coordinator: SdkRunCoordinator;
  readonly runId: RunId;
  readonly sourceRoot: string;
  readonly copyRoot: string;
  readonly artifactsDir: string;
  readonly artifacts: ArtifactManager;
  readonly ledger: WorkspaceWriteLedger;
  readonly fixture: Fixture;
  readonly baseDir: string;
  readonly clock: { value: number };
  readonly busy: { value: boolean };
  cleanup(): void;
}

function createWorld(answerText: string, extraFiles: Readonly<Record<string, string>> = {}): World {
  const baseDir = realpathSync(mkdtempSync(join(tmpdir(), "oc10-flow-")));
  const sourceRoot = join(baseDir, "source");
  const copyRoot = join(baseDir, "copy");
  const artifactsDir = join(baseDir, "artifacts");
  mkdirSync(sourceRoot, { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });
  for (const [path, text] of Object.entries({ "keep.txt": "keep\n", "edit.txt": "old\n", "gone.txt": "bye\n", ...extraFiles })) {
    const target = join(sourceRoot, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  cpSync(sourceRoot, copyRoot, { recursive: true });

  const clock = { value: Date.parse(T0) };
  const now = (): string => new Date(clock.value).toISOString();
  const store = BridgeStore.openMemory({ now });
  const fixture = bootstrap(store, { canonicalRoot: sourceRoot });
  const workspace = store.workspaces.setCopyRoot(fixture.workspaceId, copyRoot, T0);
  const ledger = new WorkspaceWriteLedger(store);
  ledger.initializeGeneration(workspace);
  const admitted = admit(store, fixture, { clientRequestId: "oc10-flow" });
  store.transitionRun(admitted.run.runId, "starting", { at: T1 });

  const artifacts = new ArtifactManager(store, artifactsDir, configTemplate().limits);
  const busy = { value: false };
  const service = new OperationService({
    store,
    artifacts,
    isWorkspaceBusy: () => busy.value,
    policyVersion: "oc10-test-policy",
    now,
  });
  const adapter = new ScriptedAdapter(answerText) as unknown as ManagedAdapter;
  const coordinator = new SdkRunCoordinator(adapter, store, null, "oc10-test-policy", () => undefined, {
    onBeforeTerminal: (runId, text) => {
      service.intakeFromText(runId, text);
    },
  });
  return {
    store,
    service,
    coordinator,
    runId: admitted.run.runId,
    sourceRoot,
    copyRoot,
    artifactsDir,
    artifacts,
    ledger,
    fixture,
    baseDir,
    clock,
    busy,
    cleanup: () => {
      store.close();
      // 清理失败不能掩盖测试结论：受限环境（沙箱/安全策略）会拒删临时目录，
      // 那是环境噪声，不是用例失败。
      try {
        rmSync(baseDir, { recursive: true, force: true });
      } catch {
        // 保留目录供人工查看；不重新抛出。
      }
    },
  };
}

const PATCH = patchBlock([
  PATCH_BEGIN,
  "*** Update File: edit.txt",
  "+new",
  "*** Add File: docs/added.md",
  "+# 新增",
  "*** Delete File: gone.txt",
  PATCH_END,
]);

async function runTurn(world: World): Promise<void> {
  world.ledger.beginRun(world.runId);
  world.artifacts.captureBaseline(world.runId, world.copyRoot);
  await world.coordinator.run({
    runId: world.runId,
    prompt: "按补丁协议改文件",
    deadlineAt: DEADLINE,
    model: MODEL,
  });
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof ZBridgeError && error.code === code);
}

test("闭环：run 未终态时落库提议 → run completed → 人工批准 → daemon 应用 → 文件生效", async () => {
  const world = createWorld(PATCH);
  try {
    await runTurn(world);

    // 1) run 正常完成，提议已经存在；但目标文件一个都没变（提议 ≠ 写入）。
    assert.equal(world.store.runs.require(world.runId).state, "completed");
    const operations = world.store.listOperations(world.runId);
    assert.equal(operations.length, 1);
    const proposed = operations[0];
    assert.ok(proposed);
    assert.equal(proposed.state, "proposed");
    assert.equal(proposed.kind, "patch_apply");
    assert.equal(proposed.decisionSource, null);
    assert.deepEqual(
      proposed.targets.map((target) => target.path),
      ["docs/added.md", "edit.txt", "gone.txt"],
      "targets 按 path 升序落库，便于摘要复算",
    );
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "old\n");
    assert.equal(existsSync(join(world.copyRoot, "docs/added.md")), false);
    assert.equal(existsSync(join(world.copyRoot, "gone.txt")), true);
    assert.deepEqual(world.ledger.finishRun(world.runId), { ok: true, files: [] });

    // 2) 人工批准并应用。
    const decision = world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
      apply: true,
    });
    assert.equal(decision.operation.state, "approved");
    assert.equal(decision.operation.decisionSource, "operator");
    assert.ok(decision.applied);
    assert.equal(decision.applied.state, "applied");
    assert.equal(decision.applied.resultText, "已应用 3 个文件");
    const receipt = world.store.workspaceWrites.getPatch(decision.applied.operationId);
    assert.equal(receipt?.approvalId, decision.applied.approvalId);
    assert.equal(receipt?.state, "confirmed");

    // 3) 文件按补丁变化；未涉及的文件不受影响。
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "new\n");
    assert.equal(readFileSync(join(world.copyRoot, "docs/added.md"), "utf8"), "# 新增\n");
    assert.equal(existsSync(join(world.copyRoot, "gone.txt")), false);
    assert.equal(readFileSync(join(world.copyRoot, "keep.txt"), "utf8"), "keep\n");

    // 4) 应用结果留下了可读工件：摘要 + 已写入清单 + 逐行 diff（不依赖会截断的普通摘要）。
    const artifact = world.store.artifacts.listByRun(world.runId).find((item) => item.label === "patch-applied");
    assert.ok(artifact, "缺少 patch-applied 工件");
    const page = world.artifacts.read({ artifactId: artifact.artifactId, principal: world.fixture.principal });
    assert.match(page.page.text, /--- a\/edit\.txt\n\+\+\+ b\/edit\.txt/);
    assert.match(page.page.text, /^-old$/m);
    assert.match(page.page.text, /^\+new$/m);
    assert.match(page.page.text, /--- \/dev\/null\n\+\+\+ b\/docs\/added\.md/);
    assert.match(page.page.text, /--- a\/gone\.txt\n\+\+\+ \/dev\/null/);
    assert.match(page.page.text, /^-bye$/m);
    assert.equal(world.store.artifacts.listByRun(world.runId).length, 1);
    const source = world.sourceRoot;
    const workspace = world.store.workspaces.require(world.fixture.workspaceId);
    const target = world.artifacts.handoffTarget(artifact, workspace);
    assert.equal(target.workspaceGeneration, workspace.generation);
    assert.equal(target.artifact.sha256, page.artifact.sha256);
    assert.deepEqual(target.files.toSorted((a, b) => a.path.localeCompare(b.path)), [
      { path: "docs/added.md", before: null, after: sha256OfText("# 新增\n") },
      { path: "edit.txt", before: sha256OfText("old\n"), after: sha256OfText("new\n") },
      { path: "gone.txt", before: sha256OfText("bye\n"), after: null },
    ]);
    const handoff = planWorkspacePatch(target.workspaceRoot, page.page.text);
    assert.equal(applyPatch(handoff, { sourceHandoff: true }).state, "applied");
    assert.equal(readFileSync(join(source, "edit.txt"), "utf8"), "new\n");
    assert.equal(readFileSync(join(source, "docs/added.md"), "utf8"), "# 新增\n");
    assert.equal(existsSync(join(source, "gone.txt")), false);
    assert.equal(readFileSync(join(source, "keep.txt"), "utf8"), "keep\n");
    const next = world.store.workspaces.updateGeneration(workspace.workspaceId, workspace.generation + 1, T3);
    expectCode(() => world.artifacts.handoffTarget(artifact, next), "POLICY_REVOKED");
  } finally {
    world.cleanup();
  }
});

test("自动决定只处理当前完成任务的待批提议，并记录预授权来源", async () => {
  const rejectedPatch = patchBlock([PATCH_BEGIN, "*** Update File: keep.txt", "+denied", PATCH_END]);
  const world = createWorld([PATCH, rejectedPatch].join("\n"));
  const context = {
    canContinue: () => true,
    signal: new AbortController().signal,
    reserveCommandSlot: () => assert.fail("补丁不使用命令执行器"),
  };
  let unexpectedDecisions = 0;
  const unexpected = (): null => { unexpectedDecisions += 1; return null; };
  try {
    await world.service.applyAutomatic(world.runId, unexpected, context);
    await runTurn(world);
    assert.equal(world.store.listOperations(world.runId).length, 2);
    await world.service.applyAutomatic(world.runId, () => null, context);
    await world.service.applyAutomatic(world.runId, unexpected, { ...context, canContinue: () => false });
    assert.ok(world.store.listOperations(world.runId).every(({ state }) => state === "proposed"));
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "old\n");

    await world.service.applyAutomatic(world.runId, (record) =>
      record.targets.some(({ path }) => path === "keep.txt") ? "deny" : "allow_once", context);
    const records = world.store.listOperations(world.runId);
    assert.equal(records.find(({ state }) => state === "applied")?.decisionSource, "static_preauthorization");
    assert.equal(records.find(({ state }) => state === "denied")?.decisionSource, "static_preauthorization");
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "new\n");
    assert.equal(readFileSync(join(world.copyRoot, "keep.txt"), "utf8"), "keep\n");
    await world.service.applyAutomatic(world.runId, unexpected, context);
    assert.deepEqual(world.store.listOperations(world.runId), records);
    assert.equal(unexpectedDecisions, 0, "关闭窗口及已结算记录不会调用自动决策");
  } finally {
    world.cleanup();
  }
});

test("自动批准的补丁在应用前仍核对真实基线，冲突时不写任何目标", async () => {
  const world = createWorld(PATCH);
  try {
    await runTurn(world);
    writeFileSync(join(world.copyRoot, "edit.txt"), "changed after proposal\n");
    await world.service.applyAutomatic(world.runId, () => "allow_once", {
      canContinue: () => true,
      signal: new AbortController().signal,
      reserveCommandSlot: () => assert.fail("补丁不使用命令执行器"),
    });
    const [record] = world.store.listOperations(world.runId);
    assert.equal(record?.state, "failed");
    assert.equal(record?.decisionSource, "static_preauthorization");
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "changed after proposal\n");
    assert.equal(existsSync(join(world.copyRoot, "docs/added.md")), false);
    assert.equal(readFileSync(join(world.copyRoot, "gone.txt"), "utf8"), "bye\n");
  } finally {
    world.cleanup();
  }
});

test("顺序约束：run 进入终态后不能再提议，所以提议必须在 completed 之前落库", async () => {
  const world = createWorld(PATCH);
  try {
    await runTurn(world);
    const run = world.store.runs.require(world.runId);
    assert.equal(run.state, "completed");
    assert.ok(run.backendAttemptId !== null);
    // 用同一 attempt 再提议：命中的是已存在记录（proposed），可以；
    // 但换一个新 run 的 attempt 去提议会被终态 run 拒绝（由 store 层负责）。
    expectCode(
      () =>
        world.store.proposeOperation({
          runId: world.runId,
          attemptId: "att_not-exists",
          serverEpoch: 1,
          kind: "patch_apply",
          targets: [{ path: "edit.txt", baseSha256: null }],
          contentText: `${PATCH_BEGIN}\n*** Update File: edit.txt\n+next\n${PATCH_END}\n`,
          baselineFiles: {},
          policyVersion: "oc10-test-policy",
          expiresAt: "2026-01-01T01:00:00.000Z",
        }),
      "INVALID_ARGUMENT",
    );
  } finally {
    world.cleanup();
  }
});

test("一次性许可：同一条操作不能重复应用，改参也不能复用", async () => {
  const world = createWorld(PATCH);
  try {
    await runTurn(world);
    const proposed = world.store.listOperations(world.runId)[0];
    assert.ok(proposed);
    world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
      apply: true,
    });
    expectCode(() => world.service.applyOperation(proposed.operationId), "REVISION_CONFLICT");
    // payloadHash 不一致（拿别的操作摘要来批准）同样拒绝。
    expectCode(
      () =>
        world.service.approve({
          operationId: proposed.operationId,
          payloadHash: `sha256:${"0".repeat(64)}`,
          expectedRevision: proposed.revision,
        }),
      "IDEMPOTENCY_CONFLICT",
    );
  } finally {
    world.cleanup();
  }
});

test("期限失效：批准后过期不写文件，操作转 cancelled", async () => {
  const world = createWorld(PATCH);
  try {
    await runTurn(world);
    const proposed = world.store.listOperations(world.runId)[0];
    assert.ok(proposed);
    world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
    });
    // 推到超过 15 分钟默认期限。
    world.clock.value = Date.parse(proposed.expiresAt) + 1_000;
    expectCode(() => world.service.applyOperation(proposed.operationId), "APPROVAL_EXPIRED");
    assert.equal(world.store.getOperation(proposed.operationId).state, "cancelled");
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "old\n");
  } finally {
    world.cleanup();
  }
});

test("基线变化：提议后文件被改动，应用拒绝且保持外部内容", async () => {
  const world = createWorld(PATCH);
  try {
    await runTurn(world);
    const proposed = world.store.listOperations(world.runId)[0];
    assert.ok(proposed);
    world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
    });
    writeFileSync(join(world.copyRoot, "edit.txt"), "外部改动\n");
    expectCode(() => world.service.applyOperation(proposed.operationId), "POLICY_REVOKED");
    const settled = world.store.getOperation(proposed.operationId);
    assert.equal(settled.state, "failed");
    assert.match(String(settled.resultText), /^precheck:POLICY_REVOKED$/);
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "外部改动\n");
    assert.equal(existsSync(join(world.copyRoot, "docs/added.md")), false, "失败时其他文件也不写");
  } finally {
    world.cleanup();
  }
});

test("工作区忙碌：应用前重新取得互斥，忙时拒绝且不改文件", async () => {
  const world = createWorld(PATCH);
  try {
    await runTurn(world);
    const proposed = world.store.listOperations(world.runId)[0];
    assert.ok(proposed);
    world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
    });
    world.busy.value = true;
    expectCode(() => world.service.applyOperation(proposed.operationId), "SESSION_BUSY");
    assert.equal(world.store.getOperation(proposed.operationId).state, "approved", "忙碌不是失败：许可仍可稍后应用");
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "old\n");
    // 空闲后可以继续。
    world.busy.value = false;
    const applied = world.service.applyOperation(proposed.operationId);
    assert.equal(applied.state, "applied");
  } finally {
    world.cleanup();
  }
});

test("unknown 收敛：核对实际文件后转 applied，不重放写入", async () => {
  const world = createWorld(PATCH);
  try {
    await runTurn(world);
    const proposed = world.store.listOperations(world.runId)[0];
    assert.ok(proposed);
    world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
    });
    // 模拟「写成功但回执丢失」：文件已变成新内容，状态却被记成 unknown。
    writeFileSync(join(world.copyRoot, "edit.txt"), "new\n");
    mkdirSync(join(world.copyRoot, "docs"), { recursive: true });
    writeFileSync(join(world.copyRoot, "docs/added.md"), "# 新增\n");
    unlinkSync(join(world.copyRoot, "gone.txt"));
    world.store.settleOperation(proposed.operationId, "unknown", "IPC 中断，结果不明");

    const verified = world.service.verifyUnknown(proposed.operationId);
    assert.equal(verified.operation.state, "applied");
    assert.match(verified.conclusion, /收敛为 applied/);
    // 只有仍然是 unknown 才需要核对；已收敛再核对拒绝。
    expectCode(() => world.service.verifyUnknown(proposed.operationId), "REVISION_CONFLICT");
  } finally {
    world.cleanup();
  }
});

test("更换工作副本代际后，同名文件不能作为旧补丁已写入的证据", async () => {
  const world = createWorld(patchBlock([PATCH_BEGIN, "*** Update File: edit.txt", "+new", PATCH_END]));
  try {
    await runTurn(world);
    const [proposal] = world.store.listOperations(world.runId);
    assert.ok(proposal);
    world.service.approve({
      operationId: proposal.operationId, payloadHash: proposal.payloadHash, expectedRevision: proposal.revision,
    });
    world.store.markOperationExecuting(proposal.operationId, "executing", T2);
    const replacement = join(world.baseDir, "replacement-copy");
    mkdirSync(replacement);
    writeFileSync(join(replacement, "edit.txt"), "new\n");
    world.store.workspaces.updateRegistration(world.fixture.workspaceId, {
      copyRoot: replacement, generation: proposal.workspaceGeneration + 1,
    }, T3);

    const verified = world.service.verifyUnknown(proposal.operationId);
    assert.equal(verified.operation.state, "unknown");
    assert.match(verified.conclusion, /代际已改变/);
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "old\n");
  } finally {
    world.cleanup();
  }
});

test("已结算的记录不能被当作新提议回放（补充约束 4）", () => {
  // 需要在 run **未终态** 时验证，否则先被「终态 run」拒绝，测不到回放分支。
  const baseDir = mkdtempSync(join(tmpdir(), "oc10-replay-"));
  const copyRoot = join(baseDir, "copy");
  const artifactsDir = join(baseDir, "artifacts");
  mkdirSync(copyRoot, { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });
  writeFileSync(join(copyRoot, "edit.txt"), "old\n");
  writeFileSync(join(copyRoot, "gone.txt"), "bye\n");
  const clock = { value: Date.parse(T0) };
  const store = BridgeStore.openMemory({ now: () => new Date(clock.value).toISOString() });
  try {
    const fixture = bootstrap(store);
    store.workspaces.setCopyRoot(fixture.workspaceId, copyRoot, T0);
    const admitted = admit(store, fixture, { clientRequestId: "oc10-replay" });
    store.prepareDispatch({
      runId: admitted.run.runId,
      backendSessionId: "oc-backend-1",
      serverEpoch: fixture.serverEpoch,
      at: T1,
    });
    const artifacts = new ArtifactManager(store, artifactsDir, configTemplate().limits);
    const service = new OperationService({
      store,
      artifacts,
      isWorkspaceBusy: () => false,
      policyVersion: "oc10-test-policy",
      now: () => new Date(clock.value).toISOString(),
    });

    const first = service.intakeFromText(admitted.run.runId, PATCH);
    assert.equal(first.accepted.length, 1);
    const proposed = first.accepted[0];
    assert.ok(proposed);
    service.deny({ operationId: proposed.operationId, expectedRevision: proposed.revision });

    // 同一 attempt + 同内容 + 基线未变 → 命中已结算记录，不能当新提议返回。
    const second = service.intakeFromText(admitted.run.runId, PATCH);
    assert.equal(second.accepted.length, 0);
    assert.equal(second.rejected[0]?.reason, "REVISION_CONFLICT");
    assert.equal(store.operations.count(), 1);
  } finally {
    store.close();
    try {
      rmSync(baseDir, { recursive: true, force: true });
    } catch {
      // 同 cleanup：沙箱拒删不影响断言结果。
    }
  }
});

// ---------------------------------------------------------------- 审核修正回归

test("应用窗口：run 未收尾时不写文件，异常收尾后许可作废", () => {
  const world = createWorld(PATCH);
  try {
    world.store.prepareDispatch({
      runId: world.runId,
      backendSessionId: "oc-backend-1",
      serverEpoch: world.fixture.serverEpoch,
      at: T1,
    });
    const proposed = world.service.intakeFromText(world.runId, PATCH).accepted[0];
    assert.ok(proposed);
    // run 还是 starting：批准可以（授权白名单包含未收尾状态），应用必须等 run 收尾。
    world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
    });
    expectCode(() => world.service.applyOperation(proposed.operationId), "SESSION_BUSY");
    assert.equal(world.store.getOperation(proposed.operationId).state, "approved", "未收尾是暂时性冲突，许可保留");
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "old\n");

    // starting → running → stopping → cancelled：run 以取消收尾，窗口关闭。
    world.store.transitionRun(world.runId, "running", { at: T2 });
    world.store.transitionRun(world.runId, "stopping", { at: T3 });
    world.store.transitionRun(world.runId, "cancelled", { at: T3 });
    expectCode(() => world.service.applyOperation(proposed.operationId), "POLICY_REVOKED");
    assert.equal(world.store.getOperation(proposed.operationId).state, "cancelled");
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "old\n");
    assert.equal(existsSync(join(world.copyRoot, "docs/added.md")), false);
  } finally {
    world.cleanup();
  }
});

test("正文与 contentHash 绑定：换掉落库正文但保留原哈希，拒绝执行", async () => {
  const world = createWorld(PATCH);
  try {
    await runTurn(world);
    const proposed = world.store.listOperations(world.runId)[0];
    assert.ok(proposed);
    world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
    });
    // 模拟存储被篡改：正文换成另一份**合法**补丁，content_hash 与 payload_hash 都不动。
    const tampered = `${PATCH_BEGIN}\n*** Update File: edit.txt\n+hacked\n${PATCH_END}\n`;
    world.store.connection.raw
      .prepare("UPDATE operations SET content_text = ? WHERE operation_id = ?")
      .run(tampered, proposed.operationId);

    expectCode(() => world.service.applyOperation(proposed.operationId), "POLICY_REVOKED");
    const settled = world.store.getOperation(proposed.operationId);
    assert.equal(settled.state, "failed");
    assert.equal(settled.resultText, "content_hash_mismatch");
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "old\n");
    assert.equal(existsSync(join(world.copyRoot, "docs/added.md")), false);
  } finally {
    world.cleanup();
  }
});

test("补丁不能改控制面文件：后端配置、MCP 配置、.git 在登记阶段被拒", () => {
  const world = createWorld(PATCH);
  try {
    world.store.prepareDispatch({
      runId: world.runId,
      backendSessionId: "oc-backend-1",
      serverEpoch: world.fixture.serverEpoch,
      at: T1,
    });
    for (const path of ["opencode.json", ".mcp.json", ".git/config"]) {
      const report = world.service.intakeFromText(
        world.runId,
        patchBlock([PATCH_BEGIN, `*** Update File: ${path}`, "+{}", PATCH_END]),
      );
      assert.equal(report.accepted.length, 0, `${path} 不应进入 proposed`);
      assert.equal(report.rejected[0]?.reason, "path_protected", `${path} 的拒绝原因必须是 path_protected`);
    }
    assert.equal(world.store.operations.count(), 0);
  } finally {
    world.cleanup();
  }
});

test("写入后崩溃：执行标记把记录推进到 unknown，重启后能核对收敛", async () => {
  const world = createWorld(PATCH);
  try {
    await runTurn(world);
    const proposed = world.store.listOperations(world.runId)[0];
    assert.ok(proposed);
    world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
    });
    // 模拟「写前落了 executing 标记，进程随即退出」：记录不能停在 approved。
    world.store.markOperationExecuting(proposed.operationId, "executing:crash", T2);
    assert.equal(world.store.getOperation(proposed.operationId).state, "unknown");

    // 文件其实已经写完 → 只读核对收敛为 applied，不重放写入。
    writeFileSync(join(world.copyRoot, "edit.txt"), "new\n");
    mkdirSync(join(world.copyRoot, "docs"), { recursive: true });
    writeFileSync(join(world.copyRoot, "docs/added.md"), "# 新增\n");
    unlinkSync(join(world.copyRoot, "gone.txt"));
    const verified = world.service.verifyUnknown(proposed.operationId);
    assert.equal(verified.operation.state, "applied");
  } finally {
    world.cleanup();
  }
});

test("同工作区有未核对操作时，另一份补丁不允许应用", async () => {
  const twoBlocks = [
    patchBlock([PATCH_BEGIN, "*** Update File: edit.txt", "+new", PATCH_END]),
    patchBlock([PATCH_BEGIN, "*** Update File: keep.txt", "+keep2", PATCH_END]),
  ].join("\n");
  const world = createWorld(twoBlocks);
  try {
    await runTurn(world);
    const operations = world.store.listOperations(world.runId);
    assert.equal(operations.length, 2);
    const editOp = operations.find((item) => item.targets.every((target) => target.path === "edit.txt"));
    const keepOp = operations.find((item) => item.targets.every((target) => target.path === "keep.txt"));
    assert.ok(editOp);
    assert.ok(keepOp);
    for (const operation of [editOp, keepOp]) {
      world.service.approve({
        operationId: operation.operationId,
        payloadHash: operation.payloadHash,
        expectedRevision: operation.revision,
      });
    }
    // 第一笔停在「执行中／结果不明」。
    world.store.markOperationExecuting(editOp.operationId, "executing:crash", T2);

    expectCode(() => world.service.applyOperation(keepOp.operationId), "SESSION_BUSY");
    assert.equal(world.store.getOperation(keepOp.operationId).state, "approved");
    assert.equal(readFileSync(join(world.copyRoot, "keep.txt"), "utf8"), "keep\n");

    // 核对第一笔（文件其实没写）→ failed；之后第二笔可以应用。
    const verified = world.service.verifyUnknown(editOp.operationId);
    assert.equal(verified.operation.state, "failed");
    const applied = world.service.applyOperation(keepOp.operationId);
    assert.equal(applied.state, "applied");
    assert.equal(readFileSync(join(world.copyRoot, "keep.txt"), "utf8"), "keep2\n");
  } finally {
    world.cleanup();
  }
});

test("新增文件根本没创建时，核对识别为「仍为基线」而不是一直 unknown", async () => {
  const addOnly = patchBlock([PATCH_BEGIN, "*** Add File: docs/never.md", "+x", PATCH_END]);
  const world = createWorld(addOnly);
  try {
    await runTurn(world);
    const proposed = world.store.listOperations(world.runId)[0];
    assert.ok(proposed);
    world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
    });
    world.store.markOperationExecuting(proposed.operationId, "executing:crash", T2);
    const verified = world.service.verifyUnknown(proposed.operationId);
    assert.equal(verified.operation.state, "failed");
    assert.match(verified.conclusion, /仍不存在/);
    assert.equal(existsSync(join(world.copyRoot, "docs/never.md")), false);
  } finally {
    world.cleanup();
  }
});

test("部分失败的工件只登记实际写入的文件", async () => {
  const twoFiles = patchBlock([
    PATCH_BEGIN,
    "*** Update File: edit.txt",
    "+new",
    "*** Update File: sub/b.txt",
    "+b-new",
    PATCH_END,
  ]);
  const world = createWorld(twoFiles, { "sub/b.txt": "b-old\n" });
  try {
    await runTurn(world);
    const proposed = world.store.listOperations(world.runId)[0];
    assert.ok(proposed);
    world.service.approve({
      operationId: proposed.operationId,
      payloadHash: proposed.payloadHash,
      expectedRevision: proposed.revision,
    });
    // 子目录只读：第一个文件写得进去，第二个失败。
    chmodSync(join(world.copyRoot, "sub"), 0o500);
    const settled = world.service.applyOperation(proposed.operationId);
    assert.equal(settled.state, "failed");
    assert.match(String(settled.resultText), /已写入 1 个/);
    assert.equal(readFileSync(join(world.copyRoot, "edit.txt"), "utf8"), "new\n");
    assert.equal(readFileSync(join(world.copyRoot, "sub/b.txt"), "utf8"), "b-old\n");

    const meta = world.store.artifacts.listByRun(world.runId).find((item) => item.label === "patch-applied");
    assert.ok(meta, "缺少 patch-applied 工件");
    const page = world.artifacts.read({ artifactId: meta.artifactId, principal: world.fixture.principal });
    assert.match(page.page.text, /W edit\.txt/);
    assert.doesNotMatch(page.page.text, /W sub\/b\.txt/, "没写成的文件不能出现在已写入清单里");
    // diff 同理：没写成的文件连 diff 都不该出现，否则人工核对会以为它已经改了。
    assert.match(page.page.text, /^S sub\/b\.txt$/m, "未写入清单必须列出跳过的文件");
    assert.doesNotMatch(page.page.text, /b\/sub\/b\.txt/, "没写成的文件不能出现在 diff 里");
    assert.match(page.page.text, /b\/edit\.txt/, "写成的文件必须在 diff 里");
    assert.throws(() => planWorkspacePatch(world.copyRoot, page.page.text), { code: "INVALID_ARGUMENT" });
  } finally {
    try {
      chmodSync(join(world.copyRoot, "sub"), 0o700);
    } catch {
      // 目录可能已被清理；恢复权限失败不影响断言。
    }
    world.cleanup();
  }
});

test("历史工件按归属可读，副本出现无归因变化时仅生成诊断 diff", async () => {
  const world = createWorld("普通只读答复");
  try {
    await runTurn(world);
    const ownerId = world.fixture.principal.principalId;
    const legacyPatch = renderWorkspacePatch([{ path: "edit.txt", before: "old\n", after: "new\n" }]);
    const legacy = world.artifacts.recordText({ runId: world.runId, ownerId, name: "workspace-patch", content: legacyPatch });
    assert.ok(legacy);
    assert.equal(world.artifacts.read({ artifactId: legacy.artifactId, principal: world.fixture.principal }).page.text, legacyPatch);
    expectCode(() => world.artifacts.handoffTarget(
      world.store.artifacts.require(legacy.artifactId), world.store.workspaces.require(world.fixture.workspaceId),
    ), "POLICY_REVOKED");

    writeFileSync(join(world.copyRoot, "edit.txt"), "未归因的测试文件内容\n");
    const report = world.artifacts.captureRunArtifacts({ runId: world.runId, ownerId, copyRoot: world.copyRoot, state: "completed" });
    assert.equal(report.artifacts.some(({ label }) => label === "workspace-patch"), false);
    const diff = report.artifacts.find(({ label }) => label === "workspace-diff");
    assert.ok(diff);
    const diagnosis = world.artifacts.read({ artifactId: diff.artifactId, principal: world.fixture.principal }).page.text;
    assert.match(diagnosis, /workspace-patch 不可用/);
    assert.match(diagnosis, /^M edit\.txt$/m);
    assert.equal(readFileSync(join(world.sourceRoot, "edit.txt"), "utf8"), "old\n");
  } finally {
    world.cleanup();
  }
});
