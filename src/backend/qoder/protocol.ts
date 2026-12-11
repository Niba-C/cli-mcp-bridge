/**
 * Qoder 受管 worker 与 daemon 之间的 stdio JSON 行协议（OC-09-04）。
 *
 * 与 codebuddy/protocol.ts 的差异是刻意的（两后端方言独立）：
 * - run 命令携带 authFile（credential-file 模式：worker 读取并经官方
 *   accessToken() API 传入，token 不经 daemon 进程间传输）；
 * - outcome 附带 stopReason 原值与 modelUsageKeys（观测证据）；
 * - interrupt_ack 报告 SDK 的排队消息 UUID 回执（停止证据）。
 */
import { hasValidNativeWriteDigest, type NativeWriteValidation } from "../../contracts/native-write.ts";

export const QODER_EPHEMERAL_SESSION_PREFIX = "qd-ephemeral-";
/** 产品绑定只标识存活的 worker，不能作为 SDK resume ID。 */
export const QODER_LIVE_SESSION_PREFIX = "qd-live-";

/**
 * 每轮下发的原生审批策略（OC-10-04）。
 *
 * worker 只按这里执行，不自己读配置：`permissionMode`／静态禁用清单都由
 * adapter 依据 daemon 已验证的配置算出，避免 worker 侧出现第二份判断。
 */
export interface QoderPolicyWire {
  readonly mode: "operator" | "platform_auto";
  /** 恒非空；`platform_auto` 下这是 review 语义唯一的执行前限制。 */
  readonly disallowedTools: readonly string[];
  readonly auditHooks: boolean;
  readonly policyVersion: string;
}

export type QoderWorkerCommand =
  | {
      readonly kind: "run";
      readonly runId: string;
      readonly prompt: string;
      readonly model: string;
      readonly deadlineAt: string;
      readonly attemptId: string;
      readonly resume: string | null;
      readonly authFile: string | null;
      /** 缺省按 operator + worker 内置 review 名单处理（旧调用方兼容）。 */
      readonly policy?: QoderPolicyWire;
    }
  | { readonly kind: "interrupt"; readonly runId: string }
  | { readonly kind: "cancel"; readonly runId: string }
  | { readonly kind: "approval_decision"; readonly approvalId: string; readonly decision: "allow_once" | "deny" | "timeout" | "channel_lost"; readonly expiresAt?: string }
  | { readonly kind: "shutdown" };

export type QoderWorkerReport =
  | {
      readonly kind: "ready";
      readonly workerProtocol: 1;
      readonly sdkVersion: string | null;
      readonly cliVersionObserved: string | null;
    }
  | {
      readonly kind: "session";
      readonly backendSessionId: string;
      readonly cliVersion: string | null;
      readonly protocolVersion: string | null;
      readonly modelReported: string | null;
      readonly toolsCount: number | null;
    }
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
      readonly requestKind: "tool_permission";
      readonly nativeWrite?: NativeWriteValidation;
    }
  | {
      readonly kind: "input_requested";
      readonly runId: string;
      readonly schema: {
        readonly kind: "text";
        readonly question: string;
        readonly options: readonly { readonly value: string; readonly label: string }[];
      };
    }
  | { readonly kind: "owned_pids"; readonly pids: readonly number[]; readonly note?: string }
  | { readonly kind: "observed_model"; readonly runId: string; readonly model: string }
  /**
   * 执行审计（OC-10-04）：平台 hooks 观测到的工具调用相位。
   *
   * 只描述**观测到的事实**：参数来自 hook 的 `tool_input`，决定来源由 worker
   * 按「本轮是否发生过接入方回调」推出（`platform_native`／`callback`／`unknown`），
   * 不合成平台没给的 verdict。
   */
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
      /** 有界参数摘要（pre_tool 才有）；不是完整参数，完整参数只进审批记录。 */
      readonly argumentsPreview?: string;
    }
  /** 策略降级告警：配了 platform_auto 但平台仍在调回调，说明没按 auto 运行。 */
  | {
      readonly kind: "policy_warning";
      readonly runId: string;
      readonly code: "native_policy_fallback";
      readonly message: string;
    }
  | { readonly kind: "interrupt_ack"; readonly runId: string; readonly queuedMessageUuids: readonly string[] }
  | {
      readonly kind: "outcome";
      readonly runId: string;
      readonly subtype: "success" | "error_during_execution" | "error_max_turns" | "error_max_budget_usd" | "unknown";
      readonly isError: boolean;
      readonly resultText: string | null;
      readonly errors: readonly string[];
      readonly stopReason: string | null;
      readonly terminalReason: string | null;
      readonly usage: { readonly inputTokens: number | null; readonly outputTokens: number | null } | null;
      readonly modelUsageKeys: readonly string[];
      readonly numTurns: number | null;
      /** 产品层有界停止的确定性错误码（如 INPUT_REQUIRED_UNSUPPORTED）。 */
      readonly failureCode?: string;
      readonly failureMessage?: string;
    }
  | { readonly kind: "worker_error"; readonly message: string; readonly fatal: boolean };

export function encodeQoderReport(report: QoderWorkerReport): string {
  return JSON.stringify(report);
}

export function decodeQoderReport(line: string): QoderWorkerReport | null {
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (typeof value["kind"] !== "string") return null;
    if (Object.hasOwn(value, "nativeWrite") && (value["kind"] !== "approval_requested" ||
        !hasValidNativeWriteDigest(value["nativeWrite"]))) return null;
    return value as unknown as QoderWorkerReport;
  } catch {
    return null;
  }
}
