/**
 * 平台原生审批策略（OC-10-04）。
 *
 * 背景
 * ----
 * OC-10-01B 实测：Qoder／CodeBuddy 的 `default` 模式会把写类工具交给
 * `canUseTool`（接入方决定），而 `auto` 模式**跳过回调**，由平台自行判断。
 * 因此「所有工具调用都进人工审批队列」在 auto 下不成立，接线的正确形态是：
 *
 * - `operator`（默认）：每个非硬拒绝工具都进一次性审批队列，行为与 OC-09 一致；
 * - `platform_auto`：平台自行判断，接入方**不产生 pending approval**，
 *   只补**执行审计**（hooks 观测 + 执行侧证据）。
 *
 * 两条不能混的口径
 * ----------------
 * 1. **平台放行 ≠ 用户批准**：`platform_auto` 下的执行记 `platform_native`，
 *    绝不写入 `operator` 批准记录（`HUMAN_DECISION_ACTORS` 只含 operator）。
 * 2. **auto 跳过 `canUseTool`，所以回调不能再当闸门**：review 语义（禁止写入／
 *    shell）在 auto 下只能靠**执行前静态禁用**（`disallowedTools`）保证；
 *    本模块强制执行「平台原生模式下禁用清单不能为空」。
 *
 * 支持范围来自实测，不来自模式枚举是否存在（OC-10-01B §6）：
 * Qoder 的 review 可配置 `platform_auto`。CodeBuddy 原生分类器已能拒绝固定 Bash 删除，
 * Write 的拒绝规则未拦截实测写入，工作区自动审批由 daemon 通过已验证的回调完成。
 */
import type { BackendId } from "./version.ts";

export const NATIVE_APPROVAL_MODES = ["operator", "platform_auto"] as const;
export type NativeApprovalMode = (typeof NATIVE_APPROVAL_MODES)[number];

export function isNativeApprovalMode(value: unknown): value is NativeApprovalMode {
  return typeof value === "string" && (NATIVE_APPROVAL_MODES as readonly string[]).includes(value);
}

/**
 * 平台原生策略的验证状态：
 * - `verified`：自动允许与自动拒绝两侧都有实测证据，可接 `platform_auto`；
 * - `unverified`：平台有该模式，但拒绝/降级侧证据不全，只接 `operator`；
 * - `not_applicable`：平台不提供原生审批（daemon 侧操作仍走 operator）。
 */
export type PlatformAutoStatus = "verified" | "unverified" | "not_applicable";

export interface NativeApprovalSupport {
  readonly backendId: BackendId;
  readonly platformAuto: PlatformAutoStatus;
  /** 结论的依据或限制；配置校验、能力表与报告都引用这一处，不另写一套。 */
  readonly note: string;
  readonly evidenceRef: string | null;
}

const APPROVAL_VALIDATION = "docs/COMPATIBILITY.md#审批与协作";

export const NATIVE_APPROVAL_SUPPORT: Readonly<Record<BackendId, NativeApprovalSupport>> = {
  opencode: {
    backendId: "opencode",
    platformAuto: "not_applicable",
    note: "OpenCode 工具权限由本地 operator 或工作区预授权决定",
    evidenceRef: null,
  },
  qoder: {
    backendId: "qoder",
    platformAuto: "verified",
    note: "Qoder auto 已取得自动允许（0 次回调 + 执行成功）与分类器拒绝（PermissionDenied + 平台文案）两侧证据，可接 platform_auto",
    evidenceRef: APPROVAL_VALIDATION,
  },
  codebuddy: {
    backendId: "codebuddy",
    platformAuto: "unverified",
    note: "CodeBuddy 原生 auto 已验证固定 Bash 删除，Write 自动拒绝未拦截实测写入；工作区自动审批通过 SDK 回调接入",
    evidenceRef: APPROVAL_VALIDATION,
  },
};

/** 配置与运行时共用的可接性判断；返回问题文本，null 表示该组合可用。 */
export function checkNativeApprovalMode(backendId: BackendId, mode: NativeApprovalMode): string | null {
  if (mode === "operator") return null;
  const support = NATIVE_APPROVAL_SUPPORT[backendId];
  if (support.platformAuto === "verified") return null;
  if (support.platformAuto === "unverified") {
    return `${backendId} 暂不支持 approvals.mode=platform_auto：${support.note}`;
  }
  return `${backendId} 不提供平台原生审批，approvals.mode 只允许 operator`;
}

/**
 * worker 每轮收到的策略快照。
 *
 * `disallowedTools` 是**执行前限制**，不是观测：auto 下 `canUseTool` 不会被调用，
 * 若无此清单，review 语义（禁止写入／shell）就没有任何一层在生效。
 */
export interface ExecutionPolicySnapshot {
  readonly mode: NativeApprovalMode;
  readonly disallowedTools: readonly string[];
  /**
   * 是否接审计 hooks。两种模式都接：
   * - `platform_auto`：`canUseTool` 被跳过，hooks 是唯一能看到「平台放行了什么」的观测点；
   * - `operator`：只读工具不进回调（CodeBuddy 实测），没有 hooks 就有观测缺口。
   * hooks 只观测、不返回决策（`{}`），因此不改变默认模式的行为。
   */
  readonly auditHooks: true;
  /** 写进审计记录，便于回溯「这次执行受哪套策略约束」。 */
  readonly policyVersion: string;
}

/**
 * 组装策略快照。规则：
 * - `platform_auto` 必须同时给出非空禁用清单，否则抛错（不允许「什么都不禁的自审」）；
 * - 禁用清单去重后原样保留顺序（便于测试与审计可读）。
 */
export function resolveExecutionPolicy(
  backendId: BackendId,
  mode: NativeApprovalMode,
  disallowedTools: readonly string[],
): ExecutionPolicySnapshot {
  const problem = checkNativeApprovalMode(backendId, mode);
  if (problem !== null) throw new RangeError(problem);
  const unique = [...new Set(disallowedTools.map((tool) => tool.trim()).filter((tool) => tool.length > 0))];
  if (mode === "platform_auto" && unique.length === 0) {
    throw new RangeError(`${backendId}: platform_auto 必须带非空 disallowedTools，否则 review 语义没有执行前限制`);
  }
  return {
    mode,
    disallowedTools: unique,
    auditHooks: true,
    policyVersion: `oc10-native-v1:${backendId}:${mode}`,
  };
}

/**
 * 审计记录的决定来源。只描述**能观测到的路径**，不猜：
 * - `platform_native`：`platform_auto` 下没有发生接入方回调就执行了；
 * - `callback`：该工具调用前发生过一次接入方决定（default 回调路径）；
 * - `unknown`：`operator` 模式下未观测到回调的工具调用（例如只读工具不进回调），
 *   不把它冒记成平台放行，也不冒记成人工批准。
 */
export const POLICY_DECISION_SOURCES = ["platform_native", "callback", "unknown"] as const;
export type PolicyDecisionSource = (typeof POLICY_DECISION_SOURCES)[number];

/** 审计相位：只记录平台给出的观测点，不合成不存在的 verdict。 */
export const POLICY_AUDIT_PHASES = [
  "pre_tool",
  "post_tool",
  "post_tool_failure",
  "permission_request",
  "permission_denied",
] as const;
export type PolicyAuditPhase = (typeof POLICY_AUDIT_PHASES)[number];

export interface PolicyAuditEntry {
  readonly phase: PolicyAuditPhase;
  readonly toolName: string;
  readonly toolUseId: string | null;
  readonly decisionSource: PolicyDecisionSource;
  /** 平台自带的拒绝/说明文案；平台没给时为 null，不自行编造理由。 */
  readonly reasonText: string | null;
  readonly policyVersion: string;
  /**
   * `post_tool_failure` 的错误原文（有界）。失败详情只能来自平台 hook，
   * 丢了就无法区分「被拒」与「执行出错」，因此必须透传而不是省略。
   */
  readonly errorText?: string;
  /** `post_tool_failure` 的 `is_interrupt`：平台没给时省略，不默认成 false。 */
  readonly interrupted?: boolean;
  /**
   * `pre_tool` 相位的有界参数摘要（≤256 字符）。它是**观测**，不是决策依据：
   * 完整参数只进一次性审批记录，审计不复制一份可执行的正文。
   */
  readonly argumentsPreview?: string;
}

/** 审计载荷上限：事件单条 4096 字符，这里留出字段空间。 */
export const POLICY_REASON_MAX_CHARS = 512;
