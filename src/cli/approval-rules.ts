/**
 * 审批规则 CLI：rules / rule-set / rule-remove / policy-set / common-rules / review-approvals。
 *
 * 这些命令都会改变 daemon 的预授权判定，因此全部走 operator IPC；参数经 args.ts 的
 * 严格解析与 assertKnownFlags，拼错的开关直接失败，避免「以为改了规则、实际没改」。
 * 未处理的子命令返回 null，由外层决定如何报错。
 */
import { approvalRuleInput, type ApprovalRule, type RegisteredCommandApprovalRule } from "../contracts/approval-rule.ts";
import { ipcCall } from "../daemon/ipc.ts";
import {
  assertKnownFlags,
  optionalInt,
  optionalString,
  requireString,
  UsageError,
  type ParsedArgs,
} from "./args.ts";
import type { CommandResult } from "./commands.ts";

const RULE_IPC_TIMEOUT_MS = 5_000;

interface WorkspaceSummary {
  readonly workspaceId: string;
  readonly name: string;
  readonly generation: number;
  readonly profiles: readonly string[];
  readonly inheritGlobal: boolean;
  readonly legacyMiss: string;
}

interface ApprovalRulesListResult {
  readonly rules: readonly ApprovalRule[];
  readonly commandRules: readonly RegisteredCommandApprovalRule[];
  readonly workspaces: readonly WorkspaceSummary[];
  readonly isolationEnabled: boolean;
  readonly reviewApprovalEnabled: boolean;
  readonly recent: readonly unknown[];
}

function emit(flags: ParsedArgs["flags"], json: unknown, text: () => string): CommandResult {
  return { exitCode: 0, output: flags["json"] === true ? JSON.stringify(json, null, 2) : text() };
}

/** 可选作用域：--workspace-id 与 --generation 必须同时出现，避免规则落到意料之外的范围。 */
function readOptionalScope(flags: ParsedArgs["flags"]): { workspaceId?: string; generation?: number } {
  const workspaceId = optionalString(flags, "workspace-id");
  const generation = optionalInt(flags, "generation");
  if ((workspaceId === undefined) !== (generation === undefined)) {
    throw new UsageError("--workspace-id 与 --generation 必须成对出现");
  }
  return {
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(generation === undefined ? {} : { generation }),
  };
}

function requireBooleanFlag(flags: ParsedArgs["flags"], key: string): boolean {
  const raw = requireString(flags, key);
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new UsageError(`--${key} 只接受 true|false`);
}

function scopeLabel(rule: ApprovalRule): string {
  return rule.workspaceId === null ? "全局" : `工作区 ${rule.workspaceId}#${rule.workspaceGeneration ?? "?"}`;
}

function formatRule(rule: ApprovalRule): string {
  return `- ruleId=${rule.ruleId} 后端=${rule.backendId} profile=${rule.profile} 工具=${rule.tool} 选择器=${rule.selector} 路径=${rule.path} 效果=${rule.effect} 范围=${scopeLabel(rule)}`;
}

function formatRulesList(result: ApprovalRulesListResult): string {
  const lines: string[] = [
    `隔离模式=${result.isolationEnabled ? "启用" : "关闭"} review审批=${result.reviewApprovalEnabled ? "启用" : "关闭"}`,
  ];
  if (result.rules.length === 0 && result.commandRules.length === 0) {
    lines.push("没有审批规则");
  } else {
    lines.push(`审批规则 ${result.rules.length + result.commandRules.length} 条`);
    for (const rule of result.rules) lines.push(formatRule(rule));
    for (const rule of result.commandRules) {
      lines.push(`- ruleId=${rule.ruleId} 后端=${rule.backendId} profile=${rule.profile} 登记命令=${rule.commandId} definition=${rule.definitionHash}`);
    }
  }
  if (result.workspaces.length > 0) {
    lines.push("工作区：");
    for (const workspace of result.workspaces) {
      lines.push(
        `- ${workspace.workspaceId} ${workspace.name} generation=${workspace.generation} profiles=${workspace.profiles.join(",")} inheritGlobal=${workspace.inheritGlobal} legacyMiss=${workspace.legacyMiss}`,
      );
    }
  }
  lines.push(`最近记录 ${result.recent.length} 条`);
  for (const entry of result.recent) lines.push(`  ${JSON.stringify(entry)}`);
  return lines.join("\n");
}

function pickSavedRule(value: unknown): ApprovalRule | null {
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const candidate = "rule" in record ? record["rule"] : record;
  if (candidate === null || typeof candidate !== "object") return null;
  return typeof (candidate as Record<string, unknown>)["ruleId"] === "string" ? (candidate as ApprovalRule) : null;
}

function countRules(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  if (value === null || typeof value !== "object") return null;
  const rules = (value as Record<string, unknown>)["rules"];
  return Array.isArray(rules) ? rules.length : null;
}

export async function runApprovalRulesCommand(
  sub: string | undefined,
  flags: ParsedArgs["flags"],
  operatorSocket: string,
): Promise<CommandResult | null> {
  if (sub === "rules") {
    assertKnownFlags(flags, ["data-dir", "workspace-id"]);
    const workspaceId = optionalString(flags, "workspace-id");
    const result = await ipcCall<ApprovalRulesListResult>(
      operatorSocket,
      "approval.rules.list",
      workspaceId === undefined ? {} : { workspaceId },
      { timeoutMs: RULE_IPC_TIMEOUT_MS },
    );
    return emit(flags, result, () => formatRulesList(result));
  }

  if (sub === "rule-set") {
    assertKnownFlags(flags, [
      "data-dir",
      "backend",
      "profile",
      "tool",
      "selector",
      "path",
      "effect",
      "workspace-id",
      "generation",
    ]);
    const scope = readOptionalScope(flags);
    const parsed = approvalRuleInput.safeParse({
      backendId: requireString(flags, "backend"),
      profile: requireString(flags, "profile"),
      tool: requireString(flags, "tool"),
      selector: requireString(flags, "selector"),
      path: requireString(flags, "path"),
      effect: requireString(flags, "effect"),
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new UsageError(`规则无效。${issue?.path.join(".") ?? ""} ${issue?.message ?? ""}`.trim());
    }
    const result = await ipcCall(
      operatorSocket,
      "approval.rule.put",
      { ...scope, rule: parsed.data },
      { timeoutMs: RULE_IPC_TIMEOUT_MS },
    );
    return emit(flags, result, () => {
      const saved = pickSavedRule(result);
      return saved === null ? "规则已保存" : `规则已保存：${saved.ruleId}`;
    });
  }

  if (sub === "rule-remove") {
    assertKnownFlags(flags, ["data-dir", "rule-id"]);
    const ruleId = requireString(flags, "rule-id");
    const result = await ipcCall<{ removed: boolean }>(operatorSocket, "approval.rule.remove", { ruleId }, { timeoutMs: RULE_IPC_TIMEOUT_MS });
    return emit(flags, result, () => result.removed ? `已撤销规则 ${ruleId}` : `规则已不存在 ${ruleId}`);
  }

  if (sub === "policy-set") {
    assertKnownFlags(flags, ["data-dir", "workspace-id", "generation", "inherit-global", "legacy-miss"]);
    const workspaceId = requireString(flags, "workspace-id");
    const generation = optionalInt(flags, "generation");
    if (generation === undefined) throw new UsageError("缺少必填参数 --generation");
    const inheritGlobal = requireBooleanFlag(flags, "inherit-global");
    const legacyMiss = requireString(flags, "legacy-miss");
    if (legacyMiss !== "deny" && legacyMiss !== "ask") {
      throw new UsageError("--legacy-miss 只接受 deny|ask");
    }
    const result = await ipcCall(
      operatorSocket,
      "approval.policy.set",
      { workspaceId, generation, inheritGlobal, legacyMiss },
      { timeoutMs: RULE_IPC_TIMEOUT_MS },
    );
    return emit(
      flags,
      result,
      () => `策略已更新：工作区=${workspaceId} generation=${generation} inheritGlobal=${inheritGlobal} legacyMiss=${legacyMiss}`,
    );
  }

  if (sub === "common-rules") {
    assertKnownFlags(flags, ["data-dir"]);
    const result = await ipcCall(operatorSocket, "approval.rules.common", {}, { timeoutMs: RULE_IPC_TIMEOUT_MS });
    return emit(flags, result, () => {
      const count = countRules(result);
      return count === null ? "公共规则已加载" : `公共规则 ${count} 条`;
    });
  }

  if (sub === "review-approvals") {
    assertKnownFlags(flags, ["data-dir", "enabled", "workspace-id", "generation"]);
    const scope = readOptionalScope(flags);
    const enabled = requireBooleanFlag(flags, "enabled");
    const result = await ipcCall(
      operatorSocket,
      "approval.review.set",
      { ...scope, enabled },
      { timeoutMs: RULE_IPC_TIMEOUT_MS },
    );
    return emit(flags, result, () => `review 审批已${enabled ? "启用" : "关闭"}`);
  }

  return null;
}
