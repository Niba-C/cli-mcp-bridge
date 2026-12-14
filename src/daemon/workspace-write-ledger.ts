import type { Artifact, OperationRecord, Workspace } from "../contracts/index.ts";
import { isTerminalRunState } from "../contracts/index.ts";
import { ZBridgeError } from "../contracts/errors.ts";
import type { ApprovalId, OperationId, RunId, WorkspaceId } from "../contracts/ids.ts";
import { assertPatchTargetAllowed, isProtectedPatchPath, OPERATION_LIMITS } from "../contracts/operation.ts";
import { checkedDirectoryIdentity } from "../core/checked-file.ts";
import type { BridgeStore } from "../storage/index.ts";
import type {
  VerifiedFileChange, WorkspaceWriteEvidence, WorkspaceWriteGeneration, WorkspaceWriteManifest, WorkspaceWriteTarget,
} from "../storage/repositories/workspace-write.ts";
import {
  canonicalCopyRoot, contentMirror, manifestChanges, manifestEquals, observedWrite, replayWrite, sameChanges,
  scanWorkspaceManifest,
} from "./workspace-write-manifest.ts";

export type { VerifiedFileChange } from "../storage/repositories/workspace-write.ts";

type Reconciliation =
  | { readonly ok: true; readonly files: readonly VerifiedFileChange[] }
  | { readonly ok: false; readonly reason: string };

type CurrentGeneration =
  | { readonly ok: true; readonly generation: WorkspaceWriteGeneration; readonly manifest: WorkspaceWriteManifest }
  | { readonly ok: false; readonly reason: string };

type NativeCall = { readonly runId: RunId; readonly attemptId: string; readonly toolCallId: string };
type NativeStart = NativeCall & {
  readonly approvalId: ApprovalId;
  readonly approvalPayloadHash?: string;
  readonly baselineIdentity?: string | null;
  readonly parentIdentity?: string;
  readonly inputHash: string;
  readonly file: VerifiedFileChange;
};
type NativeFinish = NativeCall & { readonly outcome: "completed" | "failed" | "unknown" };

const SHA256 = /^sha256:[0-9a-f]{64}$/;

function unavailable(reason: string): ZBridgeError {
  return new ZBridgeError("POLICY_REVOKED", "工作副本缺少可核对的写入状态", { details: { reason } });
}

function failed(reason: string): { readonly ok: false; readonly reason: string } {
  return { ok: false, reason };
}

function successful(files: readonly VerifiedFileChange[] = []): Reconciliation {
  return { ok: true, files };
}

function verifyTargets(manifest: WorkspaceWriteManifest, files: readonly VerifiedFileChange[]): WorkspaceWriteTarget[] {
  if (files.length === 0 || files.length > OPERATION_LIMITS.maxTargets || new Set(files.map(({ path }) => path)).size !== files.length) {
    throw unavailable("invalid_write_targets");
  }
  const baseline = new Map(manifest.files.map((file) => [file.path, file]));
  return files.map(({ path, before, after }) => {
    assertPatchTargetAllowed(path);
    if (path.split("/").some((_name, index, parts) => isProtectedPatchPath(parts.slice(index).join("/")))) {
      throw unavailable("protected_write_target");
    }
    const actual = baseline.get(path);
    if ((actual?.sha256 ?? null) !== before || (after !== null && !SHA256.test(after))) {
      throw unavailable("write_baseline_mismatch");
    }
    return { path, before, after, beforeIdentity: actual?.identity ?? null };
  });
}

function verifiedFiles(evidence: WorkspaceWriteEvidence): readonly VerifiedFileChange[] {
  return evidence.files.filter(({ written, before, after }) => written === true && before !== after)
    .map(({ path, before, after }) => ({ path, before, after }));
}

export class WorkspaceWriteLedger {
  private readonly store: BridgeStore;

  constructor(store: BridgeStore) {
    this.store = store;
  }

  /** Called for a newly built copy before any runtime can use it. */
  initializeGeneration(workspace: Workspace, sourceSnapshot?: WorkspaceWriteManifest): void {
    this.createGeneration(workspace, "new_copy", sourceSnapshot);
  }

  /** Local operator path, after confirming all old workers for this copy are stopped. */
  adoptLegacyGeneration(workspace: Workspace): void {
    this.createGeneration(workspace, "verified_legacy");
  }

  private createGeneration(workspace: Workspace, kind: "new_copy" | "verified_legacy",
    sourceSnapshot?: WorkspaceWriteManifest): void {
    this.store.transaction(() => {
      const repo = this.store.workspaceWrites;
      this.requireCurrentWorkspace(workspace);
      if (repo.getGeneration(workspace.workspaceId, workspace.generation) !== null) throw unavailable("baseline_already_exists");
      if (kind === "verified_legacy" && repo.hasLegacyWriteRisk(workspace)) throw unavailable("legacy_write_history");
      if (workspace.copyRoot === null) throw unavailable("copy_missing");
      let copyRoot: string;
      let sourceIdentity: string;
      let manifest: WorkspaceWriteManifest;
      try {
        copyRoot = canonicalCopyRoot(workspace.copyRoot);
        sourceIdentity = checkedDirectoryIdentity(workspace.canonicalRoot);
        manifest = scanWorkspaceManifest(copyRoot);
        if (sourceSnapshot !== undefined) {
          const currentSource = scanWorkspaceManifest(workspace.canonicalRoot, "source");
          if (!manifestEquals(sourceSnapshot, currentSource) || !contentMirror(currentSource, manifest)) {
            throw unavailable("workspace_source_changed_during_copy");
          }
        }
        if (kind === "verified_legacy") {
          const source = scanWorkspaceManifest(workspace.canonicalRoot, "source");
          if (source.rootIdentity !== sourceIdentity || !contentMirror(source, manifest)) throw unavailable("legacy_copy_differs");
        }
      } catch (error) {
        if (error instanceof ZBridgeError && error.code === "POLICY_REVOKED") throw error;
        throw unavailable("baseline_scan_unavailable");
      }
      if (manifest.rootIdentity === sourceIdentity) throw unavailable("workspace_roots_overlap");
      repo.insertGeneration(workspace, sourceIdentity, copyRoot, manifest, kind, this.store.now());
    });
  }

  retireGeneration(workspace: Workspace): void {
    this.store.transaction(() => this.store.workspaceWrites.retireGeneration(workspace, this.store.now()));
  }

  /** Admission may use this cheap check. Dispatch still compares every copy entry. */
  assertReady(workspace: Workspace): void {
    const issue = this.usabilityIssue(workspace);
    if (issue !== null) throw unavailable(issue);
  }

  /** A confirmed live command can own this copy while another run waits for the slot. */
  assertReadyForQueue(workspace: Workspace, ownsLiveCommand: (operation: OperationRecord) => boolean): void {
    const issue = this.usabilityIssue(workspace, ownsLiveCommand);
    if (issue !== null) throw unavailable(issue);
  }

  verifyCurrent(workspace: Workspace): void {
    const current = this.store.transaction(() => this.currentGeneration(workspace));
    if (!current.ok) throw unavailable(current.reason);
  }

  beginRun(runId: RunId): void {
    const issue = this.store.transaction(() => {
      const { workspace } = this.runWorkspace(runId);
      const repo = this.store.workspaceWrites;
      if (repo.getRun(runId) !== null || repo.hasOpenRun(workspace)) return "open_run_baseline";
      const current = this.currentGeneration(workspace);
      if (!current.ok) return current.reason;
      repo.insertRun(runId, workspace, current.manifest, this.store.now());
      return null;
    });
    if (issue !== null) throw unavailable(issue);
  }

  /** Recover only after daemon recovery confirms that previous workers have stopped. */
  recoverPending(confirmedStopped = true): void {
    this.store.transaction(() => this.store.workspaceWrites.pendingOnRestart(this.store.now()));
    if (!confirmedStopped) return;
    for (const run of this.store.workspaceWrites.openRuns()) this.finishRun(run.runId);
  }

  finishRun(runId: RunId): Reconciliation {
    return this.store.transaction(() => {
      const repo = this.store.workspaceWrites;
      const runEvidence = repo.getRun(runId);
      if (runEvidence === null) return failed("run_baseline_missing");
      if (runEvidence.settledAt !== null) {
        return runEvidence.files === null ? failed(runEvidence.blockedReason ?? "run_verification_missing") : successful(runEvidence.files);
      }
      const run = this.store.runs.require(runId);
      if (!isTerminalRunState(run.state)) return failed("run_not_settled");
      const at = this.store.now();
      const block = (reason: string): Reconciliation => {
        repo.blockGeneration(runEvidence, reason, at);
        repo.settleRun(runId, at, { reason });
        return failed(reason);
      };
      const workspace = this.store.workspaces.require(runEvidence.workspaceId);
      if (workspace.generation !== runEvidence.generation) return block("workspace_generation_changed");
      const writes = repo.listWrites(runId);
      if (writes.some(({ state }) => state === "pending" || state === "unknown")) {
        for (const write of writes) {
          if (write.state === "pending") repo.settleWrite(write, { state: "unknown", reason: "write_receipt_missing" }, at);
        }
        return block("write_receipt_missing");
      }
      if (writes.length > 0 && run.state === "unknown") return block("write_runtime_lost");
      const current = this.currentGeneration(workspace);
      if (!current.ok) return block(current.reason);
      let expected = runEvidence.baseline;
      for (const write of writes) {
        const next = replayWrite(expected, write);
        if (next === null) return block("write_chain_broken");
        expected = next;
      }
      if (!manifestEquals(expected, current.manifest)) return block("write_chain_mismatch");
      const files = manifestChanges(runEvidence.baseline, expected);
      repo.settleRun(runId, at, { files });
      return successful(files);
    });
  }

  /** Record the single-use permission before instructing the backend to execute. */
  beginNative(input: NativeStart): void {
    const issue = this.store.transaction(() => {
      const { run, session, workspace } = this.runWorkspace(input.runId);
      const repo = this.store.workspaceWrites;
      const approval = this.store.approvals.require(input.approvalId);
      const { summary } = approval;
      const intent = this.store.getDispatchIntent(input.attemptId);
      const at = this.store.now();
      if (run.profile !== "edit" || (run.backendId !== "opencode" && run.backendId !== "codebuddy") || run.state !== "running" ||
          (run.backendId === "codebuddy" && approval.decisionActor !== "operator") ||
          run.backendAttemptId !== input.attemptId || Date.parse(at) >= Date.parse(run.deadlineAt) ||
          intent?.runId !== input.runId || intent.phase === "not_sent" || session.serverEpoch !== summary.serverEpoch ||
          approval.state !== "approved" || summary.runId !== input.runId || summary.sessionId !== session.sessionId ||
          summary.workspaceId !== workspace.workspaceId || summary.attemptId !== input.attemptId ||
          summary.toolCallId !== input.toolCallId || Date.parse(at) >= Date.parse(summary.expiresAt) ||
          summary.targetPaths.length !== 1 || summary.targetPaths[0] !== input.file.path || input.file.after === null ||
          !["write", "edit"].includes(summary.toolName.toLowerCase()) ||
          (input.approvalPayloadHash !== undefined && summary.payloadHash !== input.approvalPayloadHash) ||
          !SHA256.test(input.inputHash)) return "native_approval_stale";
      this.store.services.requireActiveServer(summary.serverEpoch);
      if (repo.getNative(input.attemptId, input.toolCallId) !== null) return "native_call_replayed";
      const runEvidence = repo.getRun(input.runId);
      if (runEvidence === null || runEvidence.settledAt !== null) return "run_baseline_missing";
      const current = this.currentGeneration(workspace);
      if (!current.ok) return current.reason;
      const files = verifyTargets(current.manifest, [input.file]);
      const parentPath = input.file.path.split("/").slice(0, -1).join("/");
      const parent = parentPath === "" ? current.manifest.rootIdentity
        : current.manifest.directories.find(({ path }) => path === parentPath)?.identity;
      if ((input.baselineIdentity !== undefined && files[0]?.beforeIdentity !== input.baselineIdentity) ||
          (input.parentIdentity !== undefined && input.parentIdentity !== parent)) return "native_baseline_identity_changed";
      const checkedAt = this.store.now();
      if (Date.parse(checkedAt) >= Math.min(Date.parse(run.deadlineAt), Date.parse(summary.expiresAt))) {
        return "native_approval_stale";
      }
      repo.insertWrite({
        ...runEvidence, backendId: run.backendId, attemptId: input.attemptId, toolCallId: input.toolCallId,
        approvalId: input.approvalId, operationId: null, inputHash: input.inputHash,
      }, files, checkedAt);
      return null;
    });
    if (issue !== null) throw unavailable(issue);
  }

  finishNative(input: NativeFinish): Reconciliation {
    return this.store.transaction(() => {
      const evidence = this.store.workspaceWrites.getNative(input.attemptId, input.toolCallId);
      if (evidence === null || evidence.runId !== input.runId) return failed("native_call_not_recorded");
      const written = input.outcome === "completed" ? evidence.files.map(({ path }) => path) : [];
      return this.finishWrite(evidence, input.outcome, written);
    });
  }

  /** The operation's existing authorisation and executing transition surround this write-ahead record. */
  beginPatch(operation: OperationRecord, files: readonly VerifiedFileChange[]): Reconciliation {
    return this.store.transaction(() => {
      const repo = this.store.workspaceWrites;
      const { run, workspace } = this.runWorkspace(operation.runId);
      const persisted = this.store.operations.require(operation.operationId);
      if (run.state !== "completed" || operation.kind !== "patch_apply" || persisted.state !== "approved" ||
          persisted.payloadHash !== operation.payloadHash || run.backendId !== operation.backendId ||
          run.backendAttemptId !== operation.attemptId || operation.workspaceId !== workspace.workspaceId ||
          operation.workspaceGeneration !== workspace.generation) return failed("patch_approval_stale");
      if (repo.getPatch(operation.operationId) !== null) return failed("patch_operation_replayed");
      const runEvidence = repo.getRun(run.runId);
      if (runEvidence === null || runEvidence.blockedReason !== null ||
          (runEvidence.settledAt !== null && repo.hasOpenRun(workspace))) return failed("run_baseline_missing");
      const current = this.currentGeneration(workspace);
      if (!current.ok) return current;
      const targets = verifyTargets(current.manifest, files);
      repo.insertWrite({
        ...runEvidence, backendId: operation.backendId, attemptId: operation.attemptId, toolCallId: null,
        approvalId: operation.approvalId, operationId: operation.operationId, inputHash: operation.payloadHash,
      }, targets, this.store.now());
      return successful();
    });
  }

  finishPatch(operation: OperationRecord, outcome: "applied" | "failed" | "unknown",
    written: readonly string[]): Reconciliation {
    return this.store.transaction(() => {
      const evidence = this.store.workspaceWrites.getPatch(operation.operationId);
      if (evidence === null || evidence.runId !== operation.runId) return failed("patch_operation_not_recorded");
      return this.finishWrite(evidence, outcome === "applied" ? "completed" : outcome, written);
    });
  }

  bindArtifact(artifact: Artifact, files: readonly VerifiedFileChange[], operationId?: OperationId): void {
    const repo = this.store.workspaceWrites;
    const run = repo.getRun(artifact.runId);
    if (run === null || files.length === 0 || artifact.truncated) throw unavailable("artifact_evidence_missing");
    const binding = { ...run, artifactId: artifact.artifactId, sha256: artifact.sha256, operationId: operationId ?? null, files };
    const expected = this.artifactEvidence(binding);
    if (expected === null || !sameChanges(expected, files)) throw unavailable("artifact_file_list_mismatch");
    const workspace = this.store.workspaces.require(run.workspaceId);
    if (workspace.generation !== run.generation) throw unavailable("workspace_generation_changed");
    this.assertReady(workspace);
    repo.insertArtifact(binding);
  }

  handoff(artifact: Artifact): { readonly workspaceId: WorkspaceId; readonly generation: number;
    readonly files: readonly VerifiedFileChange[]; readonly canonicalRoot: string; readonly sourceIdentity: string } {
    const result = this.store.transaction(() => {
      const binding = this.store.workspaceWrites.getArtifact(artifact.artifactId);
      if (binding === null || binding.runId !== artifact.runId || binding.sha256 !== artifact.sha256 || artifact.truncated) {
        return failed("artifact_evidence_missing");
      }
      const expected = this.artifactEvidence(binding);
      if (expected === null || !sameChanges(binding.files, expected)) return failed("artifact_file_list_mismatch");
      const workspace = this.store.workspaces.require(binding.workspaceId);
      if (workspace.generation !== binding.generation) return failed("workspace_generation_changed");
      if (this.store.workspaceWrites.hasOpenRun(workspace)) return failed("open_run_baseline");
      const current = this.currentGeneration(workspace);
      if (!current.ok) return current;
      const actual = new Map(current.manifest.files.map(({ path, sha256 }) => [path, sha256]));
      if (binding.files.some(({ path, after }) => (actual.get(path) ?? null) !== after)) {
        return failed("artifact_targets_changed");
      }
      return {
        ok: true as const, workspaceId: workspace.workspaceId, generation: workspace.generation,
        files: binding.files, canonicalRoot: workspace.canonicalRoot, sourceIdentity: current.generation.sourceIdentity,
      };
    });
    if (!result.ok) throw unavailable(result.reason);
    return result;
  }

  private artifactEvidence(binding: { readonly runId: RunId; readonly operationId: OperationId | null }):
    readonly VerifiedFileChange[] | null {
    if (binding.operationId === null) {
      const run = this.store.runs.require(binding.runId);
      return run.state === "completed" ? this.store.workspaceWrites.getRun(binding.runId)?.files ?? null : null;
    }
    const operation = this.store.operations.get(binding.operationId);
    const evidence = this.store.workspaceWrites.getPatch(binding.operationId);
    if (operation?.state !== "applied" || evidence?.state !== "confirmed" || evidence.runId !== binding.runId) return null;
    return verifiedFiles(evidence);
  }

  private finishWrite(evidence: WorkspaceWriteEvidence, outcome: NativeFinish["outcome"],
    paths: readonly string[]): Reconciliation {
    if (evidence.state === "unknown") return failed("write_receipt_unknown");
    const repo = this.store.workspaceWrites;
    const at = this.store.now();
    const written = new Set(paths);
    if (evidence.state !== "pending") {
      const recorded = evidence.files.filter((file) => file.written === true);
      const matchesOutcome = (evidence.state === "confirmed" && outcome === "completed") ||
        (evidence.state === "failed" && outcome === "failed");
      if (matchesOutcome && written.size === paths.length && written.size === recorded.length &&
          recorded.every(({ path }) => written.has(path))) return successful(verifiedFiles(evidence));
      repo.blockGeneration(evidence, "write_receipt_conflict", at);
      return failed("write_receipt_conflict");
    }
    const block = (reason: string): Reconciliation => {
      repo.settleWrite(evidence, { state: "unknown", reason }, at);
      return failed(reason);
    };
    if (outcome === "unknown") return block("write_receipt_unknown");
    const workspace = this.store.workspaces.require(evidence.workspaceId);
    if (workspace.generation !== evidence.generation) return block("workspace_generation_changed");
    const generation = repo.getGeneration(evidence.workspaceId, evidence.generation);
    if (generation === null || generation.blockedReason !== null || generation.retiredAt !== null) return block("generation_unavailable");
    const targets = new Set(evidence.files.map(({ path }) => path));
    if (paths.length !== written.size || paths.some((path) => !targets.has(path)) ||
        (outcome === "completed" && written.size !== targets.size)) return block("write_receipt_mismatch");
    const snapshot = this.scanCurrent(workspace, generation);
    if (snapshot === null) return block("write_scan_unavailable");
    const observed = observedWrite(generation.expectedManifest, snapshot, evidence, written);
    if (observed === null) return block("write_bytes_or_scope_mismatch");
    repo.settleWrite(evidence, { state: outcome === "completed" ? "confirmed" : "failed", ...observed }, at);
    repo.updateExpected(evidence, snapshot, at);
    return successful(verifiedFiles({ ...evidence, ...observed }));
  }

  private requireCurrentWorkspace(workspace: Workspace): void {
    const current = this.store.workspaces.require(workspace.workspaceId);
    if (current.generation !== workspace.generation || current.copyRoot !== workspace.copyRoot ||
        current.canonicalRoot !== workspace.canonicalRoot) throw unavailable("workspace_generation_changed");
  }

  private runWorkspace(runId: RunId) {
    const run = this.store.runs.require(runId);
    const session = this.store.sessions.require(run.sessionId);
    const workspace = this.store.workspaces.require(session.workspaceId);
    if (session.workspaceGeneration !== workspace.generation) {
      throw unavailable("workspace_generation_changed");
    }
    return { run, session, workspace };
  }

  private usabilityIssue(workspace: Workspace, ownsLiveCommand?: (operation: OperationRecord) => boolean): string | null {
    this.requireCurrentWorkspace(workspace);
    const repo = this.store.workspaceWrites;
    const generation = repo.getGeneration(workspace.workspaceId, workspace.generation);
    if (generation === null) return "generation_baseline_missing";
    if (generation.retiredAt !== null) return "generation_retired";
    if (generation.blockedReason !== null) return generation.blockedReason;
    if (repo.hasUndeterminedWrite(workspace)) return "write_receipt_pending";
    const unresolved = this.store.listUnresolvedOperations(workspace.workspaceId)
      .filter(({ workspaceGeneration }) => workspaceGeneration === workspace.generation);
    const operation = unresolved[0];
    if (operation !== undefined && (unresolved.length !== 1 || operation.kind !== "shell_exec" ||
        ownsLiveCommand?.(operation) !== true)) return "operation_receipt_unknown";
    return null;
  }

  private currentGeneration(workspace: Workspace): CurrentGeneration {
    const issue = this.usabilityIssue(workspace);
    if (issue !== null) return failed(issue);
    const repo = this.store.workspaceWrites;
    const generation = repo.getGeneration(workspace.workspaceId, workspace.generation);
    if (generation === null) return failed("generation_baseline_missing");
    const manifest = this.scanCurrent(workspace, generation);
    if (manifest !== null && manifestEquals(generation.expectedManifest, manifest)) return { ok: true, generation, manifest };
    const reason = manifest === null ? "copy_scan_unavailable" : "copy_manifest_mismatch";
    repo.blockGeneration(workspace, reason, this.store.now());
    return failed(reason);
  }

  private scanCurrent(workspace: Workspace, generation: WorkspaceWriteGeneration): WorkspaceWriteManifest | null {
    if (workspace.copyRoot === null) return null;
    try {
      const copyRoot = canonicalCopyRoot(workspace.copyRoot);
      if (copyRoot !== generation.copyRoot ||
          checkedDirectoryIdentity(workspace.canonicalRoot) !== generation.sourceIdentity) return null;
      return scanWorkspaceManifest(copyRoot);
    } catch {
      return null;
    }
  }
}
