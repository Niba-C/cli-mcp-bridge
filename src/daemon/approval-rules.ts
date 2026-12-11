import { codebuddyReviewPath } from "../backend/codebuddy/review-read.ts";
import { prepareNativeDeleteCommand } from "../backend/native-delete.ts";
import { MAX_VISIBLE_NATIVE_ARGUMENTS, nativeFileTarget } from "../backend/native-write.ts";
import type { ApprovalSummary } from "../contracts/approval.ts";
import type { NativeWriteValidation } from "../contracts/native-write.ts";
import { validateNativeWriteApproval } from "../backend/opencode/v2-native-edit.ts";
import { approvalRuleInput, type ApprovalRuleInput, type WorkspaceApprovalPolicy } from "../contracts/approval-rule.ts";
import type { ProductConfig, WorkspaceConfig } from "../contracts/config.ts";
import { ZBridgeError } from "../contracts/errors.ts";
import type { WorkspaceId } from "../contracts/ids.ts";
import type { BackendId } from "../contracts/version.ts";
import type { Workspace, WorkspaceProfile } from "../contracts/workspace.ts";
import type { BridgeStore } from "../storage/store.ts";
import { matchApprovalRule, type ApprovalRuleTarget } from "./approval-rule-match.ts";
import type { ApprovalRulePreview, ToolApprovalPolicy } from "./approvals.ts";
import { decideCodebuddyToolApproval, decideOpencodeToolApproval, parseApprovalObject } from "./automatic-approval.ts";
import { fileReview } from "./file-approval-review.ts";

const COMMON_RULES: readonly ApprovalRuleInput[] = (["read", "glob", "grep"] as const).map((tool) => ({
  backendId: "codebuddy", profile: "review", tool, selector: "glob", path: "**", effect: "allow",
}));

const SDK_EDIT_TOOLS = { Write: "write", Edit: "edit", Bash: "delete" } as const;
const REVIEW_TOOLS = { Read: "read", Glob: "glob", Grep: "grep" } as const;

function lookup<K extends string, V>(values: Record<K, V>, key: string): V | undefined {
  return Object.hasOwn(values, key) ? values[key as K] : undefined;
}

function sameRuleTarget(a: ApprovalRuleInput, b: ApprovalRuleInput): boolean {
  return a.backendId === b.backendId && a.profile === b.profile && a.tool === b.tool && a.selector === b.selector && a.path === b.path;
}

function fileTarget(
  backendId: BackendId, workspace: WorkspaceConfig, root: string, approval: ApprovalSummary, args: Record<string, unknown>,
): ApprovalRuleTarget | null {
  const rawTool = approval.toolName;
  if (backendId === "opencode") return null;
  const tool = lookup(SDK_EDIT_TOOLS, rawTool);
  if (tool === undefined || args["tool"] !== rawTool || approval.targetPaths.length !== 1) return null;
  const writeEnabled = workspace[`${backendId}WritePreview`];
  if ((tool === "delete" ? workspace[`${backendId}NativeDeletePreview`] : writeEnabled) !== true) return null;
  const filePath = args[tool === "delete" ? "filePath" : "file_path"];
  if (typeof filePath !== "string") return null;
  try {
    const { targetPath } = nativeFileTarget(filePath, root);
    if (targetPath !== approval.targetPaths[0]) return null;
    // Bash can only reach this path for the existing single-file deletion preview.
    if (rawTool === "Bash") {
      const { tool: _tool, filePath: _filePath, previousContent: _previousContent, ...input } = args;
      const preview = prepareNativeDeleteCommand(input, root, rawTool);
      if (preview?.argumentsText !== approval.argumentsText) return null;
    }
    return { backendId, profile: "edit", tool, path: targetPath };
  } catch {
    return null;
  }
}

export class ApprovalRules {
  private readonly store: BridgeStore;
  private readonly config: ProductConfig;
  private readonly isolationEnabled: boolean;

  constructor(store: BridgeStore, config: ProductConfig, isolationEnabled: boolean) {
    this.store = store;
    this.config = config;
    this.isolationEnabled = isolationEnabled;
  }

  private configuredWorkspace(workspace: Workspace): WorkspaceConfig | undefined {
    return this.config.workspaces.find((entry) => entry.id === workspace.name);
  }

  private workspace(id: WorkspaceId, generation?: number): Workspace {
    const workspace = this.store.workspaces.require(id);
    if (this.configuredWorkspace(workspace) === undefined || (generation !== undefined && workspace.generation !== generation)) {
      throw new ZBridgeError("POLICY_REVOKED", "工作区登记已变化，请刷新规则列表后重试");
    }
    return workspace;
  }

  private scope(id?: WorkspaceId, generation?: number): readonly [WorkspaceId | null, number | null] {
    if (id === undefined) return [null, null];
    const workspace = this.workspace(id, generation);
    return [workspace.workspaceId, workspace.generation];
  }

  list(id?: WorkspaceId) {
    const scope = this.scope(id);
    const rules = this.store.approvalRules;
    return {
      rules: rules.list(...scope),
      commandRules: scope[0] === null || scope[1] === null ? [] : rules.listCommands(scope[0], scope[1]),
      workspaces: this.store.workspaces.list().filter((row) => this.configuredWorkspace(row) !== undefined).map((workspace) => ({
        workspaceId: workspace.workspaceId, generation: workspace.generation, name: workspace.name, profiles: workspace.profiles,
        ...rules.getPolicy(workspace.workspaceId, workspace.generation),
      })),
      isolationEnabled: this.isolationEnabled,
      reviewApprovalEnabled: rules.reviewEnabled(...scope),
      recent: this.store.approvals.listRuleDecisions(id ?? null).map(({ approvalId, summary, state, decidedAt, ruleMatch }) => ({
        approvalId, runId: summary.runId, workspaceId: summary.workspaceId, state, decidedAt, ruleMatch,
      })),
    };
  }

  put(rule: ApprovalRuleInput, id?: WorkspaceId, generation?: number) {
    if (id !== undefined && !this.workspace(id, generation).profiles.includes(rule.profile)) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "该工作区未登记此执行模式");
    }
    const scope = this.scope(id, generation);
    return this.store.transaction(() => ({ rule: this.putRule(rule, scope) }));
  }

  private putRule(rule: ApprovalRuleInput, scope: readonly [WorkspaceId | null, number | null]) {
    const rules = this.store.approvalRules;
    const saved = rules.put(rule, ...scope, this.store.now());
    if (rule.profile === "review") rules.setReviewEnabled(...scope, true);
    return saved;
  }

  remove(ruleId: string) {
    return { removed: this.store.approvalRules.remove(ruleId) };
  }

  setPolicy(id: WorkspaceId, generation: number, policy: WorkspaceApprovalPolicy) {
    this.workspace(id, generation);
    return { policy: this.store.approvalRules.setPolicy(id, generation, policy) };
  }

  setReview(enabled: boolean, id?: WorkspaceId, generation?: number) {
    this.store.approvalRules.setReviewEnabled(...this.scope(id, generation), enabled);
    return { reviewApprovalEnabled: enabled };
  }

  enableCommonRules() {
    return this.store.transaction(() => {
      const rules = this.store.approvalRules;
      const current = rules.list(null, null);
      for (const rule of COMMON_RULES) {
        if (!current.some((item) => sameRuleTarget(rule, item))) this.putRule(rule, [null, null]);
      }
      rules.setReviewEnabled(null, null, true);
      return { rules: rules.list(null, null) };
    });
  }

  manageReviewReads(workspace: Workspace): boolean {
    if (!this.isolationEnabled) return false;
    const rules = this.store.approvalRules;
    return rules.reviewEnabled(workspace.workspaceId, workspace.generation) || rules.reviewEnabled(null, null);
  }

  hasAllow(backendId: BackendId, workspaces: readonly Pick<Workspace, "workspaceId" | "generation" | "profiles">[]): boolean {
    if (!this.isolationEnabled) return false;
    const rules = this.store.approvalRules;
    const global = rules.list(null, null);
    const globalReview = rules.reviewEnabled(null, null);
    return workspaces.some(({ workspaceId, generation, profiles }) => {
      const allows = (rule: ApprovalRuleInput, review: boolean) => rule.backendId === backendId && rule.effect === "allow" &&
        profiles.includes(rule.profile) && (rule.profile === "edit" || review);
      const localReview = rules.reviewEnabled(workspaceId, generation);
      return rules.list(workspaceId, generation).some((rule) => allows(rule, localReview)) ||
        rules.listCommands(workspaceId, generation).some((rule) => rule.backendId === backendId && profiles.includes(rule.profile)) ||
        (rules.getPolicy(workspaceId, generation).inheritGlobal && global.some((rule) => allows(rule, globalReview)));
    });
  }

  private context(approval: ApprovalSummary) {
    if (!this.isolationEnabled || approval.requestKind !== "tool_permission") return null;
    const workspace = this.store.workspaces.require(approval.workspaceId);
    const config = this.configuredWorkspace(workspace);
    if (config === undefined || workspace.copyRoot === null) return null;
    const session = this.store.sessions.require(approval.sessionId);
    const run = this.store.runs.require(approval.runId);
    const backend = this.config.backends[run.backendId];
    if (session.workspaceGeneration !== workspace.generation || !backend?.enabled ||
        (backend.adapter !== "opencode-http" && backend.approvals.mode !== "operator")) return null;
    return { workspace, config, root: workspace.copyRoot, backendId: run.backendId, profile: run.profile };
  }

  private target(
    approval: ApprovalSummary, { workspace, config, root, backendId, profile }: {
      workspace: Workspace; config: WorkspaceConfig; root: string; backendId: BackendId; profile: WorkspaceProfile;
    }, nativeWrite?: NativeWriteValidation,
  ): ApprovalRuleTarget | null {
    if (backendId === "opencode" && profile === "edit") {
      const validation = config.nativeWritePreview === true ? validateNativeWriteApproval(approval, root, nativeWrite) : null;
      return validation === null ? null : { backendId, profile, tool: validation.tool, path: validation.targetPath };
    }
    if (approval.argumentsText.length > MAX_VISIBLE_NATIVE_ARGUMENTS) return null;
    const args = parseApprovalObject(approval.argumentsText);
    if (args === null) return null;
    if (profile === "edit") return fileTarget(backendId, config, root, approval, args);
    if (backendId !== "codebuddy" || !this.manageReviewReads(workspace)) return null;
    const tool = lookup(REVIEW_TOOLS, approval.toolName);
    const path = tool === undefined ? null : codebuddyReviewPath(approval.toolName, args, root);
    return tool === undefined || path === null || approval.targetPaths.length !== 1 || approval.targetPaths[0] !== path
      ? null : { backendId, profile, tool, path };
  }

  preview(approval: ApprovalSummary, nativeWrite?: NativeWriteValidation): ApprovalRulePreview | null {
    const context = this.context(approval);
    if (context === null) return null;
    const target = this.target(approval, context, nativeWrite);
    if (target === null) return null;
    const parsed = approvalRuleInput.safeParse({ ...target, selector: "exact", effect: "allow" });
    if (!parsed.success) return null;
    return { rule: parsed.data, workspaceName: context.workspace.name };
  }

  decide(approval: ApprovalSummary, nativeWrite?: NativeWriteValidation): ToolApprovalPolicy {
    const context = this.context(approval);
    if (context === null) return null;
    const { workspace, config, backendId, root, profile } = context;
    const rules = this.store.approvalRules;
    const policy = rules.getPolicy(workspace.workspaceId, workspace.generation);
    const target = this.target(approval, context, nativeWrite);
    if (target !== null) {
      let rule = profile === "edit" || rules.reviewEnabled(workspace.workspaceId, workspace.generation)
        ? matchApprovalRule(target, rules.list(workspace.workspaceId, workspace.generation)) : null;
      if (rule === null && policy.inheritGlobal && (profile === "edit" || rules.reviewEnabled(null, null))) {
        rule = matchApprovalRule(target, rules.list(null, null));
      }
      if (rule !== null) {
        if (rule.effect === "ask") return { kind: "ask" };
        return { decision: rule.effect === "allow" ? "allow_once" : "deny", match: { rule, target: target.path } };
      }
    }
    if (backendId !== "qoder" && config[`${backendId}AutoApproval`] !== undefined) {
      const legacy = backendId === "opencode" ? decideOpencodeToolApproval(config, profile, approval, root, nativeWrite)
        : decideCodebuddyToolApproval(config, root, profile, approval);
      return legacy === "deny" && target !== null && policy.legacyMiss === "ask" ? { kind: "ask" } : legacy;
    }
    if (this.config.approvalReviewer?.enabled === false || target === null || !config.modelApprovalBackends?.includes(backendId)) return null;
    return fileReview(approval, target, root, nativeWrite);
  }
}
