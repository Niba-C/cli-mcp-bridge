/**
 * CodeBuddy 受管 worker 与 daemon 之间的 stdio JSON 行协议（OC-09-03）。
 *
 * 分层：daemon 进程内的 CodeBuddyAdapter ↔（本协议）↔ 独占 worker 进程
 * （承载 @tencent-ai/agent-sdk）↔（SDK directExecute）↔ 本机 codebuddy CLI。
 *
 * 原则：
 * - worker 是唯一 import SDK 的产品代码；daemon 不直接依赖 SDK 类型；
 * - 每行一个 JSON 对象；未知 `kind` 忽略并回告警（协议前向兼容）；
 * - 发送证据、终态、observedModel 都以「结构化消息」为准，CLI 退出码与
 *   进程存活只是观察项，不充当成功判据。
 */
import { hasValidNativeWriteDigest, type NativeWriteOutcome, type NativeWriteValidation } from "../../contracts/native-write.ts";
import type { InputAnswer, QuestionSchema } from "../../contracts/input.ts";

export const CODEBUDDY_STEER_MAX_CHARS = 8_000;
export const CODEBUDDY_STEER_TIMEOUT_MS = 5_000;

/**
 * 每轮下发的原生审批策略（OC-10-04）。
 *
 * CodeBuddy 当前只允许 `operator`（自动拒绝场景未取证，见
 * `NATIVE_APPROVAL_SUPPORT`）；协议保留 `platform_auto` 字段是为了让
 * worker 不必在放宽时改协议，但配置层会先拒绝该组合。
 */
export interface CbPolicyWire {
  readonly mode: "operator" | "platform_auto";
  /** 恒非空；`platform_auto` 下这是 review 语义唯一的执行前限制。 */
  readonly disallowedTools: readonly string[];
  readonly auditHooks: boolean;
  readonly policyVersion: string;
}

/** daemon → worker。 */
export type WorkerCommand =
  | {
      readonly kind: "run";
      readonly runId: string;
      readonly prompt: string;
      readonly model: string;
      readonly deadlineAt: string;
      readonly attemptId: string;
      readonly serverEpoch?: number;
      readonly resume: string | null;
      readonly sessionId: string | null;
      /** 缺省按 operator + worker 内置 review 名单处理（旧调用方兼容）。 */
      readonly policy?: CbPolicyWire;
      readonly manageReviewReads?: boolean;
    }
  | { readonly kind: "interrupt"; readonly runId: string }
  | { readonly kind: "cancel"; readonly runId: string }
  | { readonly kind: "steer"; readonly runId: string; readonly requestId: string; readonly text: string }
  | { readonly kind: "input_answer"; readonly runId: string; readonly requestId: string; readonly answer: InputAnswer | "unsupported" }
  | {
      readonly kind: "approval_decision";
      readonly approvalId: string;
      readonly decision: "allow_once" | "deny" | "timeout" | "channel_lost";
      /** 授权回传到达 worker 时，严格写入仍须处于 operator 所见的期限内。 */
      readonly expiresAt?: string;
      readonly nativeWriteDigest?: string;
    }
  | { readonly kind: "shutdown" };

/** worker → daemon。 */
export type WorkerReport =
  | {
      readonly kind: "ready";
      readonly workerProtocol: 1;
      readonly sdkVersion: string | null;
      readonly cliVersionObserved: string | null;
    }
  | {
      readonly kind: "session";
      readonly backendSessionId: string;
      /** init 消息里的版本；未观察到为 null。 */
      readonly cliVersion: string | null;
      readonly modelReported: string | null;
      readonly toolsCount: number | null;
    }
  /** 发送证据：SDK 用户消息 UUID（存在时）即受理证据的升级依据。 */
  | { readonly kind: "dispatch"; readonly runId: string; readonly messageId: string | null; readonly accepted: boolean }
  | {
      readonly kind: "event";
      readonly runId: string;
      readonly type: "progress" | "message" | "tool" | "stderr" | "warning";
      readonly text: string;
      readonly final?: boolean;
      readonly tool?: { readonly toolCallId: string; readonly toolName: string; readonly phase: "requested" | "started" | "completed" | "failed"; readonly summary: string };
    }
  | {
      readonly kind: "approval_requested";
      readonly runId: string;
      readonly approvalId: string;
      readonly toolName: string;
      readonly toolCallId: string;
      readonly attemptId: string;
      readonly argumentsText: string;
      readonly targetPaths: readonly string[];
      readonly requestKind: "tool_permission" | "sandbox_write";
      readonly nativeWrite?: NativeWriteValidation;
    }
  | {
      readonly kind: "native_write_result";
      readonly runId: string;
      readonly attemptId: string;
      readonly toolCallId: string;
      readonly digest: string;
      readonly outcome: NativeWriteOutcome;
    }
  | {
      readonly kind: "input_requested";
      readonly runId: string;
      readonly requestId: string;
      readonly schema: QuestionSchema;
    }
  | {
      readonly kind: "steer_result";
      readonly runId: string;
      readonly requestId: string;
      readonly state: "accepted" | "not_ready" | "unsupported" | "unconfirmed";
    }
  /** worker 观察到的自身子进程（CLI 等）：daemon 记录归属并用于回收。 */
  | { readonly kind: "owned_pids"; readonly pids: readonly number[]; readonly note?: string }
  | { readonly kind: "observed_model"; readonly runId: string; readonly model: string }
  /** 执行审计（OC-10-04）：语义与 Qoder 侧一致，决定来源不合成平台没给的 verdict。 */
  | {
      readonly kind: "policy_audit";
      readonly runId: string;
      readonly phase: "pre_tool" | "post_tool" | "post_tool_failure" | "permission_request" | "permission_denied";
      readonly toolName: string;
      readonly toolUseId: string | null;
      readonly decisionSource: "platform_native" | "callback" | "unknown";
      readonly reasonText: string | null;
      readonly policyVersion: string;
      /** `post_tool_failure` 的错误原文（有界 ≤512）；平台没给时省略，不写空串。 */
      readonly errorText?: string;
      /** `post_tool_failure` 的 `is_interrupt`；平台没给时省略（不默认 false）。 */
      readonly interrupted?: boolean;
      readonly argumentsPreview?: string;
    }
  /** 策略降级告警：配了 platform_auto 但平台仍在调回调，说明没按 auto 运行。 */
  | {
      readonly kind: "policy_warning";
      readonly runId: string;
      readonly code: "native_policy_fallback";
      readonly message: string;
    }
  | {
      readonly kind: "outcome";
      readonly runId: string;
      readonly subtype: "success" | "error_during_execution" | "error_max_turns" | "error_max_budget_usd" | "aborted" | "unknown";
      readonly isError: boolean;
      readonly resultText: string | null;
      readonly errors: readonly string[];
      readonly stopReason: string | null;
      readonly usage: { readonly inputTokens: number | null; readonly outputTokens: number | null } | null;
      readonly numTurns: number | null;
      /** 产品层有界停止的确定性错误码（如 INPUT_REQUIRED_UNSUPPORTED）。 */
      readonly failureCode?: string;
      readonly failureMessage?: string;
    }
  | { readonly kind: "worker_error"; readonly message: string; readonly fatal: boolean };

export function encodeWorkerReport(report: WorkerReport): string {
  return JSON.stringify(report);
}

export function decodeWorkerReport(line: string): WorkerReport | null {
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (typeof value["kind"] !== "string") return null;
    if (Object.hasOwn(value, "nativeWrite") && (value["kind"] !== "approval_requested" ||
        !hasValidNativeWriteDigest(value["nativeWrite"]))) return null;
    if (value["kind"] === "native_write_result" &&
        (typeof value["runId"] !== "string" || typeof value["attemptId"] !== "string" ||
         typeof value["toolCallId"] !== "string" || typeof value["digest"] !== "string" ||
         !["completed", "failed", "unknown"].includes(String(value["outcome"])))) return null;
    return value as unknown as WorkerReport;
  } catch {
    return null;
  }
}

export function encodeWorkerCommand(command: WorkerCommand): string {
  return JSON.stringify(command);
}

export function decodeWorkerCommand(line: string): WorkerCommand | null {
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (typeof value["kind"] !== "string") return null;
    return value as unknown as WorkerCommand;
  } catch {
    return null;
  }
}
