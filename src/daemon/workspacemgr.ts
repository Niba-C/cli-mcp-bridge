/**
 * 工作区登记与独立工作副本（OC-04 §2）。
 *
 * 硬规则：
 * - 登记只接受 realpath 之后的目录，路径规则沿用 `contracts/config.ts`；
 * - **普通重启不换 generation**：同 slug + 同 realpath + 同 profiles → 复用既有
 *   登记与副本。只有登记信息真正变化（root 变了拒绝同 slug；profiles 变化）
 *   或明确要求刷新副本时才递增 generation；
 * - 同 slug 但不同 realpath：直接拒绝，避免同一个名字悄悄换目录；
 * - 工作副本是**纯文件复制**：不执行任何 .git hooks、用户脚本或包管理器；
 * - 不复制 `.git`、凭据类文件（.env／*.key／auth.json…）与本地策略配置
 *   （.opencode／opencode.json／opencode.jsonc／.mcp.json…），
 *   worker 的配置由 daemon 受控生成；
 * - 不跟随逃逸 symlink：所有 symlink 条目一律跳过；
 * - 副本目标**排他新建**：目标已存在即拒绝（半成品/历史副本不覆盖）；
 *   源与目标重叠（互相包含）拒绝；复制失败清理半成品。
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProductConfig } from "../contracts/config.ts";
import { checkWorkspaceRoot } from "../contracts/config.ts";
import { ZBridgeError } from "../contracts/errors.ts";
import { isProtectedPatchPath } from "../contracts/operation.ts";
import type { Workspace, WorkspaceProfile } from "../contracts/workspace.ts";
import { checkedDirectoryIdentity, copyCheckedFile } from "../core/checked-file.ts";
import { canonicalPath } from "../core/seatbelt.ts";
import type { BridgeStore } from "../storage/index.ts";
import { ensureDaemonDir } from "./lock.ts";
import type { DaemonPaths } from "./layout.ts";

/** 完全跳过的目录名：版本库（含 hooks）与本产品不迁移的用户策略/依赖目录。 */
const SKIPPED_DIR_NAMES: ReadonlySet<string> = new Set([".git", ".opencode", ".claude", ".cursor", "node_modules"]);

/** 跳过的文件：凭据、密钥与本地策略/代理配置；命中即不复制，不计入错误。 */
const SKIPPED_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(\..+)?$/i,
  /^auth\.json$/i,
  /^\.netrc$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.pfx$/i,
  /\.p12$/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /^id_ecdsa/i,
  /credentials\.json$/i,
  /^\.mcp\.json$/i,
  /^opencode\.json$/i,
  /^opencode\.jsonc$/i,
  /^\.opencode\.json$/i,
  /^\.opencode\.jsonc$/i,
  /^\.claude\.json$/i,
];

const MAX_COPY_FILES = 10_000;
const MAX_COPY_BYTES = 256 * 1024 * 1024;

export interface CopyReport {
  readonly files: number;
  readonly bytes: number;
  readonly skipped: number;
}

export interface RegistrationResult {
  readonly workspace: Workspace;
  readonly copyRoot: string | null;
  readonly copy: CopyReport | null;
  readonly generationBumped: boolean;
  readonly reused: boolean;
}

type RegistrationHook = (workspace: Workspace, previous?: Workspace) => void;

interface RegistrationOptions {
  readonly refreshCopy?: boolean;
  readonly initializeReservedCopy?: boolean;
  readonly managedPath?: boolean;
  readonly onRegistered?: RegistrationHook;
}

interface CreatedCopy {
  readonly report: CopyReport;
  readonly realPath: string;
  readonly identity: string;
}

function removeCreatedCopy(path: string, identity: string): void {
  try {
    if (checkedDirectoryIdentity(path) === identity) rmSync(path, { recursive: true, force: true });
  } catch {
    // The failed operation’s error is more useful than a cleanup error.
  }
}

export function isWorkspaceCopySkippedDirectory(name: string): boolean {
  const normalized = name.toLowerCase();
  return SKIPPED_DIR_NAMES.has(normalized) || isProtectedPatchPath(`${normalized}/`);
}

export function isWorkspaceCopySkippedFile(name: string): boolean {
  return isProtectedPatchPath(name) || SKIPPED_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

function sameProfiles(a: readonly WorkspaceProfile[], b: readonly WorkspaceProfile[]): boolean {
  return a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");
}

function isInsidePath(candidate: string, ancestor: string): boolean {
  const from = relative(ancestor, candidate);
  return !isAbsolute(from) && from !== ".." && !from.startsWith(`..${sep}`);
}

/** A future runtime path can have missing components, but an existing ancestor must resolve. */
function canonicalDirectoryCandidate(path: string): string {
  const absolute = resolve(path);
  const entry = lstatSync(absolute, { throwIfNoEntry: false });
  if (entry !== undefined) {
    const real = realpathSync.native(absolute);
    checkedDirectoryIdentity(real);
    return real;
  }
  return join(canonicalDirectoryCandidate(dirname(absolute)), basename(absolute));
}

function hasAncestorIdentity(path: string, target: string): boolean {
  const entry = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (entry === undefined) return false;
  for (let cursor = path;; cursor = dirname(cursor)) {
    const candidate = lstatSync(cursor, { bigint: true, throwIfNoEntry: false });
    if (candidate?.dev === entry.dev && candidate.ino === entry.ino) return true;
    if (dirname(cursor) === cursor) return false;
  }
}

function assertDisjoint(first: string, second: string): void {
  if (isInsidePath(first, second) || isInsidePath(second, first) ||
      hasAncestorIdentity(first, second) || hasAncestorIdentity(second, first)) {
    throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "源目录与工作副本、状态或守护进程目录重叠");
  }
}

/** Use the same protected source view for every worker and bridge-controlled process. */
export function workspaceSourceRoots(workspaces: readonly Workspace[]): string[] {
  return [...new Set(workspaces.flatMap(({ canonicalRoot }) => [canonicalRoot, canonicalPath(canonicalRoot)]))];
}

function assertSourceLayout(source: string, otherRoots: readonly string[]): void {
  for (const root of otherRoots) assertDisjoint(source, canonicalDirectoryCandidate(root));
}

function validatedSourceRoot(root: string, protectedLayout: readonly string[], allowPrivateTempProject = false): string {
  try {
    const real = realpathSync.native(root);
    checkedDirectoryIdentity(real);
    const temporary = canonicalDirectoryCandidate(tmpdir());
    const systemTemp = canonicalDirectoryCandidate("/tmp");
    const eligibleTempProject = allowPrivateTempProject && real !== systemTemp && isInsidePath(real, systemTemp);
    const problem = checkWorkspaceRoot(real, undefined, temporary, eligibleTempProject);
    if (problem !== null || /[\0\r\n]/.test(real)) {
      throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", problem ?? "工作区根目录含控制字符");
    }
    assertSourceLayout(real, protectedLayout);
    return real;
  } catch (error) {
    if (error instanceof ZBridgeError) throw error;
    throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "工作区 root 不存在或无法确认目录身份", {
      cause: error instanceof Error ? error : undefined,
    });
  }
}

/** Reject source overlap before daemon storage directories are created or opened. */
export function assertWorkspaceRegistrationRoots(config: ProductConfig, paths: DaemonPaths): void {
  for (const { root } of config.workspaces) validatedSourceRoot(root, [paths.dataRoot, paths.workspacesDir]);
}

function canonicalRuntimePath(path: string, dataRoot: string, realDataRoot: string): string {
  const logicalRoot = resolve(dataRoot);
  const logicalPath = resolve(path);
  // Only the spelling above the daemon's top-level data root can be a system alias.
  const expected = isInsidePath(logicalPath, logicalRoot) ? join(realDataRoot, relative(logicalRoot, logicalPath)) : logicalPath;
  if (canonicalDirectoryCandidate(path) !== expected) {
    throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "工作副本或状态目录经过非预期的路径别名");
  }
  return expected;
}

export function assertWorkspaceWorkerRoots(
  workspace: Workspace, paths: DaemonPaths, stateRoot: string,
  extraWritable: readonly string[] = [], protectedSourceRoots: readonly string[] = [],
): void {
  try {
    checkedDirectoryIdentity(workspace.canonicalRoot);
    if (workspace.copyRoot === null) throw new Error("Missing workspace copy");
    const realDataRoot = canonicalDirectoryCandidate(paths.dataRoot);
    const copyRoot = canonicalRuntimePath(workspace.copyRoot, paths.dataRoot, realDataRoot);
    checkedDirectoryIdentity(copyRoot);
    const workerRoots = [stateRoot, ...extraWritable].map((path) => canonicalRuntimePath(path, paths.dataRoot, realDataRoot));
    for (const source of new Set([workspace.canonicalRoot, ...protectedSourceRoots])) {
      assertSourceLayout(source, [realDataRoot, copyRoot, ...workerRoots]);
    }
    for (const root of workerRoots) assertDisjoint(copyRoot, root);
  } catch (error) {
    if (error instanceof ZBridgeError) throw error;
    throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "无法确认工作区源目录、副本和运行目录身份", {
      cause: error instanceof Error ? error : undefined,
    });
  }
}

export class WorkspaceManager {
  private readonly store: BridgeStore;
  private readonly paths: DaemonPaths;

  constructor(store: BridgeStore, paths: DaemonPaths) {
    this.store = store;
    this.paths = paths;
  }

  /**
   * daemon 启动时同步配置里的工作区。
   *
   * 重启语义：同 slug + 同 root + 同 profiles = 复用（generation 不变、副本不重建）。
   * profiles 变化 = 登记变化 → generation+1 并新建副本。root 变化 = 拒绝。
   */
  registerAllFromConfig(config: ProductConfig, onRegistered?: RegistrationHook): RegistrationResult[] {
    const results: RegistrationResult[] = [];
    // Validate every source against the runtime layout before creating any copy.
    const entries = config.workspaces.map((entry) => ({ ...entry, root: this.sourceRoot(entry.root) }));
    for (const entry of entries) results.push(this.register(entry.id, entry.root, entry.profiles, { onRegistered }));
    return results;
  }

  register(slug: string, root: string, profiles: readonly WorkspaceProfile[], options: RegistrationOptions = {}): RegistrationResult {
    if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(slug)) {
      throw new ZBridgeError("INVALID_ARGUMENT", "workspace slug 只允许小写字母、数字和连字符（2–32 位）");
    }
    if (profiles.length === 0) {
      throw new ZBridgeError("INVALID_ARGUMENT", "workspace profiles 不能为空");
    }
    const real = this.sourceRoot(root, options.managedPath === true);
    const existing = this.store.workspaces.list().find((candidate) => candidate.name === slug) ?? null;
    if (existing !== null && existing.canonicalRoot !== real) {
      throw new ZBridgeError("INVALID_ARGUMENT", `workspace ${slug} 已登记在其它目录；同 slug 换目录被拒绝，请改用新 slug`, {
        details: { registered: existing.canonicalRoot },
      });
    }

    ensureDaemonDir(this.paths.workspacesDir);
    canonicalRuntimePath(this.paths.workspacesDir, this.paths.dataRoot, canonicalDirectoryCandidate(this.paths.dataRoot));

    const reserved = options.initializeReservedCopy === true && existing?.copyRoot === null;
    if (existing !== null && sameProfiles(existing.profiles, profiles) && !options.refreshCopy && !reserved) {
      const copyOk = existing.copyRoot !== null && lstatSync(existing.copyRoot, { throwIfNoEntry: false }) !== undefined;
      if (existing.copyRoot === null || !copyOk) {
        // Preserve the row so the ledger and local operator can inspect the old generation.
        return { workspace: existing, copyRoot: null, copy: null, generationBumped: false, reused: true };
      }
      assertWorkspaceWorkerRoots(existing, this.paths, join(this.paths.dataRoot, "backends"));
      return { workspace: existing, copyRoot: existing.copyRoot, copy: null, generationBumped: false, reused: true };
    }

    const generation = reserved ? existing.generation : (existing?.generation ?? 0) + 1;
    const sourceIdentity = checkedDirectoryIdentity(real);
    // A crash can leave an unreferenced candidate. A retry preserves it and uses a new directory.
    const copyRoot = options.managedPath === true
      ? join(this.paths.workspacesDir, slug + "-g" + generation + "-" + randomUUID().slice(0, 8))
      : this.copyPathFor(slug, generation);
    const copy = this.buildCopyExclusive(real, copyRoot);
    try {
      const workspace = this.store.transaction(() => {
        if (checkedDirectoryIdentity(real) !== sourceIdentity || checkedDirectoryIdentity(copy.realPath) !== copy.identity) {
          throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "源目录或新工作副本身份已变化");
        }
        const registered = existing === null
          ? this.store.createWorkspace({ name: slug, canonicalRoot: real, profiles, copyRoot, generation })
          : this.store.workspaces.updateRegistration(
            existing.workspaceId, { generation, profiles, copyRoot }, this.store.now(),
          );
        options.onRegistered?.(registered, existing ?? undefined);
        return registered;
      });
      return { workspace, copyRoot, copy: copy.report, generationBumped: existing !== null, reused: false };
    } catch (error) {
      removeCreatedCopy(copy.realPath, copy.identity);
      throw error;
    }
  }

  private sourceRoot(root: string, allowPrivateTempProject = false): string {
    const copyRoots = this.store.workspaces.list().flatMap(({ copyRoot }) => copyRoot === null ? [] : [copyRoot]);
    return validatedSourceRoot(root, [this.paths.dataRoot, this.paths.workspacesDir, ...copyRoots], allowPrivateTempProject);
  }

  private copyPathFor(slug: string, generation: number): string {
    return join(this.paths.workspacesDir, `${slug}-g${String(generation)}`);
  }

  /** A copy is created exclusively; only the directory we created can be cleaned up on error. */
  private buildCopyExclusive(sourceRoot: string, destinationRoot: string): CreatedCopy {
    if (lstatSync(destinationRoot, { throwIfNoEntry: false }) !== undefined) {
      throw new ZBridgeError("INVALID_ARGUMENT", `工作副本目标已存在，拒绝覆盖: ${basename(destinationRoot)}（人工确认后删除）`);
    }
    const destination = canonicalRuntimePath(destinationRoot, this.paths.dataRoot, canonicalDirectoryCandidate(this.paths.dataRoot));
    assertDisjoint(sourceRoot, destination);
    mkdirSync(destination, { mode: 0o700 });
    const identity = checkedDirectoryIdentity(destination);
    try {
      const report = buildWorkingCopy(sourceRoot, destination);
      return { report, realPath: destination, identity };
    } catch (error) {
      removeCreatedCopy(destination, identity);
      throw error;
    }
  }
}

export function buildWorkingCopy(sourceRoot: string, destinationRoot: string): CopyReport {
  const source = realpathSync.native(sourceRoot);
  if (lstatSync(destinationRoot, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "工作副本目标不能是符号链接");
  }
  const destination = canonicalDirectoryCandidate(destinationRoot);
  assertDisjoint(source, destination);
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const state = { files: 0, bytes: 0, skipped: 0 };
  copyTree(source, destination, state, 0);
  return { files: state.files, bytes: state.bytes, skipped: state.skipped };
}

function copyTree(source: string, destination: string, state: { files: number; bytes: number; skipped: number }, depth: number): void {
  if (depth > 32) throw new ZBridgeError("INVALID_ARGUMENT", "工作副本目录过深（>32 层），拒绝复制");
  const sourceIdentity = checkedDirectoryIdentity(source);
  const destinationIdentity = checkedDirectoryIdentity(destination);
  let entries: Dirent[];
  try {
    entries = readdirSync(source, { withFileTypes: true });
  } catch (error) {
    throw new ZBridgeError("INVALID_ARGUMENT", `无法读取工作区目录 ${basename(source)}`, {
      cause: error instanceof Error ? error : undefined,
    });
  }
  for (const entry of entries) {
    if (checkedDirectoryIdentity(source) !== sourceIdentity || checkedDirectoryIdentity(destination) !== destinationIdentity) {
      throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "复制的源或目标目录已改变");
    }
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    if (entry.isDirectory() && !isWorkspaceCopySkippedDirectory(entry.name)) {
      // The new tree has no pre-existing directories or symbolic links.
      mkdirSync(destinationPath, { mode: 0o700 });
      copyTree(sourcePath, destinationPath, state, depth + 1);
      continue;
    }
    if (!entry.isFile() || isWorkspaceCopySkippedFile(entry.name)) {
      state.skipped += 1;
      continue;
    }
    const stat = lstatSync(sourcePath, { bigint: true });
    if (stat.nlink !== 1n && stat.isFile()) {
      state.skipped += 1;
      continue;
    }
    if (state.files >= MAX_COPY_FILES || stat.size > MAX_COPY_BYTES - state.bytes) {
      throw new ZBridgeError("RESOURCE_EXHAUSTED", "工作副本超过文件数或字节上限，登记失败");
    }
    state.bytes += copyCheckedFile(sourcePath, destinationPath, MAX_COPY_BYTES - state.bytes, destinationIdentity);
    state.files += 1;
  }
  if (checkedDirectoryIdentity(source) !== sourceIdentity || checkedDirectoryIdentity(destination) !== destinationIdentity) {
    throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "复制的源或目标目录已改变");
  }
}
