/**
 * 受控操作（operation）契约：OC-10-02 的统一权限与操作记录。
 *
 * 定位
 * ----
 * 一条 operation 是「模型提议、服务端校验、授权后由 daemon 执行」的**不可变**执行单元。
 * 它与审批（approval）不是一回事：
 *   - approval 回答「这次后端工具调用要不要放行」，生命周期属于 run 内的一次尝试；
 *   - operation 回答「这个具体补丁／命令要不要落地」，内容在提议时冻结，授权只消费一次。
 *
 * OC-10-02 的边界（对应任务书 §3 OC-10-02）
 * ----------------------------------------
 * - 本阶段只定义契约、持久化与能力声明，**不产生操作、不写文件、不执行命令**；
 * - `editEnabled` 仍为 false，`agent_start` 仍拒绝 profile=edit；
 * - 新增能力一律默认关闭，读取方可据此判断「结构就位但未开放」。
 *
 * 三条不可动摇的约束
 * ------------------
 * 1. **提议 ≠ 已写入**：`state="proposed"` 只表示内容已冻结并可用于展示，目标文件不变；
 *    只有 daemon 在授权后自己应用并回执 `applied`，才算写入。
 * 2. **授权只消费一次**：payloadHash／attemptId／serverEpoch／workspaceGeneration 任一变化
 *    都让旧许可失效；同一 key 重试回放原结果，不重新执行。
 * 3. **决策来源由服务端固定**：`actor` 只能由 daemon 或后端适配层传入，
 *    模型／MCP 客户端无法通过任何参数赋予自己决策权（任务书 §3 OC-10-02 工作项 7）。
 */
import type { IsoTimestamp } from "./common.ts";
import { payloadHash } from "./json.ts";
import type { ApprovalId, OperationId, PrincipalId, RunId, SessionId, WorkspaceId } from "./ids.ts";
import type { DecisionActor } from "./approval.ts";
import type { ModelReviewReceipt } from "./model-review.ts";
import { NATIVE_APPROVAL_SUPPORT, type NativeApprovalMode } from "./execution-policy.ts";
import type { BackendId } from "./version.ts";
import type { WorkspaceProfile } from "./workspace.ts";

// ---------------------------------------------------------------- 执行能力

/**
 * 产品可声明的执行能力。按「后端 × 能力」返回，**不允许**用一个全局布尔值概括三后端：
 * OC-10-01B 实测 auto 下两平台的回调覆盖范围不同，CodeBuddy 的自动拒绝仍未验证，
 * 因此能力必须逐后端声明（任务书 §3 OC-10-02 工作项 1）。
 */
export interface BackendEditCapability {
  /** 受控补丁：模型只产出补丁文本，由 daemon 校验 + 应用（OC-10-03）。 */
  readonly patch: boolean;
  /** 平台原生写入：后端自己的 Write／Edit 工具直接改工作副本（OC-10-06）。 */
  readonly native: boolean;
}

/**
 * 审批来源。与 `DecisionActor` 同源，但这里只表达「该后端支持哪些来源」：
 * - `operator`：经 operator socket 的人工单次批准（默认出口，任何情况都保留）；
 * - `platformNative`：平台运行时自行判断（auto 模式），不产生 pending approval；
 * - `staticPreauthorization`：静态规则预授权（permissions.allow／acceptEdits）。
 *
 * 重要：`platformNative` 为 true 不等于「已验收通过」，它只表示结构上允许接线；
 * 实际开放还要过 OC-10-04／05／06 的验收。OC-10-02 阶段三者中只有 operator 为 true。
 */
export interface BackendApprovalSources {
  readonly operator: boolean;
  readonly platformNative: boolean;
  readonly staticPreauthorization: boolean;
}

export interface BackendExecutionCapability {
  readonly backendId: BackendId;
  readonly edit: BackendEditCapability;
  /** shell 是独立能力，不能由 edit 顺带开启（任务书 §3 OC-10-02 工作项 1）。 */
  readonly shell: boolean;
  readonly approvals: BackendApprovalSources;
}

export type WorkspaceEditMode = "patch" | "native_write" | "preview";

export interface WorkspaceEditCapability {
  readonly state: "available" | "unverified" | "unavailable";
  readonly mode: WorkspaceEditMode | null;
  readonly reason: string | null;
  readonly preview?: { readonly write: boolean; readonly delete: boolean };
  readonly nativeTools?: readonly ("write" | "edit")[];
}

/** 当前主体可见工作区与一个后端的准入结果。只投影登记 ID 与公开能力。 */
export interface BackendWorkspaceCapability {
  readonly workspaceId: WorkspaceId;
  readonly profiles: readonly WorkspaceProfile[];
  readonly edit: WorkspaceEditCapability;
}

/** 只读基线：所有后端在 OC-10-02 都停在这里。 */
export function reviewOnlyCapability(backendId: BackendId): BackendExecutionCapability {
  return {
    backendId,
    edit: { patch: false, native: false },
    shell: false,
    approvals: { operator: true, platformNative: false, staticPreauthorization: false },
  };
}

/**
 * OC-10-03 的基线：受控补丁 open，原生写入与 shell 仍关闭。
 *
 * 三后端都能到这一步，原因是**补丁不依赖后端写入能力**：模型只输出文本，
 * 由 daemon 校验并应用，后端仍然只读。因此它不需要等 OC-10-05 的执行隔离。
 * 原生 edit（`native`）仍然必须等隔离与逐后端验收（OC-10-05／06）。
 */
export function patchCapability(backendId: BackendId): BackendExecutionCapability {
  return {
    backendId,
    edit: { patch: true, native: false },
    shell: false,
    approvals: { operator: true, platformNative: false, staticPreauthorization: false },
  };
}

/**
 * OC-10-04：按**已验证的配置模式**声明审批来源。
 *
 * - `platformNative` 只有在「该后端实测通过」且配置显式选了 `platform_auto` 时才为 true；
 *   它表示「平台会自行判断一部分工具调用、不产生 pending approval」，**不等于**
 *   「用户批准过」，也不等于原生写入已开放（`edit.native` 仍为 false）。
 * - `staticPreauthorization` 表示当前有工作区配置了 daemon 持有的审批规则。
 */
export function nativeApprovalCapability(
  backendId: BackendId,
  mode: NativeApprovalMode,
  staticPreauthorization = false,
): BackendExecutionCapability {
  const platformNative = mode === "platform_auto" && NATIVE_APPROVAL_SUPPORT[backendId].platformAuto === "verified";
  return {
    backendId,
    edit: { patch: true, native: false },
    shell: false,
    approvals: { operator: true, platformNative, staticPreauthorization },
  };
}

/** 全局能力摘要：顶层只描述「当前产品整体开放了什么」，细节看逐后端表。 */
export interface ExecutionCapabilitySummary {
  readonly profiles: readonly WorkspaceProfile[];
  readonly edit: BackendEditCapability;
  readonly shell: boolean;
  readonly operations: {
    /** 契约已落地（schema 与仓储可读），但窗口未开放时仍为 false。 */
    readonly contractAvailable: boolean;
    /** 是否允许经 MCP 提议操作；OC-10-02 固定 false。 */
    readonly proposeEnabled: boolean;
  };
}

export const REVIEW_ONLY_EXECUTION: ExecutionCapabilitySummary = {
  profiles: ["review"],
  edit: { patch: false, native: false },
  shell: false,
  operations: { contractAvailable: true, proposeEnabled: false },
};

/** OC-10-03 的兼容基线；当前 daemon 按可受理的组合汇总。 */
export const PATCH_EXECUTION: ExecutionCapabilitySummary = {
  profiles: ["review"],
  edit: { patch: true, native: false },
  shell: false,
  operations: { contractAvailable: true, proposeEnabled: true },
};

// ---------------------------------------------------------------- 操作实体

/**
 * 操作种类。首版只允许 daemon 能自行校验并原子落地的两件事：
 * - `patch_apply`：把结构化补丁应用到登记的工作副本（OC-10-03）；
 * - `shell_exec`：在固定工作目录执行一条已冻结的命令（OC-10-06）。
 * 原生工具调用不登记为 operation：它由后端执行，只借审批队列授权。
 */
export const OPERATION_KINDS = ["patch_apply", "shell_exec"] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

/**
 * 操作状态机（单向，无回滚）：
 *
 *   proposed ──approve──> approved ──apply──> applied
 *      │                     │
 *      │                     ├──> failed      （执行报错，已写入范围如实记录）
 *      │                     ├──> unknown     （结果不明：阻塞，不自动重放）
 *      │                     └──> cancelled   （授权后、执行前窗口关闭：通道丢失等）
 *      ├──deny──> denied
 *      ├──expire──> expired
 *      └──cancel──> cancelled
 *
 * `unknown` 只能由可信核对者收敛为 applied／failed，不提供「重新执行」的边。
 * `approved → cancelled` 不可省：授权下发后 run 仍可能被取消，此时许可必须能被作废，
 * 否则会留下一条永远不会执行、也永远无法清理的 approved 记录（OC-10-02 修正轮）。
 */
export const OPERATION_STATES = [
  "proposed",
  "approved",
  "applied",
  "denied",
  "expired",
  "cancelled",
  "failed",
  "unknown",
] as const;
export type OperationState = (typeof OPERATION_STATES)[number];

/** 不可再变更的状态。`unknown` 也在内：需要人工核对，但不再是可执行状态。 */
export const SETTLED_OPERATION_STATES = ["applied", "denied", "expired", "cancelled", "failed", "unknown"] as const;

const OPERATION_TRANSITIONS: Readonly<Record<OperationState, readonly OperationState[]>> = {
  proposed: ["approved", "denied", "expired", "cancelled"],
  approved: ["applied", "failed", "unknown", "cancelled"],
  applied: [],
  denied: [],
  expired: [],
  cancelled: [],
  failed: [],
  unknown: ["applied", "failed"],
};

export function canTransitionOperation(from: OperationState, to: OperationState): boolean {
  return OPERATION_TRANSITIONS[from].includes(to);
}

export function isSettledOperationState(state: OperationState): boolean {
  return (SETTLED_OPERATION_STATES as readonly string[]).includes(state);
}

/** 单次操作的资源上限。超界直接拒绝提议，不做截断——截断的补丁不允许执行（任务书 §3 OC-10-03 工作项 6）。 */
export const OPERATION_LIMITS = {
  /** 补丁／命令正文的最大字节数（UTF-8）。 */
  maxContentBytes: 256 * 1024,
  /** 一次操作最多涉及的目标文件数。 */
  maxTargets: 32,
  /** 一次操作最多登记多少个基线文件哈希。 */
  maxBaselineFiles: 256,
  /** 提议的默认有效期；过期即不可再批准。 */
  defaultTtlMs: 15 * 60 * 1000,
} as const;

/** 目标文件：路径必须是相对工作副本根的 POSIX 相对路径，不允许绝对路径与穿越。 */
export interface OperationTarget {
  readonly path: string;
  /** 提议时该文件的 sha256（`sha256:<64 hex>`）；新增文件为 null。 */
  readonly baseSha256: string | null;
}

/**
 * 操作记录。字段顺序与 `operations` 表一致，便于对照 DDL。
 *
 * 不可变性：`targets`／`contentText`／`contentHash`／`payloadHash`／`baselineFiles`
 * 写入后不再变化；任何变化都必须是一条**新**操作。
 */
export interface OperationRecord {
  readonly approvalRuleId?: string;
  readonly modelReview?: ModelReviewReceipt;
  readonly operationId: OperationId;
  readonly ownerId: PrincipalId;
  readonly runId: RunId;
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  /** 提议时的工作区代际；换代后旧许可不可执行。 */
  readonly workspaceGeneration: number;
  readonly serverEpoch: number;
  readonly attemptId: string;
  readonly backendId: BackendId;
  readonly kind: OperationKind;
  /**
   * 该操作**当前状态**的决定来源；`proposed` 状态下为 null。
   *
   * - `approved`：授权方（`operator`／`platform_native`／`static_preauthorization`）；
   * - `denied`／`expired`／`cancelled`：作出该结论的一方（可能仍是 `operator`，也可能是产品侧）。
   *
   * 判断「是否曾被授权」不能只看这里：`approved → cancelled` 会把本字段改成作废来源，
   * 此时以 `approvedAt !== null` 为准（该字段一旦写入就不再清空）。
   */
  readonly decisionSource: DecisionActor | null;
  readonly targets: readonly OperationTarget[];
  /** 完整补丁文本或完整命令行（含参数）。展示可分页，执行必须用这份全文。 */
  readonly contentText: string;
  /** contentText 自身的哈希，用于校验传输／存储未损坏。 */
  readonly contentHash: string;
  /** 提议时的基线文件哈希快照（相对路径 → sha256）。 */
  readonly baselineFiles: Readonly<Record<string, string>>;
  /** 绑定归属与代际的规范哈希；授权与执行都校验它，可用 `recomputeOperationPayloadHash` 从记录重算。 */
  readonly payloadHash: string;
  readonly policyVersion: string;
  readonly expiresAt: IsoTimestamp;
  readonly state: OperationState;
  /** 与之关联的人工审批记录（若走 operator 路径）。 */
  readonly approvalId: ApprovalId | null;
  readonly approvedAt: IsoTimestamp | null;
  readonly appliedAt: IsoTimestamp | null;
  /** 执行结果摘要或失败原因；脱敏文本，不存绝对路径与正文。 */
  readonly resultText: string | null;
  readonly createdAt: IsoTimestamp;
  readonly revision: number;
}

// ---------------------------------------------------------------- 摘要

/**
 * 参与 `payloadHash` 的绑定字段。**只包含落库内容**，不包含任何派生或调用方自报的哈希。
 *
 * 不变式（OC-10-02 修正轮）：`payloadHash === operationPayloadHash(该记录的对应字段)`。
 * 因此 `policyVersion` 必须**先规范化再参与哈希**，`targets` 必须**先按 path 升序排序再落库**，
 * 否则「存储内容」与「哈希输入」不一致，任何第三方都无法从记录复核摘要。
 */
export interface OperationPayloadBinding {
  readonly kind: OperationKind;
  readonly backendId: BackendId;
  readonly contentHash: string;
  readonly targets: readonly OperationTarget[];
  readonly baselineFiles: Readonly<Record<string, string>>;
  readonly runId: RunId;
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly workspaceGeneration: number;
  readonly serverEpoch: number;
  readonly attemptId: string;
  readonly policyVersion: string;
}

/**
 * 计算 payloadHash。**不做任何隐式规范化**：调用方必须已经规范化（policyVersion 去空白、
 * targets 排序）并落库同一份值。这样「记录的字段」就能逐字重算出摘要，
 * 无需知道服务端内部做过什么处理。
 */
export function operationPayloadHash(binding: OperationPayloadBinding): string {
  return payloadHash({
    kind: binding.kind,
    backendId: binding.backendId,
    contentHash: binding.contentHash,
    targets: binding.targets,
    baselineFiles: binding.baselineFiles,
    runId: binding.runId,
    sessionId: binding.sessionId,
    workspaceId: binding.workspaceId,
    workspaceGeneration: binding.workspaceGeneration,
    serverEpoch: binding.serverEpoch,
    attemptId: binding.attemptId,
    policyVersion: binding.policyVersion,
  });
}

/** 从已落库的操作记录重算摘要。执行器（OC-10-03）在应用前必须用它比对，不允许信任传入值。 */
export function recomputeOperationPayloadHash(
  record: Pick<
    OperationRecord,
    | "kind"
    | "backendId"
    | "contentHash"
    | "targets"
    | "baselineFiles"
    | "runId"
    | "sessionId"
    | "workspaceId"
    | "workspaceGeneration"
    | "serverEpoch"
    | "attemptId"
    | "policyVersion"
  >,
): string {
  return operationPayloadHash(record);
}

// ---------------------------------------------------------------- 校验

/** 校验失败的原因码；写进错误 details，便于调用方稳定分支。 */
export const OPERATION_REJECTIONS = [
  "empty_targets",
  "too_many_targets",
  "too_many_baseline_files",
  "content_too_large",
  "content_empty",
  "path_absolute",
  "path_traversal",
  "path_empty",
  "path_backslash",
  "path_control_char",
  "path_not_posix",
  "path_protected",
  "duplicate_target",
  "hash_malformed",
] as const;
export type OperationRejection = (typeof OPERATION_REJECTIONS)[number];

export class OperationRejectedError extends Error {
  readonly reason: OperationRejection;
  constructor(reason: OperationRejection, message: string) {
    super(message);
    this.name = "OperationRejectedError";
    this.reason = reason;
  }
}

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

export function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

/**
 * 目标路径校验。规则刻意保守：
 * - 只接受 POSIX 相对路径，拒绝绝对路径、盘符、反斜杠（Windows 写法会被 daemon 误解释）；
 * - 拒绝任何 `..` 段、空段、`.` 段与 NUL／控制字符；
 * - 不做「先规范化再放行」——规范化会掩盖 `a/../../b` 这类意图，直接拒绝。
 */
export function assertRelativeTargetPath(path: unknown): asserts path is string {
  if (typeof path !== "string") throw new OperationRejectedError("path_empty", "目标路径必须是字符串");
  if (path.length === 0) throw new OperationRejectedError("path_empty", "目标路径不能为空");
  if (path.length > 1024) throw new OperationRejectedError("path_not_posix", "目标路径过长");
  if (path.includes("\\")) throw new OperationRejectedError("path_backslash", "只接受 POSIX 路径，不接受反斜杠");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) throw new OperationRejectedError("path_control_char", "路径包含控制字符");
  if (path.startsWith("/")) throw new OperationRejectedError("path_absolute", "不接受绝对路径");
  if (/^[A-Za-z]:/.test(path)) throw new OperationRejectedError("path_absolute", "不接受盘符路径");
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "") throw new OperationRejectedError("path_not_posix", "路径不能含空段或首尾斜杠");
    if (segment === ".") throw new OperationRejectedError("path_not_posix", "路径不能含 . 段");
    if (segment === "..") throw new OperationRejectedError("path_traversal", "路径不能含 .. 段");
  }
}

/** 字节长度按 UTF-8 计，避免用字符数放过超大多字节内容。 */
export function byteLengthUtf8(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * 受保护路径：**控制配置、审批／产品状态与版本控制元数据**，补丁永远不能写
 * （任务书 §3 OC-10-03 工作项 5「拒绝控制配置／审批状态文件修改」）。
 *
 * 为什么必须单独一条规则而不是只靠路径穿越校验：这些文件都在工作副本**内部**，
 * 路径完全合法。但写它们等价于提权——
 * - `.git/config`／`.git/hooks/*` 能劫持下一次 git 操作；
 * - `.mcp.json`／`opencode.json`／`.claude/*` 能改写后端与 MCP 的控制面，
 *   让「模型只能读」的隔离在下一次运行时失效；
 * - `.env*` 是控制凭据，写入即等于替换后端身份。
 *
 * 匹配规则刻意保守（全小写比较，macOS 文件系统默认大小写不敏感）：
 * 精确文件名或目录前缀。`.gitignore` 这类**不是** `.git/` 前缀的普通文件不受影响。
 */
export const PATCH_PROTECTED_EXACT_PATHS: readonly string[] = [
  ".git",
  ".hg",
  ".svn",
  ".mcp.json",
  ".env",
  "opencode.json",
  "opencode.jsonc",
  ".zbridge",
];

export const PATCH_PROTECTED_PATH_PREFIXES: readonly string[] = [
  ".git/",
  ".hg/",
  ".svn/",
  ".claude/",
  ".codex/",
  ".opencode/",
  ".qoder/",
  ".zbridge/",
  ".env.",
];

/** 该相对路径是否属于受保护的控制面文件。 */
export function isProtectedPatchPath(path: string): boolean {
  const components = path.toLowerCase().split("/");
  return components.some((component, index) => {
    if (PATCH_PROTECTED_EXACT_PATHS.includes(component)) return true;
    const pathPart = index < components.length - 1 ? `${component}/` : component;
    return PATCH_PROTECTED_PATH_PREFIXES.some((prefix) => pathPart.startsWith(prefix));
  });
}

/**
 * 补丁目标路径的完整校验：先做通用路径校验，再拒绝受保护的控制面文件。
 *
 * 提议（intake）与执行（planPatch）两个时点都必须调用：前者挡新提议，
 * 后者挡「规则收紧之前就已落库」的旧记录——已登记的记录不能因为规则变了就变成可写。
 */
export function assertPatchTargetAllowed(path: unknown): asserts path is string {
  assertRelativeTargetPath(path);
  if (isProtectedPatchPath(path)) {
    throw new OperationRejectedError("path_protected", "控制配置／状态文件不允许被补丁修改");
  }
}

export interface OperationProposalShape {
  readonly kind: OperationKind;
  readonly targets: readonly OperationTarget[];
  readonly contentText: string;
  readonly baselineFiles: Readonly<Record<string, string>>;
}

/**
 * 提议形状校验。**先校验再落库**：未通过校验的提议不允许进入 `proposed`（任务书 §3 OC-10-03 工作项 2）。
 *
 * 本函数只校验、不改写：路径既不做规范化也不做排序（规范化会掩盖 `a/../b` 的意图）。
 * 存储侧的排序（targets 按 path 升序）由 `BridgeStore.proposeOperation` 统一完成，
 * 目的是让 payloadHash 能被逐字重算——见 `operationPayloadHash` 的不变式。
 */
export function assertOperationProposal(shape: OperationProposalShape): void {
  if (shape.contentText.length === 0) throw new OperationRejectedError("content_empty", "操作正文不能为空");
  if (byteLengthUtf8(shape.contentText) > OPERATION_LIMITS.maxContentBytes) {
    throw new OperationRejectedError("content_too_large", "操作正文超过上限");
  }
  if (shape.targets.length > OPERATION_LIMITS.maxTargets) {
    throw new OperationRejectedError("too_many_targets", "目标文件数超过上限");
  }
  // patch_apply 必须点名至少一个文件；shell_exec 的命令可能不针对具体文件，允许空清单。
  if (shape.kind === "patch_apply" && shape.targets.length === 0) {
    throw new OperationRejectedError("empty_targets", "补丁操作至少需要一个目标文件");
  }
  const seen = new Set<string>();
  for (const target of shape.targets) {
    // 目标必须是可写路径：受保护的控制面文件在这一层就被拒绝，不进入 proposed。
    assertPatchTargetAllowed(target.path);
    if (seen.has(target.path)) throw new OperationRejectedError("duplicate_target", "目标路径重复");
    seen.add(target.path);
    if (target.baseSha256 !== null && !isSha256(target.baseSha256)) {
      throw new OperationRejectedError("hash_malformed", "基线哈希必须是 sha256:<64 hex>");
    }
  }
  const baselineKeys = Object.keys(shape.baselineFiles);
  if (baselineKeys.length > OPERATION_LIMITS.maxBaselineFiles) {
    throw new OperationRejectedError("too_many_baseline_files", "基线文件数超过上限");
  }
  for (const key of baselineKeys) {
    assertRelativeTargetPath(key);
    if (!isSha256(shape.baselineFiles[key])) {
      throw new OperationRejectedError("hash_malformed", "基线哈希必须是 sha256:<64 hex>");
    }
  }
  // patch_apply 必须给出每个目标文件的基线；shell_exec 不涉及文件基线。
  if (shape.kind === "patch_apply") {
    for (const target of shape.targets) {
      if (target.baseSha256 === null) continue;
      if (!Object.hasOwn(shape.baselineFiles, target.path)) {
        throw new OperationRejectedError("hash_malformed", "patch_apply 的每个已有目标文件都必须登记基线哈希");
      }
    }
  }
}
