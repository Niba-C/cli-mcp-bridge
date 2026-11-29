/**
 * OC-10-02 操作记录测试：提议、幂等、授权、失效、执行回执。
 *
 * 本阶段的 store 方法**只写数据库**：不触碰工作副本，也不执行命令。
 * 因此这里验证的是「内容冻结、许可一次性、代际绑定」这三件事，
 * 而不是写入结果——写入属 OC-10-03。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import { OperationRejectedError, recomputeOperationPayloadHash } from "../../src/contracts/operation.ts";
import { BridgeStore } from "../../src/storage/index.ts";
import {
  OTHER_PRINCIPAL,
  T1,
  T2,
  T3,
  T4,
  T5,
  admit,
  bootstrap,
  type Fixture,
} from "../helpers/storage-fixture.ts";

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof ZBridgeError && error.code === code);
}

const SHA_A = `sha256:${"a".repeat(64)}`;
const SHA_B = `sha256:${"b".repeat(64)}`;

interface Prepared {
  readonly store: BridgeStore;
  readonly fixture: Fixture;
  readonly runId: ReturnType<typeof admit>["run"]["runId"];
  readonly attemptId: string;
}

function prepare(clientRequestId = "op-1"): Prepared {
  const store = BridgeStore.openMemory();
  const fixture = bootstrap(store);
  const admitted = admit(store, fixture, { clientRequestId });
  const prepared = store.prepareDispatch({
    runId: admitted.run.runId,
    backendSessionId: "oc-backend-1",
    serverEpoch: fixture.serverEpoch,
    at: T1,
  });
  return { store, fixture, runId: admitted.run.runId, attemptId: prepared.intent.attemptId };
}

function proposal(ctx: Prepared, overrides: Partial<Parameters<BridgeStore["proposeOperation"]>[0]> = {}) {
  return {
    runId: ctx.runId,
    attemptId: ctx.attemptId,
    serverEpoch: ctx.fixture.serverEpoch,
    kind: "patch_apply" as const,
    targets: [{ path: "README.md", baseSha256: SHA_A }],
    contentText: "--- a/README.md\n+++ b/README.md\n@@\n-old\n+new\n",
    baselineFiles: { "README.md": SHA_A },
    policyVersion: "oc10-test",
    expiresAt: T5,
    at: T2,
    ...overrides,
  };
}

test("提议只写库：内容冻结、摘要由服务端复算、初始状态 proposed", () => {
  const ctx = prepare();
  try {
    const op = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
    assert.equal(op.state, "proposed");
    assert.equal(op.decisionSource, null);
    assert.equal(op.approvedAt, null);
    assert.equal(op.appliedAt, null);
    assert.equal(op.backendId, "opencode");
    assert.equal(op.workspaceGeneration, ctx.fixture.session.workspaceGeneration);
    assert.equal(op.serverEpoch, ctx.fixture.serverEpoch);
    assert.deepEqual(op.targets, [{ path: "README.md", baseSha256: SHA_A }]);
    // 内容与摘要都可复算：contentHash 是正文的 sha256，payloadHash 绑定归属与代际。
    assert.match(op.contentHash, /^sha256:[0-9a-f]{64}$/);
    assert.match(op.payloadHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(ctx.store.operations.count(), 1);
    // 没有任何文件被触碰：store 不持有工作副本路径，也没有写入痕迹可查。
    assert.equal(op.resultText, null);
  } finally {
    ctx.store.close();
  }
});

test("同一次派发 + 同一内容重复提议回放原记录，内容变化才新建", () => {
  const ctx = prepare("op-idem");
  try {
    const first = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
    const second = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
    assert.equal(second.operationId, first.operationId);
    assert.equal(ctx.store.operations.count(), 1);

    const changed = ctx.store.proposeOperation(
      proposal(ctx, { contentText: "--- a/README.md\n+++ b/README.md\n@@\n-old\n+changed\n" }),
      ctx.fixture.principal,
    );
    assert.notEqual(changed.operationId, first.operationId, "内容变了就是另一条操作");
    assert.equal(ctx.store.operations.count(), 2);
  } finally {
    ctx.store.close();
  }
});

test("授权一次性：operator 批准后不可重复，拒绝后不可再批准", () => {
  const ctx = prepare("op-decide");
  try {
    const first = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
    const approved = ctx.store.approveOperation(first.operationId, "operator", { at: T3 });
    assert.equal(approved.state, "approved");
    assert.equal(approved.decisionSource, "operator");
    assert.equal(approved.approvedAt, T3);
    assert.equal(approved.revision, 2);

    expectCode(() => ctx.store.approveOperation(first.operationId, "operator", { at: T3 }), "REVISION_CONFLICT");
    expectCode(() => ctx.store.denyOperation(first.operationId, "operator", T3), "REVISION_CONFLICT");

    const second = ctx.store.proposeOperation(
      proposal(ctx, { contentText: "diff-2" }),
      ctx.fixture.principal,
    );
    const denied = ctx.store.denyOperation(second.operationId, "operator", T3);
    assert.equal(denied.state, "denied");
    assert.equal(denied.decisionSource, "operator");
    expectCode(() => ctx.store.approveOperation(second.operationId, "operator", { at: T3 }), "REVISION_CONFLICT");
  } finally {
    ctx.store.close();
  }
});

test("过期后不能批准，且落盘为 product_expiry 而不是用户拒绝", () => {
  const ctx = prepare("op-expire");
  try {
    const op = ctx.store.proposeOperation(proposal(ctx, { expiresAt: T3 }), ctx.fixture.principal);
    expectCode(() => ctx.store.approveOperation(op.operationId, "operator", { at: T4 }), "APPROVAL_EXPIRED");
    const expired = ctx.store.getOperation(op.operationId);
    assert.equal(expired.state, "expired");
    assert.equal(expired.decisionSource, "product_expiry", "产品侧失效不能记成 operator");
  } finally {
    ctx.store.close();
  }
});

test("工作区换代后旧提议不能执行", () => {
  const ctx = prepare("op-generation");
  try {
    const op = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
    ctx.store.workspaces.updateRegistration(ctx.fixture.workspaceId, { generation: 2 }, T3);
    expectCode(() => ctx.store.approveOperation(op.operationId, "operator", { at: T3 }), "POLICY_REVOKED");
    assert.equal(ctx.store.getOperation(op.operationId).state, "proposed", "拒绝执行但不清除提议");
  } finally {
    ctx.store.close();
  }
});

test("越界路径与超限内容在落库前被拒", () => {
  const ctx = prepare("op-reject");
  try {
    assert.throws(
      () =>
        ctx.store.proposeOperation(
          proposal(ctx, { targets: [{ path: "../escape.txt", baseSha256: null }], baselineFiles: {} }),
          ctx.fixture.principal,
        ),
      (error: unknown) => error instanceof OperationRejectedError && error.reason === "path_traversal",
    );
    assert.throws(
      () =>
        ctx.store.proposeOperation(
          proposal(ctx, { targets: [{ path: "/etc/passwd", baseSha256: null }], baselineFiles: {} }),
          ctx.fixture.principal,
        ),
      (error: unknown) => error instanceof OperationRejectedError && error.reason === "path_absolute",
    );
    assert.equal(ctx.store.operations.count(), 0, "被拒的提议不留行");
  } finally {
    ctx.store.close();
  }
});

test("执行回执：applied 记时间，unknown 阻塞且需人工收敛", () => {
  const ctx = prepare("op-settle");
  try {
    const appliedOp = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
    ctx.store.approveOperation(appliedOp.operationId, "operator", { at: T3 });
    const applied = ctx.store.settleOperation(appliedOp.operationId, "applied", "3 files written", T4);
    assert.equal(applied.state, "applied");
    assert.equal(applied.appliedAt, T4);
    assert.equal(applied.resultText, "3 files written");
    expectCode(() => ctx.store.settleOperation(appliedOp.operationId, "applied", null, T5), "REVISION_CONFLICT");

    const unknownOp = ctx.store.proposeOperation(
      proposal(ctx, { contentText: "diff-unknown" }),
      ctx.fixture.principal,
    );
    ctx.store.approveOperation(unknownOp.operationId, "operator", { at: T3 });
    const unknown = ctx.store.settleOperation(unknownOp.operationId, "unknown", "写入中断，范围待核对", T4);
    assert.equal(unknown.state, "unknown");
    // unknown 不能被重复登记，也不自动重放；只能由核对者收敛。
    expectCode(() => ctx.store.settleOperation(unknownOp.operationId, "unknown", null, T5), "REVISION_CONFLICT");
    const settled = ctx.store.settleOperation(unknownOp.operationId, "applied", "核对后确认已写入", T5);
    assert.equal(settled.state, "applied");
  } finally {
    ctx.store.close();
  }
});

test("终态 run 不能提议；他人 run 一律 NOT_FOUND", () => {
  const ctx = prepare("op-scope");
  try {
    expectCode(
      () => ctx.store.proposeOperation(proposal(ctx), OTHER_PRINCIPAL),
      "NOT_FOUND",
    );
    ctx.store.transitionRun(ctx.runId, "starting", { at: T2 });
    ctx.store.transitionRun(ctx.runId, "running", { at: T2 });
    ctx.store.transitionRun(ctx.runId, "stopping", { at: T2 });
    ctx.store.transitionRun(ctx.runId, "cancelled", { at: T3 });
    expectCode(() => ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal), "INVALID_ARGUMENT");
  } finally {
    ctx.store.close();
  }
});

test("平台原生放行可单独记录，不与 operator 混同", () => {
  const ctx = prepare("op-platform");
  try {
    const op = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
    const approved = ctx.store.approveOperation(op.operationId, "platform_native", { at: T3 });
    assert.equal(approved.decisionSource, "platform_native");
    assert.notEqual(approved.decisionSource, "operator", "平台自动放行不能冒充人工批准");
  } finally {
    ctx.store.close();
  }
});

test("旧库升级后旧审批仍可读、新来源可写、非法来源被 CHECK 拒绝", () => {
  const ctx = prepare("op-legacy");
  try {
    // 走真实 createApproval + operator 决策，确认 v6 重建表后原有路径不变。
    const approval = ctx.store.createApproval({
      runId: ctx.runId,
      attemptId: ctx.attemptId,
      serverEpoch: ctx.fixture.serverEpoch,
      requestKind: "tool_permission",
      toolName: "bash",
      toolCallId: "call-legacy",
      argumentsText: "ls",
      targetPaths: [],
      payloadHash: `sha256:${"c".repeat(64)}`,
      policyVersion: "oc10-test",
      expiresAt: T5,
      at: T2,
    });
    const decided = ctx.store.recordLocalApprovalDecision(approval.approvalId, "allow_once", T3);
    assert.equal(decided.decisionActor, "operator");
    // 表结构允许平台来源写入（OC-10-04 接通后才真正产生这类记录）。
    assert.throws(
      () =>
        ctx.store.connection.raw
          .prepare("UPDATE approvals SET decision_actor = ? WHERE approval_id = ?")
          .run("model_says_yes", approval.approvalId),
      /CHECK constraint failed/,
    );
    assert.doesNotThrow(() =>
      ctx.store.connection.raw
        .prepare("UPDATE approvals SET decision_actor = ? WHERE approval_id = ?")
        .run("platform_native", approval.approvalId),
    );
  } finally {
    ctx.store.close();
  }
});

// ---------------------------------------------------------------- 修正轮回归
//
// 2026-11-10 审核复现的缺陷（阶段 02 修正轮，两批）。用例分别锁定：
// 1. 授权窗口按**白名单**判断 run 状态（修正轮二）：`completed` 必须可批准
//    （「生成结束→人工批准→应用」），`stopping`（非终态）必须拒绝；
// 2. 契约里 `approved → cancelled` 这条边必须真的可用，且作废后不可回退；
// 3. `payloadHash` 必须能由落库记录逐字重算（规范化先于哈希）。
//
// 修正轮一曾按「是否终态」判断，两个方向都判反了（completed 被拒、stopping 被放行），
// 由「修正轮二」用例守住正确边界。

test("修正轮二（授权窗口）：completed run 仍可批准——「生成结束→人工批准→应用」不被掐断", () => {
  const ctx = prepare("op-fix2-completed");
  try {
    // 对照：run 还在 running 时可批准（白名单内的进行中状态）。
    const running = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
    ctx.store.transitionRun(ctx.runId, "starting", { at: T2 });
    ctx.store.transitionRun(ctx.runId, "running", { at: T2 });
    assert.equal(ctx.store.approveOperation(running.operationId, "operator", { at: T3 }).state, "approved");

    // 主流程：生成正常结束（draining → completed）后，补丁仍等人工批准。
    const afterComplete = ctx.store.proposeOperation(
      proposal(ctx, { contentText: "diff-after-complete" }),
      ctx.fixture.principal,
    );
    ctx.store.transitionRun(ctx.runId, "draining", { at: T3 });
    ctx.store.completeRunWithResult(ctx.runId, {}, { at: T3 });
    assert.equal(ctx.store.runs.require(ctx.runId).state, "completed", "测试前置：run 应正常完成");
    const approved = ctx.store.approveOperation(afterComplete.operationId, "operator", { at: T4 });
    assert.equal(approved.state, "approved", "completed run 的提议必须仍可批准");
    assert.equal(approved.decisionSource, "operator");
    assert.equal(approved.approvedAt, T4);
  } finally {
    ctx.store.close();
  }
});

test("修正轮二（授权窗口）：completed 之后期限与代际校验仍在", () => {
  const ctx = prepare("op-fix2-completed-keeps-guards");
  try {
    const expiring = ctx.store.proposeOperation(
      proposal(ctx, { contentText: "diff-expiring", expiresAt: T3 }),
      ctx.fixture.principal,
    );
    const stale = ctx.store.proposeOperation(
      proposal(ctx, { contentText: "diff-stale" }),
      ctx.fixture.principal,
    );
    ctx.store.transitionRun(ctx.runId, "starting", { at: T2 });
    ctx.store.transitionRun(ctx.runId, "running", { at: T2 });
    ctx.store.transitionRun(ctx.runId, "draining", { at: T3 });
    ctx.store.completeRunWithResult(ctx.runId, {}, { at: T3 });

    // 期限：completed 放行的是状态判定，不是过期判定。
    expectCode(() => ctx.store.approveOperation(expiring.operationId, "operator", { at: T4 }), "APPROVAL_EXPIRED");

    // 代际：workspace 换代后旧提议仍不可执行。
    ctx.store.workspaces.updateRegistration(ctx.fixture.workspaceId, { generation: 2 }, T4);
    expectCode(() => ctx.store.approveOperation(stale.operationId, "operator", { at: T4 }), "POLICY_REVOKED");
    assert.equal(ctx.store.getOperation(stale.operationId).state, "proposed", "拒绝执行但不清除提议");
  } finally {
    ctx.store.close();
  }
});

for (const { label, path } of [
  { label: "stopping（停止请求已发出，非终态）", path: ["starting", "running", "stopping"] },
  { label: "cancelled", path: ["starting", "running", "stopping", "cancelled"] },
  { label: "failed", path: ["starting", "failed"] },
  { label: "timed_out", path: ["starting", "running", "stopping", "timed_out"] },
] as const) {
  test(`修正轮二（授权窗口）：${label} 的 run 拒绝新授权`, () => {
    const ctx = prepare(`op-fix2-${path[path.length - 1]}`);
    try {
      const op = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
      for (const state of path) {
        const step = ctx.store.transitionRun(ctx.runId, state, { at: T2 });
        assert.equal(step.accepted, true, `测试前置：run 应能进入 ${state}`);
      }

      assert.throws(
        () => ctx.store.approveOperation(op.operationId, "operator", { at: T3 }),
        (error: unknown) =>
          error instanceof ZBridgeError &&
          error.code === "POLICY_REVOKED" &&
          (error.details as { runState?: string } | undefined)?.runState === path[path.length - 1],
      );
      const kept = ctx.store.getOperation(op.operationId);
      assert.equal(kept.state, "proposed", "被拒的授权不得改状态");
      assert.equal(kept.decisionSource, null);
      assert.equal(kept.approvedAt, null);
      assert.equal(kept.revision, 1, "被拒的授权不得推进 revision");
    } finally {
      ctx.store.close();
    }
  });
}

test("修正轮 2：已批准的操作可作废；作废后不可执行、不可回退", () => {
  const ctx = prepare("op-fix-cancel-approved");
  try {
    const op = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
    ctx.store.approveOperation(op.operationId, "operator", { at: T3 });

    const cancelled = ctx.store.expireOperation(op.operationId, {
      at: T4,
      actor: "channel_lost",
      cancel: true,
    });
    assert.equal(cancelled.state, "cancelled", "approved → cancelled 必须真的可用");
    assert.equal(cancelled.decisionSource, "channel_lost", "作废来源不能记成 operator");
    assert.equal(cancelled.approvedAt, T3, "曾被授权的事实必须保留");
    assert.equal(cancelled.revision, 3);

    // 作废后许可不可再被消费，也不能被重新授权或重复作废。
    expectCode(() => ctx.store.settleOperation(op.operationId, "applied", null, T5), "REVISION_CONFLICT");
    expectCode(() => ctx.store.approveOperation(op.operationId, "operator", { at: T5 }), "REVISION_CONFLICT");
    expectCode(() => ctx.store.expireOperation(op.operationId, { at: T5, cancel: true }), "REVISION_CONFLICT");
    expectCode(() => ctx.store.settleOperation(op.operationId, "unknown", null, T5), "REVISION_CONFLICT");
    assert.equal(ctx.store.getOperation(op.operationId).state, "cancelled");
  } finally {
    ctx.store.close();
  }
});

test("修正轮 2b：未授权可作废；已应用的操作不能作废", () => {
  const ctx = prepare("op-fix-cancel-scope");
  try {
    const fresh = ctx.store.proposeOperation(proposal(ctx), ctx.fixture.principal);
    const cancelledFresh = ctx.store.expireOperation(fresh.operationId, { at: T3, cancel: true });
    assert.equal(cancelledFresh.state, "cancelled");
    assert.equal(cancelledFresh.approvedAt, null, "从未授权过，approvedAt 保持 null");

    const done = ctx.store.proposeOperation(
      proposal(ctx, { contentText: "diff-applied" }),
      ctx.fixture.principal,
    );
    ctx.store.approveOperation(done.operationId, "operator", { at: T3 });
    ctx.store.settleOperation(done.operationId, "applied", "written", T4);
    expectCode(() => ctx.store.expireOperation(done.operationId, { at: T5, cancel: true }), "REVISION_CONFLICT");
    assert.equal(ctx.store.getOperation(done.operationId).state, "applied");
  } finally {
    ctx.store.close();
  }
});

test("修正轮 3：policyVersion 先规范化再哈希，记录可逐字重算 payloadHash", () => {
  const ctx = prepare("op-fix-hash-policy");
  try {
    const op = ctx.store.proposeOperation(
      proposal(ctx, { policyVersion: "  oc10-test  " }),
      ctx.fixture.principal,
    );
    assert.equal(op.policyVersion, "oc10-test", "落库值为规范化后的版本");
    assert.equal(
      recomputeOperationPayloadHash(op),
      op.payloadHash,
      "落库字段必须能重算出记录的 payloadHash",
    );

    // 带空白重试与规范化后重试必须命中同一条记录（旧实现会多出一条）。
    const again = ctx.store.proposeOperation(
      proposal(ctx, { policyVersion: "oc10-test" }),
      ctx.fixture.principal,
    );
    assert.equal(again.operationId, op.operationId);
    assert.equal(ctx.store.operations.count(), 1);

    // 版本语义真的变了就是另一条：规范化不能把不同策略抹平成同一条。
    const other = ctx.store.proposeOperation(
      proposal(ctx, { policyVersion: "oc10-test-2" }),
      ctx.fixture.principal,
    );
    assert.notEqual(other.operationId, op.operationId);
    assert.notEqual(other.payloadHash, op.payloadHash);
    assert.equal(recomputeOperationPayloadHash(other), other.payloadHash);
  } finally {
    ctx.store.close();
  }
});

test("修正轮 3b：targets 按 path 排序落库，顺序不同不算新操作", () => {
  const ctx = prepare("op-fix-hash-targets");
  try {
    // 首次提议故意用逆序输入：落库顺序必须与哈希输入一致，否则记录无法重算摘要。
    const unsorted = ctx.store.proposeOperation(
      proposal(ctx, {
        targets: [
          { path: "docs/b.md", baseSha256: SHA_B },
          { path: "README.md", baseSha256: SHA_A },
        ],
        baselineFiles: { "docs/b.md": SHA_B, "README.md": SHA_A },
      }),
      ctx.fixture.principal,
    );
    assert.deepEqual(
      unsorted.targets.map((target) => target.path),
      ["README.md", "docs/b.md"],
      "落库顺序固定为 path 升序",
    );
    assert.equal(recomputeOperationPayloadHash(unsorted), unsorted.payloadHash);

    const sorted = ctx.store.proposeOperation(
      proposal(ctx, {
        targets: [
          { path: "README.md", baseSha256: SHA_A },
          { path: "docs/b.md", baseSha256: SHA_B },
        ],
        baselineFiles: { "README.md": SHA_A, "docs/b.md": SHA_B },
      }),
      ctx.fixture.principal,
    );
    assert.equal(sorted.operationId, unsorted.operationId, "同一组目标换个顺序不是新操作");
    assert.equal(sorted.payloadHash, unsorted.payloadHash);
    assert.equal(ctx.store.operations.count(), 1);
  } finally {
    ctx.store.close();
  }
});
