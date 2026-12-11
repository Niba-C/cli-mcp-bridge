/**
 * 审批请求的处理（技术规格 §5、§8）。
 *
 * 本项只做「把后端权限请求转成产品审批，并把 once/reject 发回去」：
 * - **严格归属**：只接受「本会话 + tool.messageID 属于本 run 已归属的 assistant 消息
 *   + 有明确 callID」的请求。归属缺失就跳过（记一次警告），绝不对未知来源发许可；
 * - **期限**：等待操作者的时间不超过 `min(run deadline, approval deadline)`；
 *   超时返回 timeout 且**不再发送**任何回复，迟到的 allow 一律丢弃；
 * - 超时与通道丢失分开：timeout 是产品期限，channel_lost 不是用户拒绝；
 * - 同一 callID 被拒绝后再次出现，不再询问，直接 reject（复用已记录的拒绝）；
 * - 不实现 operator 通道、控制通道隔离或 always：只发 once/reject。
 */
import { isAbsolute } from "node:path";
import { ZBridgeError } from "../../contracts/errors.ts";
import type { ApprovalAnswer, BackendApprovalRequest, BackendEventSink } from "../../contracts/backend.ts";
import type { RunId } from "../../contracts/ids.ts";
import { prepareNativeDeleteCommand } from "../native-delete.ts";
import { MAX_VISIBLE_NATIVE_ARGUMENTS, nativeFileTarget, nativeWriteBaseline } from "../native-write.ts";
import type { OpenCodeApi } from "./client.ts";
import {
  approvalArgumentsText,
  approvalTargetPaths,
  attributeRun,
  classifyPermission,
  opencodeToolKey,
  type OpencodeMessage,
  type RawPermissionRequest,
} from "./protocol.ts";
import { prepareOpenCodeV2FileChange } from "./v2-native-edit.ts";

export interface ApprovalContext {
  readonly runId: RunId;
  readonly attemptId: string;
  readonly serverEpoch: number;
  /** 本 run 绑定的后端会话；全局 /permission 里其它会话的请求一律忽略。 */
  readonly sessionId: string;
  readonly deadlineMs: number;
  readonly approvalTimeoutMs: number;
  /** 该 messageID 是否属于本 run 的 assistant 消息。 */
  readonly ownsMessage: (messageId: string) => boolean;
  readonly strictNativeWrite?: NativeFileApprovalOptions & {
    readonly workspaceRoot: string;
    readonly assistants: readonly OpencodeMessage[];
    readonly userMessageId: string;
    readonly steeringIds?: ReadonlySet<string>;
    readonly isStopping: () => boolean;
  };
}

export type ApprovalProcessing =
  | { readonly kind: "none" }
  | { readonly kind: "skipped"; readonly reason: string; readonly requestId: string | null }
  | { readonly kind: "allowed"; readonly requestId: string }
  | { readonly kind: "denied"; readonly requestId: string; readonly recordedDecision?: true }
  | { readonly kind: "repeat_denied"; readonly requestId: string }
  | { readonly kind: "timeout"; readonly requestId: string }
  | { readonly kind: "channel_lost"; readonly requestId: string }
  | { readonly kind: "reply_failed"; readonly requestId: string; readonly detail: string };

const MAX_TRACKED = 256;

interface NativeFileApprovalOptions {
  readonly protocol?: "v1" | "v2";
  readonly allowNativeWrite?: boolean;
  readonly nativeWriteOnly?: boolean;
  readonly allowNativeDelete?: boolean;
  readonly allowNativeCommandDelete?: boolean;
}

type NativeWritePreparation =
  | { readonly kind: "waiting" }
  | { readonly kind: "denied" }
  | { readonly kind: "ready"; readonly toolName: "write" | "edit" | "apply_patch" | "bash";
      readonly argumentsText: string; readonly targetPath: string; readonly baselineIdentity: string | null };

/** OpenCode's native patch tool is permitted to delete exactly one existing text file. */
function prepareNativeDelete(
  input: Record<string, unknown>, request: RawPermissionRequest, workspaceRoot: string,
): NativeWritePreparation {
  const patchText = input["patchText"];
  if (Object.keys(input).length !== 1 || typeof patchText !== "string" || patchText.length > MAX_VISIBLE_NATIVE_ARGUMENTS ||
    !request.patternsWellFormed || request.patterns.length !== 1 || request.filePath !== request.patterns[0]) {
    return { kind: "denied" };
  }
  const filePath = /^\*\*\* Begin Patch\n\*\*\* Delete File: ([^\r\n]+)\n\*\*\* End Patch\n?$/.exec(patchText)?.[1];
  if (filePath === undefined || filePath.trim() !== filePath) return { kind: "denied" };
  try {
    const target = nativeFileTarget(filePath, workspaceRoot);
    // OpenCode computes permission paths relative to its detected worktree (the copy or `/`).
    if (![target.filePath, target.filePath.slice(1), target.targetPath].includes(request.patterns[0]!)) return { kind: "denied" };
    const baseline = nativeWriteBaseline(target.filePath);
    if (baseline === null) return { kind: "denied" };
    const argumentsText = JSON.stringify({ tool: "apply_patch", filePath: target.filePath, patchText, previousContent: baseline.content });
    if (argumentsText.length > MAX_VISIBLE_NATIVE_ARGUMENTS) return { kind: "denied" };
    return { kind: "ready", toolName: "apply_patch", argumentsText, targetPath: target.targetPath, baselineIdentity: baseline.identity };
  } catch {
    return { kind: "denied" };
  }
}

/** Only the complete payload of a uniquely attributed, pending native write is reviewable. */
export function prepareNativeWriteApproval(
  request: RawPermissionRequest,
  assistants: readonly OpencodeMessage[],
  workspaceRoot: string,
  options: NativeFileApprovalOptions = {},
): NativeWritePreparation {
  const commandDelete = request.permission === "bash" && options.allowNativeCommandDelete === true;
  if ((!commandDelete && request.permission !== "edit") || request.toolMessageId === null || request.toolCallId === null) {
    return { kind: "denied" };
  }
  const messages = assistants.filter((message) => message.id === request.toolMessageId);
  const message = messages[0];
  if (message === undefined) return { kind: "waiting" };
  if (messages.length !== 1 || message.role !== "assistant" || message.sessionId !== request.sessionId) {
    return { kind: "denied" };
  }
  const parts = message.parts.filter((part) => part.type === "tool" && part.callId === request.toolCallId);
  const part = parts[0];
  if (part === undefined) return { kind: "waiting" };
  const allowsTool = options.protocol === "v2"
    ? options.allowNativeWrite === true && request.permission === "edit" && (part.toolName === "write" || (part.toolName === "edit" && !options.nativeWriteOnly))
    : commandDelete ? part.toolName === "bash" : part.toolName === "write" ? options.allowNativeWrite !== false
      : part.toolName === "apply_patch" && options.allowNativeDelete === true;
  if (parts.length !== 1 || part.messageId !== message.id || !allowsTool) return { kind: "denied" };
  if (part.toolState === "pending") return { kind: "waiting" };
  if (part.toolState !== "running") return { kind: "denied" };
  const input = part.toolInput;
  if (input === null || Object.keys(input).length === 0) return { kind: "waiting" };
  if (options.protocol === "v2") {
    const change = prepareOpenCodeV2FileChange(part.toolName === "edit" ? "edit" : "write", input, request, workspaceRoot);
    return change === null ? { kind: "denied" } : { kind: "ready", ...change };
  }
  if (commandDelete) {
    if (!request.patternsWellFormed || request.patterns.length !== 1 || request.command !== input["command"] ||
      request.patterns[0] !== input["command"]) return { kind: "denied" };
    const prepared = prepareNativeDeleteCommand(input, workspaceRoot, "bash");
    return prepared === null ? { kind: "denied" } : { kind: "ready", toolName: "bash",
      argumentsText: prepared.argumentsText, targetPath: prepared.targetPath, baselineIdentity: prepared.baselineIdentity };
  }
  if (part.toolName === "apply_patch") return prepareNativeDelete(input, request, workspaceRoot);
  const filePath = input["filePath"];
  const content = input["content"];
  if (
    Object.keys(input).length !== 2 || typeof filePath !== "string" || typeof content !== "string" ||
    content.length > MAX_VISIBLE_NATIVE_ARGUMENTS || content.includes("\0") ||
    Buffer.from(content, "utf8").toString("utf8") !== content || request.filePath === null ||
    !request.patternsWellFormed || request.patterns.length !== 1
  ) {
    return { kind: "denied" };
  }
  try {
    const normalized = nativeFileTarget(filePath, workspaceRoot);
    const metadata = nativeFileTarget(request.filePath, workspaceRoot);
    // Observed in 1.18.32: patterns are absolute permission paths relative to `/`.
    const pattern = request.patterns[0] as string;
    const patternPath = nativeFileTarget(isAbsolute(pattern) ? pattern : `/${pattern}`, workspaceRoot);
    if (metadata.filePath !== normalized.filePath || patternPath.filePath !== normalized.filePath) return { kind: "denied" };
    const baseline = nativeWriteBaseline(normalized.filePath);
    const argumentsText = JSON.stringify({
      tool: "write", filePath: normalized.filePath, content,
      ...(baseline === null ? {} : { previousContent: baseline.content }),
    });
    if (argumentsText.length > MAX_VISIBLE_NATIVE_ARGUMENTS) return { kind: "denied" };
    return { kind: "ready", toolName: "write", argumentsText, targetPath: normalized.targetPath, baselineIdentity: baseline?.identity ?? null };
  } catch {
    return { kind: "denied" };
  }
}

export class ApprovalCoordinator {
  private readonly handled = new Set<string>();
  private readonly deniedCalls = new Set<string>();
  private readonly nativeApprovedCalls = new Set<string>();
  private readonly warned = new Set<string>();

  get handledCount(): number {
    return this.handled.size;
  }

  private remember(requestId: string): void {
    this.handled.add(requestId);
    if (this.handled.size > MAX_TRACKED) {
      const oldest = this.handled.values().next();
      if (oldest.done !== true) this.handled.delete(oldest.value);
    }
  }

  /**
   * 只有「本会话 + 本 run 的消息 + 明确 callID」才进入审批。
   * 任何一项缺失都不处理，绝不用 `unknown-<id>` 伪造关联。
   */
  private ownedBy(
    request: RawPermissionRequest,
    context: ApprovalContext,
  ): { ok: true } | { ok: false; reason: string } {
    if (request.sessionId !== context.sessionId) return { ok: false, reason: "foreign_session" };
    if (request.toolMessageId === null) return { ok: false, reason: "missing_tool_message" };
    if (!context.ownsMessage(request.toolMessageId)) return { ok: false, reason: "unattributed_message" };
    if (request.toolCallId === null || request.toolCallId.length === 0) return { ok: false, reason: "missing_call_id" };
    return { ok: true };
  }

  /**
   * 处理至多一个待批请求。返回 `none` 表示没有属于本 run 的请求。
   */
  async process(
    requests: readonly RawPermissionRequest[],
    context: ApprovalContext,
    api: OpenCodeApi,
    sink: BackendEventSink,
    now: () => number,
  ): Promise<ApprovalProcessing> {
    const strict = context.strictNativeWrite;
    if (strict?.isStopping() === true) return { kind: "none" };
    for (const request of requests) {
      if (this.handled.has(request.id)) continue;
      const owner = this.ownedBy(request, context);
      if (!owner.ok) {
        if (!this.warned.has(request.id)) {
          this.warned.add(request.id);
          sink.emit({
            type: "warning",
            code: "APPROVAL_UNATTRIBUTED",
            message: `忽略归属不明的权限请求（${owner.reason}）`,
          });
        }
        continue;
      }
      const prepared = strict === undefined ? undefined
        : prepareNativeWriteApproval(request, strict.assistants, strict.workspaceRoot, strict);
      if (prepared?.kind === "waiting") continue;
      return this.decideOne(request, context, api, sink, now, prepared);
    }
    return { kind: "none" };
  }

  private async decideOne(
    request: RawPermissionRequest,
    context: ApprovalContext,
    api: OpenCodeApi,
    sink: BackendEventSink,
    now: () => number,
    native?: Exclude<NativeWritePreparation, { kind: "waiting" }>,
  ): Promise<ApprovalProcessing> {
    this.remember(request.id);
    const callId = request.toolCallId as string;
    const strict = context.strictNativeWrite;
    const callKey = opencodeToolKey(callId, strict?.protocol === "v2" ? request.toolMessageId : undefined);
    const remainingUntilDeadline = Math.min(context.deadlineMs, now() + context.approvalTimeoutMs) - now();
    if (remainingUntilDeadline <= 0) return { kind: "timeout", requestId: request.id };

    // 同一工具调用只处理一次审批，OpenCode V2 的调用 ID 以消息为作用域。
    if (this.deniedCalls.has(callKey) || this.nativeApprovedCalls.has(callKey)) {
      const sent = await api.replyPermission(request.id, "reject", context.sessionId);
      return sent.ok
        ? { kind: "repeat_denied", requestId: request.id }
        : { kind: "reply_failed", requestId: request.id, detail: sent.message };
    }

    if (native?.kind === "denied") {
      this.deniedCalls.add(callKey);
      sink.emit({ type: "warning", code: "NATIVE_WRITE_NOT_ALLOWED", message: "当前策略禁止该工具或无法完整核对文件变更" });
      const sent = await api.replyPermission(request.id, "reject", context.sessionId);
      return sent.ok
        ? { kind: "denied", requestId: request.id }
        : { kind: "reply_failed", requestId: request.id, detail: sent.message };
    }

    const expiresAtMs = Math.min(now() + context.approvalTimeoutMs, context.deadlineMs);
    const approvalRequest: BackendApprovalRequest = {
      requestKind: classifyPermission(request.permission),
      toolName: native?.toolName ?? request.permission,
      toolCallId: callId,
      attemptId: context.attemptId,
      serverEpoch: context.serverEpoch,
      backendRequestId: request.id,
      argumentsText: native?.argumentsText ?? approvalArgumentsText(request),
      targetPaths: native === undefined ? approvalTargetPaths(request) : [native.targetPath],
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    sink.emit({ type: "approval_requested", request: approvalRequest });

    let answer: ApprovalAnswer | "expired";
    try {
      answer = await raceWithDeadline(sink.requestApproval(approvalRequest), remainingUntilDeadline);
    } catch (error) {
      // 本地决策通道异常：不是用户拒绝，也不能放行。
      sink.emit({
        type: "warning",
        code: "APPROVAL_CHANNEL_LOST",
        message: error instanceof ZBridgeError ? error.code : "审批通道异常",
      });
      return { kind: "channel_lost", requestId: request.id };
    }
    if (answer === "expired") {
      sink.emit({ type: "warning", code: "APPROVAL_EXPIRED", message: "审批等待超过期限，未发送任何回复" });
      return { kind: "timeout", requestId: request.id };
    }
    if (answer.decision === "timeout") return { kind: "timeout", requestId: request.id };
    if (answer.decision === "channel_lost") return { kind: "channel_lost", requestId: request.id };

    if (strict?.isStopping() === true) return { kind: "none" };
    if (native !== undefined && strict !== undefined && answer.decision === "allow_once") {
      const [messages, permissions] = await Promise.all([api.messages(context.sessionId), api.permissions()]);
      if (strict.isStopping()) return { kind: "none" };
      const candidates = permissions.ok ? permissions.value.requests.filter((item) => item.id === request.id) : [];
      const latest = candidates[0];
      const current = messages.ok && candidates.length === 1 && latest !== undefined &&
        latest.sessionId === request.sessionId && latest.toolMessageId === request.toolMessageId && latest.toolCallId === callId
        ? prepareNativeWriteApproval(
            latest,
            attributeRun(messages.value.messages, {
              sessionId: context.sessionId, userMessageId: strict.userMessageId,
              ...(strict.steeringIds === undefined ? {} : { steeringIds: strict.steeringIds }),
            }).assistants,
            strict.workspaceRoot, strict,
          )
        : null;
      if (
        current?.kind !== "ready" || current.argumentsText !== native.argumentsText ||
        current.targetPath !== native.targetPath || current.baselineIdentity !== native.baselineIdentity
      ) {
        sink.emit({ type: "warning", code: "NATIVE_WRITE_CHANGED", message: "原生写入的许可或目标已变化，未转发许可" });
        return { kind: "channel_lost", requestId: request.id };
      }
    }

    // 迟到的许可不可复用：决策返回时已经超过期限，就不发给后端。
    if (now() > expiresAtMs) {
      sink.emit({ type: "warning", code: "APPROVAL_EXPIRED", message: "迟到的审批结果已丢弃" });
      return { kind: "timeout", requestId: request.id };
    }

    const reply = answer.decision === "allow_once" ? "once" : "reject";
    if (reply === "reject") this.deniedCalls.add(callKey);
    else if (native !== undefined) this.nativeApprovedCalls.add(callKey);
    const sent = await api.replyPermission(request.id, reply, context.sessionId);
    if (!sent.ok) {
      return { kind: "reply_failed", requestId: request.id, detail: `${sent.kind}: ${sent.message}` };
    }
    return reply === "once"
      ? { kind: "allowed", requestId: request.id }
      : { kind: "denied", requestId: request.id, ...(strict?.protocol === "v2" ? { recordedDecision: true } : {}) };
  }
}

/**
 * 有界等待：超过期限就返回 "expired"。
 *
 * 刻意不取消底层 Promise（取消会诱使调用方去伪造结论），只是不再采纳它的结果；
 * 同时挂一个吞掉异常的处理器，避免迟到的 rejection 变成未处理异常。
 */
async function raceWithDeadline(
  promise: Promise<ApprovalAnswer>,
  timeoutMs: number,
): Promise<ApprovalAnswer | "expired"> {
  promise.catch(() => undefined);
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<"expired">((resolve) => {
        timer = setTimeout(() => resolve("expired"), Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
