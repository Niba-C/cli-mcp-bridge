import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CONTRACT_VERSION } from "../../src/contracts/version.ts";
import { detectSeatbelt, wrapWithSandbox } from "../../src/core/seatbelt.ts";
import { cleanupHarness, startDaemon, type DaemonHarness } from "../helpers/oc04-harness.ts";

interface Grant {
  readonly authorizationId: string;
  readonly workspaceId: string;
  readonly generation: number;
  readonly copied: boolean;
  readonly revokedAt: string | null;
}

interface Receipt {
  readonly runId: string;
  readonly clientRequestId: string;
  readonly reused: boolean;
  readonly queued: boolean;
}

async function setup(t: TestContext, scenario: string) {
  const isolation = detectSeatbelt();
  if (!isolation.available) {
    t.skip(isolation.reason ?? "Seatbelt unavailable");
    return null;
  }
  const harness = await startDaemon({ scenario, isolationMode: "auto", runTimeoutMs: 25_000 });
  const root = realpathSync(mkdtempSync("/tmp/zb3-state-"));
  t.after(async () => {
    try {
      await harness.shutdown();
    } finally {
      cleanupHarness(harness);
      rmSync(root, { recursive: true, force: true });
    }
  });
  const source = join(root, "project");
  mkdirSync(source);
  writeFileSync(join(source, "tracked.txt"), "committed\n");
  const epoch = (await harness.status())["serviceEpoch"];
  assert.equal(typeof epoch, "number");
  const authorize = () => harness.operator<Grant>("workspace.path.authorize", { workspacePath: source });
  const start = (clientRequestId: string, overrides: Record<string, unknown> = {}) =>
    harness.client<Receipt>("run.startByWorkspacePath", {
      workspacePath: source, contractVersion: CONTRACT_VERSION, serviceEpoch: epoch,
      clientRequestId, prompt: "Read the synthetic text only.", ...overrides,
    });
  return { harness, source, epoch, authorize, start };
}

function openDb(harness: DaemonHarness): DatabaseSync {
  return new DatabaseSync(join(harness.dataRoot, "data", "opencode-bridge.sqlite"), { readOnly: true });
}

function copyFor(harness: DaemonHarness, workspaceId: string): string {
  using db = openDb(harness);
  const row = db.prepare("SELECT copy_root FROM workspaces WHERE workspace_id = ?").get(workspaceId);
  assert.equal(typeof row?.["copy_root"], "string");
  return row!["copy_root"] as string;
}

async function completed(harness: DaemonHarness, runId: string) {
  const waited = await harness.client<{ runs: { state: string; finalizing: boolean }[]; waitTimedOut: boolean }>("run.wait", {
    runs: [{ runId }], returnWhen: "all_terminal", timeoutMs: 20_000,
  }, 23_000);
  assert.equal(waited.waitTimedOut, false);
  assert.equal(waited.runs[0]?.state, "completed");
  assert.equal(waited.runs[0]?.finalizing, false);
  return harness.client<{ sessionId: string }>("run.get", { runId });
}

test("source changes preserve uncommitted files, generation-bound sessions and artifact evidence", { timeout: 65_000 }, async (t) => {
  const fixture = await setup(t, "text-happy-repeat");
  if (fixture === null) return;
  const { harness, source, authorize, start } = fixture;
  execFileSync("git", ["-c", "init.templateDir=", "init", "--quiet", source], { stdio: "pipe" });
  execFileSync("git", ["-C", source, "add", "tracked.txt"], { stdio: "pipe" });
  const tree = execFileSync("git", ["-C", source, "write-tree"], { encoding: "utf8" }).trim();
  const commit = execFileSync("git", ["-C", source, "-c", "user.name=Bridge Fixture", "-c", "user.email=bridge-fixture@example.invalid",
    "-c", "commit.gpgSign=false", "commit-tree", tree, "-m", "Synthetic baseline"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", source, "update-ref", "HEAD", commit], { stdio: "pipe" });
  writeFileSync(join(source, "tracked.txt"), "uncommitted\n");
  writeFileSync(join(source, "untracked.txt"), "untracked\n");

  const grant = await authorize();
  assert.equal(grant.copied, false);
  const first = await start("freshness-first");
  const session = await completed(harness, first.runId);
  const copy1 = copyFor(harness, grant.workspaceId);
  assert.equal(readFileSync(join(copy1, "tracked.txt"), "utf8"), "uncommitted\n");
  assert.equal(readFileSync(join(copy1, "untracked.txt"), "utf8"), "untracked\n");
  assert.equal(existsSync(join(copy1, ".git")), false);

  writeFileSync(join(source, "tracked.txt"), "source version two\n");
  const retry = await start("freshness-first");
  assert.equal(retry.runId, first.runId);
  assert.equal(retry.reused, true);
  const reason = (expected: string) => ({ code: "POLICY_REVOKED", details: { reason: expected } });
  await assert.rejects(start("freshness-continue-stale", { sessionId: session.sessionId }),
    reason("workspace_source_changed_new_session_required"));
  await assert.rejects(start("freshness-undelivered"), (error: unknown) =>
    error instanceof Error && "details" in error && (error.details as { reason?: string }).reason === "workspace_artifacts_undelivered");
  const evidence = await harness.operator<{ artifactCount: number; inventorySha256: string }>("workspace.path.disposition", {
    workspaceId: grant.workspaceId, generation: grant.generation, disposition: "delivered",
  });
  assert.ok(evidence.artifactCount > 0);
  assert.match(evidence.inventorySha256, /^sha256:[a-f0-9]{64}$/);

  const second = await start("freshness-refresh");
  await completed(harness, second.runId);
  const copy2 = copyFor(harness, grant.workspaceId);
  assert.notEqual(copy2, copy1);
  assert.equal(readFileSync(join(copy2, "tracked.txt"), "utf8"), "source version two\n");
  assert.equal(readFileSync(join(copy1, "tracked.txt"), "utf8"), "uncommitted\n");
  assert.equal((await authorize()).generation, 2);
  await assert.rejects(start("freshness-old-session", { sessionId: session.sessionId }), { code: "POLICY_REVOKED" });

  await harness.operator("workspace.path.disposition", {
    workspaceId: grant.workspaceId, generation: 2, disposition: "abandoned",
  });
  writeFileSync(join(copy2, "tracked.txt"), "unexplained copy data\n");
  writeFileSync(join(source, "tracked.txt"), "source version three\n");
  await assert.rejects(start("freshness-unknown-write"), reason("copy_manifest_mismatch"));
  assert.equal(readFileSync(join(copy2, "tracked.txt"), "utf8"), "unexplained copy data\n");
  assert.equal(readFileSync(join(source, "tracked.txt"), "utf8"), "source version three\n");
  assert.equal((await authorize()).generation, 2);
  using db = openDb(harness);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_path_snapshots WHERE workspace_id = ?").get(grant.workspaceId)?.["n"], 2);
  assert.deepEqual(db.prepare(
    "SELECT disposition FROM workspace_path_dispositions WHERE workspace_id = ? ORDER BY generation",
  ).all(grant.workspaceId).map(({ disposition }) => disposition), ["delivered", "abandoned"]);
  t.diagnostic(JSON.stringify({ generations: 2, preservedDisposition: ["delivered", "abandoned"], oldCopyRetained: true, noUnknownRefresh: true }));
});

test("revocation fences waiters, queued runs, approvals, start receipts and restart", { timeout: 65_000 }, async (t) => {
  const fixture = await setup(t, "permission-deny");
  if (fixture === null) return;
  const { harness, source, epoch, authorize, start } = fixture;
  const grant = await authorize();
  const first = await start("revoke-active");
  const pending = await harness.waitFor("synthetic approval pending", async () => {
    const items = await harness.operator<{ approvals: { runId: string; approvalId: string; payloadHash: string; serverEpoch: number; attemptId: string }[] }>("approval.list");
    return items.approvals.find(({ runId }) => runId === first.runId) ?? null;
  });
  const decision = { approvalId: pending.approvalId, payloadHash: pending.payloadHash,
    attemptId: pending.attemptId, serverEpoch: pending.serverEpoch, decision: "allow_once" };
  await assert.rejects(harness.operator("approval.decide", decision), { code: "PROFILE_NOT_ALLOWED" });
  const queued = await start("revoke-queued");
  assert.equal(queued.queued, true);
  writeFileSync(join(source, "tracked.txt"), "new source while busy\n");
  await assert.rejects(start("revoke-stale-busy"), { code: "SESSION_BUSY" });
  const waiting = assert.rejects(harness.client("run.wait", {
    runs: [{ runId: queued.runId }], returnWhen: "all_terminal", timeoutMs: 12_000,
  }));
  const revoked = await harness.operator<Grant>("workspace.path.revoke", { authorizationId: grant.authorizationId });
  assert.equal(typeof revoked.revokedAt, "string");
  await waiting;
  await assert.rejects(harness.operator("approval.decide", decision), { code: "WORKSPACE_NOT_ALLOWED" });
  assert.deepEqual(await harness.operator("approval.list"), { approvals: [] });
  await assert.rejects(start("revoke-active"), { code: "WORKSPACE_NOT_ALLOWED" });
  const oldIdRequest = { contractVersion: "10", workspaceId: grant.workspaceId, clientRequestId: first.clientRequestId,
    prompt: "Read the synthetic text only.", serviceEpoch: epoch };
  await assert.rejects(harness.client("run.startByWorkspaceId", oldIdRequest), { code: "WORKSPACE_NOT_ALLOWED" });
  await assert.rejects(harness.client("run.get", { runId: queued.runId }));
  const snapshot = copyFor(harness, grant.workspaceId);
  assert.equal(readFileSync(join(snapshot, "tracked.txt"), "utf8"), "committed\n");
  {
    using db = openDb(harness);
    assert.equal(db.prepare("SELECT state FROM runs WHERE run_id = ?").get(queued.runId)?.["state"], "cancelled");
    assert.equal(db.prepare("SELECT state FROM approvals WHERE approval_id = ?").get(pending.approvalId)?.["state"], "cancelled");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM dispatch_intents WHERE run_id = ?").get(queued.runId)?.["n"], 0);
  }
  await harness.shutdown();
  await harness.respawn();
  await assert.rejects(start("revoke-active"), { code: "WORKSPACE_NOT_ALLOWED" });
  await assert.rejects(harness.client("run.startByWorkspaceId", oldIdRequest), { code: "WORKSPACE_NOT_ALLOWED" });
  const listed = await harness.operator<{ authorizations: Grant[] }>("workspace.path.list");
  assert.equal(listed.authorizations.find(({ authorizationId }) => authorizationId === grant.authorizationId)?.revokedAt, revoked.revokedAt);
  const newGrant = await authorize();
  assert.notEqual(newGrant.workspaceId, grant.workspaceId);
  assert.equal(newGrant.copied, false);
  await assert.rejects(harness.client("run.startByWorkspaceId", oldIdRequest), { code: "WORKSPACE_NOT_ALLOWED" });
  renameSync(source, join(source, "..", "previous"));
  mkdirSync(source);
  writeFileSync(join(source, "tracked.txt"), "different synthetic directory\n");
  await assert.rejects(start("revoke-replaced-root"), { code: "WORKSPACE_NOT_ALLOWED" });
  assert.equal((await harness.operator<{ authorizations: Grant[] }>("workspace.path.list")).authorizations
    .find(({ authorizationId }) => authorizationId === newGrant.authorizationId)?.copied, false);
  t.diagnostic(JSON.stringify({ queueCancelledBeforeDispatch: true, approvalCancelled: true, persistedRevocation: true, staleFilesystemIdentityRejected: true }));
});

test("operator scope and request checks precede first copy, which stays read-only and project-scoped", { timeout: 65_000 }, async (t) => {
  const fixture = await setup(t, "text-happy-repeat");
  if (fixture === null) return;
  const { harness, source, epoch, authorize, start } = fixture;
  const secondSource = join(source, "..", "second-project");
  const broad = join(source, "..", "projects");
  const sensitive = join(source, "..", "credentials");
  for (const path of [broad, sensitive, secondSource]) mkdirSync(path);
  writeFileSync(join(secondSource, "tracked.txt"), "second synthetic fixture\n");
  for (const workspacePath of [broad, sensitive, harness.dataRoot]) {
    await assert.rejects(harness.operator("workspace.path.authorize", { workspacePath }), { code: "WORKSPACE_NOT_ALLOWED" });
  }
  const firstGrant = await authorize();
  const secondGrant = await harness.operator<Grant>("workspace.path.authorize", { workspacePath: secondSource });
  await assert.rejects(start("check-expired-epoch", { serviceEpoch: Number(epoch) + 1 }), { code: "EPOCH_MISMATCH" });
  await assert.rejects(start("check-edit", { profile: "edit" }), { code: "PROFILE_NOT_ALLOWED" });
  await assert.rejects(start("check-automatic-patch", { automaticOperations: { patch: true } }), { code: "PROFILE_NOT_ALLOWED" });
  assert.equal((await authorize()).copied, false);

  const first = await harness.client<Receipt>("run.startByWorkspaceId", {
    workspaceId: firstGrant.workspaceId, contractVersion: CONTRACT_VERSION, serviceEpoch: epoch,
    clientRequestId: "check-first-id", prompt: "Read the synthetic text only.",
  });
  await completed(harness, first.runId);
  await assert.rejects(start("check-first-id", { workspacePath: secondSource }), { code: "IDEMPOTENCY_CONFLICT" });
  assert.equal((await harness.operator<Grant>("workspace.path.authorize", { workspacePath: secondSource })).copied, false);
  const second = await start("check-second-path", { workspacePath: secondSource });
  await completed(harness, second.runId);
  const ownedCopy = join(copyFor(harness, firstGrant.workspaceId), "tracked.txt");
  const otherCopy = join(copyFor(harness, secondGrant.workspaceId), "tracked.txt");
  const profile = join(harness.paths.daemonDir, "isolation", "opencode-" + firstGrant.workspaceId + ".sb");
  const read = (path: string) => {
    const command = wrapWithSandbox(profile, { executable: "/bin/cat", args: [path] });
    return spawnSync(command.executable, command.args, { encoding: "utf8" });
  };
  const ownRead = read(ownedCopy);
  const sourceRead = read(join(source, "tracked.txt"));
  const otherRead = read(otherCopy);
  assert.equal(ownRead.status, 0, ownRead.stderr);
  assert.equal(ownRead.stdout, "committed\n");
  assert.equal(sourceRead.status, 1);
  assert.equal(otherRead.status, 1);
  const write = wrapWithSandbox(profile, { executable: "/usr/bin/tee", args: [ownedCopy] });
  const writeResult = spawnSync(write.executable, write.args, { encoding: "utf8", input: "synthetic write\n" });
  assert.equal(writeResult.status, 1);
  assert.equal(readFileSync(ownedCopy, "utf8"), "committed\n");
  t.diagnostic(JSON.stringify({ firstById: true, secondByPath: true, duplicateConflictsBeforeCopy: true,
    currentCopyReadExit: ownRead.status, originalSourceReadExit: sourceRead.status, otherCopyReadExit: otherRead.status,
    currentCopyWriteExit: writeResult.status }));
});
