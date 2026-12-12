import assert from "node:assert/strict";
import { test } from "node:test";
import { BridgeStore } from "../../src/storage/index.ts";
import { DaemonApprovalQueue } from "../../src/daemon/approvals.ts";
import type { BackendApprovalRequest } from "../../src/contracts/backend.ts";
import type { Approval } from "../../src/contracts/index.ts";
import { parseReviewVerdict, type ReviewResult } from "../../src/contracts/model-review.ts";

const T0 = "2026-10-23T00:00:00.000Z";
const T_EXP = "2026-10-23T00:05:00.000Z";
const PRINCIPAL_ID = "prn_00000000-0000-4000-8000-000000000001";
const WORKSPACE_ID = "ws_00000000-0000-4000-8000-000000000002";
const SESSION_ID = "ses_00000000-0000-4000-8000-000000000003";
const RUN_ID = "run_00000000-0000-4000-8000-000000000004";

interface World {
  readonly store: BridgeStore;
  readonly queue: DaemonApprovalQueue;
  readonly approval: Approval;
}

function setup(automaticDecision?: ConstructorParameters<typeof DaemonApprovalQueue>[1],
  reviewer?: ConstructorParameters<typeof DaemonApprovalQueue>[3]): World {
  const store = BridgeStore.openMemory({ now: () => T0 });
  store.beginService({ at: T0 });
  store.beginServerInstance({ serviceEpoch: 1, at: T0 });
  store.createWorkspace({ workspaceId: WORKSPACE_ID as never, name: "main", canonicalRoot: "/tmp/oc04-approvals", profiles: ["review"], at: T0 });
  store.createSession({ sessionId: SESSION_ID as never, ownerId: PRINCIPAL_ID as never, workspaceId: WORKSPACE_ID as never, profile: "review", at: T0 });
  store.bindSessionBackend(SESSION_ID as never, "oc-backend-1", 1, T0);
  store.runs.insert({
    runId: RUN_ID as never,
    sessionId: SESSION_ID as never,
    ownerId: PRINCIPAL_ID as never,
    workspaceId: WORKSPACE_ID as never,
    requestId: "req-1",
    requestHash: "sha256:" + "0".repeat(64),
    requestTool: "agent_start",
    profile: "review",
    backendId: "opencode",
    state: "running",
    revision: 2,
    lastEventSeq: 2,
    selectedModel: "minimax/MiniMax-M3.1-Flash",
    deadlineAt: T_EXP,
    createdAt: T0,
    updatedAt: T0,
  });
  store.dispatches.insert({
    attemptId: "att_1",
    runId: RUN_ID as never,
    sessionId: SESSION_ID as never,
    backendSessionId: "oc-backend-1",
    serverEpoch: 1,
    at: T0,
  });
  store.runs.setBackendAttempt(RUN_ID as never, "att_1", T0);
  const approval = store.createApproval({
    runId: RUN_ID as never,
    attemptId: "att_1",
    serverEpoch: 1,
    requestKind: "tool_permission",
    toolName: "bash",
    toolCallId: "call_1",
    argumentsText: "sh ./work.sh",
    targetPaths: [],
    payloadHash: "sha256:" + "a".repeat(64),
    policyVersion: "oc04-controlled-v1",
    expiresAt: reviewer === undefined ? T_EXP : new Date(Date.now() + 60_000).toISOString(),
    at: T0,
  });
  const queue = new DaemonApprovalQueue(store, automaticDecision, undefined, reviewer);
  return { store, queue, approval };
}

test("逐次人工审批忽略匹配的自动规则，并拒绝保存许可", async () => {
  let automaticCalls = 0;
  const { store, queue, approval } = setup(() => {
    automaticCalls++;
    return "allow_once";
  }, { model: "reviewer", review: async () => ({ verdict: "allow", reason: "routine" }) });
  try {
    const request = makeRequest(approval);
    queue.approvalRecorded(approval, request, true);
    const pending = queue.waitForDecision(request);
    const binding = { approvalId: approval.approvalId, serverEpoch: 1, attemptId: "att_1", payloadHash: approval.summary.payloadHash };
    assert.equal(automaticCalls, 0);
    assert.equal(queue.list()[0]?.remember, undefined);
    assert.throws(() => queue.decide({ ...binding, decision: "allow_always" }), { code: "POLICY_REVOKED" });
    queue.decide({ ...binding, decision: "allow_once" });
    assert.deepEqual(await pending, { decision: "allow_once", actor: "operator" });
    assert.throws(() => queue.decide({ ...binding, decision: "allow_once" }), { code: "APPROVAL_DENIED" });
  } finally {
    queue.sweepAll();
    store.close();
  }
});

const candidate = {
  kind: "review", baseline: "baseline",
  descriptor: { operation: "edit", area: "source", beforeBytes: 100, addedBytes: 3, removedBytes: 3, replacements: 1 },
} as const;

function pendingReview() {
  let resolve!: (result: ReviewResult) => void;
  const promise = new Promise<ReviewResult>((done) => { resolve = done; });
  return { promise, resolve };
}

test("规则未命中时，同一个请求先由独立审批决定，审批期间不进入人工列表", async () => {
  const output = pendingReview();
  const { store, queue, approval } = setup(() => candidate, { model: "reviewer", review: () => output.promise });
  try {
    const request = makeRequest(approval);
    queue.approvalRecorded(approval, request);
    const decision = queue.waitForDecision(request);
    assert.deepEqual(queue.list(), []);
    assert.equal(queue.pendingCount(), 0);
    assert.equal(queue.isReviewingOnly(approval.summary.runId), true);
    assert.throws(() => queue.decide({ approvalId: approval.approvalId, serverEpoch: 1, attemptId: "att_1",
      payloadHash: approval.summary.payloadHash, decision: "allow_once" }), { code: "REVISION_CONFLICT" });
    output.resolve({ verdict: "allow", reason: "routine" });
    assert.deepEqual(await decision, { decision: "allow_once", actor: "model_review" });
    assert.equal(store.approvals.require(approval.approvalId).decisionActor, "model_review");
    const audit = store.readEvents(approval.summary.runId, {}).events.find(({ type }) => type === "run.approval_review");
    assert.equal(audit?.payload["payloadHash"], approval.summary.payloadHash);
  } finally {
    queue.sweepAll();
    store.close();
  }
});

test("显式询问优先，并且独立审批无法裁决定时交给原人工队列", async (t) => {
  for (const mode of ["explicit", "invalid", "unavailable", "timeout", "insufficient_context"] as const) {
    await t.test(mode, async () => {
      let calls = 0;
      const { store, queue, approval } = setup(() => mode === "explicit" ? { kind: "ask" } : candidate, {
        model: "reviewer",
        review: async () => {
          calls++;
          return { verdict: "defer", reason: mode === "explicit" ? "invalid" : mode };
        },
      });
      try {
        const request = makeRequest(approval);
        queue.approvalRecorded(approval, request);
        const waiting = queue.waitForDecision(request);
        await new Promise((done) => setImmediate(done));
        assert.equal(calls, mode === "explicit" ? 0 : 1);
        assert.equal(queue.list()[0]?.approvalId, approval.approvalId);
        const audit = store.readEvents(approval.summary.runId, {}).events.find(({ type }) => type === "run.approval_review");
        assert.equal(audit?.payload["reason"], mode === "explicit" ? "explicit_rule" : mode);
        queue.decide({ approvalId: approval.approvalId, serverEpoch: 1, attemptId: "att_1",
          payloadHash: approval.summary.payloadHash, decision: "deny" });
        assert.deepEqual(await waiting, { decision: "deny", actor: "operator" });
      } finally {
        queue.sweepAll();
        store.close();
      }
    });
  }
});

test("取消过程中终止独立审批，迟到的允许不能恢复执行", async () => {
  const output = pendingReview();
  let signal: AbortSignal | undefined;
  const { store, queue, approval } = setup(() => candidate, { model: "reviewer", review: (_operation, _deadline, current) => {
    signal = current;
    return output.promise;
  } });
  try {
    const request = makeRequest(approval);
    queue.approvalRecorded(approval, request);
    const decision = queue.waitForDecision(request);
    queue.sweepRun(approval.summary.runId);
    assert.equal(signal?.aborted, true);
    output.resolve({ verdict: "allow", reason: "routine" });
    assert.deepEqual(await decision, { decision: "channel_lost", actor: "channel_lost" });
    assert.equal(store.approvals.require(approval.approvalId).state, "cancelled");
  } finally {
    store.close();
  }
});

test("审批回复要求精确票据和结构化决定", () => {
  const ticket = "b806cc60-9a3d-4235-805c-87c45cb964fa";
  const answer = { ticket, verdict: "deny", reason: "disproportionate" };
  assert.deepEqual(parseReviewVerdict(JSON.stringify(answer), ticket), { verdict: "deny", reason: "disproportionate" });
  for (const invalid of [
    JSON.stringify({ ...answer, ticket: "e9dafb1e-6c78-4130-aa97-e435aa32b125" }),
    JSON.stringify({ ...answer, command: "ignored" }),
    JSON.stringify({ ...answer, reason: "routine" }),
    "I suggest allowing the operation",
  ]) assert.deepEqual(parseReviewVerdict(invalid, ticket), { verdict: "defer", reason: "invalid" });
});

test("后台规则的允许与拒绝均在唤醒请求前记录为静态决定", async (t) => {
  for (const decision of ["allow_once", "deny"] as const) {
    await t.test(decision, async () => {
      const { store, queue, approval } = setup(() => decision);
      try {
        const request = makeRequest(approval);
        queue.approvalRecorded(approval, request);
        assert.deepEqual(await queue.waitForDecision(request), { decision, actor: "static_preauthorization" });
        const saved = store.approvals.require(approval.approvalId);
        assert.equal(saved.state, decision === "allow_once" ? "approved" : "denied");
        assert.equal(saved.decisionActor, "static_preauthorization");
        assert.equal(queue.pendingCount(), 0);
        assert.deepEqual(await queue.waitForDecision(request), { decision: "channel_lost", actor: "channel_lost" });
      } finally {
        store.close();
      }
    });
  }
});

test("自动许可不能唤醒已失效的后端代际", async () => {
  const { store, queue, approval } = setup(() => "allow_once");
  try {
    const request = makeRequest(approval);
    queue.approvalRecorded(approval, request);
    store.stopServer(1, T0);
    assert.deepEqual(await queue.waitForDecision(request), { decision: "channel_lost", actor: "channel_lost" });
    assert.equal(store.approvals.require(approval.approvalId).state, "expired");
    assert.equal(queue.pendingCount(), 0);
  } finally {
    store.close();
  }
});

test("两个活动 worker 可以各自等待相同的后端请求 ID", async () => {
  const { store, queue, approval: first } = setup();
  try {
    const { serverEpoch } = store.beginServerInstance({ serviceEpoch: 1, at: T0 });
    const workspace = store.createWorkspace({ name: "alt", canonicalRoot: "/tmp/oc04-approvals-alt", profiles: ["review"] });
    const principal = { principalId: first.ownerId, allowedWorkspaces: [workspace.workspaceId], role: "owner" as const };
    const session = store.createSession({ ownerId: principal.principalId, workspaceId: workspace.workspaceId, profile: "review" });
    const backendSessionId = "oc-backend-2";
    store.bindSessionBackend(session.sessionId, backendSessionId, serverEpoch);
    const { run } = store.admitRun({
      principal, sessionId: session.sessionId, toolName: "agent_start", clientRequestId: "req-2",
      serviceEpoch: 1, prompt: "check", deadlineAt: T_EXP, model: "minimax/MiniMax-M3.1-Flash", backend: "opencode",
    });
    const { intent } = store.prepareDispatch({ runId: run.runId, backendSessionId, serverEpoch });
    store.transitionRun(run.runId, "running");
    const second = store.createApproval({
      runId: run.runId, attemptId: intent.attemptId, serverEpoch, requestKind: "tool_permission",
      toolName: "read", toolCallId: first.summary.toolCallId, argumentsText: "seed.txt", targetPaths: [],
      payloadHash: "sha256:" + "b".repeat(64), policyVersion: first.summary.policyVersion, expiresAt: T_EXP,
    });
    queue.approvalRecorded(first, makeRequest(first));
    queue.approvalRecorded(second, makeRequest(second));
    const waitFirst = queue.waitForDecision(makeRequest(first));
    const waitSecond = queue.waitForDecision(makeRequest(second));
    assert.equal(queue.pendingCount(), 2);
    for (const [approval, decision] of [[first, "allow_once"], [second, "deny"]] as const) {
      const { attemptId, payloadHash, serverEpoch } = approval.summary;
      queue.decide({ approvalId: approval.approvalId, decision, attemptId, payloadHash, serverEpoch });
    }
    assert.deepEqual(await Promise.all([waitFirst, waitSecond]), [
      { decision: "allow_once", actor: "operator" }, { decision: "deny", actor: "operator" },
    ]);
  } finally {
    queue.sweepAll();
    store.close();
  }
});

test("decide 携带正确上下文且等待者存在：成功落库并唤醒（阳性对照）", async () => {
  const world = setup();
  try {
    // 与 coordinator 相同的接线顺序：审批落库后先登记映射，再挂起等待。
    world.queue.approvalRecorded(world.approval, makeRequest(world.approval));
    const waiting = world.queue.waitForDecision(makeRequest(world.approval));
    const decided = world.queue.decide({
      approvalId: world.approval.approvalId,
      decision: "allow_once",
      payloadHash: world.approval.summary.payloadHash,
      serverEpoch: 1,
      attemptId: "att_1",
    });
    assert.equal(decided.state, "approved");
    const answer = await waiting;
    assert.deepEqual(answer, { decision: "allow_once", actor: "operator" });
    world.store.close();
  } catch (error) {
    world.store.close();
    throw error;
  }
});

test("改参（payloadHash 不符）拒绝并作废；旧许可不能复用", async () => {
  const world = setup();
  try {
    const waiting = world.queue.waitForDecision(makeRequest(world.approval));
    assert.throws(
      () =>
        world.queue.decide({
          approvalId: world.approval.approvalId,
          decision: "allow_once",
          payloadHash: "sha256:" + "b".repeat(64),
          serverEpoch: 1,
          attemptId: "att_1",
        }),
      (error: unknown) => error instanceof Error && error.message.includes("payloadHash"),
    );
    const answer = await waiting;
    // 落库失败路径：等待者拿到 channel_lost，而不是 allow_once。
    assert.deepEqual(answer, { decision: "channel_lost", actor: "channel_lost" });
    assert.equal(world.store.approvals.get(world.approval.approvalId)?.state, "expired");
    world.store.close();
  } catch (error) {
    world.store.close();
    throw error;
  }
});

test("换代（serverEpoch 不一致）拒绝；attempt 不一致拒绝（各自独立审批，首次失败即作废）", () => {
  // 首次校验失败就会把审批作废：两个拒绝场景各用一份新 setup，避免互相污染。
  {
    const world = setup();
    try {
      assert.throws(
        () =>
          world.queue.decide({
            approvalId: world.approval.approvalId,
            decision: "allow_once",
            payloadHash: world.approval.summary.payloadHash,
            serverEpoch: 2,
            attemptId: "att_1",
          }),
        /serverEpoch/u,
      );
      assert.equal(world.store.approvals.get(world.approval.approvalId)?.state, "expired");
      world.store.close();
    } catch (error) {
      world.store.close();
      throw error;
    }
  }
  {
    const world = setup();
    try {
      assert.throws(
        () =>
          world.queue.decide({
            approvalId: world.approval.approvalId,
            decision: "allow_once",
            payloadHash: world.approval.summary.payloadHash,
            serverEpoch: 1,
            attemptId: "att_2",
          }),
        /attemptId/u,
      );
      assert.equal(world.store.approvals.get(world.approval.approvalId)?.state, "expired");
      world.store.close();
    } catch (error) {
      world.store.close();
      throw error;
    }
  }
});

test("worker 代际已停止：多后端活动实例不会误伤，只有自身失效才拒绝", () => {
  const world = setup();
  try {
    // 另一后端/工作区可以有自己的活动 serverEpoch；决定只看审批绑定的实例。
    const other = world.store.beginServerInstance({ serviceEpoch: 1, backendId: "codebuddy", runDir: null, at: T0 });
    assert.notEqual(other.serverEpoch, 1);
    world.queue.approvalRecorded(world.approval, makeRequest(world.approval));
    const waiting = world.queue.waitForDecision(makeRequest(world.approval));
    world.queue.decide({
      approvalId: world.approval.approvalId,
      decision: "allow_once",
      payloadHash: world.approval.summary.payloadHash,
      serverEpoch: 1,
      attemptId: "att_1",
    });
    void waiting;
    world.store.stopServer(1, T0);
    assert.equal(world.store.approvals.get(world.approval.approvalId)?.state, "approved");

    const stoppedWorld = setup();
    try {
      stoppedWorld.store.stopServer(1, T0);
      stoppedWorld.queue.approvalRecorded(stoppedWorld.approval, makeRequest(stoppedWorld.approval));
      const stoppedWaiting = stoppedWorld.queue.waitForDecision(makeRequest(stoppedWorld.approval));
      assert.throws(
        () =>
          stoppedWorld.queue.decide({
            approvalId: stoppedWorld.approval.approvalId,
            decision: "allow_once",
            payloadHash: stoppedWorld.approval.summary.payloadHash,
            serverEpoch: 1,
            attemptId: "att_1",
          }),
        /代际已失效/u,
      );
      void stoppedWaiting;
      assert.equal(stoppedWorld.store.approvals.get(stoppedWorld.approval.approvalId)?.state, "expired");
    } finally {
      stoppedWorld.store.close();
    }
    world.store.close();
  } catch (error) {
    world.store.close();
    throw error;
  }
});

test("run 已进入 stopping：拒绝决定并立即解除审批等待", async () => {
  const { store, queue, approval } = setup();
  try {
    const request = makeRequest(approval);
    queue.approvalRecorded(approval, request);
    const waiting = queue.waitForDecision(request);
    assert.equal(queue.pendingCount(), 1);

    const runId = approval.summary.runId;
    store.transitionRun(runId, "stopping", { at: T0 });
    assert.equal(store.runs.require(runId).state, "stopping");

    assert.throws(
      () => queue.decide({
        approvalId: approval.approvalId,
        decision: "allow_once",
        payloadHash: approval.summary.payloadHash,
        serverEpoch: approval.summary.serverEpoch,
        attemptId: approval.summary.attemptId,
      }),
      { code: "APPROVAL_EXPIRED", message: /停止/u },
    );
    assert.equal(queue.pendingCount(), 0);
    assert.equal(queue.list().length, 0);
    const settled = store.approvals.require(approval.approvalId);
    assert.equal(settled.state, "cancelled");
    assert.equal(settled.decisionActor, "channel_lost");
    assert.deepEqual(await waiting, { decision: "channel_lost", actor: "channel_lost" });
  } finally {
    queue.sweepAll();
    store.close();
  }
});

test("run 已终结：旧审批不能复活", () => {
  const world = setup();
  try {
    // running → stopping → cancelled（合法链）。
    world.store.transitionRun(RUN_ID as never, "stopping", { at: T0 });
    world.store.transitionRun(RUN_ID as never, "cancelled", { at: T0 });
    assert.throws(
      () =>
        world.queue.decide({
          approvalId: world.approval.approvalId,
          decision: "allow_once",
          payloadHash: world.approval.summary.payloadHash,
          serverEpoch: 1,
          attemptId: "att_1",
        }),
      /复活|终结/u,
    );
    assert.equal(world.store.approvals.get(world.approval.approvalId)?.state, "expired");
    world.store.close();
  } catch (error) {
    world.store.close();
    throw error;
  }
});

test("workspace generation 变化：POLICY_REVOKED 且审批作废", () => {
  const world = setup();
  try {
    world.store.workspaces.updateRegistration(WORKSPACE_ID as never, { generation: 2 }, T0);
    assert.throws(
      () =>
        world.queue.decide({
          approvalId: world.approval.approvalId,
          decision: "allow_once",
          payloadHash: world.approval.summary.payloadHash,
          serverEpoch: 1,
          attemptId: "att_1",
        }),
      /generation/u,
    );
    world.store.close();
  } catch (error) {
    world.store.close();
    throw error;
  }
});

test("同一审批二次决定：第二次报不可复用", async () => {
  const world = setup();
  try {
    world.queue.approvalRecorded(world.approval, makeRequest(world.approval));
    const waiting = world.queue.waitForDecision(makeRequest(world.approval));
    world.queue.decide({
      approvalId: world.approval.approvalId,
      decision: "deny",
      payloadHash: world.approval.summary.payloadHash,
      serverEpoch: 1,
      attemptId: "att_1",
    });
    await waiting;
    assert.throws(
      () =>
        world.queue.decide({
          approvalId: world.approval.approvalId,
          decision: "allow_once",
          payloadHash: world.approval.summary.payloadHash,
          serverEpoch: 1,
          attemptId: "att_1",
        }),
      /pending|复用/u,
    );
    world.store.close();
  } catch (error) {
    world.store.close();
    throw error;
  }
});

function makeRequest(approval: Approval): BackendApprovalRequest {
  return {
    requestKind: "tool_permission",
    toolName: approval.summary.toolName,
    toolCallId: approval.summary.toolCallId,
    attemptId: approval.summary.attemptId,
    serverEpoch: approval.summary.serverEpoch,
    backendRequestId: "per_test0001",
    argumentsText: approval.summary.argumentsText,
    targetPaths: approval.summary.targetPaths,
    expiresAt: approval.summary.expiresAt,
  };
}
