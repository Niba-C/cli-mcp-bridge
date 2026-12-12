/**
 * 工件管理（OC-05）。daemon 侧受控目录 + 读取校验。
 *
 * - 工件文件只存在 daemon 的 `dataRoot/artifacts/` 下；数据库保存
 *   artifactId/sha256/bytes/owner/run 归属，`internalPath` 是相对工件根的路径，
 *   **绝不**出现在 MCP 返回值里；
 * - 每个 run 收敛后生成三个工件：结果文本、事件记录（JSONL）、工作副本 diff；
 *   diff 对比**本轮派发前**的基线快照，用户在登记前就有的改动不会算进本轮
 *   （基线在派发前落快照，只读任务正常应得到空 diff）；
 * - 读取只接受 artifactId：校验 owner、mediaType、真实大小与 sha256，
 *   realpath 必须仍落在工件根内（symlink 逃逸拒绝）；
 *   二进制内容不按 UTF-8 破损返回，明确报错；
 * - 配额复用配置 limits：artifactMaxBytes（单工件）、artifactBytesPerRun、
 *   artifactBytesGlobal；超限时截断并写入显式标记，不假装完整。
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProductLimits } from "../contracts/config.ts";
import { ZBridgeError } from "../contracts/errors.ts";
import type { ArtifactId, OperationId, PrincipalId, RunId, WorkspaceId } from "../contracts/ids.ts";
import { assertRelativeTargetPath } from "../contracts/operation.ts";
import { sliceByCodePoints, type TextPage } from "../contracts/paging.ts";
import type { Artifact, ArtifactMeta } from "../contracts/artifacts.ts";
import type { Principal } from "../contracts/common.ts";
import type { Workspace } from "../contracts/workspace.ts";
import type { BridgeStore } from "../storage/index.ts";
import { checkedDirectoryIdentity, readCheckedFile } from "../core/checked-file.ts";
import {
  renderWorkspacePatch, sameWorkspacePatchTargets, WORKSPACE_PATCH_LABEL, workspacePatchTargets, workspacePatchText,
  type WorkspacePatchChange, type WorkspacePatchTarget,
} from "../core/workspace-patch.ts";
import { WorkspaceWriteLedger } from "./workspace-write-ledger.ts";
import { canonicalCopyRoot } from "./workspace-write-manifest.ts";
import { isWorkspaceCopySkippedDirectory, isWorkspaceCopySkippedFile } from "./workspacemgr.ts";

const MAX_WALK_FILES = 10_000;
const MAX_WALK_BYTES = 256 * 1024 * 1024;
const WALK_MAX_DEPTH = 32;
/** 单次读取与 contracts/paging.ts 的上限一致。 */
const READ_MAX_CHARS = 16_000;

interface WorkspaceFileSnapshot {
  readonly files: ReadonlyMap<string, { readonly sha256: string; readonly text?: string }>;
  readonly otherEntries: ReadonlyMap<string, "directory" | "special">;
  readonly truncated: boolean;
}

export interface CaptureReport {
  readonly artifacts: readonly ArtifactMeta[];
  readonly notes: readonly string[];
}

export interface WorkspacePatchHandoffTarget {
  readonly requiresSourceWriteConfirmation?: true;
  readonly pathAuthorizationId?: string;
  readonly pathSourceIdentity?: string;
  readonly workspaceId: WorkspaceId;
  readonly workspaceGeneration: number;
  readonly workspaceRoot: string;
  readonly sourceIdentity: string;
  readonly runId: RunId;
  readonly artifact: Pick<Artifact, "artifactId" | "internalPath" | "bytes" | "sha256">;
  readonly files: readonly WorkspacePatchTarget[];
}

interface ArtifactEvidence {
  readonly files: readonly WorkspacePatchTarget[];
  readonly operationId?: OperationId;
}

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function walkFiles(root: string, rootIdentity: string, textBudget: number, baseline?: WorkspaceFileSnapshot): WorkspaceFileSnapshot {
  const files = new Map<string, { sha256: string; text?: string }>();
  const otherEntries = new Map<string, "directory" | "special">();
  let truncated = false;
  let totalBytes = 0;
  let totalEntries = 0;
  const visit = (dir: string, prefix: string, depth: number): void => {
    if (truncated) return;
    if (depth > WALK_MAX_DEPTH) {
      truncated = true;
      return;
    }
    let entries;
    let directoryIdentity: string;
    try {
      directoryIdentity = checkedDirectoryIdentity(dir);
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      truncated = true;
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      totalEntries += 1;
      if (totalEntries > MAX_WALK_FILES) {
        truncated = true;
        return;
      }
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      const protectedEntry = entry.isDirectory()
        ? isWorkspaceCopySkippedDirectory(entry.name)
        : isWorkspaceCopySkippedFile(entry.name);
      if (protectedEntry) {
        otherEntries.set(relative, "special");
        continue;
      }
      try {
        assertRelativeTargetPath(relative);
      } catch {
        otherEntries.set(relative, "special");
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        otherEntries.set(relative, "directory");
        visit(full, relative, depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        // Record the kind without following links or reading special files.
        otherEntries.set(relative, "special");
        continue;
      }
      try {
        const file = readCheckedFile(full, MAX_WALK_BYTES - totalBytes);
        if (file === null || file.parentIdentity !== directoryIdentity) {
          truncated = true;
          return;
        }
        const { bytes } = file;
        totalBytes += bytes.byteLength;
        const sha256 = sha256Hex(bytes);
        const changed = baseline === undefined || baseline.files.get(relative)?.sha256 !== sha256;
        const text = changed && bytes.byteLength <= textBudget ? workspacePatchText(bytes) : null;
        if (text === null) {
          files.set(relative, { sha256 });
        } else {
          textBudget -= bytes.byteLength;
          files.set(relative, { sha256, text });
        }
      } catch {
        truncated = true;
        return;
      }
    }
    if (checkedDirectoryIdentity(dir) !== directoryIdentity) truncated = true;
  };
  try {
    if (checkedDirectoryIdentity(root) === rootIdentity) visit(root, "", 0);
    else truncated = true;
  } catch {
    truncated = true;
  }
  return { files, otherEntries, truncated };
}

function hasNonFileConflict(snapshot: WorkspaceFileSnapshot, path: string): boolean {
  if (snapshot.otherEntries.has(path)) return true;
  const parts = path.split("/");
  while (parts.length > 1) {
    parts.pop();
    if (snapshot.otherEntries.get(parts.join("/")) === "special") return true;
  }
  return false;
}

function makeWorkspacePatch(
  paths: readonly string[], baseline: WorkspaceFileSnapshot, current: WorkspaceFileSnapshot,
): string {
  if (baseline.truncated || current.truncated) {
    throw new Error("基线或当前快照不完整");
  }
  const changes = paths.map((path): WorkspacePatchChange => {
    const before = baseline.files.get(path);
    const after = current.files.get(path);
    if (hasNonFileConflict(baseline, path) || hasNonFileConflict(current, path) ||
        (before !== undefined && before.text === undefined) || (after !== undefined && after.text === undefined)) {
      throw new Error("文件类型、UTF-8 文本大小或快照配额不支持交回 " + JSON.stringify(path));
    }
    return { path, before: before?.text ?? null, after: after?.text ?? null };
  });
  return renderWorkspacePatch(changes);
}

export class ArtifactManager {
  private readonly store: BridgeStore;
  private readonly root: string;
  private readonly limits: ProductLimits;
  private readonly ledger: WorkspaceWriteLedger;
  private readonly baselines = new Map<string, {
    readonly runId: RunId;
    readonly root: string;
    readonly rootIdentity: string;
    readonly snapshot: WorkspaceFileSnapshot;
  }>();

  constructor(store: BridgeStore, artifactsDir: string, limits: ProductLimits) {
    this.store = store;
    this.root = artifactsDir;
    this.limits = limits;
    this.ledger = new WorkspaceWriteLedger(store);
  }

  /** 派发前快照工作副本；daemon 重启会丢失内存基线，diff 工件将如实标注。 */
  captureBaseline(runId: RunId, copyRoot: string): void {
    const root = canonicalCopyRoot(copyRoot);
    const rootIdentity = checkedDirectoryIdentity(root);
    this.baselines.set(copyRoot, { runId, root, rootIdentity, snapshot: walkFiles(root, rootIdentity, this.limits.artifactBytesPerRun) });
  }

  private artifactPath(runId: RunId, artifactId: ArtifactId): string {
    return join(runId, `${artifactId}.txt`);
  }

  private writeArtifactFile(runId: RunId, artifactId: ArtifactId, content: string): { path: string; bytes: number } {
    const dir = join(this.root, runId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const full = join(dir, `${artifactId}.txt`);
    const buffer = Buffer.from(content, "utf8");
    // 排他创建：同 ID 已有文件即失败，绝不覆盖旧工件。
    writeFileSync(full, buffer, { mode: 0o600, flag: "wx" });
    return { path: this.artifactPath(runId, artifactId), bytes: buffer.byteLength };
  }

  private quotaOk(runId: RunId, incomingBytes: number, notes: string[]): boolean {
    const globalBytes = this.store.artifacts.sumBytes(null);
    const runBytes = this.store.artifacts.sumBytes(runId);
    if (globalBytes + incomingBytes > this.limits.artifactBytesGlobal) {
      notes.push(`artifact 全局配额已满（${globalBytes}+${incomingBytes} > ${this.limits.artifactBytesGlobal}），跳过写入`);
      return false;
    }
    if (runBytes + incomingBytes > this.limits.artifactBytesPerRun) {
      notes.push(`artifact 单 run 配额已满（${runBytes}+${incomingBytes} > ${this.limits.artifactBytesPerRun}），跳过写入`);
      return false;
    }
    return true;
  }

  private registerArtifact(input: {
    readonly runId: RunId;
    readonly ownerId: PrincipalId;
    readonly name: string;
    readonly content: string;
    readonly notes: string[];
    readonly evidence?: ArtifactEvidence;
  }): ArtifactMeta | null {
    const artifactId = this.store.ids.artifact();
    let content = input.content;
    let truncated = false;
    const originalBytes = Buffer.byteLength(content, "utf8");
    if (originalBytes > this.limits.artifactMaxBytes) {
      // 单工件超限：按 code point 截断（不产生替代字符），截断标记**计入**配额，
      // 最终字节数必须 ≤ artifactMaxBytes。
      const marker = `\n# TRUNCATED: 原始 ${originalBytes} 字节超过单工件配额 ${this.limits.artifactMaxBytes}\n`;
      const budget = this.limits.artifactMaxBytes - Buffer.byteLength(marker, "utf8");
      let cut = "";
      let used = 0;
      for (const ch of content) {
        const charBytes = Buffer.byteLength(ch, "utf8");
        if (used + charBytes > budget) break;
        cut += ch;
        used += charBytes;
      }
      content = cut + marker;
      truncated = true;
      input.notes.push(`artifact ${input.name} 超过单工件配额，已按码点截断到 ${Buffer.byteLength(content, "utf8")} 字节`);
    }
    const bytes = Buffer.byteLength(content, "utf8");
    // 先预算后落盘：配额拒绝时不产生任何未登记文件（缺失的 label 对外可见）。
    if (!this.quotaOk(input.runId, bytes, input.notes)) {
      return null;
    }
    let file: { path: string; bytes: number };
    try {
      file = this.writeArtifactFile(input.runId, artifactId, content);
    } catch (error) {
      // 排他落盘失败（重名/磁盘）：不登记，也不留下半成品文件。
      input.notes.push(`artifact ${input.name} 落盘失败: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    let artifact: Artifact;
    try {
      artifact = this.store.transaction(() => {
        const registered = this.store.addArtifact({
          artifactId,
          ownerId: input.ownerId,
          runId: input.runId,
          mediaType: "text/plain; charset=utf-8",
          sha256: sha256Hex(Buffer.from(content, "utf8")),
          bytes: file.bytes,
          internalPath: file.path,
          provenance: "daemon_capture",
          label: input.name,
          truncated,
        });
        if (!truncated && input.evidence !== undefined) {
          const { files, operationId } = input.evidence;
          if (!sameWorkspacePatchTargets(files, workspacePatchTargets(content))) {
            throw new ZBridgeError("POLICY_REVOKED", "工件文件清单与已核验写入不一致");
          }
          this.ledger.bindArtifact(registered, files, operationId);
        }
        return registered;
      });
    } catch (error) {
      // 登记失败必须清理已落盘文件，否则重复运行会无限占磁盘。
      try {
        rmSync(join(this.root, file.path), { force: true });
      } catch {
        // 清理失败不掩盖登记错误。
      }
      throw error;
    }
    return toMeta(artifact);
  }

  /**
   * run 收敛后生成结果／事件／diff 工件。失败只记录说明，不影响 run 终态。
   */
  captureRunArtifacts(input: {
    readonly runId: RunId;
    readonly state: string;
    readonly ownerId: PrincipalId;
    readonly copyRoot: string | null;
  }): CaptureReport {
    const notes: string[] = [];
    const artifacts: ArtifactMeta[] = [];
    // 基线必须存活到 diff 生成之后才能释放；提前删除会让所有正常 run 误报
    // 「基线不可用」。释放动作在本方法末尾执行。

    // 1) 结果文本（agentReported；observed/verification 保持经 agent_result 通道读取）
    try {
      const manifest = this.store.results.getByRun(input.runId);
      const agentText = manifest === null ? "" : manifest.agentReported.join("\n\n");
      const content = [
        `# run result text`,
        `# runId: ${input.runId}`,
        `# state: ${input.state}`,
        `# 注意: agentReported 是模型自述，不是 verification 证据`,
        "",
        agentText.length === 0 ? "(模型未返回正文)" : agentText,
        "",
      ].join("\n");
      const artifact = this.registerArtifact({
        runId: input.runId,
        ownerId: input.ownerId,
        name: "result",
        content,
        notes,
      });
      if (artifact !== null) artifacts.push(artifact);
    } catch (error) {
      notes.push(`结果工件生成失败: ${error instanceof Error ? error.message : String(error)}`);
    }

    // 2) 事件记录（JSONL，分页读完；超过单工件配额由 registerArtifact 截断标记）
    try {
      const lines: string[] = [`# run events JSONL`, `# runId: ${input.runId}`];
      let afterSeq = 0;
      for (;;) {
        const page = this.store.readEvents(input.runId, { afterSeq, limit: 500 });
        for (const event of page.events) {
          lines.push(
            JSON.stringify({ seq: event.seq, type: event.type, at: event.at, state: event.state ?? null, payload: event.payload }),
          );
        }
        if (!page.hasMore) break;
        afterSeq = page.nextSeq;
      }
      const artifact = this.registerArtifact({
        runId: input.runId,
        ownerId: input.ownerId,
        name: "events",
        content: `${lines.join("\n")}\n`,
        notes,
      });
      if (artifact !== null) artifacts.push(artifact);
    } catch (error) {
      notes.push(`事件工件生成失败: ${error instanceof Error ? error.message : String(error)}`);
    }

    // 3) 工作副本变更清单及成功任务的逐行补丁。
    try {
      const { list, patch } = this.workspaceChanges(input);
      const artifact = this.registerArtifact({
        runId: input.runId,
        ownerId: input.ownerId,
        name: "workspace-diff",
        content: list,
        notes,
      });
      if (artifact !== null) artifacts.push(artifact);
      if (patch !== null) {
        const patchArtifact = this.registerArtifact({
          runId: input.runId,
          ownerId: input.ownerId,
          name: WORKSPACE_PATCH_LABEL,
          content: patch.content,
          evidence: { files: patch.files },
          notes,
        });
        if (patchArtifact !== null) artifacts.push(patchArtifact);
      }
    } catch (error) {
      notes.push(`diff 工件生成失败: ${error instanceof Error ? error.message : String(error)}`);
    }

    // diff 已经生成完毕，现在才能释放内存基线。
    if (input.copyRoot !== null && this.baselines.get(input.copyRoot)?.runId === input.runId) {
      this.baselines.delete(input.copyRoot);
    }
    return { artifacts, notes };
  }

  /**
   * OC-10-03：业务模块（补丁执行器）登记一段文本工件。
   *
   * 与 run 收敛时的三类工件走同一套配额、排他落盘与登记流程；
   * 失败只返回 null，不影响调用方的主流程（补丁本身已经落地）。
   */
  recordText(input: {
    readonly runId: RunId;
    readonly ownerId: PrincipalId;
    readonly name: string;
    readonly content: string;
    readonly evidence?: ArtifactEvidence;
  }): ArtifactMeta | null {
    try {
      return this.registerArtifact({ ...input, notes: [] });
    } catch {
      return null;
    }
  }

  private workspaceChanges(input: {
    readonly runId: RunId;
    readonly state: string;
    readonly copyRoot: string | null;
  }): { readonly list: string; readonly patch: { readonly content: string; readonly files: readonly WorkspacePatchTarget[] } | null } {
    const { runId, state, copyRoot } = input;
    const header = ["# workspace diff (本轮派发前基线 -> run 收敛时)", "# runId: " + runId];
    if (copyRoot === null) {
      return { list: [...header, "# 工作副本缺失，无法生成 diff", ""].join("\n"), patch: null };
    }
    const verified = this.finishWorkspaceRun(runId);
    if (!verified.ok) header.push("# workspace-patch 不可用：" + verified.reason);
    const captured = this.baselines.get(copyRoot);
    if (captured?.runId !== runId) {
      return { list: [...header, "# 基线不可用（daemon 在本轮执行期间重启，内存基线丢失）；不声称空 diff 也不声称有改动", ""].join("\n"), patch: null };
    }
    const baseline = captured.snapshot;
    const current = walkFiles(
      captured.root, captured.rootIdentity,
      state === "completed" && verified.ok ? this.limits.artifactBytesPerRun : 0, baseline,
    );
    const added: string[] = [];
    const modified: string[] = [];
    const removed: string[] = [];
    for (const [path, before] of baseline.files) {
      const after = current.files.get(path);
      if (after === undefined) removed.push(path);
      else if (after.sha256 !== before.sha256) modified.push(path);
    }
    for (const path of current.files.keys()) {
      if (!baseline.files.has(path)) added.push(path);
    }
    const lines = [...header];
    if (baseline.truncated || current.truncated) {
      lines.push("# WARNING: 基线或当前快照被截断（文件数/字节超界），diff 可能不完整");
    }
    lines.push(`# added=${added.length} modified=${modified.length} deleted=${removed.length}`);
    for (const path of [...added].sort()) lines.push(`A ${path}`);
    for (const path of [...modified].sort()) lines.push(`M ${path}`);
    for (const path of [...removed].sort()) lines.push(`D ${path}`);
    if (verified.ok && !baseline.truncated && !current.truncated &&
        added.length === 0 && modified.length === 0 && removed.length === 0) {
      lines.push("no file changes");
    }
    let patch: { readonly content: string; readonly files: readonly WorkspacePatchTarget[] } | null = null;
    const changedPaths = [...added, ...modified, ...removed].sort();
    if (changedPaths.length > 0 && state === "completed" && verified.ok) {
      try {
        const content = makeWorkspacePatch(changedPaths, baseline, current);
        if (!sameWorkspacePatchTargets(verified.files, workspacePatchTargets(content))) {
          throw new Error("快照与已核验文件清单不一致");
        }
        if (Buffer.byteLength(content, "utf8") > this.limits.artifactMaxBytes) {
          throw new Error("完整补丁超过单工件配额");
        }
        patch = { content, files: verified.files };
      } catch (error) {
        lines.push("# workspace-patch 不可用：" + (error instanceof Error ? error.message : String(error)));
      }
    }
    lines.push("");
    return { list: lines.join("\n"), patch };
  }

  private finishWorkspaceRun(runId: RunId): ReturnType<WorkspaceWriteLedger["finishRun"]> {
    try {
      return this.ledger.finishRun(runId);
    } catch {
      return { ok: false, reason: "写入证据无法核验" };
    }
  }

  /** Operator-only handoff. Historical artifacts remain available via read(). */
  handoffTarget(artifact: Artifact, workspace: Workspace): WorkspacePatchHandoffTarget {
    const evidence = this.ledger.handoff(artifact);
    if (evidence.workspaceId !== workspace.workspaceId || evidence.generation !== workspace.generation ||
        evidence.canonicalRoot !== workspace.canonicalRoot) {
      throw new ZBridgeError("POLICY_REVOKED", "工件证据与当前工作区代际不一致");
    }
    const text = readVerifiedArtifactText(this.root, artifact);
    if (!sameWorkspacePatchTargets(evidence.files, workspacePatchTargets(text))) {
      throw new ZBridgeError("POLICY_REVOKED", "工件文件清单与已核验写入不一致");
    }
    return {
      workspaceId: evidence.workspaceId,
      workspaceGeneration: evidence.generation,
      workspaceRoot: evidence.canonicalRoot,
      sourceIdentity: evidence.sourceIdentity,
      runId: artifact.runId,
      artifact: {
        artifactId: artifact.artifactId, internalPath: artifact.internalPath, bytes: artifact.bytes, sha256: artifact.sha256,
      },
      files: evidence.files,
    };
  }

  // ---------------------------------------------------------------- 读取

  /**
   * 按 artifactId 分页读取受控文本工件。
   *
   * 校验顺序：owner（store 内）→ 类型（只接受 UTF-8 文本）→ 路径（realpath 必须仍在
   * 工件根内，symlink 逃逸拒绝）→ 大小与 sha256（与登记一致）→ code_point 分页。
   * 返回值不包含 internalPath。
   */
  read(input: {
    readonly artifactId: ArtifactId;
    readonly principal: Principal;
    readonly offset?: number;
    readonly limitChars?: number;
  }): { readonly artifact: ArtifactMeta; readonly page: TextPage } {
    const artifact = this.store.getArtifact(input.artifactId, input.principal);
    if (!artifact.mediaType.startsWith("text/") || !artifact.mediaType.includes("charset=utf-8")) {
      throw new ZBridgeError("INVALID_ARGUMENT", "二进制或非受控编码工件不支持按文本读取", {
        details: { artifactId: input.artifactId, mediaType: artifact.mediaType },
      });
    }
    const text = readVerifiedArtifactText(this.root, artifact);
    const page = sliceByCodePoints(text, input.offset ?? 0, Math.min(input.limitChars ?? READ_MAX_CHARS, READ_MAX_CHARS));
    return { artifact: toMeta(artifact), page };
  }
}

/** Shared by paged MCP reads and the local operator's handoff. */
export function readVerifiedArtifactText(
  root: string,
  artifact: Pick<Artifact, "artifactId" | "internalPath" | "bytes" | "sha256">,
): string {
  const relative = artifact.internalPath;
  if (relative.includes("..") || relative.startsWith("/") || relative.startsWith("~")) {
    throw new ZBridgeError("INVALID_ARGUMENT", "工件路径非法");
  }
  let buffer: Buffer;
  try {
    const path = join(realpathSync(root), relative);
    if (realpathSync(path) !== path) {
      throw new ZBridgeError("UNAUTHORIZED", "工件路径经过符号链接，拒绝读取");
    }
    const size = lstatSync(path).size;
    if (size !== artifact.bytes) {
      throw new ZBridgeError("BACKEND_PROTOCOL_MISMATCH", "工件实际大小与登记不一致", {
        details: { registered: artifact.bytes, actual: size },
      });
    }
    const file = readCheckedFile(path, artifact.bytes);
    if (file === null) throw new ZBridgeError("NOT_FOUND", "工件文件不可读取");
    buffer = file.bytes;
  } catch (error) {
    if (error instanceof ZBridgeError) throw error;
    throw new ZBridgeError("NOT_FOUND", "工件文件不可读取或不符合受控目录规则");
  }
  if (buffer.byteLength !== artifact.bytes) {
    throw new ZBridgeError("BACKEND_PROTOCOL_MISMATCH", "工件实际大小与登记不一致", {
      details: { registered: artifact.bytes, actual: buffer.byteLength },
    });
  }
  const actualHash = sha256Hex(buffer);
  if (actualHash !== artifact.sha256) {
    throw new ZBridgeError("BACKEND_PROTOCOL_MISMATCH", "工件 sha256 校验失败", {
      details: { artifactId: artifact.artifactId },
    });
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new ZBridgeError("INVALID_ARGUMENT", "工件内容不是合法 UTF-8 文本，拒绝按损坏文本返回");
  }
  return text;
}

/** 对外 meta：绝不含 internalPath。 */
function toMeta(artifact: Artifact): ArtifactMeta {
  return {
    artifactId: artifact.artifactId,
    runId: artifact.runId,
    mediaType: artifact.mediaType,
    sha256: artifact.sha256,
    bytes: artifact.bytes,
    provenance: artifact.provenance,
    createdAt: artifact.createdAt,
    ...(artifact.label === undefined ? {} : { label: artifact.label }),
    ...(artifact.truncated === undefined ? {} : { truncated: artifact.truncated }),
  };
}
