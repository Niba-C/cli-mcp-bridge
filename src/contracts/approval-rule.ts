/**
 * 审批规则契约：backend × profile × tool × selector × path。
 *
 * 定位
 * ----
 * 一条规则是**静态预授权**的最小单元。SQLite 落库、daemon 裁决、CLI 编辑共用这一套形状
 * 与路径校验，避免出现「CLI 能存、daemon 不认」或「落库时放行、执行时越界」的裂缝。
 *
 * 边界
 * ----
 * - 本文件只描述「某后端某 profile 下，某工具对某路径的默认效果」。作用域（全局／工作区）、
 *   优先级与代际失效由 daemon 另行裁决，不在 schema 里表达。
 * - 路径不做规范化、不做 trim：`a/../b` 这类写法直接拒绝，而不是折叠后再放行，
 *   以免规则的实际作用对象与落库时看到的字面量不一致。
 * - exact 选择器禁止通配符，并对**每一级后缀**做受保护路径检查，
 *   防止 `sub/.git/config`、`sub/opencode.json` 这类嵌套控制文件被规则瞄准。
 */
import { z } from "zod";

import type { WorkspaceId } from "./ids.ts";
import { assertRelativeTargetPath, isProtectedPatchPath, OperationRejectedError } from "./operation.ts";
import type { BackendId } from "./version.ts";
import type { WorkspaceProfile } from "./workspace.ts";

// ---------------------------------------------------------------- 枚举与组合

/**
 * 本地审批队列只覆盖这六个工具：review 侧仅只读三件套，edit 侧仅写三件套。
 * shell／命令类工具不在此列——它们必须逐次人工确认，不能被静态规则预授权。
 */
const APPROVAL_TOOLS = ["read", "glob", "grep", "write", "edit", "delete"] as const;
type ApprovalTool = (typeof APPROVAL_TOOLS)[number];

const SELECTORS = ["exact", "glob"] as const;
type Selector = (typeof SELECTORS)[number];

/** exact 选择器不允许通配符：规则要么钉死一个路径，要么显式声明 selector="glob"。 */
const GLOB_METACHAR_RE = /[*?[\]{}]/;

function isRootSearchTool(tool: ApprovalTool): boolean {
  return tool === "glob" || tool === "grep";
}

/**
 * 「后端 × profile × 工具」的可用组合。
 *
 * - review：只有 CodeBuddy 的 read/glob/grep 真实经过本地审批队列；其余后端／工具不产生待批项，
 *   允许落规则只会让人误以为已受控，因此直接拒绝。
 * - edit：规则覆盖已经进入本地审批队列的原生文件变更。
 */
function isSupportedCombination(backendId: BackendId, profile: WorkspaceProfile, tool: ApprovalTool): boolean {
  if (profile === "review") {
    return backendId === "codebuddy" && (tool === "read" || tool === "glob" || tool === "grep");
  }
  return tool === "write" || tool === "edit" || tool === "delete";
}

// ---------------------------------------------------------------- 路径校验

function addPathIssue(ctx: z.RefinementCtx, message: string): void {
  ctx.addIssue({ code: "custom", path: ["path"], message });
}

/** 从每一级目录起切出的后缀，用于识别嵌套在子目录里的受保护文件。 */
function pathSuffixes(path: string): string[] {
  const segments = path.split("/");
  return segments.map((_segment, index) => segments.slice(index).join("/"));
}

function validateRulePath(rawPath: string, selector: Selector, tool: ApprovalTool, ctx: z.RefinementCtx): void {
  // "." 只表示「工作副本根目录整树搜索」：只能配 glob/grep，且必须是 exact。
  if (rawPath === ".") {
    if (selector === "exact" && isRootSearchTool(tool)) return;
    addPathIssue(ctx, '路径 "." 只允许 glob/grep 在工作副本根目录整树搜索且 selector 为 exact 时使用');
    return;
  }

  try {
    assertRelativeTargetPath(rawPath);
  } catch (error) {
    // 复用 operation 的统一拒绝语义：绝对路径、盘符、反斜杠、.. 段、空段、控制字符一律不过。
    addPathIssue(ctx, error instanceof OperationRejectedError ? error.message : "路径不合法");
    return;
  }

  // glob 选择器允许 **、* 等通配写法；绝对路径与遍历段已被 assertRelativeTargetPath 挡住。
  if (selector === "glob") return;

  if (GLOB_METACHAR_RE.test(rawPath)) {
    addPathIssue(ctx, "exact 选择器的路径不能包含通配符（* ? [ ] { }）");
    return;
  }

  for (const suffix of pathSuffixes(rawPath)) {
    if (isProtectedPatchPath(suffix)) {
      addPathIssue(ctx, "路径指向受保护的控制面文件（版本控制元数据／控制配置／审批状态）");
      return;
    }
  }
}

// ---------------------------------------------------------------- Schema

/**
 * 规则的输入形状。strictObject 拒绝未知字段：`ruleId`／`workspaceId`／`workspaceGeneration`
 * 只能由 SQLite 层生成，外部（CLI、MCP、导入文件）不得自带。
 */
export const approvalRuleInput = z
  .strictObject({
    backendId: z.enum(["opencode", "codebuddy", "qoder"]),
    profile: z.enum(["review", "edit"]),
    tool: z.enum(["read", "glob", "grep", "write", "edit", "delete"]),
    selector: z.enum(["exact", "glob"]),
    path: z.string(),
    effect: z.enum(["allow", "ask", "deny"]),
  })
  .superRefine((rule, ctx) => {
    if (!isSupportedCombination(rule.backendId, rule.profile, rule.tool)) {
      ctx.addIssue({
        code: "custom",
        path: ["tool"],
        message: `backend=${rule.backendId}、profile=${rule.profile} 不接受工具 ${rule.tool}`,
      });
    }
    validateRulePath(rule.path, rule.selector, rule.tool, ctx);
  });

export type ApprovalRuleInput = z.infer<typeof approvalRuleInput>;

/**
 * 落库后的完整规则。
 *
 * - `ruleId`：存储主键，由 SQLite 层分配；
 * - `workspaceId`：null 表示全局规则，非空表示只在该工作区生效；
 * - `workspaceGeneration`：与 workspaceId 一起记录登记代际，工作区改登记后旧规则不自动续期；
 *   全局规则为 null；
 * - `createdAt`：ISO 时间戳字符串，由存储层写入。
 */
export interface ApprovalRule extends ApprovalRuleInput {
  readonly ruleId: string;
  readonly workspaceId: WorkspaceId | null;
  readonly workspaceGeneration: number | null;
  readonly createdAt: string;
}

/**
 * 工作区级策略：规则未命中时如何回溯与兜底。
 */
export interface WorkspaceApprovalPolicy {
  /** 工作区规则未命中时，是否继续向全局规则回溯。 */
  readonly inheritGlobal: boolean;
  /** 全局与工作区都未命中时的判定；默认 deny，避免「漏配即放行」。 */
  readonly legacyMiss: "deny" | "ask";
}

export const DEFAULT_WORKSPACE_APPROVAL_POLICY: WorkspaceApprovalPolicy = {
  inheritGlobal: true,
  legacyMiss: "deny",
};

export interface RegisteredCommandApprovalRule {
  readonly ruleId: string;
  readonly workspaceId: WorkspaceId;
  readonly workspaceGeneration: number;
  readonly backendId: BackendId;
  readonly profile: WorkspaceProfile;
  readonly commandId: string;
  readonly definitionHash: string;
  readonly createdAt: string;
}
