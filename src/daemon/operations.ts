/**
 * 受控操作服务（OC-10-03）：把「模型输出的补丁」变成「可批准、可执行、可核对」的操作。
 *
 * 流程（任务书 §3 OC-10-03）
 * -------------------------
 *   run 内模型输出补丁块
 *     → intakeFromText：解析 + 规范化 + 校验（含控制面路径）+ 落库（proposed）
 *     → 审批记录（approved）
 *     → apply：复核正文哈希／摘要／期限／代际／run 状态／工作区互斥／未核对操作／基线
 *     → 写入前落 executing 标记（approved → unknown）
 *     → planPatch + applyPatch
 *     → applied｜failed｜unknown（unknown 只能由 verify 收敛）
 *
 * 三条不变式
 * ----------
 * 1. **提议不写文件**：intake 只落库，目标文件在批准并应用前不变。
 * 2. **许可只消费一次**：应用前复算正文哈希与 payloadHash，并重新校验期限、代际与 run 状态；
 *    任何一步不满足就拒绝执行，不重放。
 * 3. **结果不明不猜**：applyPatch 返回 unknown 时原样落 unknown，
 *    verify 只做「读文件比对哈希」，不做第二次写入。
 */
import type { ApprovalDecision } from "../contracts/approval.ts";
import type { IsoTimestamp } from "../contracts/common.ts";
import { ZBridgeError } from "../contracts/errors.ts";
import type { OperationRecord, OperationTarget } from "../contracts/operation.ts";
import { OPERATION_LIMITS, recomputeOperationPayloadHash } from "../contracts/operation.ts";
import { isOperationApplicableRunState, isTerminalRunState } from "../contracts/run.ts";
import {
  canonicalizePatch,
  extractPatchPayloads,
  PatchFormatError,
  parsePatchPayload,
  renderPatch,
  summarizePatch,
  type PatchFileOp,
} from "../contracts/patch.ts";
import type { RunId, WorkspaceId } from "../contracts/ids.ts";
import type { ArtifactManager } from "./artifacts.ts";
import type { BridgeStore } from "../storage/index.ts";
import type { ControlledCommandService } from "./controlled-commands.ts";
import type { CompletedRunContext } from "./scheduler.ts";
import type { ModelReviewReceipt } from "../contracts/model-review.ts";
import { applyPatch, currentFileSha256, planPatch, renderPatchDiff, resolveWorkspaceRoot, sha256OfText, type PatchPlanEntry } from "../core/patch-apply.ts";
import { renderWorkspacePatch, workspacePatchText, type WorkspacePatchTarget } from "../core/workspace-patch.ts";
import { WorkspaceWriteLedger } from "./workspace-write-ledger.ts";

export interface OperationServiceOptions {
  readonly store: BridgeStore;
  readonly artifacts: ArtifactManager;
  /** 工作副本互斥。自动操作可继承所属 run 的占位。 */
  readonly isWorkspaceBusy: (workspaceId: WorkspaceId, ownRunId?: RunId) => boolean;
  readonly policyVersion: string;
  readonly commands?: ControlledCommandService;
  readonly now?: () => IsoTimestamp;
  readonly onEvent?: (message: string) => void;
}

export interface PatchIntakeRejection {
  readonly reason: string;
  readonly message: string;
}

export interface PatchIntakeReport {
  readonly accepted: readonly OperationRecord[];
  readonly rejected: readonly PatchIntakeRejection[];
}

export interface OperationDecision {
  readonly operation: OperationRecord;
  /** 批准时是否顺带执行；未要求执行时为 null。 */
  readonly applied: OperationRecord | null;
}

interface BoundOperationDecision {
  readonly operationId: string;
  readonly payloadHash: string;
  readonly expectedRevision: number;
}

function defaultNow(): IsoTimestamp {
  return new Date().toISOString();
}

/** 对外摘要：不含 contentText 全文（正文经 operator 通道单独读取）。 */
export function projectOperation(record: OperationRecord): Record<string, unknown> {
  return {
    operationId: record.operationId,
    runId: record.runId,
    sessionId: record.sessionId,
    workspaceId: record.workspaceId,
    backendId: record.backendId,
    kind: record.kind,
    state: record.state,
    targets: record.targets.map((target) => ({ path: target.path, baseSha256: target.baseSha256 })),
    contentHash: record.contentHash,
    payloadHash: record.payloadHash,
    policyVersion: record.policyVersion,
    decisionSource: record.decisionSource,
    ...(record.modelReview === undefined ? {} : { modelReview: {
      model: record.modelReview.model, verdict: record.modelReview.verdict, reason: record.modelReview.reason, policyVersion: record.modelReview.policyVersion,
    } }),
    ...(record.approvalRuleId === undefined ? {} : { approvalRuleId: record.approvalRuleId }),
    approvalId: record.approvalId,
    expiresAt: record.expiresAt,
    approvedAt: record.approvedAt,
    appliedAt: record.appliedAt,
    resultText: record.resultText,
    createdAt: record.createdAt,
    revision: record.revision,
    contentBytes: Buffer.byteLength(record.contentText, "utf8"),
  };
}

export class OperationService {
  private readonly store: BridgeStore;
  private readonly artifacts: ArtifactManager;
  private readonly ledger: WorkspaceWriteLedger;
  private readonly isWorkspaceBusy: OperationServiceOptions["isWorkspaceBusy"];
  private readonly policyVersion: string;
  private readonly now: () => IsoTimestamp;
  private readonly onEvent: (message: string) => void;
  private readonly commands: ControlledCommandService | undefined;
  private readonly reviewing = new Set<string>();
  /** 应用串行化：同一 daemon 内一次只执行一个补丁，避免自建并发窗口。 */
  private applying = false;

  constructor(options: OperationServiceOptions) {
    this.store = options.store;
    this.artifacts = options.artifacts;
    this.ledger = new WorkspaceWriteLedger(options.store);
    this.isWorkspaceBusy = options.isWorkspaceBusy;
    this.policyVersion = options.policyVersion;
    this.now = options.now ?? defaultNow;
    this.onEvent = options.onEvent ?? (() => undefined);
    this.commands = options.commands;
  }

  // ---------------------------------------------------------------- 摄入

  /**
   * 从 run 的输出文本里提取补丁并登记提议。
   *
   * 调用点必须在 run 进入终态**之前**（两个 coordinator 的 completed 分支里）：
   * `proposeOperation` 会拒绝终态 run，这是契约要求的顺序
   * 「补丁校验并落库 → run 完成 → 人工批准 → 应用」。
   *
   * 解析失败**不让 run 失败**：模型输出格式错误是任务层面的问题，
   * 记事件并返回 rejected，由调用方决定是否向用户报告。
   */
  intakeFromText(runId: RunId, text: string): PatchIntakeReport {
    const accepted: OperationRecord[] = [];
    const rejected: PatchIntakeRejection[] = [];
    let payloads: readonly string[];
    try {
      // 先用 extract 判错：只有标记不配对时才抛，此时一个块都不登记。
      payloads = extractPatchPayloads(text);
    } catch (error) {
      if (error instanceof PatchFormatError) {
        this.onEvent(`patch intake rejected: ${runId}: ${error.reason}`);
        return { accepted, rejected: [{ reason: error.reason, message: error.message }] };
      }
      throw error;
    }
    if (payloads.length === 0) return { accepted, rejected };

    const run = this.store.runs.get(runId);
    if (run === null) {
      return { accepted, rejected: [{ reason: "run_missing", message: "run 不存在，无法登记补丁提议" }] };
    }
    const attemptId = run.backendAttemptId;
    if (attemptId === null) {
      return { accepted, rejected: [{ reason: "attempt_missing", message: "run 尚无派发记录，无法登记补丁提议" }] };
    }
    const session = this.store.sessions.require(run.sessionId);
    const workspace = this.store.workspaces.require(session.workspaceId);
    const copyRoot = workspace.copyRoot;
    if (copyRoot === null) {
      return { accepted, rejected: [{ reason: "workspace_copy_missing", message: "工作副本缺失，无法登记补丁提议" }] };
    }

    for (const payload of payloads) {
      try {
        const canonical = canonicalizePatch(payload);
        const { targets, baselineFiles } = this.collectTargets(copyRoot, canonical.files);
        const at = this.now();
        const record = this.store.proposeOperation({
          runId,
          attemptId,
          serverEpoch: session.serverEpoch ?? 0,
          kind: "patch_apply",
          targets,
          contentText: canonical.text,
          baselineFiles,
          policyVersion: this.policyVersion,
          expiresAt: new Date(Date.parse(at) + OPERATION_LIMITS.defaultTtlMs).toISOString(),
          at,
        });
        accepted.push(record);
        this.onEvent(`patch proposed: ${record.operationId} (run ${runId}, ${record.targets.length} targets)`);
      } catch (error) {
        const reason = error instanceof PatchFormatError ? error.reason : error instanceof ZBridgeError ? error.code : "unknown";
        const message = error instanceof Error ? error.message : String(error);
        rejected.push({ reason, message });
        this.onEvent(`patch intake rejected: ${runId}: ${reason}: ${message}`);
      }
    }
    return { accepted, rejected };
  }

  /**
   * 目标清单与基线快照。
   *
   * 基线取**提议时工作副本的实际哈希**（不是 run 开始前的内存基线）：
   * 提议与批准之间文件被谁动过，都要在应用前被发现——用实际值才能比对。
   * 新增文件必须确实不存在；已有文件必须可读且是普通文件。
   */
  private collectTargets(
    copyRoot: string,
    files: readonly PatchFileOp[],
  ): { readonly targets: readonly OperationTarget[]; readonly baselineFiles: Readonly<Record<string, string>> } {
    const targets: OperationTarget[] = [];
    const baselineFiles: Record<string, string> = {};
    for (const file of files) {
      if (file.kind === "add") {
        const existing = currentFileSha256(copyRoot, file.path);
        if (existing !== null) {
          throw new ZBridgeError("POLICY_REVOKED", "新增目标已存在，拒绝登记（基线与提议不符）", {
            details: { path: file.path },
          });
        }
        targets.push({ path: file.path, baseSha256: null });
        continue;
      }
      const sha = currentFileSha256(copyRoot, file.path);
      if (sha === null) {
        throw new ZBridgeError("POLICY_REVOKED", "目标文件不存在，拒绝登记（基线与提议不符）", {
          details: { path: file.path },
        });
      }
      baselineFiles[file.path] = sha;
      targets.push({ path: file.path, baseSha256: sha });
    }
    return { targets, baselineFiles };
  }

  // ---------------------------------------------------------------- 查询

  list(runId: RunId | null = null): readonly OperationRecord[] {
    // 不带 runId 时返回**全部**状态：operator 必须能看到 unknown（需要核对）与
    // cancelled／failed（需要解释），只列 proposed 会让崩溃后的记录彻底不可见。
    const records = runId === null ? this.store.listAllOperations() : this.store.listOperations(runId);
    return records.filter(({ operationId }) => !this.reviewing.has(operationId));
  }

  /** 所有未核对的操作（daemon 启动提示用）。 */
  listUnresolved(): readonly OperationRecord[] {
    return this.store.listAllUnresolvedOperations();
  }

  /** operator 展示用：返回记录本身（含 contentText 全文，只在 operator 通道出现）。 */
  get(operationId: string): OperationRecord {
    return this.store.getOperation(operationId as never);
  }

  // ---------------------------------------------------------------- 决定

  /**
   * 人工批准。`payloadHash` 与 `expectedRevision` 是 operator 在列表里看到的那一份，
   * 允许省略？不：必须显式给出，防止「看到的和批准的不是一条」。
   */
  approve(input: BoundOperationDecision & { readonly apply?: boolean; readonly remember?: boolean }): OperationDecision {
    if (this.reviewing.has(input.operationId)) throw new ZBridgeError("REVISION_CONFLICT", "独立审批尚在进行");
    const record = this.requireDecisionSnapshot(input);
    const rememberCommand = input.remember === true ? this.commands?.registeredApproval(record) ?? null : null;
    if (input.remember === true && rememberCommand === null) {
      throw new ZBridgeError("POLICY_REVOKED", "此操作无法保存为已登记命令的审批规则");
    }
    const approved = this.store.approveOperation(record.operationId, "operator", {
      at: this.now(), ...(rememberCommand === null ? {} : { rememberCommand }),
    });
    if (input.apply !== true) return { operation: approved, applied: null };
    return { operation: approved, applied: this.applyOperation(record.operationId) };
  }

  private requireDecisionSnapshot(input: BoundOperationDecision): OperationRecord {
    const record = this.get(input.operationId);
    if (record.payloadHash !== input.payloadHash) {
      throw new ZBridgeError("IDEMPOTENCY_CONFLICT", "payloadHash 与当前提议不一致，拒绝批准", {
        details: { operationId: record.operationId },
      });
    }
    if (record.revision !== input.expectedRevision) {
      throw new ZBridgeError("REVISION_CONFLICT", "操作已被推进，请重新查看后再决定", {
        details: { expected: input.expectedRevision, actual: record.revision, state: record.state },
      });
    }
    return record;
  }

  deny(input: { readonly operationId: string; readonly expectedRevision: number }): OperationRecord {
    if (this.reviewing.has(input.operationId)) throw new ZBridgeError("REVISION_CONFLICT", "独立审批尚在进行");
    const record = this.store.getOperation(input.operationId as never);
    if (record.revision !== input.expectedRevision) {
      throw new ZBridgeError("REVISION_CONFLICT", "操作已被推进，请重新查看后再决定", {
        details: { expected: input.expectedRevision, actual: record.revision, state: record.state },
      });
    }
    return this.store.denyOperation(record.operationId, "operator", this.now());
  }

  /** 自动决定只处理本轮正常收尾后仍在待批的提议。执行与人工路径共用检查和回执。 */
  async applyAutomatic(
    runId: RunId,
    decide: (record: OperationRecord) => ApprovalDecision | { readonly approvalRuleId: string } | null |
      Promise<{ readonly modelReview: ModelReviewReceipt } | null>,
    context: CompletedRunContext,
  ): Promise<void> {
    if (this.store.runs.get(runId)?.state !== "completed") return;
    for (const proposal of this.store.listOperations(runId)) {
      if (!context.canContinue()) return;
      if (proposal.state !== "proposed") continue;
      try {
        const requested = decide(proposal);
        if (requested instanceof Promise) this.reviewing.add(proposal.operationId);
        const decision = await requested;
        if (decision === null) continue;
        if (!context.canContinue()) return;
        const record = this.requireDecisionSnapshot({
          operationId: proposal.operationId, payloadHash: proposal.payloadHash, expectedRevision: proposal.revision,
        });
        const at = this.now();
        if (Date.parse(at) >= Date.parse(record.expiresAt)) {
          this.store.expireOperation(record.operationId, { at });
          continue;
        }
        const review = typeof decision === "object" && "modelReview" in decision ? decision.modelReview : undefined;
        if (review !== undefined) this.store.operations.recordModelReview(record.operationId, record.revision, review);
        if (review?.verdict === "defer") continue;
        const actor = review === undefined ? "static_preauthorization" : "model_review";
        if (decision === "deny" || review?.verdict === "deny") {
          this.store.services.requireActiveServer(record.serverEpoch);
          const workspace = this.store.workspaces.require(record.workspaceId);
          if (workspace.generation !== record.workspaceGeneration) {
            throw new ZBridgeError("POLICY_REVOKED", "workspace generation 已变化，旧操作不可决定");
          }
          this.store.denyOperation(record.operationId, actor, at);
          continue;
        }
        this.store.approveOperation(record.operationId, actor, {
          at, ...(typeof decision === "object" && "approvalRuleId" in decision ? { approvalRuleId: decision.approvalRuleId } : {}),
        });
        const applied = record.kind === "shell_exec"
          ? await this.applyCommand(record.operationId, context.reserveCommandSlot)
          : this.applyOperation(record.operationId, runId);
        if (applied.state === "unknown") return;
      } catch (error) {
        const code = error instanceof ZBridgeError ? error.code : "unknown";
        this.onEvent(`automatic operation failed: ${proposal.operationId}: ${code}`);
        if (code === "SESSION_BUSY") return;
      } finally {
        this.reviewing.delete(proposal.operationId);
      }
    }
  }

  /** 产品侧作废（过期／窗口关闭）。actor 只能是产品侧来源，不冒记用户拒绝。 */
  cancel(operationId: string, actor: "product_expiry" | "channel_lost" = "channel_lost"): OperationRecord {
    return this.store.expireOperation(operationId as never, { actor, cancel: true, at: this.now() });
  }

  async applyCommand(operationId: string, reserveSlot?: CompletedRunContext["reserveCommandSlot"]): Promise<OperationRecord> {
    const record = this.get(operationId);
    if (record.kind !== "shell_exec" || this.commands === undefined) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "该操作未启用受控命令预览");
    }
    const { copyRoot, at } = this.checkApplication(record, reserveSlot === undefined ? undefined : record.runId);
    return this.commands.execute(record, copyRoot, at, reserveSlot);
  }

  // ---------------------------------------------------------------- 应用

  /**
   * 执行一条已批准的操作。
   *
   * 校验顺序刻意与「谁能阻止写入」对齐：正文哈希 → 摘要 → 期限 → 代际 → serverEpoch
   * → run 状态 → 工作区互斥 → 同工作区未核对操作 → 路径与基线。
   * 前八项任何一项失败都不碰文件；第九项（planPatch）也是只读的，
   * 只有全部通过才落 executing 标记并开始写入。
   */
  applyOperation(operationId: string, ownRunId?: RunId): OperationRecord {
    if (this.applying) {
      throw new ZBridgeError("SESSION_BUSY", "已有补丁正在应用，请稍后重试");
    }
    this.applying = true;
    try {
      return this.applyInner(operationId, ownRunId);
    } finally {
      this.applying = false;
    }
  }

  private applyInner(operationId: string, ownRunId?: RunId): OperationRecord {
    const record = this.store.getOperation(operationId as never);
    if (record.kind !== "patch_apply") {
      throw new ZBridgeError("INVALID_ARGUMENT", "补丁执行入口只接受 patch_apply", { details: { kind: record.kind } });
    }
    const { copyRoot, at } = this.checkApplication(record, ownRunId);

    let plan;
    try {
      // 重新解析正文：执行内容只来自落库文本，不接受任何调用方补充的参数。
      const files = parsePatchPayload(record.contentText).files;
      // 渲染结果必须与落库正文一致，否则说明正文被截断或损坏。
      if (renderPatch(files) !== record.contentText) {
        this.store.settleOperation(record.operationId, "failed", "content_corrupted", at);
        throw new ZBridgeError("INVALID_ARGUMENT", "落库补丁正文与解析结果不一致，拒绝应用");
      }
      // 第 9 道：路径（含控制面文件拒绝）与逐文件基线。
      plan = planPatch({ root: copyRoot, files, targets: record.targets, baselineFiles: record.baselineFiles });
    } catch (error) {
      if (error instanceof ZBridgeError) {
        // 基线变化／路径逃逸都发生在**写入之前**：目标文件未改变，如实记 failed。
        this.store.settleOperation(record.operationId, "failed", `precheck:${error.code}`, this.now());
        this.onEvent(`patch apply rejected before write: ${record.operationId}: ${error.code}`);
      }
      throw error;
    }

    // 写入前落「已开始执行」标记（approved → unknown）。
    // 进程在「文件已写」与「回执已落库」之间退出时，记录不会停在 approved——
    // 那样既不知道写过没有，也不满足 verify 只接受 unknown 的前置条件（审核修正第 4 条）。
    const started = this.store.transaction(() => {
      const pending = this.ledger.beginPatch(record, plan.entries.map(({ path, actualSha256, newSha256 }) => ({
        path, before: actualSha256, after: newSha256,
      })));
      if (pending.ok) this.store.markOperationExecuting(record.operationId, `executing:${at}`, at);
      return pending;
    });
    if (!started.ok) throw new ZBridgeError("POLICY_REVOKED", started.reason);

    const outcome = applyPatch(plan);
    const { settled, verified } = this.store.transaction(() => {
      const verified = this.ledger.finishPatch(record, outcome.state, outcome.written);
      const settled = verified.ok && outcome.state !== "unknown"
        ? this.store.settleOperation(record.operationId, outcome.state, outcome.detail, this.now())
        : this.store.annotateOperationUnknown(
          record.operationId, verified.ok ? outcome.detail : outcome.detail + "；" + verified.reason, this.now(),
        );
      return { settled, verified };
    });
    // diff 与真正写入的字节同源：原文来自 planPatch 读盘那一份，新内容来自落库正文。
    // **只画实际写入的文件**：部分失败时把计划里没写成的也画进 diff，会让人工核对
    // 误以为那些文件已经改了（审核复现缺陷：a.txt 成功、b.txt 失败，工件仍显示 b.txt 变更）。
    const writtenSet = new Set(outcome.written);
    const writtenEntries = plan.entries.filter((entry) => writtenSet.has(entry.path));
    const handoff = ownRunId === undefined && settled.state === "applied" && verified.ok
      ? renderManualHandoff(writtenEntries)
      : null;
    this.recordArtifact({
      record: settled,
      diff: handoff ?? renderPatchDiff(
        writtenEntries.map((entry) => ({
          kind: entry.kind,
          path: entry.path,
          oldText: entry.oldText,
          newText: entry.content,
        })),
      ),
      written: outcome.written,
      skipped: plan.entries.filter((entry) => !writtenSet.has(entry.path)).map((entry) => entry.path),
      state: settled.state,
      detail: settled.resultText ?? outcome.detail,
      ...(handoff !== null && verified.ok ? { verifiedFiles: verified.files } : {}),
    });
    this.onEvent(`patch apply ${settled.state}: ${record.operationId} (${outcome.written.length} written)`);
    return settled;
  }

  private checkApplication(record: OperationRecord, ownRunId?: RunId): { readonly copyRoot: string; readonly at: IsoTimestamp } {
    if (record.state !== "approved") {
      throw new ZBridgeError("REVISION_CONFLICT", "只有 approved 的操作可以应用", { details: { state: record.state } });
    }
    const at = this.now();

    // 第 1 道：正文必须与登记的 contentHash 对上。
    // payloadHash 只把 contentHash 当输入，所以「换掉正文、保留原哈希」能骗过第 2 道；
    // 这一道直接对正文重算哈希，把两者真正绑死（OC-10-03 审核修正第 2 条）。
    if (sha256OfText(record.contentText) !== record.contentHash) {
      this.store.settleOperation(record.operationId, "failed", "content_hash_mismatch", at);
      throw new ZBridgeError("POLICY_REVOKED", "落库正文与 contentHash 不一致，拒绝执行", {
        details: { operationId: record.operationId },
      });
    }
    // 第 2 道：摘要必须能从落库字段逐字重算：任何不一致都说明记录被改过或存储损坏。
    if (recomputeOperationPayloadHash(record) !== record.payloadHash) {
      this.store.settleOperation(record.operationId, "failed", "payload_hash_mismatch", at);
      throw new ZBridgeError("POLICY_REVOKED", "操作摘要无法复算，拒绝执行", { details: { operationId: record.operationId } });
    }
    // 第 3 道：期限。
    if (Date.parse(at) > Date.parse(record.expiresAt)) {
      this.store.expireOperation(record.operationId, { actor: "product_expiry", cancel: true, at });
      throw new ZBridgeError("APPROVAL_EXPIRED", "操作已超过期限，许可不可复用", {
        details: { operationId: record.operationId },
      });
    }
    // 第 4 道：工作区代际。
    const workspace = this.store.workspaces.require(record.workspaceId);
    if (workspace.generation !== record.workspaceGeneration) {
      this.store.expireOperation(record.operationId, { actor: "channel_lost", cancel: true, at });
      throw new ZBridgeError("POLICY_REVOKED", "workspace generation 已变化，旧许可不可执行", {
        details: { operationGeneration: record.workspaceGeneration, workspaceGeneration: workspace.generation },
      });
    }
    // 第 5 道：服务代际。
    try {
      this.store.services.requireActiveServer(record.serverEpoch);
    } catch (error) {
      // daemon 换过代际：旧许可一律作废，不留下永远无法执行的 approved。
      this.store.expireOperation(record.operationId, { actor: "channel_lost", cancel: true, at });
      throw error;
    }
    // 第 6 道：run 必须已经正常收尾（completed）。run 还在跑，或者以停止／异常收尾，都不写文件。
    this.assertRunApplicable(record, at);
    // 第 7 道：重新取得工作区互斥。
    if (this.isWorkspaceBusy(record.workspaceId, ownRunId)) {
      throw new ZBridgeError("SESSION_BUSY", "工作副本已被占用，操作应用需要取得独占", {
        details: { workspaceId: record.workspaceId, runId: record.runId },
      });
    }
    // 第 8 道：同一工作区不能有未核对（unknown）的写入。
    // 否则两笔不明结果叠在一起，之后任何一次核对都无法判断某个文件是谁改的。
    const unresolved = this.store
      .listUnresolvedOperations(record.workspaceId)
      .filter((item) => item.operationId !== record.operationId);
    if (unresolved.length > 0) {
      throw new ZBridgeError("SESSION_BUSY", "同工作区存在未核对的操作，先核对再应用新操作", {
        details: {
          workspaceId: record.workspaceId,
          pending: unresolved.map((item) => item.operationId).join(","),
        },
      });
    }
    const copyRoot = workspace.copyRoot;
    if (copyRoot === null) {
      this.store.settleOperation(record.operationId, "failed", "workspace_copy_missing", at);
      throw new ZBridgeError("BACKEND_UNAVAILABLE", "工作副本缺失，无法应用操作");
    }
    return { copyRoot, at };
  }

  /**
   * run 状态是否允许真正写入。
   *
   * 只有 `completed` 可以（任务书 §3 补充约束 1：补丁落库 → run completed → 人工批准 → 应用）。
   * 尚未终态（running／draining／stopping…）是**暂时性**冲突：许可保留，等 run 收尾后重试；
   * 已终态但不是 completed（cancelled／failed／timed_out／interrupted／unknown）说明窗口关闭，
   * 必须把许可作废，不能留一条永远不会执行也无法清理的 approved。
   */
  private assertRunApplicable(record: OperationRecord, at: IsoTimestamp): void {
    const run = this.store.runs.require(record.runId);
    if (isOperationApplicableRunState(run.state)) return;
    if (!isTerminalRunState(run.state)) {
      throw new ZBridgeError("SESSION_BUSY", "run 尚未结束，补丁应用必须等 run 收尾", {
        details: { operationId: record.operationId, runId: run.runId, runState: run.state },
      });
    }
    this.store.expireOperation(record.operationId, { actor: "channel_lost", cancel: true, at });
    throw new ZBridgeError("POLICY_REVOKED", "run 已异常收尾，许可作废", {
      details: { operationId: record.operationId, runId: run.runId, runState: run.state },
    });
  }

  /**
   * 写入结果不明后的核对：只读比对当前实际哈希与预期值，再做收敛。
   *
   * - 全部等于 `newSha256`（删除则为「不存在」）→ applied
   * - 全部等于基线（未变）→ failed
   * - 混合或无法判断 → 保持 unknown，返回说明（不猜、不重放）
   */
  verifyUnknown(operationId: string): { readonly operation: OperationRecord; readonly conclusion: string } {
    const record = this.store.getOperation(operationId as never);
    if (record.state !== "unknown") {
      throw new ZBridgeError("REVISION_CONFLICT", "只有 unknown 状态需要人工核对", { details: { state: record.state } });
    }
    // 核对的目标值来自落库正文：正文与 contentHash 对不上时，比对本身没有意义。
    // 这种情况不猜、不写库，交给人工处理（可能需要在 v7 前手工修记录）。
    if (sha256OfText(record.contentText) !== record.contentHash) {
      throw new ZBridgeError("POLICY_REVOKED", "落库正文与 contentHash 不一致，无法核对", {
        details: { operationId: record.operationId },
      });
    }
    if (record.kind === "shell_exec") {
      return this.commands?.verifyUnknown(record)
        ?? { operation: record, conclusion: "命令执行记录不可核对；保持 unknown" };
    }
    const workspace = this.store.workspaces.require(record.workspaceId);
    if (workspace.generation !== record.workspaceGeneration) {
      return { operation: record, conclusion: "工作副本代际已改变，无法核对原操作；保持 unknown" };
    }
    if (workspace.copyRoot === null) {
      return { operation: record, conclusion: "工作副本缺失，无法核对；保持 unknown" };
    }
    const copyRoot = workspace.copyRoot;
    const files = parsePatchPayload(record.contentText).files;
    let matchesNew = 0;
    let matchesBase = 0;
    let undecidable = 0;
    for (const file of files) {
      // 预期新内容用**落库正文**重算，不用任何调用方输入。
      const newSha = file.content === null ? null : sha256OfText(file.content);
      let sha: string | null;
      try {
        sha = currentFileSha256(copyRoot, file.path);
      } catch {
        // 目标变成符号链接／非普通文件：状态不可判定，保持 unknown 而不是抛错或猜。
        undecidable += 1;
        continue;
      }
      if (newSha === null ? sha === null : sha === newSha) {
        matchesNew += 1;
        continue;
      }
      // 「仍为基线」必须包含新增文件的基线 = 不存在（base 为 null）。
      // 漏掉这一条会让「新增文件根本没创建」被算成混合状态，永远收敛不了。
      if (sha === (record.baselineFiles[file.path] ?? null)) {
        matchesBase += 1;
        continue;
      }
      undecidable += 1;
    }
    if (matchesNew === files.length) {
      const settled = this.store.settleOperation(record.operationId, "applied", "verified_all_targets_new", this.now());
      this.recordArtifact({
        record: settled,
        diff: unavailableDiff(files),
        written: files.map((file) => file.path),
        skipped: [],
        state: "applied",
        detail: "核对后确认已应用",
      });
      return { operation: settled, conclusion: "全部目标已是新内容，收敛为 applied" };
    }
    if (matchesBase === files.length) {
      const settled = this.store.settleOperation(record.operationId, "failed", "verified_no_targets_changed", this.now());
      this.recordArtifact({
        record: settled,
        diff: unavailableDiff(files),
        written: [],
        skipped: files.map((file) => file.path),
        state: "failed",
        detail: "核对后确认未写入任何目标",
      });
      return { operation: settled, conclusion: "全部目标仍是基线内容（含新增文件仍不存在），收敛为 failed" };
    }
    return {
      operation: record,
      conclusion: `目标状态混合（新内容 ${matchesNew}／基线 ${matchesBase}／不可判定 ${undecidable}／共 ${files.length}），保持 unknown；请人工检查后再决定`,
    };
  }

  /** 应用结果落成文本工件：摘要 + 已写入清单 + 可读 diff（任务书 §3 OC-10-03 工作项 3）。 */
  private recordArtifact(input: {
    readonly record: OperationRecord;
    readonly diff: string;
    readonly written: readonly string[];
    /** 计划里但没写成的路径；部分失败时解释「diff 里为什么没有它」。 */
    readonly skipped: readonly string[];
    readonly state: string;
    readonly detail: string;
    readonly verifiedFiles?: readonly WorkspacePatchTarget[];
  }): void {
    try {
      const files = parsePatchPayload(input.record.contentText).files;
      const content = [
        `# patch operation`,
        `# operationId: ${input.record.operationId}`,
        `# runId: ${input.record.runId}`,
        `# backend: ${input.record.backendId}`,
        `# state: ${input.state}`,
        `# detail: ${input.detail}`,
        `# written: ${input.written.length}`,
        `# skipped: ${input.skipped.length}`,
        "",
        summarizePatch(files),
        "## 已写入",
        ...(input.written.length === 0 ? ["(none)"] : input.written.map((path) => `W ${path}`)),
        ...(input.skipped.length === 0 ? [] : ["", "## 未写入（失败或跳过）", ...input.skipped.map((path) => `S ${path}`)]),
        "",
        "## diff",
        input.diff.replace(/\n$/, ""),
        "",
      ].join("\n");
      this.artifacts.recordText({
        runId: input.record.runId,
        ownerId: input.record.ownerId,
        name: "patch-applied",
        content,
        ...(input.verifiedFiles === undefined ? {} : {
          evidence: { files: input.verifiedFiles, operationId: input.record.operationId },
        }),
      });
    } catch (error) {
      this.onEvent(
        `patch artifact failed: ${input.record.operationId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** An explicit patch can run after its model turn's workspace snapshot. */
function renderManualHandoff(entries: readonly PatchPlanEntry[]): string | null {
  const changed = entries.filter(({ actualSha256, newSha256 }) => actualSha256 !== newSha256);
  if (changed.length === 0) return null;
  for (const entry of changed) {
    if (entry.actualSha256 !== null && (entry.oldText === null || sha256OfText(entry.oldText) !== entry.actualSha256)) {
      return null;
    }
    for (const text of [entry.oldText, entry.content]) {
      if (text !== null && workspacePatchText(Buffer.from(text, "utf8")) !== text) return null;
    }
  }
  try {
    return renderWorkspacePatch(changed.map(({ path, oldText, content }) => ({ path, before: oldText, after: content })));
  } catch {
    return null;
  }
}

/** 只做「标记配对」的提取在 contracts/patch.ts，这里只导出服务所需的常量。 */

/**
 * 核对路径（`unknown` 收敛）拿不到写前原文——那时文件可能已经被写过。
 * 如实说明并给出补丁摘要，不伪造一份看起来像 diff 的东西。
 */
function unavailableDiff(files: readonly PatchFileOp[]): string {
  return `${[
    "# 本次为事后核对，未保留写前内容，无法重建逐行 diff",
    "# 补丁正文：zbridge operator operation --operation-id <id>",
    summarizePatch(files).trimEnd(),
  ].join("\n")}\n`;
}

export function hasProposedPatch(records: readonly OperationRecord[]): boolean {
  return records.some((record) => record.kind === "patch_apply" && record.state === "proposed");
}

export const OPERATION_POLICY_VERSION = "oc10-patch-v1";
export { resolveWorkspaceRoot };
