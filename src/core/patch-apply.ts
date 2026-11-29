/**
 * 补丁应用执行器（OC-10-03）。
 *
 * 边界（任务书 §3 OC-10-03 工作项 5／7）
 * ------------------------------------
 * - 只接受登记工作副本的根目录；目标是它的**相对**路径；
 * - 拒绝绝对路径、`..`、反斜杠、控制字符（沿用 contracts/operation.ts 的规则）；
 * - 拒绝符号链接目标与符号链接父目录：realpath 必须仍落在工作副本内；
 * - 应用前逐个复核基线 sha256；基线变了就整体不写（不做「尽力而为」的部分更新）；
 * - 单文件用「临时文件 + rename」保证原子替换；多文件**不是**事务，
 *   失败时如实报告已写入范围，不宣称全部成功，也不自动回滚重做。
 *
 * 状态判定
 * --------
 * - 全部成功 → `applied`
 * - 明确失败（权限、目录冲突、只读文件系统、空间不足…）→ `failed`，附已写入清单
 * - 无法确认（I/O 错误、EBUSY、未知 errno）→ `unknown`，交给人工核对后再收敛
 *
 * 这个模块**不碰数据库**：调用方（daemon OperationService）负责把结果写进 operation 记录。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { ZBridgeError } from "../contracts/errors.ts";
import { assertPatchTargetAllowed, assertRelativeTargetPath, OperationRejectedError, type OperationTarget } from "../contracts/operation.ts";
import type { PatchFileOp } from "../contracts/patch.ts";

/** 明确「没写成」的错误码；其余归入 unknown，不假装知道结果。 */
const DEFINITE_FAILURE_CODES: ReadonlySet<string> = new Set([
  "EACCES",
  "EPERM",
  "EISDIR",
  "ENOTDIR",
  "EEXIST",
  "ENOENT",
  "ENOSPC",
  "EROFS",
  "ENAMETOOLONG",
  "ELOOP",
]);

export type PatchApplyAction = "create" | "replace" | "delete";

export interface PatchPlanEntry {
  readonly kind: PatchFileOp["kind"];
  readonly path: string;
  /** 提议时的基线（新增为 null）。 */
  readonly baseSha256: string | null;
  /** 应用前实测值（新增为 null）。 */
  readonly actualSha256: string | null;
  readonly actualMode: number | null;
  /** 写入后的预期值（删除为 null）。 */
  readonly newSha256: string | null;
  readonly bytes: number;
  readonly action: PatchApplyAction;
  readonly content: string | null;
  /**
   * 应用前的文件正文（新增为 null）。只用于生成 diff 工件，不参与校验。
   * 二进制文件（含 NUL 字节）不解码，为 null——不把乱码写进工件。
   */
  readonly oldText: string | null;
  /** 绝对路径；只在 daemon 内部使用，不进入任何对外输出。 */
  readonly absolutePath: string;
}

export interface PatchPlan {
  readonly root: string;
  readonly rootIdentity: { readonly dev: number; readonly ino: number };
  readonly entries: readonly PatchPlanEntry[];
  /** 需要新建的目录（已校验都在 root 内）。 */
  readonly directories: readonly string[];
}

export type PatchApplyState = "applied" | "failed" | "unknown";

export interface PatchApplyOutcome {
  readonly state: PatchApplyState;
  /** 已经实际写入（或删除）成功的相对路径，按执行顺序。 */
  readonly written: readonly string[];
  /** 失败发生的相对路径；全部成功为 null。 */
  readonly failedPath: string | null;
  /** 脱敏说明：只有路径、errno、计数，不含文件正文或绝对路径。 */
  readonly detail: string;
}

interface AtomicWriteOptions {
  readonly mode: number;
  readonly preserveMode: boolean;
  readonly beforePublish: () => void;
  readonly exclusive: boolean;
}

function sha256Hex(buffer: Buffer): string {
  return `sha256:${createHash("sha256").update(buffer).digest("hex")}`;
}

/** 文本内容的 sha256（UTF-8），与文件哈希同一算法。 */
export function sha256OfText(text: string): string {
  return sha256Hex(Buffer.from(text, "utf8"));
}

/** 工作副本根：realpath 后必须是目录。 */
export function resolveWorkspaceRoot(root: string): string {
  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    throw new ZBridgeError("BACKEND_UNAVAILABLE", "工作副本不存在，无法应用补丁");
  }
  let stat: Stats;
  try {
    stat = lstatSync(real);
  } catch {
    throw new ZBridgeError("BACKEND_UNAVAILABLE", "工作副本不可读，无法应用补丁");
  }
  if (!stat.isDirectory()) throw new ZBridgeError("BACKEND_UNAVAILABLE", "工作副本根不是目录");
  return real;
}

function isInside(candidate: string, ancestor: string): boolean {
  return candidate === ancestor || candidate.startsWith(`${ancestor}${sep}`);
}

/**
 * 逐级确认父目录：已存在的必须是真实目录（不能是 symlink），
 * 不存在的记为待创建。任何一级逃逸出 root 都拒绝。
 */
function checkParentDirectory(realRoot: string, absoluteTarget: string): { readonly create: readonly string[] } {
  const parent = dirname(absoluteTarget);
  const rel = relative(realRoot, parent);
  if (rel === "") return { create: [] };
  if (rel.startsWith("..") || rel.startsWith(`..${sep}`)) {
    throw new ZBridgeError("UNAUTHORIZED", "目标路径逃逸出工作副本，拒绝写入");
  }
  const create: string[] = [];
  let cursor = realRoot;
  for (const segment of rel.split(sep)) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new ZBridgeError("UNAUTHORIZED", "目标路径含非法段，拒绝写入");
    }
    cursor = join(cursor, segment);
    let stat: Stats | null;
    try {
      stat = lstatSync(cursor);
    } catch {
      stat = null;
    }
    if (stat === null) {
      create.push(cursor);
      continue;
    }
    if (stat.isSymbolicLink()) {
      throw new ZBridgeError("UNAUTHORIZED", "目标路径经过符号链接，拒绝写入", { details: { segment } });
    }
    if (!stat.isDirectory()) {
      throw new ZBridgeError("POLICY_REVOKED", "目标路径的父级不是目录，基线已变化");
    }
  }
  // 已存在部分必须 realpath 后仍在 root 内（防止调用方传进来的 root 本身是链接）。
  let realParent: string;
  try {
    realParent = realpathSync(parent);
  } catch {
    // 父目录还不存在：由 create 列表负责创建，上面的逐级检查已排除逃逸。
    return { create };
  }
  if (!isInside(realParent, realRoot)) {
    throw new ZBridgeError("UNAUTHORIZED", "目标路径 realpath 逃逸出工作副本，拒绝写入");
  }
  return { create };
}

/**
 * 生成应用计划。**只读**：不创建文件、不写库。
 *
 * 基线不一致一律 `POLICY_REVOKED`——参数没错，是许可窗口关了
 * （与 store.approveOperation 的 generation／run 状态判断同一语义）。
 */
export function planPatch(input: {
  readonly root: string;
  readonly files: readonly PatchFileOp[];
  readonly targets: readonly OperationTarget[];
  readonly baselineFiles: Readonly<Record<string, string>>;
}): PatchPlan {
  const realRoot = resolveWorkspaceRoot(input.root);
  const { dev, ino } = lstatSync(realRoot);
  const targets = new Map(input.targets.map((target) => [target.path, target]));
  const entries: PatchPlanEntry[] = [];
  const directories: string[] = [];

  for (const file of input.files) {
    try {
      // 执行前再校验一次：计划可能来自规则收紧之前落库的记录，
      // 路径合法不等于可写（控制配置／状态文件仍然要拒绝）。
      assertPatchTargetAllowed(file.path);
    } catch (error) {
      if (error instanceof OperationRejectedError) {
        throw new ZBridgeError("INVALID_ARGUMENT", `目标路径不合法: ${file.path}`, {
          details: { reason: error.reason },
        });
      }
      throw error;
    }
    const target = targets.get(file.path);
    if (target === undefined) {
      throw new ZBridgeError("INVALID_ARGUMENT", "补丁文件未在操作目标里登记", { details: { path: file.path } });
    }
    const expected = Object.hasOwn(input.baselineFiles, file.path) ? input.baselineFiles[file.path] : target.baseSha256;
    const absolute = join(realRoot, file.path);
    const { create } = checkParentDirectory(realRoot, absolute);
    for (const dir of create) if (!directories.includes(dir)) directories.push(dir);

    let stat: Stats | null;
    try {
      stat = lstatSync(absolute);
    } catch {
      stat = null;
    }
    if (stat !== null && stat.isSymbolicLink()) {
      throw new ZBridgeError("UNAUTHORIZED", "目标是符号链接，拒绝写入", { details: { path: file.path } });
    }
    if (stat !== null && !stat.isFile()) {
      throw new ZBridgeError("POLICY_REVOKED", "目标不是普通文件，基线已变化", { details: { path: file.path } });
    }

    // 一次读盘同时得到基线与 diff 用的原文：两处必须来自同一份字节。
    const oldBuffer = stat === null ? null : readFileSync(absolute);
    const actualSha256 = oldBuffer === null ? null : sha256Hex(oldBuffer);

    if (file.kind === "add") {
      if (actualSha256 !== null) {
        throw new ZBridgeError("POLICY_REVOKED", "新增目标已存在，基线已变化", { details: { path: file.path } });
      }
    } else {
      if (actualSha256 === null) {
        throw new ZBridgeError("POLICY_REVOKED", "目标文件不存在，基线已变化", { details: { path: file.path } });
      }
      if (expected === null || expected === undefined) {
        throw new ZBridgeError("POLICY_REVOKED", "缺少基线哈希，拒绝写入", { details: { path: file.path } });
      }
      if (actualSha256 !== expected) {
        throw new ZBridgeError("POLICY_REVOKED", "目标文件已变化，旧许可不可执行", { details: { path: file.path } });
      }
    }

    const content = file.content;
    const newSha256 = file.kind === "delete" || content === null ? null : sha256Hex(Buffer.from(content, "utf8"));
    entries.push({
      kind: file.kind,
      path: file.path,
      baseSha256: expected ?? null,
      actualSha256,
      actualMode: stat?.mode ?? null,
      newSha256,
      bytes: content === null ? 0 : Buffer.byteLength(content, "utf8"),
      action: file.kind === "add" ? "create" : file.kind === "update" ? "replace" : "delete",
      content,
      oldText: oldBuffer === null || oldBuffer.includes(0) ? null : oldBuffer.toString("utf8"),
      absolutePath: absolute,
    });
  }

  return { root: realRoot, rootIdentity: { dev, ino }, entries, directories };
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "UNKNOWN";
}

/** 写临时文件再 rename：单文件层面不会留下半截内容。 */
function writeAtomic(absolutePath: string, content: string, options?: AtomicWriteOptions): void {
  const temp = join(
    dirname(absolutePath),
    `.zbridge-tmp-${randomBytes(8).toString("hex")}`,
  );
  try {
    writeFileSync(temp, Buffer.from(content, "utf8"), { mode: options?.mode ?? 0o600, flag: "wx" });
    if (options?.preserveMode === true) chmodSync(temp, options.mode);
    options?.beforePublish();
    if (options?.exclusive === true) linkSync(temp, absolutePath);
    else renameSync(temp, absolutePath);
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // 清理失败不掩盖原始错误；残留的临时文件以 .zbridge-tmp- 前缀可辨认。
    }
  }
}

function recheckSourceRoot(plan: PatchPlan): void {
  const stat = lstatSync(plan.root);
  if (!stat.isDirectory() || stat.dev !== plan.rootIdentity.dev || stat.ino !== plan.rootIdentity.ino) {
    throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "登记源目录在应用期间发生变化");
  }
}

/** The registered source can change outside the daemon during a handoff. */
function recheckTarget(plan: PatchPlan, entry: PatchPlanEntry): Stats | null {
  recheckSourceRoot(plan);
  if (checkParentDirectory(plan.root, entry.absolutePath).create.length > 0) {
    throw new ZBridgeError("POLICY_REVOKED", "目标目录在应用期间发生变化");
  }
  let stat: Stats | null;
  try {
    stat = lstatSync(entry.absolutePath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    stat = null;
  }
  if (stat !== null && !stat.isFile()) {
    throw new ZBridgeError("POLICY_REVOKED", "目标在应用期间变成了非普通文件");
  }
  const actual = stat === null ? null : sha256Hex(readFileSync(entry.absolutePath));
  if (actual !== entry.actualSha256 || (stat?.mode ?? null) !== entry.actualMode) {
    throw new ZBridgeError("POLICY_REVOKED", "目标文件在应用期间发生变化");
  }
  return stat;
}

/**
 * 执行计划。调用方必须先用 `planPatch` 成功过；这里再校验一次根目录一致，
 * 防止计划与执行之间工作副本被替换。
 */
export function applyPatch(plan: PatchPlan, options?: { readonly sourceHandoff: true }): PatchApplyOutcome {
  const written: string[] = [];
  try {
    const realRoot = resolveWorkspaceRoot(plan.root);
    if (realRoot !== plan.root) {
      return {
        state: "unknown",
        written,
        failedPath: null,
        detail: "工作副本根在计划后发生变化，结果不明",
      };
    }
    for (const dir of plan.directories) {
      if (!isInside(dir, realRoot)) {
        return { state: "failed", written, failedPath: null, detail: "待创建目录逃逸出工作副本，拒绝执行" };
      }
      if (options?.sourceHandoff === true) {
        recheckSourceRoot(plan);
        if (checkParentDirectory(realRoot, dir).create.length > 0) {
          throw new ZBridgeError("POLICY_REVOKED", "待新建目录的父目录在应用期间发生变化");
        }
      }
      mkdirSync(dir, { recursive: false, mode: options?.sourceHandoff === true ? 0o777 : 0o700 });
    }
    for (const entry of plan.entries) {
      const verify = options?.sourceHandoff === true ? () => recheckTarget(plan, entry) : undefined;
      const stat = verify?.();
      if (entry.action === "delete") {
        unlinkSync(entry.absolutePath);
      } else {
        writeAtomic(entry.absolutePath, entry.content ?? "", verify === undefined ? undefined : {
          mode: stat ? stat.mode & 0o777 : 0o666,
          preserveMode: stat !== null && stat !== undefined,
          beforePublish: verify,
          exclusive: entry.action === "create",
        });
      }
      written.push(entry.path);
    }
    return { state: "applied", written, failedPath: null, detail: `已应用 ${written.length} 个文件` };
  } catch (error) {
    const code = error instanceof ZBridgeError ? error.code : errorCode(error);
    const failedPath = plan.entries[written.length]?.path ?? null;
    const definite = DEFINITE_FAILURE_CODES.has(code) || error instanceof ZBridgeError;
    return {
      state: definite ? "failed" : "unknown",
      written,
      failedPath,
      detail: `应用在第 ${written.length + 1} 个文件失败（${code}），已写入 ${written.length} 个`,
    };
  }
}

/** 核对一个文件的当前实际哈希；目标不存在返回 null。符号链接与非普通文件抛错。 */
export function currentFileSha256(root: string, path: string): string | null {
  assertRelativeTargetPath(path);
  const realRoot = resolveWorkspaceRoot(root);
  const absolute = join(realRoot, path);
  let stat: Stats;
  try {
    stat = lstatSync(absolute);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) {
    throw new ZBridgeError("UNAUTHORIZED", "目标是符号链接，拒绝核对", { details: { path } });
  }
  if (!stat.isFile()) throw new ZBridgeError("POLICY_REVOKED", "目标不是普通文件", { details: { path } });
  return sha256Hex(readFileSync(absolute));
}

// ---------------------------------------------------------------- diff 工件

/**
 * 逐行 diff 的行数守卫。
 *
 * LCS 表是 O(n·m) 的 `Uint32Array`：1500×1500 ≈ 9 MB，单次可接受；
 * 再大就退回「整文件替换」摘要——**不为了好看把内存吃穿**，也不假装给了逐行内容。
 */
const DIFF_LINE_GUARD = 1500;

/** 统一 diff 的上下文行数（与 git 默认一致）。 */
const DIFF_CONTEXT = 3;

/**
 * 「末行没有换行符」的哨兵。
 *
 * `split("\n")` 抹掉了「文件是否以换行结尾」这个差异：`alpha` 与 `alpha\n` 都切成
 * `["alpha"]`，于是字节其实不同却被判成「内容未变化」。给缺换行的末行打哨兵再比较，
 * 渲染时还原成 git 的 `\ No newline at end of file` 标记行。
 */
const NO_TRAILING_NEWLINE = "\u0000";

interface DiffLine {
  readonly kind: " " | "-" | "+";
  readonly text: string;
}

/** 按行切分；末行缺换行时追加哨兵，使它与「同样内容但有换行」不相等。 */
function toUnits(text: string): readonly string[] {
  if (text === "") return [];
  if (text.endsWith("\n")) return text.slice(0, -1).split("\n");
  const lines = text.split("\n");
  const last = lines.length - 1;
  lines[last] = `${lines[last] ?? ""}${NO_TRAILING_NEWLINE}`;
  return lines;
}

/** 渲染一行；带哨兵时补一行 `\ No newline at end of file`（与 git 一致）。 */
function emitLine(kind: DiffLine["kind"], unit: string): readonly string[] {
  if (!unit.endsWith(NO_TRAILING_NEWLINE)) return [`${kind}${unit}`];
  return [`${kind}${unit.slice(0, -NO_TRAILING_NEWLINE.length)}`, "\\ No newline at end of file"];
}

/**
 * 逐行 LCS diff。超过 `DIFF_LINE_GUARD` 返回 null，由调用方降级为摘要。
 * 不用 Myers：这里的文件都在补丁配额内（≤256 KiB），LCS 更短且行为可预测。
 */
function lineDiff(oldText: string, newText: string): readonly DiffLine[] | null {
  const a = toUnits(oldText);
  const b = toUnits(newText);
  if (a.length > DIFF_LINE_GUARD || b.length > DIFF_LINE_GUARD) return null;
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      const here = i * width + j;
      table[here] =
        a[i] === b[j] ? (table[(i + 1) * width + (j + 1)] as number) + 1 : Math.max(table[(i + 1) * width + j] as number, table[i * width + (j + 1)] as number);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push({ kind: " ", text: a[i] as string });
      i += 1;
      j += 1;
    } else if ((table[(i + 1) * width + j] as number) >= (table[i * width + (j + 1)] as number)) {
      lines.push({ kind: "-", text: a[i] as string });
      i += 1;
    } else {
      lines.push({ kind: "+", text: b[j] as string });
      j += 1;
    }
  }
  while (i < a.length) {
    lines.push({ kind: "-", text: a[i] as string });
    i += 1;
  }
  while (j < b.length) {
    lines.push({ kind: "+", text: b[j] as string });
    j += 1;
  }
  return lines;
}

/** 把逐行结果切成带上下文的 hunk（相邻变更合并，避免每个改动一个 @@）。 */
function renderHunks(lines: readonly DiffLine[]): readonly string[] {
  const changed: number[] = [];
  lines.forEach((line, index) => {
    if (line.kind !== " ") changed.push(index);
  });
  if (changed.length === 0) return ["# 内容未变化（补丁与该文件当前内容逐字节等价）"];
  const out: string[] = [];
  let cursor = 0;
  while (cursor < changed.length) {
    const start = Math.max(0, (changed[cursor] as number) - DIFF_CONTEXT);
    let end = Math.min(lines.length - 1, (changed[cursor] as number) + DIFF_CONTEXT);
    let next = cursor + 1;
    while (next < changed.length && (changed[next] as number) - DIFF_CONTEXT <= end + 1) {
      end = Math.min(lines.length - 1, (changed[next] as number) + DIFF_CONTEXT);
      next += 1;
    }
    let oldLine = 1;
    let newLine = 1;
    for (let index = 0; index < start; index += 1) {
      if ((lines[index] as DiffLine).kind !== "+") oldLine += 1;
      if ((lines[index] as DiffLine).kind !== "-") newLine += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    for (let index = start; index <= end; index += 1) {
      if ((lines[index] as DiffLine).kind !== "+") oldCount += 1;
      if ((lines[index] as DiffLine).kind !== "-") newCount += 1;
    }
    out.push(`@@ -${oldCount === 0 ? oldLine - 1 : oldLine},${oldCount} +${newCount === 0 ? newLine - 1 : newLine},${newCount} @@`);
    for (let index = start; index <= end; index += 1) {
      const line = lines[index] as DiffLine;
      out.push(...emitLine(line.kind, line.text));
    }
    cursor = next;
  }
  return out;
}

export interface PatchDiffEntry {
  readonly kind: PatchFileOp["kind"];
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string | null;
}

/**
 * 可读的统一 diff（任务书 §3 OC-10-03 工作项 3 的「diff 工件」）。
 *
 * 输入是**计划里已经读到的原文**与补丁给出的新内容，因此 diff 与真正写入的字节
 * 同源，不会出现「工件里的 diff 和落盘结果不一致」。
 * 新增用 `/dev/null` 作旧侧、删除用 `/dev/null` 作新侧，与 git 习惯一致。
 *
 * 调用方必须只传**实际写入**的条目：部分失败时把计划里没写成的文件也画进 diff，
 * 会让人工核对误以为那些文件已经改了（审核复现缺陷 1）。
 */
export function renderPatchDiff(entries: readonly PatchDiffEntry[], options?: { readonly fullContent: true }): string {
  const blocks: string[] = [];
  for (const entry of entries) {
    const header = [`--- ${entry.kind === "add" ? "/dev/null" : `a/${entry.path}`}`, `+++ ${entry.kind === "delete" ? "/dev/null" : `b/${entry.path}`}`];
    if (entry.kind === "add") {
      const units = toUnits(entry.newText ?? "");
      blocks.push([...header, `@@ -0,0 +${units.length === 0 ? 0 : 1},${units.length} @@`, ...units.flatMap((unit) => emitLine("+", unit))].join("\n"));
      continue;
    }
    if (entry.kind === "delete") {
      if (entry.oldText === null) {
        blocks.push([...header, "# 原文不可用（二进制或读取失败），删除整文件"].join("\n"));
        continue;
      }
      const units = toUnits(entry.oldText);
      blocks.push([...header, `@@ -${units.length === 0 ? 0 : 1},${units.length} +0,0 @@`, ...units.flatMap((unit) => emitLine("-", unit))].join("\n"));
      continue;
    }
    if (entry.oldText === null) {
      blocks.push([...header, "# 原文不可用（二进制或读取失败），本次为整文件替换"].join("\n"));
      continue;
    }
    const diff = lineDiff(entry.oldText, entry.newText ?? "");
    if (diff === null) {
      if (options?.fullContent === true) {
        const before = toUnits(entry.oldText);
        const after = toUnits(entry.newText ?? "");
        blocks.push([
          ...header,
          `@@ -${before.length === 0 ? 0 : 1},${before.length} +${after.length === 0 ? 0 : 1},${after.length} @@`,
          ...before.flatMap((unit) => emitLine("-", unit)),
          ...after.flatMap((unit) => emitLine("+", unit)),
        ].join("\n"));
        continue;
      }
      const before = toUnits(entry.oldText).length;
      const after = toUnits(entry.newText ?? "").length;
      blocks.push([...header, `# 文件超过 ${DIFF_LINE_GUARD} 行（${before} → ${after}），省略逐行内容，请直接查看补丁正文`].join("\n"));
      continue;
    }
    blocks.push([...header, ...renderHunks(diff)].join("\n"));
  }
  // 空列表只可能是「一个目标都没写成」——那不能写成「没有变更」。
  return blocks.length === 0 ? "# 本次未写入任何目标，无可展示的 diff\n" : `${blocks.join("\n")}\n`;
}
