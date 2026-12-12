import { randomUUID } from "node:crypto";
import { payloadHash } from "../../contracts/json.ts";
import type { NativeWriteOutcome } from "../../contracts/native-write.ts";
import { nativeWriteBaselineMatches, nativeWriteResultMatches } from "../native-write.ts";
import { prepareCodebuddyNativeChange, type CodebuddyNativeChange } from "./native-write.ts";
import type { WorkerCommand, WorkerReport } from "./protocol.ts";

type ApprovalRequest = Extract<WorkerReport, { kind: "approval_requested" }>;
type ApprovalDecision = Extract<WorkerCommand, { kind: "approval_decision" }>;
type PermissionResult = { behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string };
type Failure = { failureCode: string; failureMessage: string };

type NativeTool = "Write" | "Edit";
type PendingCall = {
  readonly change: CodebuddyNativeChange;
  state: "checked" | "waiting" | "granted" | "finished";
  expiresAt?: number;
};

function callId(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value.length <= 128 ? value : null;
}

function inputMatches(input: unknown, hash: string): boolean {
  try {
    return payloadHash(input) === hash;
  } catch {
    return false;
  }
}

export function nativeHookDecision(decision: "ask" | "deny", reason?: string): Record<string, unknown> {
  return { hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: decision,
    permissionDecisionReason: reason ?? (decision === "ask" ? "文件变更须取得本机单次决定" : "原生文件请求未通过精确输入核对"),
  } };
}

export class CodebuddyNativeTurn {
  private readonly messages = new Map<string, { tool: NativeTool; inputSha256: string } | null>();
  private readonly calls = new Map<string, PendingCall>();
  private failure: Failure | null = null;

  private readonly options: {
    readonly command: Extract<WorkerCommand, { kind: "run" }>;
    readonly root: string;
    readonly tools: readonly string[];
    readonly session: () => string | null;
    readonly initMessage: () => string | null;
    readonly stopped: () => boolean;
    readonly requestDecision: (request: ApprovalRequest, toolSignal?: AbortSignal) => Promise<ApprovalDecision>;
    readonly send: (report: WorkerReport) => void;
  };

  constructor(options: CodebuddyNativeTurn["options"]) {
    this.options = options;
  }

  private isTool(tool: unknown): tool is NativeTool {
    return (tool === "Write" || tool === "Edit") && this.options.tools.includes(tool);
  }

  observeAssistant(message: Record<string, unknown>): void {
    if (message.session_id !== this.options.session() || message.parent_tool_use_id !== null ||
        message.message === null || typeof message.message !== "object") return;
    const inner = message.message as Record<string, unknown>;
    if (!Array.isArray(inner.content)) return;
    for (const block of inner.content) {
      if (block === null || typeof block !== "object" || block.type !== "tool_use") continue;
      const id = callId(block.id);
      if (id === null || (this.messages.size >= 256 && !this.calls.has(id))) continue;
      const prior = this.messages.get(id);
      let evidence: NonNullable<typeof prior> | null = null;
      try {
        if (this.isTool(block.name) && inner.model === this.options.command.model) {
          evidence = { tool: block.name, inputSha256: payloadHash(block.input) };
        }
      } catch {
        // A malformed assistant record cannot corroborate this call.
      }
      const same = prior?.tool === evidence?.tool && prior?.inputSha256 === evidence?.inputSha256;
      this.messages.set(id, prior === undefined || same ? evidence : null);
      const call = this.calls.get(id);
      if (call !== undefined && !this.matchesObservedAssistant(id, call.change.nativeWrite.tool, call.change.nativeWrite.inputSha256)) {
        if (call.state === "granted") this.finish(call, "unknown");
        this.failure ??= { failureCode: "NATIVE_WRITE_UNCONFIRMED", failureMessage: "CodeBuddy 工具请求与 SDK 回执不一致" };
      }
    }
  }

  private matchesObservedAssistant(id: string, tool: string, inputSha256: string): boolean {
    const message = this.messages.get(id);
    return message === undefined || (message !== null && message.tool.toLowerCase() === tool.toLowerCase() &&
      message.inputSha256 === inputSha256);
  }

  private hookId(input: Record<string, unknown>, secondId: unknown): string | null {
    if (input.session_id !== this.options.session() || input.cwd !== this.options.root) return null;
    const field = callId(input.tool_use_id);
    const second = callId(secondId);
    if ((input.tool_use_id !== undefined && field === null) || (secondId !== undefined && second === null) ||
        (field !== null && second !== null && field !== second)) return null;
    return field ?? second;
  }

  beforeTool(input: Record<string, unknown>, secondId?: string): Record<string, unknown> {
    const tool = input.tool_name;
    const id = this.hookId(input, secondId);
    const session = this.options.session();
    const epoch = this.options.command.serverEpoch;
    if (input.hook_event_name !== "PreToolUse") return nativeHookDecision("deny", "bad_hook_name");
    if (!this.isTool(tool)) return nativeHookDecision("deny", "bad_tool");
    if (input.session_id !== session) return nativeHookDecision("deny", "bad_hook_session");
    if (input.cwd !== this.options.root) return nativeHookDecision("deny", "bad_hook_cwd");
    if (id === null || session === null) return nativeHookDecision("deny", "bad_hook_id");
    if (epoch === undefined || this.options.stopped() || this.failure !== null) return nativeHookDecision("deny", "turn_not_ready");
    // The CLI can request a tool before it emits the assistant message. Bind
    // the request to the SDK init message and this execution attempt, then
    // check any assistant record if the SDK also supplies one for this call.
    const messageId = this.options.initMessage();
    if (messageId === null) return nativeHookDecision("deny", "missing_init_identity");

    const prior = this.calls.get(id);
    if (prior !== undefined) {
      const reusable = prior.state === "checked" || (prior.state === "granted" &&
        prior.expiresAt !== undefined && Date.now() < prior.expiresAt);
      return nativeHookDecision(reusable && inputMatches(input.tool_input, prior.change.nativeWrite.inputSha256) &&
        nativeWriteBaselineMatches(this.options.root, prior.change.nativeWrite) ? "ask" : "deny");
    }

    const change = prepareCodebuddyNativeChange(tool, input.tool_input, this.options.root, {
      attemptId: this.options.command.attemptId, serverEpoch: epoch, backendSessionId: session,
      messageId, toolCallId: id, backendRequestId: "cba_" + randomUUID(),
    });
    if (change === null || this.calls.size >= 256) return nativeHookDecision("deny", "file_change_rejected");
    if (!this.matchesObservedAssistant(id, tool, change.nativeWrite.inputSha256)) {
      return nativeHookDecision("deny", "assistant_bad_input");
    }
    this.calls.set(id, { change, state: "checked" });
    return nativeHookDecision("ask", "validated");
  }

  async permission(
    tool: string, input: Record<string, unknown>, toolUseId: string | undefined, signal?: AbortSignal,
  ): Promise<PermissionResult> {
    const deny = (message: string): PermissionResult => ({ behavior: "deny", message });
    const stopped = () => this.options.stopped() || signal?.aborted === true;
    const id = callId(toolUseId);
    const call = id === null ? undefined : this.calls.get(id);
    if (!this.isTool(tool) || call === undefined || id === null || call.state !== "checked" ||
        stopped() || this.failure !== null) return deny("原生文件变更缺少当前调用的校验");
    const { nativeWrite, argumentsText, input: approvedInput } = call.change;
    if (nativeWrite.tool !== tool.toLowerCase() || !this.matchesObservedAssistant(id, tool, nativeWrite.inputSha256) ||
        !inputMatches(input, nativeWrite.inputSha256) ||
        !nativeWriteBaselineMatches(this.options.root, nativeWrite) ||
        [...this.calls.values()].some((other) => other !== call && (other.state === "waiting" || other.state === "granted") &&
          other.change.nativeWrite.targetPath === nativeWrite.targetPath)) return deny("原生文件参数或基线已变化");

    call.state = "waiting";
    const approval = await this.options.requestDecision({
      kind: "approval_requested", runId: this.options.command.runId, approvalId: nativeWrite.backendRequestId,
      toolName: nativeWrite.tool, toolCallId: id, attemptId: nativeWrite.attemptId, argumentsText,
      targetPaths: [nativeWrite.targetPath], requestKind: "sandbox_write", nativeWrite,
    }, signal);
    const expiry = Date.parse(approval.expiresAt ?? "");
    if (approval.decision !== "allow_once") {
      call.state = "finished";
      if (!stopped()) this.failure ??= approval.decision === "deny"
        ? { failureCode: "APPROVAL_DENIED", failureMessage: "CodeBuddy 原生文件变更未获批准" }
        : { failureCode: "APPROVAL_EXPIRED", failureMessage: "CodeBuddy 原生文件变更的单次审批已失效" };
      return deny("原生文件变更未获单次批准");
    }

    if (stopped() || this.failure !== null || approval.nativeWriteDigest !== nativeWrite.digest ||
        !(Date.now() < expiry) || !inputMatches(input, nativeWrite.inputSha256) ||
        !nativeWriteBaselineMatches(this.options.root, nativeWrite)) {
      this.finish(call, "unknown");
      return deny("原生文件变更审批、参数或基线已失效");
    }
    call.state = "granted";
    call.expiresAt = expiry;
    return { behavior: "allow", updatedInput: { ...approvedInput } };
  }

  afterTool(input: Record<string, unknown>, secondId: string | undefined, success: boolean): void {
    const tool = input.tool_name;
    const id = this.hookId(input, secondId);
    const call = id === null ? undefined : this.calls.get(id);
    if (!this.isTool(tool) || id === null || call?.state !== "granted") return;
    const { nativeWrite } = call.change;
    const phase = success ? "PostToolUse" : "PostToolUseFailure";
    if (nativeWrite.tool !== tool.toLowerCase() || !this.matchesObservedAssistant(id, tool, nativeWrite.inputSha256) ||
        this.options.stopped() || input.hook_event_name !== phase ||
        !inputMatches(input.tool_input, nativeWrite.inputSha256)) {
      this.finish(call, "unknown");
      return;
    }
    const outcome = success ? nativeWriteResultMatches(this.options.root, nativeWrite) ? "completed" : "unknown" : "failed";
    this.finish(call, outcome);
  }

  finishTurn(): Failure | null {
    for (const call of this.calls.values()) {
      if (call.state === "granted") this.finish(call, "unknown");
    }
    return this.failure;
  }

  private finish(call: PendingCall, outcome: NativeWriteOutcome): void {
    call.state = "finished";
    const { toolCallId, attemptId, digest } = call.change.nativeWrite;
    this.options.send({ kind: "native_write_result", runId: this.options.command.runId, toolCallId, attemptId, digest, outcome });
    if (outcome !== "completed") this.failure ??= {
      failureCode: "NATIVE_WRITE_UNCONFIRMED", failureMessage: "CodeBuddy 原生文件变更缺少匹配的执行回执和副本字节证据",
    };
  }
}
