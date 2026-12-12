import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, normalize, relative, sep } from "node:path";
import type { WorkspaceConfig } from "../contracts/config.ts";
import { ZBridgeError } from "../contracts/errors.ts";
import type { WorkspaceId } from "../contracts/ids.ts";
import { payloadHash } from "../contracts/json.ts";
import type { Workspace, WorkspaceProfile } from "../contracts/workspace.ts";
import { checkedOwnedDirectoryIdentity } from "../core/checked-file.ts";
import { canonicalPath } from "../core/seatbelt.ts";
import type { BridgeStore } from "../storage/store.ts";
import type { WorkspaceDisposition, WorkspacePathAuthorization, WorkspacePathEditBackend } from "../storage/repositories/workspace-path.ts";
import type { DaemonPaths } from "./layout.ts";
import { WorkspaceManager } from "./workspacemgr.ts";
import type { WorkspaceWriteLedger } from "./workspace-write-ledger.ts";
import { scanWorkspaceManifest } from "./workspace-write-manifest.ts";

const broadNames = new Set(["desktop", "documents", "downloads", "projects", "developer", "workspace", "workspaces",
  "agent_workspace", "repos", "repositories", "code", "src", "applications", "public", "shared", "users", "volumes", "tmp", "temp"]);
const sensitiveName = /^(?:\..*|library|system|keychains?|credentials?|secrets?|passwords?|ssh|gnupg|\.?aws|private|backups?|mail|cookies?)$/i;

export function workspacePathUnavailable(reason: string): ZBridgeError {
  return new ZBridgeError("WORKSPACE_NOT_ALLOWED", "项目路径不可用。请使用已登记的 workspaceId，或请本机 operator 选择并授权具体项目目录。", {
    details: { reason },
  });
}

function within(path: string, parent: string): boolean {
  const section = relative(parent, path);
  return section !== ".." && !section.startsWith(".." + sep) && !isAbsolute(section);
}

function overlaps(left: string, right: string): boolean {
  return within(left, right) || within(right, left);
}

function requestedPath(input: string): string {
  // Reject ASCII controls before using this value as a filesystem or sandbox path.
  // oxlint-disable-next-line no-control-regex
  if (!isAbsolute(input) || /[\x00-\x1f\x7f*?[\]{}\\]/.test(input) || input.split(sep).includes("..")) {
    throw workspacePathUnavailable("workspace_path_not_absolute");
  }
  const path = normalize(input).replace(/\/+$/, "") || "/";
  // macOS has a platform-owned /tmp alias. Other symlink spellings never select a grant.
  return process.platform === "darwin" && path.startsWith("/tmp/") ? "/private" + path : path;
}

function profilesFor(editBackend: WorkspacePathEditBackend | null): WorkspaceProfile[] {
  return editBackend === null ? ["review"] : ["review", "edit"];
}

export class WorkspacePathRegistry {
  private readonly store: BridgeStore;
  private readonly paths: DaemonPaths;
  private readonly ledger: WorkspaceWriteLedger;

  constructor(store: BridgeStore, paths: DaemonPaths, ledger: WorkspaceWriteLedger) {
    this.store = store;
    this.paths = paths;
    this.ledger = ledger;
  }

  configFor(workspace: Workspace, grant: WorkspacePathAuthorization): WorkspaceConfig {
    return {
      id: workspace.name, root: workspace.canonicalRoot, profiles: profilesFor(grant.editBackend),
      ...(grant.editBackend === "opencode" ? { nativeWritePreview: true } : {}),
      ...(grant.editBackend === "codebuddy" ? { codebuddyWritePreview: true, codebuddyNativeWriteMode: "both" } : {}),
    };
  }

  summary(authorization: WorkspacePathAuthorization) {
    const workspace = this.store.workspaces.require(authorization.workspaceId);
    return {
      authorizationId: authorization.authorizationId, workspaceId: workspace.workspaceId, generation: workspace.generation,
      profile: "review", profiles: workspace.profiles, editBackend: authorization.editBackend, authorizedAt: authorization.authorizedAt, revokedAt: authorization.revokedAt, copied: workspace.copyRoot !== null,
    };
  }

  authorize(input: string, protectedRoots: readonly string[], editBackend: WorkspacePathEditBackend | null) {
    const root = requestedPath(input);
    const home = canonicalPath(homedir());
    const temporary = process.platform === "darwin" ? "/private/tmp" : "/tmp";
    const parent = within(root, home) ? home : temporary;
    const parts = relative(parent, root).split(sep);
    if (root === parent || !within(root, parent) || broadNames.has(parts.at(-1)?.toLowerCase() ?? "") ||
        parts.some((part) => sensitiveName.test(part)) || [this.paths.dataRoot, ...protectedRoots].some((path) => overlaps(root, canonicalPath(path)))) {
      throw workspacePathUnavailable("workspace_path_scope_denied");
    }
    let identity: string;
    try {
      if (realpathSync.native(root) !== root) throw workspacePathUnavailable("workspace_path_not_canonical");
      identity = checkedOwnedDirectoryIdentity(root);
    } catch (error) {
      if (error instanceof ZBridgeError) throw error;
      throw workspacePathUnavailable("workspace_path_unavailable");
    }
    return this.store.transaction(() => {
      const repo = this.store.workspacePaths;
      const existing = repo.forActivePath(root);
      if (existing !== null) {
        if (existing.sourceIdentity !== identity) throw workspacePathUnavailable("workspace_path_identity_changed");
        if (existing.editBackend !== editBackend) {
          throw new ZBridgeError("POLICY_REVOKED", "授权范围已固定，请先撤销再按所需范围重新授权", {
            details: { reason: "workspace_path_scope_change_requires_new_grant" },
          });
        }
        return this.summary(existing);
      }
      const active = repo.list().filter(({ revokedAt }) => revokedAt === null);
      if (active.length >= 32) throw new ZBridgeError("RESOURCE_EXHAUSTED", "本机路径授权已达上限");
      if (active.some((grant) => overlaps(root, this.store.workspaces.require(grant.workspaceId).canonicalRoot) || grant.sourceIdentity === identity)) {
        throw workspacePathUnavailable("workspace_path_scope_overlap");
      }
      const uuid = randomUUID();
      const workspace = this.store.createWorkspace({ name: "path-" + uuid.replaceAll("-", "").slice(0, 26),
        canonicalRoot: root, profiles: profilesFor(editBackend) });
      const grant = { authorizationId: "wa_" + uuid, workspaceId: workspace.workspaceId, sourceIdentity: identity,
        editBackend, authorizedAt: this.store.now(), revokedAt: null };
      repo.insert(grant, root);
      return this.summary(grant);
    });
  }

  select(input: string): Workspace {
    const grant = this.store.workspacePaths.forActivePath(requestedPath(input));
    if (grant === null) throw workspacePathUnavailable("workspace_path_unauthorized");
    const workspace = this.store.workspaces.require(grant.workspaceId);
    this.assertCurrent(workspace, grant);
    return workspace;
  }

  assertCurrent(workspace: Workspace, grant: WorkspacePathAuthorization): void {
    if (grant.revokedAt !== null || workspace.workspaceId !== grant.workspaceId) {
      throw workspacePathUnavailable("workspace_authorization_revoked");
    }
    try {
      if (checkedOwnedDirectoryIdentity(workspace.canonicalRoot) === grant.sourceIdentity) return;
    } catch { /* A missing, redirected or unreadable directory invalidates the grant. */ }
    throw workspacePathUnavailable("workspace_path_identity_changed");
  }

  private scanSource(workspace: Workspace) {
    try {
      return scanWorkspaceManifest(workspace.canonicalRoot, "source");
    } catch {
      throw workspacePathUnavailable("workspace_path_snapshot_unavailable");
    }
  }

  prepare(workspace: Workspace, grant: WorkspacePathAuthorization, busy: boolean, continuing: boolean): Workspace {
    this.assertCurrent(workspace, grant);
    const source = this.scanSource(workspace);
    const digest = payloadHash(source);
    const sameSource = this.store.workspacePaths.sourceDigest(workspace.workspaceId, workspace.generation) === digest;
    if (sameSource) {
      if (!busy) this.ledger.verifyCurrent(workspace);
      return workspace;
    }
    if (busy || this.store.workspaceWrites.hasOpenRun(workspace)) {
      throw new ZBridgeError("SESSION_BUSY", "源目录已变化，工作副本仍有排队任务、执行或收尾", {
        details: { reason: "workspace_source_changed_busy" },
      });
    }
    if (continuing) {
      throw new ZBridgeError("POLICY_REVOKED", "项目源已变化，请发起新会话刷新工作副本", {
        details: { reason: "workspace_source_changed_new_session_required" },
      });
    }
    if (workspace.copyRoot !== null) {
      this.ledger.verifyCurrent(workspace);
      const inventory = this.store.workspacePaths.artifactInventory(workspace.workspaceId, workspace.generation);
      if (inventory.length !== 0 && this.store.workspacePaths.disposition(workspace.workspaceId, workspace.generation, payloadHash(inventory)) === null) {
        throw new ZBridgeError("POLICY_REVOKED", "旧代际仍有待交付工件，请由本机 operator 记录交付或放弃", {
          details: { reason: "workspace_artifacts_undelivered", workspaceId: workspace.workspaceId, generation: workspace.generation },
        });
      }
    }
    try {
      const outcome = new WorkspaceManager(this.store, this.paths).register(workspace.name, workspace.canonicalRoot, workspace.profiles, {
        managedPath: true,
        refreshCopy: workspace.copyRoot !== null,
        initializeReservedCopy: workspace.copyRoot === null,
        onRegistered: (next, previous) => {
          this.assertCurrent(next, grant);
          if (previous?.copyRoot != null) this.ledger.retireGeneration(previous);
          this.ledger.initializeGeneration(next, source);
          this.assertCurrent(next, grant);
          this.store.workspacePaths.insertSnapshot(next.workspaceId, next.generation, digest, this.store.now());
        },
      });
      return outcome.workspace;
    } catch (error) {
      if (error instanceof ZBridgeError && (error.code === "POLICY_REVOKED" || error.code === "RESOURCE_EXHAUSTED")) throw error;
      throw workspacePathUnavailable("workspace_path_copy_unavailable");
    }
  }

  recordDisposition(workspaceId: WorkspaceId, generation: number, disposition: WorkspaceDisposition) {
    return this.store.transaction(() => {
      const repo = this.store.workspacePaths;
      if (repo.sourceDigest(workspaceId, generation) === null) throw new ZBridgeError("NOT_FOUND", "此工作区代际没有路径副本");
      const inventory = repo.artifactInventory(workspaceId, generation);
      const digest = payloadHash(inventory);
      const previous = repo.disposition(workspaceId, generation, digest);
      if (previous !== null && previous !== disposition) {
        throw new ZBridgeError("IDEMPOTENCY_CONFLICT", "这批工件已有交付或放弃记录");
      }
      if (previous === null) repo.recordDisposition(workspaceId, generation, digest, inventory, disposition, this.store.now());
      return { workspaceId, generation, disposition, artifactCount: inventory.length, inventorySha256: digest };
    });
  }
}
