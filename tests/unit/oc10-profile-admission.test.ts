import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { FakeBackend } from "../../src/backend/fake/index.ts";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import { newId } from "../../src/contracts/ids.ts";
import type { RunState } from "../../src/contracts/run.ts";
import { DaemonApprovalQueue } from "../../src/daemon/approvals.ts";
import { Scheduler, type CompletedRunContext, type RuntimeHandle, type SchedulerOptions } from "../../src/daemon/scheduler.ts";
import { BridgeStore } from "../../src/storage/index.ts";
import { admit, bootstrap } from "../helpers/storage-fixture.ts";

const prompt = "处理文本";
const model = "minimax/MiniMax-M3.1-Flash";

function setup(
  t: TestContext,
  gate?: SchedulerOptions["assertProfileAllowed"],
  overrides: Partial<Pick<SchedulerOptions, "onCompleted" | "assertAutomaticOperationsAllowed" | "limits">> = {},
  captureArtifacts?: SchedulerOptions["runtime"]["captureArtifacts"],
) {
  const store = BridgeStore.openMemory();
  const fixture = bootstrap(store);
  const workspace = store.workspaces.setCopyRoot(fixture.workspaceId, "/tmp/oc02-copy", store.now());
  const prompts: string[] = [];
  const handle: RuntimeHandle = {
    workspaceId: workspace.workspaceId,
    workspaceGeneration: workspace.generation,
    backendId: "opencode",
    serverEpoch: fixture.serverEpoch,
    adapter: Object.assign(new FakeBackend({ scenario: "happy-path" }), {
      isWorkerAlive: false,
      workerPid: null,
      ownedProcessIds: () => [],
    }),
    coordinator: {
      async run(input) {
        prompts.push(input.prompt);
        store.transitionRun(input.runId, "cancelled");
      },
      async stop() { throw new Error("unexpected stop"); },
    },
  };
  const scheduler = new Scheduler({
    store,
    approvals: new DaemonApprovalQueue(store),
    principalId: fixture.principal.principalId,
    backendSelection: { defaultBackendId: () => "opencode", assertBackendSelectable: () => undefined },
    assertProfileAllowed: gate,
    runtime: {
      ensure: async () => handle,
      prepareSession: async () => undefined,
      onRunSettled: () => undefined,
      captureArtifacts,
      closeAll: async () => undefined,
    },
    limits: { activeRuns: 1, queueTtlMs: 1_000, runTimeoutMs: 10_000, queueCapacity: 5, stopGraceMs: 50 },
    patchPrompt: "补丁协议",
    ...overrides,
  });
  t.after(async () => {
    await scheduler.shutdown();
    store.close();
  });
  return { store, fixture, workspace, scheduler, prompts, handle };
}

function hasCode(code: string): (error: unknown) => boolean {
  return (error) => error instanceof ZBridgeError && error.code === code;
}

test("默认拒绝 edit，旧回执允许重放原 profile", (t) => {
  const { store, scheduler, fixture, workspace } = setup(t);
  const start = { prompt, model, workspaceSlug: workspace.name };
  assert.throws(() => scheduler.submit({ ...start, clientRequestId: "closed-edit", profile: "edit" }), hasCode("PROFILE_NOT_ALLOWED"));
  assert.throws(() => scheduler.submit({ ...start, clientRequestId: "closed-auto", automaticOperations: { patch: true } }), hasCode("PROFILE_NOT_ALLOWED"));
  assert.equal(store.sessions.listByOwner(fixture.principal.principalId).length, 1);
  assert.throws(
    () => scheduler.submit({ ...start, clientRequestId: "switch-edit", sessionId: fixture.session.sessionId, profile: "edit" }),
    hasCode("PROFILE_NOT_ALLOWED"),
  );

  const receipt = admit(store, fixture, { clientRequestId: "legacy", prompt, model });
  assert.equal(scheduler.submit({ ...start, clientRequestId: "legacy", profile: "review" }).runId, receipt.run.runId);
  assert.throws(() => scheduler.submit({ ...start, clientRequestId: "legacy", profile: "edit" }), hasCode("IDEMPOTENCY_CONFLICT"));
  assert.equal(store.runs.countAll(), 1);
});

test("取消关闭 worker 导致传输异常时等待进程树确认", async (t) => {
  const { store, scheduler, workspace, handle } = setup(t);
  let signalEntered!: () => void;
  let closeTransport!: (error: Error) => void;
  let confirmExit!: () => void;
  const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
  const transport = new Promise<void>((_resolve, reject) => { closeTransport = reject; });
  const confirmed = new Promise<void>((resolve) => { confirmExit = resolve; });
  handle.coordinator.run = async ({ runId }) => {
    store.transitionRun(runId, "starting");
    store.transitionRun(runId, "running");
    signalEntered();
    await transport;
  };
  handle.coordinator.stop = async ({ runId }) => {
    store.transitionRun(runId, "stopping");
    closeTransport(new Error("worker 进程提前退出"));
    await confirmed;
    store.transitionRun(runId, "cancelled");
    return { confirmed: true, method: "process_tree", settledAt: store.now(), detail: "进程树已退出" };
  };
  const { runId } = scheduler.submit({ prompt, model, workspaceSlug: workspace.name, clientRequestId: "stop-worker" });
  await entered;
  const stopped = scheduler.stop({ runId, intent: "cancel" });
  try {
    await setImmediate();
    assert.equal(store.runs.require(runId).state, "stopping");
  } finally {
    confirmExit();
    assert.equal((await stopped).state, "cancelled");
  }
});

test("正常返回的执行等待停止确认后才核对工作副本", async (t) => {
  const states: RunState[] = [];
  const { store, scheduler, workspace, handle } = setup(t, undefined, {}, (runId) => {
    states.push(store.runs.require(runId).state);
  });
  let runStarted!: () => void;
  let finishRun!: () => void;
  let confirmStop!: () => void;
  const started = new Promise<void>((resolve) => { runStarted = resolve; });
  const returning = new Promise<void>((resolve) => { finishRun = resolve; });
  const stopping = new Promise<void>((resolve) => { confirmStop = resolve; });
  handle.coordinator.run = async ({ runId }) => {
    store.transitionRun(runId, "starting");
    store.transitionRun(runId, "running");
    runStarted();
    await returning;
  };
  handle.coordinator.stop = async ({ runId }) => {
    store.transitionRun(runId, "stopping");
    finishRun();
    await stopping;
    store.transitionRun(runId, "cancelled");
    return { confirmed: true, method: "protocol", settledAt: store.now(), detail: "synthetic confirmation" };
  };
  const { runId } = scheduler.submit({ prompt, model, workspaceSlug: workspace.name, clientRequestId: "stop-reconciliation" });
  await started;
  const stop = scheduler.stop({ runId, intent: "cancel" });
  try {
    await setImmediate();
    assert.deepEqual(states, []);
  } finally {
    confirmStop();
    assert.equal((await stop).state, "cancelled");
  }
  await setImmediate();
  assert.deepEqual(states, ["cancelled"]);
});

test("已完成任务在后续排队任务之前取得自动命令执行槽", async (t) => {
  let entered!: (context: CompletedRunContext) => void;
  let finishCommand!: () => void;
  const ready = new Promise<CompletedRunContext>((resolve) => { entered = resolve; });
  const command = new Promise<void>((resolve) => { finishCommand = resolve; });
  const order: string[] = [];
  const { store, scheduler, workspace, handle } = setup(t, undefined, {
    async onCompleted(runId, context) {
      entered(context);
      const release = context.reserveCommandSlot(runId, newId("operation"));
      order.push("automatic command");
      await command;
      order.push("command settled");
      release(true);
    },
  });

  const input = { prompt, model, workspaceSlug: workspace.name };
  const first = scheduler.submit({ ...input, clientRequestId: "automatic-command" });
  handle.coordinator.run = async ({ runId }) => {
    if (runId === first.runId) {
      store.transitionRun(runId, "starting");
      store.transitionRun(runId, "running");
      store.transitionRun(runId, "draining");
      store.completeRunWithResult(runId, {});
      return;
    }
    order.push("next run");
    store.transitionRun(runId, "cancelled");
  };
  const next = scheduler.submit({ ...input, clientRequestId: "queued-after-command" });
  assert.equal(next.queued, true);
  const context = await ready;
  try {
    assert.deepEqual(order, ["automatic command"]);
    assert.equal(store.runs.require(first.runId).state, "completed");
    assert.equal(store.runs.require(next.runId).state, "queued");
    assert.throws(() => context.reserveCommandSlot(next.runId, newId("operation")), hasCode("SESSION_BUSY"));
    assert.throws(() => scheduler.reserveCommandSlot(first.runId, newId("operation")), hasCode("SESSION_BUSY"));
  } finally {
    finishCommand();
  }
  assert.equal(await scheduler.waitForCompletion(next.runId, 1_000), "cancelled");
  assert.deepEqual(order, ["automatic command", "command settled", "next run"]);
  assert.equal(context.canContinue(), false);
});

test("人工命令独占所属副本，另一个副本继续派发，阻塞队列按期限收敛", async (t) => {
  const { store, scheduler, workspace, handle, prompts } = setup(t, undefined, {
    limits: { activeRuns: 2, queueTtlMs: 50, runTimeoutMs: 10_000, queueCapacity: 5, stopGraceMs: 50 },
  });
  const other = store.createWorkspace({ name: "other", canonicalRoot: "/tmp/oc02-other", profiles: ["review"] });
  store.workspaces.setCopyRoot(other.workspaceId, "/tmp/oc02-other-copy", store.now());
  handle.coordinator.run = async ({ runId, prompt }) => {
    prompts.push(prompt);
    store.transitionRun(runId, "starting");
    store.transitionRun(runId, "running");
    store.transitionRun(runId, "draining");
    store.completeRunWithResult(runId, {});
  };
  const start = (workspaceSlug: string, clientRequestId: string) => scheduler.submit({
    workspaceSlug, clientRequestId, model, prompt: clientRequestId,
  });

  const finished = start(workspace.name, "command-owner");
  assert.equal(await scheduler.waitForCompletion(finished.runId, 1_000), "completed");
  await setImmediate();
  const slot = { operationId: newId("operation"), runId: finished.runId, workspaceId: workspace.workspaceId,
    workspaceGeneration: workspace.generation };
  const release = scheduler.reserveCommandSlot(finished.runId, slot.operationId);
  try {
    assert.equal(scheduler.isWorkspaceBusy(workspace.workspaceId), true);
    assert.equal(scheduler.isWorkspaceBusy(workspace.workspaceId, finished.runId), true, "有命令运行时不可叠加补丁");
    assert.throws(() => scheduler.reserveCommandSlot(finished.runId, newId("operation")), hasCode("SESSION_BUSY"));
    assert.equal(scheduler.ownsCommandSlot(slot), true);
    assert.equal(scheduler.ownsCommandSlot({ ...slot, operationId: newId("operation") }), false);
    assert.equal(scheduler.ownsCommandSlot({ ...slot, runId: newId("run") }), false);
    assert.equal(scheduler.ownsCommandSlot({ ...slot, workspaceId: other.workspaceId }), false);
    assert.equal(scheduler.ownsCommandSlot({ ...slot, workspaceGeneration: workspace.generation + 1 }), false);
    const blocked = start(workspace.name, "same-copy-waiting");
    const unrelated = start(other.name, "other-copy-running");
    assert.equal(blocked.queued, true);
    assert.equal(unrelated.queued, false);
    assert.equal(await scheduler.waitForCompletion(unrelated.runId, 1_000), "completed");
    assert.equal(await scheduler.waitForCompletion(blocked.runId, 1_000), "cancelled", "队列过期无需等待命令释放");
    assert.equal(prompts.some((text) => text.includes("same-copy-waiting")), false);
  } finally {
    release(true);
  }
  assert.equal(scheduler.isWorkspaceBusy(workspace.workspaceId), false);
  assert.equal(scheduler.ownsCommandSlot(slot), false);
  const next = start(workspace.name, "after-command");
  assert.equal(next.queued, false);
  assert.equal(await scheduler.waitForCompletion(next.runId, 1_000), "completed");
  await setImmediate();

  scheduler.reserveCommandSlot(next.runId, newId("operation"))(false);
  assert.equal(scheduler.isWorkspaceBusy(workspace.workspaceId), true, "退出未确认时补丁也不可占用副本");
  assert.throws(() => start(other.name, "after-unconfirmed"), hasCode("STOP_UNCONFIRMED"));
});

test("立即派发和排队任务各自保留受理时的自动执行意图", async (t) => {
  const completed: Array<{ runId: string; intent: unknown }> = [];
  const { store, scheduler, workspace, handle } = setup(t, undefined, {
    assertAutomaticOperationsAllowed: () => undefined,
    onCompleted: (runId, _context, intent) => { completed.push({ runId, intent }); },
  });
  handle.coordinator.run = async ({ runId }) => {
    store.transitionRun(runId, "starting");
    store.transitionRun(runId, "running");
    store.transitionRun(runId, "draining");
    store.completeRunWithResult(runId, {});
  };

  const input = { prompt, model, workspaceSlug: workspace.name };
  const firstIntent = { commandId: "smoke" };
  const secondIntent = { patch: true as const, commandId: "lint" };
  const first = scheduler.submit({ ...input, clientRequestId: "immediate-intent", automaticOperations: firstIntent });
  const second = scheduler.submit({ ...input, clientRequestId: "queued-intent", automaticOperations: secondIntent });
  assert.equal(first.queued, false);
  assert.equal(second.queued, true);
  firstIntent.commandId = "changed-after-admit";
  secondIntent.commandId = "changed-after-admit";
  assert.equal(await scheduler.waitForCompletion(second.runId, 1_000), "completed");
  assert.deepEqual(completed, [
    { runId: first.runId, intent: { commandId: "smoke" } },
    { runId: second.runId, intent: { patch: true, commandId: "lint" } },
  ]);
});

test("自动执行先检查准入，重试仅重放完全匹配的原回执", async (t) => {
  let enabled = false;
  let checks = 0;
  const { store, scheduler, fixture, workspace } = setup(t, undefined, {
    assertAutomaticOperationsAllowed(backendId, workspaceId, profile) {
      checks += 1;
      assert.equal(backendId, "opencode");
      assert.equal(workspaceId, workspace.workspaceId);
      assert.equal(profile, "review");
      if (!enabled) throw new ZBridgeError("PROFILE_NOT_ALLOWED", "自动执行未开放");
    },
  });
  const input = { prompt, model, workspaceSlug: workspace.name, clientRequestId: "operation-intent" };
  const request = { ...input, automaticOperations: { commandId: "smoke" } };
  assert.throws(() => scheduler.submit(request), hasCode("PROFILE_NOT_ALLOWED"));
  assert.throws(() => scheduler.submit({ ...request, sessionId: fixture.session.sessionId }), hasCode("PROFILE_NOT_ALLOWED"));
  assert.equal(store.sessions.listByOwner(fixture.principal.principalId).length, 1);
  assert.equal(store.runs.countAll(), 0);

  enabled = true;
  const original = scheduler.submit(request);
  assert.equal(await scheduler.waitForCompletion(original.runId, 1_000), "cancelled");
  enabled = false;
  const newEpoch = store.beginService().serviceEpoch;
  const replayed = scheduler.submit({ ...request, serviceEpoch: newEpoch });
  assert.equal(replayed.reused, true);
  assert.equal(replayed.runId, original.runId);
  assert.throws(() => scheduler.submit(input), hasCode("IDEMPOTENCY_CONFLICT"));
  assert.throws(() => scheduler.submit({ ...request, automaticOperations: { patch: true, commandId: "smoke" } }), hasCode("IDEMPOTENCY_CONFLICT"));
  assert.throws(() => scheduler.submit({ ...request, automaticOperations: { commandId: "lint" } }), hasCode("IDEMPOTENCY_CONFLICT"));
  assert.equal(checks, 3, "重试不检查当前准入或派发任务");
  assert.equal(store.runs.countAll(), 1);
});

test("edit 会话继承已绑定的 profile，续接重新检查准入，派发不注入补丁协议", async (t) => {
  let previewEnabled = true;
  const gatedProfiles: string[] = [];
  const { store, scheduler, workspace, prompts } = setup(t, (backendId, workspaceId, profile) => {
    assert.equal(backendId, "opencode");
    assert.equal(workspaceId, workspace.workspaceId);
    gatedProfiles.push(profile);
    if (profile === "edit" && !previewEnabled) throw new ZBridgeError("PROFILE_NOT_ALLOWED", "预览已关闭");
  });
  const start = { prompt, model, workspaceSlug: workspace.name };
  const initial = scheduler.submit({ ...start, clientRequestId: "edit", profile: "edit" });
  assert.equal(await scheduler.waitForCompletion(initial.runId, 1_000), "cancelled");
  const initialRun = store.runs.require(initial.runId);
  const sessionId = initialRun.sessionId;
  assert.equal(store.sessions.require(sessionId).profile, "edit");
  assert.equal(initialRun.profile, "edit");
  assert.throws(
    () => scheduler.submit({ ...start, clientRequestId: "edit-switch", sessionId, profile: "review" }),
    hasCode("PROFILE_NOT_ALLOWED"),
  );

  const followup = scheduler.submit({ ...start, clientRequestId: "edit-inherit", sessionId });
  assert.equal(await scheduler.waitForCompletion(followup.runId, 1_000), "cancelled");
  assert.equal(store.runs.require(followup.runId).profile, "edit");

  previewEnabled = false;
  assert.throws(() => scheduler.submit({ ...start, clientRequestId: "revoked-edit", sessionId }), hasCode("PROFILE_NOT_ALLOWED"));
  assert.equal(scheduler.submit({ ...start, clientRequestId: "edit" }).runId, initial.runId);
  assert.throws(() => scheduler.submit({ ...start, clientRequestId: "edit", profile: "review" }), hasCode("IDEMPOTENCY_CONFLICT"));
  const review = scheduler.submit({ ...start, clientRequestId: "review" });
  assert.equal(await scheduler.waitForCompletion(review.runId, 1_000), "cancelled");
  assert.deepEqual(gatedProfiles, ["edit", "edit", "edit", "review"]);
  assert.deepEqual(prompts, [prompt, prompt, `补丁协议\n\n${prompt}`]);
});
