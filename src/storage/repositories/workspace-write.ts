import type { IsoTimestamp } from "../../contracts/common.ts";
import { ZBridgeError } from "../../contracts/errors.ts";
import type { ApprovalId, ArtifactId, OperationId, RunId, WorkspaceId } from "../../contracts/ids.ts";
import type { BackendId } from "../../contracts/version.ts";
import type { SqliteConnection } from "../db.ts";
import { nullableNum, nullableStr, num, str, type SqlRow } from "../rows.ts";

export interface WorkspaceFileState {
  readonly sha256: string;
  readonly identity: string;
}

export interface WorkspaceDirectoryState {
  readonly path: string;
  readonly identity: string;
}

export interface WorkspaceWriteManifest {
  readonly version: 1;
  readonly rootIdentity: string;
  readonly directories: readonly WorkspaceDirectoryState[];
  readonly files: readonly (WorkspaceFileState & { readonly path: string })[];
}

export interface VerifiedFileChange {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
}

interface GenerationKey {
  readonly workspaceId: WorkspaceId;
  readonly generation: number;
}

export interface WorkspaceWriteGeneration extends GenerationKey {
  readonly sourceIdentity: string;
  readonly copyRoot: string;
  readonly initialManifest: WorkspaceWriteManifest;
  readonly expectedManifest: WorkspaceWriteManifest;
  readonly retiredAt: IsoTimestamp | null;
  readonly blockedReason: string | null;
}

export interface WorkspaceWriteRun extends GenerationKey {
  readonly runId: RunId;
  readonly baseline: WorkspaceWriteManifest;
  readonly settledAt: IsoTimestamp | null;
  readonly files: readonly VerifiedFileChange[] | null;
  readonly blockedReason: string | null;
}

export interface WorkspaceWriteTarget extends VerifiedFileChange {
  readonly beforeIdentity: string | null;
}

export interface WorkspaceWriteFile extends WorkspaceWriteTarget {
  readonly observed: WorkspaceFileState | null;
  readonly written: boolean | null;
}

export type WorkspaceWriteOutcome =
  | { readonly state: "confirmed" | "failed"; readonly directoriesAdded: readonly WorkspaceDirectoryState[];
      readonly files: readonly (WorkspaceWriteFile & { readonly written: boolean })[] }
  | { readonly state: "unknown"; readonly reason: string };

type WorkspaceWriteState = "pending" | WorkspaceWriteOutcome["state"];

interface InsertEvidence extends GenerationKey {
  readonly runId: RunId;
  readonly backendId: BackendId;
  readonly attemptId: string;
  readonly toolCallId: string | null;
  readonly approvalId: ApprovalId | null;
  readonly operationId: OperationId | null;
  readonly inputHash: string;
}

export interface WorkspaceWriteEvidence extends InsertEvidence {
  readonly sequence: number;
  readonly state: WorkspaceWriteState;
  readonly files: readonly WorkspaceWriteFile[];
  readonly directoriesAdded: readonly WorkspaceDirectoryState[];
}

export interface WorkspaceWriteArtifact extends GenerationKey {
  readonly artifactId: ArtifactId;
  readonly runId: RunId;
  readonly operationId: OperationId | null;
  readonly sha256: string;
  readonly files: readonly VerifiedFileChange[];
}

function json<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function generationKey(row: SqlRow): GenerationKey {
  return { workspaceId: str(row, "workspace_id") as WorkspaceId, generation: num(row, "generation") };
}

function mapRun(row: SqlRow): WorkspaceWriteRun {
  const files = nullableStr(row, "verified_files");
  return {
    ...generationKey(row),
    runId: str(row, "run_id") as RunId,
    baseline: json(str(row, "baseline")),
    settledAt: nullableStr(row, "settled_at"),
    files: files === null ? null : json(files),
    blockedReason: nullableStr(row, "blocked_reason"),
  };
}

function mapFile(row: SqlRow): WorkspaceWriteFile {
  const written = nullableNum(row, "verified_written");
  const observedSha256 = nullableStr(row, "observed_sha256");
  const observedIdentity = nullableStr(row, "observed_identity");
  return {
    path: str(row, "path"),
    before: nullableStr(row, "before_sha256"),
    beforeIdentity: nullableStr(row, "before_identity"),
    after: nullableStr(row, "after_sha256"),
    observed: observedSha256 === null || observedIdentity === null ? null : { sha256: observedSha256, identity: observedIdentity },
    written: written === null ? null : written === 1,
  };
}

export class WorkspaceWriteRepository {
  private readonly db: SqliteConnection;

  constructor(db: SqliteConnection) {
    this.db = db;
  }

  getGeneration(workspaceId: WorkspaceId, generation: number): WorkspaceWriteGeneration | null {
    const row = this.db.raw.prepare(
      "SELECT * FROM workspace_write_generations WHERE workspace_id = ? AND generation = ?",
    ).get(workspaceId, generation);
    return row === undefined ? null : {
      ...generationKey(row),
      sourceIdentity: str(row, "source_identity"),
      copyRoot: str(row, "copy_root"),
      initialManifest: json(str(row, "initial_manifest")),
      expectedManifest: json(str(row, "expected_manifest")),
      retiredAt: nullableStr(row, "retired_at"),
      blockedReason: nullableStr(row, "blocked_reason"),
    };
  }

  insertGeneration(key: GenerationKey, sourceIdentity: string, copyRoot: string, manifest: WorkspaceWriteManifest,
    kind: "new_copy" | "verified_legacy", at: IsoTimestamp): void {
    const snapshot = JSON.stringify(manifest);
    this.db.raw.prepare(`INSERT INTO workspace_write_generations
      (workspace_id, generation, source_identity, copy_root, initial_manifest, expected_manifest,
       baseline_kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(key.workspaceId, key.generation, sourceIdentity, copyRoot, snapshot, snapshot, kind, at, at);
  }

  blockGeneration(key: GenerationKey, reason: string, at: IsoTimestamp): void {
    this.db.raw.prepare(`UPDATE workspace_write_generations SET blocked_reason = ?, updated_at = ?
      WHERE workspace_id = ? AND generation = ? AND blocked_reason IS NULL`)
      .run(reason, at, key.workspaceId, key.generation);
  }

  retireGeneration(key: GenerationKey, at: IsoTimestamp): void {
    this.db.raw.prepare(`INSERT INTO workspace_write_retirements (workspace_id, generation, retired_at)
      VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).run(key.workspaceId, key.generation, at);
    this.db.raw.prepare(`UPDATE workspace_write_generations SET retired_at = ?, updated_at = ?
      WHERE workspace_id = ? AND generation = ? AND retired_at IS NULL`)
      .run(at, at, key.workspaceId, key.generation);
  }

  updateExpected(key: GenerationKey, manifest: WorkspaceWriteManifest, at: IsoTimestamp): void {
    const result = this.db.raw.prepare(`UPDATE workspace_write_generations SET expected_manifest = ?, updated_at = ?
      WHERE workspace_id = ? AND generation = ? AND blocked_reason IS NULL AND retired_at IS NULL`)
      .run(JSON.stringify(manifest), at, key.workspaceId, key.generation);
    if (Number(result.changes) !== 1) throw new ZBridgeError("POLICY_REVOKED", "工作副本代际无法更新核对状态");
  }

  getRun(runId: RunId): WorkspaceWriteRun | null {
    const row = this.db.raw.prepare("SELECT * FROM workspace_write_runs WHERE run_id = ?").get(runId);
    return row === undefined ? null : mapRun(row);
  }

  openRuns(): readonly WorkspaceWriteRun[] {
    return this.db.raw.prepare("SELECT * FROM workspace_write_runs WHERE settled_at IS NULL ORDER BY created_at").all().map(mapRun);
  }

  hasOpenRun(key: GenerationKey): boolean {
    return this.db.raw.prepare(`SELECT 1 FROM workspace_write_runs WHERE workspace_id = ? AND generation = ?
      AND settled_at IS NULL LIMIT 1`).get(key.workspaceId, key.generation) !== undefined;
  }

  insertRun(runId: RunId, key: GenerationKey, manifest: WorkspaceWriteManifest, at: IsoTimestamp): void {
    this.db.raw.prepare(`INSERT INTO workspace_write_runs
      (run_id, workspace_id, generation, baseline, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(runId, key.workspaceId, key.generation, JSON.stringify(manifest), at);
  }

  settleRun(runId: RunId, at: IsoTimestamp, outcome:
    { readonly files: readonly VerifiedFileChange[] } | { readonly reason: string }): void {
    this.db.raw.prepare(`UPDATE workspace_write_runs SET settled_at = ?, verified_files = ?, blocked_reason = ?
      WHERE run_id = ? AND settled_at IS NULL`).run(
      at, "files" in outcome ? JSON.stringify(outcome.files) : null, "reason" in outcome ? outcome.reason : null, runId,
    );
  }

  hasUndeterminedWrite(key: GenerationKey): boolean {
    return this.db.raw.prepare(`SELECT 1 FROM workspace_write_evidence WHERE workspace_id = ? AND generation = ?
      AND state IN ('pending','unknown') LIMIT 1`).get(key.workspaceId, key.generation) !== undefined;
  }

  pendingOnRestart(at: IsoTimestamp): void {
    const affected = this.db.raw.prepare(
      "SELECT DISTINCT workspace_id, generation FROM workspace_write_evidence WHERE state = 'pending'",
    ).all();
    for (const row of affected) this.blockGeneration(generationKey(row), "write_receipt_lost", at);
    this.db.raw.prepare(`UPDATE workspace_write_evidence SET state = 'unknown', settled_at = ?, blocked_reason = ?
      WHERE state = 'pending'`).run(at, "write_receipt_lost");
  }

  private mapEvidence(row: SqlRow): WorkspaceWriteEvidence {
    const sequence = num(row, "sequence");
    const dirs = nullableStr(row, "directories_added");
    return {
      ...generationKey(row),
      sequence,
      runId: str(row, "run_id") as RunId,
      backendId: str(row, "backend_id") as BackendId,
      attemptId: str(row, "attempt_id"),
      toolCallId: nullableStr(row, "tool_call_id"),
      approvalId: nullableStr(row, "approval_id") as ApprovalId | null,
      operationId: nullableStr(row, "operation_id") as OperationId | null,
      inputHash: str(row, "input_hash"),
      state: str(row, "state") as WorkspaceWriteState,
      directoriesAdded: dirs === null ? [] : json(dirs),
      files: this.db.raw.prepare("SELECT * FROM workspace_write_files WHERE sequence = ? ORDER BY path").all(sequence).map(mapFile),
    };
  }

  listWrites(runId: RunId): readonly WorkspaceWriteEvidence[] {
    return this.db.raw.prepare("SELECT * FROM workspace_write_evidence WHERE run_id = ? ORDER BY sequence")
      .all(runId).map((row) => this.mapEvidence(row));
  }

  getNative(attemptId: string, toolCallId: string): WorkspaceWriteEvidence | null {
    const row = this.db.raw.prepare("SELECT * FROM workspace_write_evidence WHERE attempt_id = ? AND tool_call_id = ?")
      .get(attemptId, toolCallId);
    return row === undefined ? null : this.mapEvidence(row);
  }

  getPatch(operationId: OperationId): WorkspaceWriteEvidence | null {
    const row = this.db.raw.prepare("SELECT * FROM workspace_write_evidence WHERE operation_id = ?").get(operationId);
    return row === undefined ? null : this.mapEvidence(row);
  }

  insertWrite(input: InsertEvidence, files: readonly WorkspaceWriteTarget[], at: IsoTimestamp): void {
    const inserted = this.db.raw.prepare(`INSERT INTO workspace_write_evidence
      (workspace_id, generation, run_id, backend_id, attempt_id, tool_call_id, approval_id, operation_id,
       input_hash, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`).run(
      input.workspaceId, input.generation, input.runId, input.backendId, input.attemptId, input.toolCallId,
      input.approvalId, input.operationId, input.inputHash, at,
    );
    const stmt = this.db.raw.prepare(`INSERT INTO workspace_write_files
      (sequence, path, before_sha256, before_identity, after_sha256) VALUES (?, ?, ?, ?, ?)`);
    for (const file of files) stmt.run(inserted.lastInsertRowid, file.path, file.before, file.beforeIdentity, file.after);
  }

  settleWrite(evidence: WorkspaceWriteEvidence, outcome: WorkspaceWriteOutcome, at: IsoTimestamp): void {
    const result = this.db.raw.prepare(`UPDATE workspace_write_evidence
      SET state = ?, blocked_reason = ?, directories_added = ?, settled_at = ?
      WHERE sequence = ? AND state = 'pending'`).run(
      outcome.state, outcome.state === "unknown" ? outcome.reason : null,
      outcome.state === "unknown" ? null : JSON.stringify(outcome.directoriesAdded), at, evidence.sequence,
    );
    if (Number(result.changes) !== 1) throw new ZBridgeError("REVISION_CONFLICT", "写入调用已核销");
    if (outcome.state === "unknown") {
      this.blockGeneration(evidence, outcome.reason, at);
      return;
    }
    const stmt = this.db.raw.prepare(`UPDATE workspace_write_files
      SET observed_sha256 = ?, observed_identity = ?, verified_written = ? WHERE sequence = ? AND path = ?`);
    for (const file of outcome.files) stmt.run(
      file.observed?.sha256 ?? null, file.observed?.identity ?? null, file.written ? 1 : 0, evidence.sequence, file.path,
    );
  }

  insertArtifact(binding: WorkspaceWriteArtifact): void {
    this.db.raw.prepare(`INSERT INTO workspace_write_artifacts
      (artifact_id, run_id, workspace_id, generation, operation_id, artifact_sha256, verified_files)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(binding.artifactId, binding.runId, binding.workspaceId, binding.generation,
      binding.operationId, binding.sha256, JSON.stringify(binding.files));
  }

  getArtifact(artifactId: ArtifactId): WorkspaceWriteArtifact | null {
    const row = this.db.raw.prepare("SELECT * FROM workspace_write_artifacts WHERE artifact_id = ?").get(artifactId);
    return row === undefined ? null : {
      ...generationKey(row),
      artifactId,
      runId: str(row, "run_id") as RunId,
      operationId: nullableStr(row, "operation_id") as OperationId | null,
      sha256: str(row, "artifact_sha256"),
      files: json(str(row, "verified_files")),
    };
  }

  /** Without per-call evidence, only dispatches proven read-only can coexist with a legacy baseline. */
  hasLegacyWriteRisk(key: GenerationKey): boolean {
    return this.db.raw.prepare(`SELECT 1
      FROM sessions AS s JOIN runs AS r ON r.session_id = s.session_id
      LEFT JOIN dispatch_intents AS d ON d.run_id = r.run_id
      WHERE s.workspace_id = ? AND s.workspace_generation = ? AND (
        r.state NOT IN ('completed','failed','cancelled','interrupted','timed_out','unknown')
        OR (d.attempt_id IS NOT NULL AND d.phase <> 'not_sent' AND (
          r.profile = 'edit' OR r.state = 'unknown' OR d.phase IN ('unknown','possibly_sent')
          OR EXISTS (SELECT 1 FROM approvals AS a WHERE a.run_id = r.run_id AND a.state = 'approved')
          OR EXISTS (SELECT 1 FROM operations AS o WHERE o.run_id = r.run_id AND
            o.state IN ('applied','failed','unknown'))
        ))
      ) LIMIT 1`).get(key.workspaceId, key.generation) !== undefined;
  }
}
