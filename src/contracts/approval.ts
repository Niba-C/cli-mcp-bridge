/**
 * 审批实体。
 *
 * 关键约束：
 * - 审批绑定 payloadHash + attemptId + 期限，参数一改旧批准立即失效；
 * - 决策只能来自本机操作者或 daemon 持有的策略，后端 shell 不能自批；
 * - 模型永远拿不到决策能力，只能看到「等待中」的摘要（技术规格 §7）。
 */
import type { ApprovalId, PrincipalId, RunId, SessionId, WorkspaceId } from "./ids.ts";
import type { IsoTimestamp } from "./common.ts";
import type { ApprovalRule } from "./approval-rule.ts";

/** 同一 session/request_permission 可能承载授权、计划批准和问题选择，必须按实测 payload 分类。 */
export const APPROVAL_REQUEST_KINDS = [
  "tool_permission",
  "plan_approval",
  "scope_expansion",
  "sandbox_write",
  "unknown",
] as const;
export type ApprovalRequestKind = (typeof APPROVAL_REQUEST_KINDS)[number];

export const APPROVAL_STATES = ["pending", "approved", "denied", "expired", "cancelled"] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

/**
 * 决策来源。语义必须严格区分，不能互相冒充：
 *
 * - `operator`：经 operator socket 的人工单次批准／拒绝；
 * - `platform_native`：**平台运行时自行判断**（Qoder／CodeBuddy 的 auto 模式）。
 *   OC-10-01B 实测该路径会跳过 `canUseTool`，因此**不会产生 pending 审批**，
 *   也绝不能记成「用户批准过」；它的落点是 operation 的 decisionSource 与执行审计；
 * - `static_preauthorization`：静态规则预授权（permissions.allow／acceptEdits 等），
 *   同样不是用户单次批准；
 * - `product_expiry`／`channel_lost`：产品侧失效，**不是用户拒绝**，
 *   不能写进「用户拒绝过该操作」的审计结论。
 *
 * 约束（任务书 §3 OC-10-02 工作项 6／7）：后三者只能由 daemon／后端适配层写入，
 * 任何来自模型或 MCP 客户端的 actor 参数都必须被拒绝。
 */
export const DECISION_ACTORS = [
  "operator",
  "platform_native",
  "static_preauthorization",
  "model_review",
  "product_expiry",
  "channel_lost",
] as const;
export type DecisionActor = (typeof DECISION_ACTORS)[number];

/** 真正代表「人工批准」的来源集合；审计里判断「用户同意过」只能用它。 */
export const HUMAN_DECISION_ACTORS = ["operator"] as const satisfies readonly DecisionActor[];

/** 产品侧失效来源；与用户拒绝严格分开。 */
export const SYSTEM_DECISION_ACTORS = ["product_expiry", "channel_lost"] as const satisfies readonly DecisionActor[];

export type ApprovalDecision = "allow_once" | "deny";
export type LocalApprovalActor = "operator" | "static_preauthorization" | "model_review";

export interface ApprovalRuleMatch {
  readonly rule: ApprovalRule;
  readonly target: string;
}

/** 本地决策界面所需的最小信息集（技术规格 §7）。缺项即拒绝，不用截断摘要诱导批准。 */
export interface ApprovalSummary {
  readonly approvalId: ApprovalId;
  readonly runId: RunId;
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly attemptId: string;
  /** 决策绑定到服务代际；换代后的旧许可不再有效。 */
  readonly serverEpoch: number;
  readonly requestKind: ApprovalRequestKind;
  readonly toolName: string;
  readonly toolCallId: string;
  /** 完整决策所需的参数/命令/目标路径；敏感值只在此处按需展示，不进普通日志。 */
  readonly argumentsText: string;
  readonly targetPaths: readonly string[];
  readonly payloadHash: string;
  readonly policyVersion: string;
  readonly expiresAt: IsoTimestamp;
  readonly repeatCount: number;
}

export interface Approval {
  readonly approvalId: ApprovalId;
  readonly ownerId: PrincipalId;
  readonly summary: ApprovalSummary;
  readonly state: ApprovalState;
  readonly decisionActor: DecisionActor | null;
  readonly decidedAt: IsoTimestamp | null;
  readonly createdAt: IsoTimestamp;
  readonly revision: number;
  readonly ruleMatch?: ApprovalRuleMatch;
}
