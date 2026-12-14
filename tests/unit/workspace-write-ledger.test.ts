import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import type { RunId } from "../../src/contracts/ids.ts";
import type { LocalApprovalActor } from "../../src/contracts/approval.ts";
import { sha256Hex } from "../../src/contracts/json.ts";
import { checkedDirectoryIdentity, readCheckedFile } from "../../src/core/checked-file.ts";
import { WorkspaceWriteLedger, type VerifiedFileChange } from "../../src/daemon/workspace-write-ledger.ts";
import { BridgeStore } from "../../src/storage/index.ts";
import { DEADLINE, PRINCIPAL_ID, T0, T1 } from "../helpers/storage-fixture.ts";

const SEED = "初始\n";
const AFTER = "改动".repeat(1200) + "\n";

function hash(text: string): string {
  return "sha256:" + sha256Hex(Buffer.from(text, "utf8"));
}

function caseFixture(t: TestContext, legacy = false, backend: "opencode" | "codebuddy" = "opencode") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "zb-write-evidence-")));
  const source = join(dir, "source");
  const copy = join(dir, "copy");
  mkdirSync(source);
  writeFileSync(join(source, "seed.txt"), SEED);
  cpSync(source, copy, { recursive: true });
  const database = join(dir, "bridge.sqlite");
  let store = BridgeStore.open(database, { now: () => T1 });
  let ledger = new WorkspaceWriteLedger(store);
  t.after(() => {
    if (!store.isClosed) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const workspace = store.createWorkspace({ name: "ledger", canonicalRoot: source, copyRoot: copy, profiles: ["edit", "review"] });
  if (!legacy) ledger.initializeGeneration(workspace);
  const { serviceEpoch } = store.beginService({ at: T0 });
  const { serverEpoch } = store.beginServerInstance({ serviceEpoch, backendId: backend, at: T0 });
  const principal = { principalId: PRINCIPAL_ID, allowedWorkspaces: [workspace.workspaceId], role: "owner" } as const;
  let count = 0;

  function start({ capture = true, dispatch = true, profile = "edit" }: {
    capture?: boolean; dispatch?: boolean; profile?: "edit" | "review";
  } = {}) {
    const { sessionId } = store.createSession({ ownerId: principal.principalId, workspaceId: workspace.workspaceId, profile, backendId: backend });
    const backendSessionId = "session-" + String(++count);
    store.bindSessionBackend(sessionId, backendSessionId, serverEpoch);
    const { run } = store.admitRun({
      principal, sessionId, profile, model: backend === "opencode" ? "fake/model" : "fixture-model", backend, serviceEpoch,
      toolName: "agent_start", clientRequestId: backendSessionId, prompt: "apply synthetic change", deadlineAt: DEADLINE,
    });
    if (capture) ledger.beginRun(run.runId);
    if (!dispatch) return { runId: run.runId, attemptId: "" };
    const { intent } = store.prepareDispatch({ runId: run.runId, backendSessionId, serverEpoch });
    store.markDispatchSent(intent.attemptId, { backendMessageId: "message-" + String(count) });
    store.transitionRun(run.runId, "running");
    return { runId: run.runId, attemptId: intent.attemptId };
  }

  function native(run: ReturnType<typeof start>, toolCallId: string, file: VerifiedFileChange, approved = true, actor: LocalApprovalActor = "operator") {
    const approval = store.createApproval({
      runId: run.runId, attemptId: run.attemptId, serverEpoch, requestKind: "sandbox_write", toolName: "write",
      toolCallId, argumentsText: "bounded summary", targetPaths: [file.path], payloadHash: hash("approval-" + toolCallId),
      policyVersion: "test-write-v1", expiresAt: DEADLINE,
    });
    store.recordLocalApprovalDecision(approval.approvalId, approved ? "allow_once" : "deny", undefined, actor);
    const checked = readCheckedFile(join(copy, file.path), 256 * 1024);
    const stat = checked?.stat;
    return {
      ...run, toolCallId, approvalId: approval.approvalId, approvalPayloadHash: approval.summary.payloadHash,
      inputHash: hash("validation-" + toolCallId), file,
      baselineIdentity: stat === undefined ? null : `${stat.dev}:${stat.ino}:${stat.ctimeNs}`,
      parentIdentity: checked?.parentIdentity ?? checkedDirectoryIdentity(copy),
    };
  }

  function complete(runId: RunId) {
    store.transitionRun(runId, "draining");
    store.completeRunWithResult(runId, {});
    return ledger.finishRun(runId);
  }

  return { source, copy, workspace, serverEpoch, start, native, complete,
    get store() { return store; },
    get ledger() { return ledger; },
    reopen() {
      store.close();
      store = BridgeStore.open(database, { now: () => T1 });
      ledger = new WorkspaceWriteLedger(store);
    },
  };
}

function blocked(reason: string): (error: unknown) => boolean {
  return (error) => error instanceof ZBridgeError && error.code === "POLICY_REVOKED" && error.details?.["reason"] === reason;
}

test("ordered receipts link two writes to one file and a separate added file", (t) => {
  const fx = caseFixture(t);
  const run = fx.start();
  const first = fx.native(run, "call-1", { path: "seed.txt", before: hash(SEED), after: hash(AFTER) });
  fx.ledger.beginNative(first);
  assert.throws(() => fx.ledger.beginNative(first), blocked("native_call_replayed"));
  assert.equal(fx.store.workspaceWrites.getNative(run.attemptId, first.toolCallId)?.state, "pending");
  writeFileSync(join(fx.copy, "seed.txt"), AFTER);
  assert.equal(fx.ledger.finishNative({ ...first, outcome: "completed" }).ok, true);
  assert.equal(fx.ledger.finishNative({ ...first, outcome: "completed" }).ok, true);
  assert.equal(fx.store.workspaceWrites.listWrites(run.runId).length, 1);

  const final = AFTER + "最后一行\n";
  const second = fx.native(run, "call-2", { path: "seed.txt", before: hash(AFTER), after: hash(final) });
  fx.ledger.beginNative(second);
  writeFileSync(join(fx.copy, "seed.txt"), final);
  assert.equal(fx.ledger.finishNative({ ...second, outcome: "completed" }).ok, true);

  const added = fx.native(run, "call-3", { path: "next.txt", before: null, after: hash("new\n") });
  fx.ledger.beginNative(added);
  writeFileSync(join(fx.copy, "next.txt"), "new\n");
  assert.equal(fx.ledger.finishNative({ ...added, outcome: "completed" }).ok, true);
  const files = [
    { path: "next.txt", before: null, after: hash("new\n") },
    { path: "seed.txt", before: hash(SEED), after: hash(final) },
  ];
  assert.deepEqual(fx.complete(run.runId), { ok: true, files });
  assert.deepEqual(fx.ledger.finishRun(run.runId), { ok: true, files });
  const receipts = fx.store.workspaceWrites.listWrites(run.runId);
  assert.deepEqual(receipts.map(({ toolCallId, state }) => [toolCallId, state]), [
    ["call-1", "confirmed"], ["call-2", "confirmed"], ["call-3", "confirmed"],
  ]);
  assert.equal(fx.store.approvals.listByRun(run.runId).length, 3);
  assert.deepEqual(readFileSync(join(fx.copy, "seed.txt")), Buffer.from(final));
  assert.equal(readFileSync(join(fx.source, "seed.txt"), "utf8"), SEED);
  const next = fx.start();
  assert.deepEqual(fx.complete(next.runId), { ok: true, files: [] });
});

test("confirmed controlled patch advances the generation after the original run was reconciled", (t) => {
  const fx = caseFixture(t);
  const run = fx.start();
  const change = { path: "seed.txt", before: hash(SEED), after: hash(AFTER) };
  const proposed = fx.store.proposeOperation({
    ...run, serverEpoch: fx.serverEpoch, kind: "patch_apply",
    targets: [{ path: change.path, baseSha256: change.before }], baselineFiles: { [change.path]: change.before },
    contentText: ["*** Begin Patch", "*** Update File: seed.txt", "+" + AFTER.trimEnd(), "*** End Patch", ""].join("\n"),
    policyVersion: "test-patch", expiresAt: DEADLINE,
  });
  assert.deepEqual(fx.complete(run.runId), { ok: true, files: [] });
  const approved = fx.store.approveOperation(proposed.operationId, "operator");
  fx.store.transaction(() => {
    assert.equal(fx.ledger.beginPatch(approved, [change]).ok, true);
    fx.store.markOperationExecuting(approved.operationId, "test");
  });
  writeFileSync(join(fx.copy, change.path), AFTER);
  fx.store.transaction(() => {
    assert.deepEqual(fx.ledger.finishPatch(approved, "applied", [change.path]), { ok: true, files: [change] });
    fx.store.settleOperation(approved.operationId, "applied", "test read-back");
  });
  assert.deepEqual(fx.ledger.finishRun(run.runId), { ok: true, files: [] });
  const later = fx.start();
  assert.deepEqual(fx.complete(later.runId), { ok: true, files: [] });
  const artifact = fx.store.addArtifact({
    runId: run.runId, ownerId: PRINCIPAL_ID, sha256: sha256Hex("fixture patch"), bytes: 13,
    mediaType: "text/plain; charset=utf-8", internalPath: "fixture.txt", provenance: "daemon_capture", label: "patch-applied",
  });
  fx.ledger.bindArtifact(artifact, [change], approved.operationId);
  assert.deepEqual(fx.ledger.handoff(artifact).files, [change]);
  assert.equal(fx.ledger.handoff(artifact).sourceIdentity, checkedDirectoryIdentity(fx.source));
  assert.throws(() => fx.ledger.handoff({ ...artifact, sha256: sha256Hex("altered") }), blocked("artifact_evidence_missing"));
  fx.ledger.retireGeneration(fx.workspace);
  assert.throws(() => fx.ledger.handoff(artifact), blocked("generation_retired"));
});

test("denied approval, mismatched tool results and unattributed changes never become verified writes", (t) => {
  const fx = caseFixture(t);
  const run = fx.start();
  const unauthorized = fx.native(run, "denied", { path: "seed.txt", before: hash(SEED), after: hash(AFTER) }, false);
  assert.throws(() => fx.ledger.beginNative(unauthorized), blocked("native_approval_stale"));
  assert.equal(fx.store.workspaceWrites.listWrites(run.runId).length, 0);
  const wrongTarget = fx.native(run, "wrong-identity", { path: "seed.txt", before: hash(SEED), after: hash(AFTER) });
  assert.throws(() => fx.ledger.beginNative({ ...wrongTarget, baselineIdentity: "other" }), blocked("native_baseline_identity_changed"));
  assert.equal(fx.store.workspaceWrites.listWrites(run.runId).length, 0);

  const allowed = fx.native(run, "allowed", { path: "seed.txt", before: hash(SEED), after: hash(AFTER) });
  fx.ledger.beginNative(allowed);
  writeFileSync(join(fx.copy, "seed.txt"), "wrong\n");
  assert.deepEqual(fx.ledger.finishNative({ ...allowed, outcome: "completed" }), { ok: false, reason: "write_bytes_or_scope_mismatch" });
  assert.deepEqual(fx.complete(run.runId), { ok: false, reason: "write_receipt_missing" });
  assert.throws(() => fx.ledger.assertReady(fx.workspace), blocked("write_bytes_or_scope_mismatch"));
});

test("same-byte target replacement is rejected before a write is recorded", (t) => {
  const fx = caseFixture(t);
  const run = fx.start();
  const input = fx.native(run, "replacement", { path: "seed.txt", before: hash(SEED), after: hash(AFTER) });
  writeFileSync(join(fx.copy, "replacement.txt"), SEED);
  renameSync(join(fx.copy, "replacement.txt"), join(fx.copy, "seed.txt"));
  assert.equal(readFileSync(join(fx.copy, "seed.txt"), "utf8"), SEED);
  assert.throws(() => fx.ledger.beginNative(input), blocked("copy_manifest_mismatch"));
  assert.equal(fx.store.workspaceWrites.listWrites(run.runId).length, 0);
});

test("one owned shell claim permits queue admission while dispatch requires a settled ledger", (t) => {
  const fx = caseFixture(t);
  const approveCommand = () => {
    const run = fx.start({ profile: "review" });
    const proposal = fx.store.proposeOperation({
      ...run, serverEpoch: fx.serverEpoch, kind: "shell_exec", targets: [], baselineFiles: {},
      contentText: "synthetic command receipt only", policyVersion: "test-command", expiresAt: DEADLINE,
    });
    assert.deepEqual(fx.complete(run.runId), { ok: true, files: [] });
    return fx.store.approveOperation(proposal.operationId, "operator");
  };
  const owned = approveCommand();
  const unrelated = approveCommand();
  fx.store.markOperationExecuting(owned.operationId, "command_executing:1");
  const readyForQueue = (ownedId = owned.operationId) =>
    fx.ledger.assertReadyForQueue(fx.workspace, ({ operationId }) => operationId === ownedId);

  assert.doesNotThrow(() => readyForQueue());
  assert.throws(() => readyForQueue(unrelated.operationId), blocked("operation_receipt_unknown"));
  assert.throws(() => fx.ledger.assertReady(fx.workspace), blocked("operation_receipt_unknown"));
  const next = fx.start({ capture: false, dispatch: false });
  assert.throws(() => fx.ledger.beginRun(next.runId), blocked("operation_receipt_unknown"));
  assert.equal(fx.store.dispatches.findByRun(next.runId), null);

  fx.store.markOperationExecuting(unrelated.operationId, "command_executing:1");
  assert.throws(() => readyForQueue(), blocked("operation_receipt_unknown"));
  fx.store.settleOperation(owned.operationId, "applied", "synthetic exit receipt");
  fx.reopen();
  assert.throws(() => fx.ledger.assertReadyForQueue(fx.workspace, () => false), blocked("operation_receipt_unknown"));
  assert.throws(() => fx.ledger.beginRun(next.runId), blocked("operation_receipt_unknown"));

  fx.store.settleOperation(unrelated.operationId, "failed", "synthetic reconciliation");
  assert.doesNotThrow(() => fx.ledger.beginRun(next.runId));
});

test("an unattributed change blocks the old generation at the next dispatch", (t) => {
  const fx = caseFixture(t);
  const run = fx.start();
  assert.deepEqual(fx.complete(run.runId), { ok: true, files: [] });
  writeFileSync(join(fx.copy, "orphan.txt"), "outside the run");
  const next = fx.start({ capture: false, dispatch: false });
  assert.throws(() => fx.ledger.beginRun(next.runId), blocked("copy_manifest_mismatch"));
  assert.equal(fx.store.workspaceWrites.getRun(next.runId), null);
  assert.throws(() => fx.ledger.assertReady(fx.workspace), blocked("copy_manifest_mismatch"));
});

for (const state of ["before-grant", "pending-with-unchanged-bytes", "partial", "completed-without-receipt"] as const) {
  test(`SQLite reopen preserves generation evidence for ${state}`, (t) => {
    const fx = caseFixture(t);
    const run = fx.start();
    const final = "confirmed\n";
    const input = fx.native(run, "recovery", { path: "seed.txt", before: hash(SEED), after: hash(final) });
    const actual = state === "partial" ? "conf" : state === "completed-without-receipt" ? final : SEED;
    if (state !== "before-grant") {
      fx.ledger.beginNative(input);
      if (actual !== SEED) writeFileSync(join(fx.copy, "seed.txt"), actual);
    }

    const stillPending = fx.store.createApproval({
      runId: run.runId, attemptId: run.attemptId, serverEpoch: fx.serverEpoch, requestKind: "sandbox_write",
      toolName: "write", toolCallId: "decision-before-restart", argumentsText: "bounded summary",
      targetPaths: ["seed.txt"], payloadHash: hash("pending-approval"), policyVersion: "test-write-v1", expiresAt: DEADLINE,
    });
    fx.reopen();
    fx.store.recoverPendingRuns();
    fx.store.cancelPendingApprovalsOnRestart();
    assert.equal(fx.store.runs.require(run.runId).state, "unknown");
    assert.equal(fx.store.workspaces.require(fx.workspace.workspaceId).generation, fx.workspace.generation);
    assert.equal(fx.store.approvals.require(stillPending.approvalId).state, "cancelled");
    assert.throws(() => fx.store.recordLocalApprovalDecision(stillPending.approvalId, "allow_once"),
      (error) => error instanceof ZBridgeError && error.code === "APPROVAL_EXPIRED");
    fx.ledger.recoverPending(false);
    assert.equal(fx.store.workspaceWrites.getRun(run.runId)?.settledAt, null);
    const pending = fx.store.workspaceWrites.getNative(run.attemptId, input.toolCallId);
    assert.equal(pending?.state ?? null, state === "before-grant" ? null : "unknown");
    fx.ledger.recoverPending(true);
    assert.equal(readFileSync(join(fx.copy, "seed.txt"), "utf8"), actual);
    assert.equal(readFileSync(join(fx.source, "seed.txt"), "utf8"), SEED);
    assert.throws(() => fx.ledger.beginNative(input), blocked("native_approval_stale"));
    if (state === "before-grant") {
      assert.deepEqual(fx.ledger.finishRun(run.runId), { ok: true, files: [] });
      assert.doesNotThrow(() => fx.ledger.assertReady(fx.workspace));
    } else {
      assert.deepEqual(fx.ledger.finishRun(run.runId), { ok: false, reason: "write_receipt_missing" });
      assert.throws(() => fx.ledger.assertReady(fx.workspace), blocked("write_receipt_lost"));
      assert.deepEqual(fx.ledger.finishNative({ ...input, outcome: "completed" }), { ok: false, reason: "write_receipt_unknown" });
      const next = fx.start({ capture: false, dispatch: false });
      assert.throws(() => fx.ledger.beginRun(next.runId), blocked("write_receipt_lost"));
      assert.equal(fx.store.dispatches.findByRun(next.runId), null);
      assert.equal(fx.store.workspaceWrites.listWrites(run.runId).length, 1);
    }
  });
}

test("transport loss holds a durable permission and rejects queued writes, late completion and prior handoff", (t) => {
  const fx = caseFixture(t);
  const previousRun = fx.start();
  const previousChange = { path: "previous.txt", before: null, after: hash("previous\n") };
  const previousInput = fx.native(previousRun, "previous", previousChange);
  fx.ledger.beginNative(previousInput);
  writeFileSync(join(fx.copy, "previous.txt"), "previous\n");
  assert.equal(fx.ledger.finishNative({ ...previousInput, outcome: "completed" }).ok, true);
  assert.deepEqual(fx.complete(previousRun.runId), { ok: true, files: [previousChange] });
  const artifact = fx.store.addArtifact({
    runId: previousRun.runId, ownerId: PRINCIPAL_ID, sha256: sha256Hex("previous patch"), bytes: 14,
    mediaType: "text/plain; charset=utf-8", internalPath: "previous.txt", provenance: "daemon_capture", label: "workspace-patch",
  });
  fx.ledger.bindArtifact(artifact, [previousChange]);
  assert.deepEqual(fx.ledger.handoff(artifact).files, [previousChange]);

  const run = fx.start();
  const change = { path: "seed.txt", before: hash(SEED), after: hash(AFTER) };
  const allowed = fx.native(run, "authorized", change);
  fx.ledger.beginNative(allowed);
  const queued = fx.native(run, "queued", { path: "queued.txt", before: null, after: hash("queued\n") });
  assert.throws(() => fx.ledger.beginNative(queued), blocked("write_receipt_pending"));
  assert.throws(() => fx.ledger.assertReadyForQueue(fx.workspace, () => true), blocked("write_receipt_pending"));
  writeFileSync(join(fx.copy, "seed.txt"), AFTER);
  assert.deepEqual(fx.ledger.finishNative({ ...allowed, outcome: "unknown" }), { ok: false, reason: "write_receipt_unknown" });
  fx.store.recordDispatchUnknown(run.attemptId);
  assert.deepEqual(fx.ledger.finishRun(run.runId), { ok: false, reason: "write_receipt_missing" });
  assert.throws(() => fx.ledger.handoff(artifact), blocked("write_receipt_unknown"));
  assert.deepEqual(fx.ledger.finishNative({ ...allowed, outcome: "completed" }), { ok: false, reason: "write_receipt_unknown" });
  assert.equal(fx.store.workspaceWrites.listWrites(run.runId).length, 1);
  assert.equal(readFileSync(join(fx.copy, "seed.txt"), "utf8"), AFTER);
  assert.equal(readFileSync(join(fx.source, "seed.txt"), "utf8"), SEED);
});

test("CodeBuddy requires the operator and withholds delivery after a lost receipt", (t) => {
  const fx = caseFixture(t, false, "codebuddy");
  const run = fx.start();
  const change = { path: "seed.txt", before: hash(SEED), after: hash(AFTER) };
  const automatic = fx.native(run, "automatic", change, true, "static_preauthorization");
  assert.throws(() => fx.ledger.beginNative(automatic), blocked("native_approval_stale"));

  const input = fx.native(run, "operator", change);
  fx.ledger.beginNative(input);
  writeFileSync(join(fx.copy, "seed.txt"), AFTER);
  fx.reopen();
  fx.store.recoverPendingRuns();
  fx.ledger.recoverPending(true);

  assert.equal(fx.store.runs.require(run.runId).state, "unknown");
  assert.deepEqual(fx.ledger.finishRun(run.runId), { ok: false, reason: "write_receipt_missing" });
  assert.throws(() => fx.ledger.assertReady(fx.workspace), blocked("write_receipt_lost"));
  assert.deepEqual(fx.ledger.finishNative({ ...input, outcome: "completed" }), { ok: false, reason: "write_receipt_unknown" });
  assert.equal(readFileSync(join(fx.copy, "seed.txt"), "utf8"), AFTER);
  assert.equal(readFileSync(join(fx.source, "seed.txt"), "utf8"), SEED);
});

test("a completed receipt cannot supersede an already verified unsuccessful call", (t) => {
  const fx = caseFixture(t);
  const run = fx.start();
  const input = fx.native(run, "contradictory", { path: "seed.txt", before: hash(SEED), after: hash(AFTER) });
  fx.ledger.beginNative(input);
  assert.deepEqual(fx.ledger.finishNative({ ...input, outcome: "failed" }), { ok: true, files: [] });
  assert.deepEqual(fx.ledger.finishNative({ ...input, outcome: "failed" }), { ok: true, files: [] });
  assert.deepEqual(fx.ledger.finishNative({ ...input, outcome: "completed" }), { ok: false, reason: "write_receipt_conflict" });
  assert.equal(fx.store.workspaceWrites.getNative(run.attemptId, input.toolCallId)?.state, "failed");
  assert.deepEqual(fx.complete(run.runId), { ok: false, reason: "write_receipt_conflict" });
  assert.throws(() => fx.ledger.assertReady(fx.workspace), blocked("write_receipt_conflict"));
});

test("legacy baseline requires an unchanged copy and no historical possible write", (t) => {
  const clean = caseFixture(t, true);
  assert.throws(() => clean.ledger.assertReady(clean.workspace), blocked("generation_baseline_missing"));
  clean.ledger.adoptLegacyGeneration(clean.workspace);
  assert.doesNotThrow(() => clean.ledger.assertReady(clean.workspace));

  const changed = caseFixture(t, true);
  writeFileSync(join(changed.copy, "seed.txt"), "unexpected\n");
  assert.throws(() => changed.ledger.adoptLegacyGeneration(changed.workspace), blocked("legacy_copy_differs"));

  const dispatched = caseFixture(t, true);
  const run = dispatched.start({ capture: false });
  dispatched.complete(run.runId);
  assert.throws(() => dispatched.ledger.adoptLegacyGeneration(dispatched.workspace), blocked("legacy_write_history"));
});
