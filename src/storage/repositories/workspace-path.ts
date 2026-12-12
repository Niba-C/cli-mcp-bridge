import type { IsoTimestamp } from "../../contracts/common.ts";
import type { WorkspaceId } from "../../contracts/ids.ts";
import type { SqliteConnection } from "../db.ts";
import { nullableStr, str, type SqlRow } from "../rows.ts";

export type WorkspacePathEditBackend = "opencode" | "codebuddy";

export interface WorkspacePathAuthorization {
  readonly authorizationId: string;
  readonly workspaceId: WorkspaceId;
  readonly sourceIdentity: string;
  readonly editBackend: WorkspacePathEditBackend | null;
  readonly authorizedAt: IsoTimestamp;
  readonly revokedAt: IsoTimestamp | null;
}

export type WorkspaceDisposition = "delivered" | "abandoned";

function mapAuthorization(row: SqlRow): WorkspacePathAuthorization {
  return {
    authorizationId: str(row, "authorization_id"),
    workspaceId: str(row, "workspace_id") as WorkspaceId,
    sourceIdentity: str(row, "source_identity"),
    editBackend: nullableStr(row, "edit_backend") as WorkspacePathEditBackend | null,
    authorizedAt: str(row, "authorized_at"),
    revokedAt: nullableStr(row, "revoked_at"),
  };
}

export class WorkspacePathRepository {
  private readonly db: SqliteConnection;

  constructor(db: SqliteConnection) {
    this.db = db;
  }

  list(): WorkspacePathAuthorization[] {
    return this.db.raw.prepare("SELECT * FROM workspace_path_authorizations ORDER BY authorized_at, authorization_id")
      .all().map(mapAuthorization);
  }

  get(authorizationId: string): WorkspacePathAuthorization | null {
    const row = this.db.raw.prepare("SELECT * FROM workspace_path_authorizations WHERE authorization_id = ?").get(authorizationId);
    return row === undefined ? null : mapAuthorization(row);
  }

  forWorkspace(workspaceId: WorkspaceId): WorkspacePathAuthorization | null {
    const row = this.db.raw.prepare("SELECT * FROM workspace_path_authorizations WHERE workspace_id = ?").get(workspaceId);
    return row === undefined ? null : mapAuthorization(row);
  }

  forActivePath(root: string): WorkspacePathAuthorization | null {
    const row = this.db.raw.prepare(
      "SELECT * FROM workspace_path_authorizations WHERE canonical_root = ? AND revoked_at IS NULL",
    ).get(root);
    return row === undefined ? null : mapAuthorization(row);
  }

  insert(authorization: WorkspacePathAuthorization, canonicalRoot: string): void {
    this.db.raw.prepare(
      "INSERT INTO workspace_path_authorizations (authorization_id, workspace_id, canonical_root, source_identity, authorized_at, edit_backend) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(authorization.authorizationId, authorization.workspaceId, canonicalRoot, authorization.sourceIdentity,
      authorization.authorizedAt, authorization.editBackend);
  }

  revoke(authorizationId: string, at: IsoTimestamp): void {
    this.db.raw.prepare("UPDATE workspace_path_authorizations SET revoked_at = ? WHERE authorization_id = ? AND revoked_at IS NULL")
      .run(at, authorizationId);
  }

  sourceDigest(workspaceId: WorkspaceId, generation: number): string | null {
    const row = this.db.raw.prepare(
      "SELECT source_digest FROM workspace_path_snapshots WHERE workspace_id = ? AND generation = ?",
    ).get(workspaceId, generation);
    return row === undefined ? null : str(row, "source_digest");
  }

  insertSnapshot(workspaceId: WorkspaceId, generation: number, sourceDigest: string, at: IsoTimestamp): void {
    this.db.raw.prepare(
      "INSERT INTO workspace_path_snapshots (workspace_id, generation, source_digest, created_at) VALUES (?, ?, ?, ?)",
    ).run(workspaceId, generation, sourceDigest, at);
  }

  artifactInventory(workspaceId: WorkspaceId, generation: number) {
    return this.db.raw.prepare(
      "SELECT a.artifact_id, a.sha256, a.label, a.truncated FROM artifacts a JOIN runs r ON a.run_id = r.run_id " +
      "JOIN sessions s ON r.session_id = s.session_id WHERE r.workspace_id = ? AND s.workspace_generation = ? ORDER BY a.artifact_id",
    ).all(workspaceId, generation);
  }

  disposition(workspaceId: WorkspaceId, generation: number, inventoryDigest: string): WorkspaceDisposition | null {
    const row = this.db.raw.prepare(
      "SELECT disposition FROM workspace_path_dispositions WHERE workspace_id = ? AND generation = ? AND inventory_digest = ?",
    ).get(workspaceId, generation, inventoryDigest);
    return row === undefined ? null : str(row, "disposition") as WorkspaceDisposition;
  }

  recordDisposition(workspaceId: WorkspaceId, generation: number, inventoryDigest: string,
    inventory: unknown, disposition: WorkspaceDisposition, at: IsoTimestamp): void {
    this.db.raw.prepare(
      "INSERT INTO workspace_path_dispositions (workspace_id, generation, inventory_digest, artifact_inventory, disposition, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(workspaceId, generation, inventoryDigest, JSON.stringify(inventory), disposition, at);
  }
}
