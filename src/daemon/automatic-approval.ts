import { realpathSync } from "node:fs";
import { posix, relative, resolve } from "node:path";
import { prepareCodebuddyNativeEdit } from "../backend/codebuddy/native-write.ts";
import { prepareNativeDeleteCommand } from "../backend/native-delete.ts";
import { nativeReadAllowed, prepareSdkNativeWrite } from "../backend/native-write.ts";
import { validateNativeWriteApproval } from "../backend/opencode/v2-native-edit.ts";
import type { ApprovalDecision, ApprovalSummary } from "../contracts/approval.ts";
import type { WorkspaceConfig } from "../contracts/config.ts";
import { TEMPORARY_COMMAND_POLICY_VERSION, temporaryCommandSchema } from "../contracts/controlled-command.ts";
import { canonicalJson } from "../contracts/json.ts";
import type { NativeWriteValidation } from "../contracts/native-write.ts";
import { assertRelativeTargetPath, isProtectedPatchPath, type OperationRecord } from "../contracts/operation.ts";
import type { AutomaticOperations } from "../contracts/tools.ts";
import type { WorkspaceProfile } from "../contracts/workspace.ts";

type AutoApproval = NonNullable<WorkspaceConfig["codebuddyAutoApproval"]>;
type OperationApprovalPolicy = Pick<AutoApproval, "commandIds"> & Partial<Pick<AutoApproval, "paths">>;

export function parseApprovalObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // A complete object is required for a decision.
  }
  return null;
}

function allowsPath(patterns: AutoApproval["paths"], path: string): boolean {
  const segments = path.split("/");
  return segments.every((_segment, index) => !isProtectedPatchPath(segments.slice(index).join("/"))) &&
    patterns.some((pattern) => posix.matchesGlob(path, pattern));
}

function allowsSearch(tool: string, input: Record<string, unknown>, workspaceRoot: string): boolean {
  const searchPath = input["path"] ?? ".";
  const glob = tool === "Glob" ? input["pattern"] : input["glob"];
  if (typeof input["pattern"] !== "string" || typeof searchPath !== "string" ||
    searchPath.split("/").includes("..")) return false;
  try {
    if (glob !== undefined) assertRelativeTargetPath(glob);
    const target = resolve(workspaceRoot, searchPath);
    const scoped = relative(workspaceRoot, target);
    if (scoped !== "") assertRelativeTargetPath(scoped);
    return realpathSync(target) === target;
  } catch {
    return false;
  }
}

/** Decide only against the complete request that was recorded by the approval queue. */
export function decideCodebuddyToolApproval(
  workspace: WorkspaceConfig,
  workspaceRoot: string,
  profile: WorkspaceProfile,
  request: Pick<ApprovalSummary, "requestKind" | "toolName" | "argumentsText" | "targetPaths">,
): ApprovalDecision {
  const policy = workspace.codebuddyAutoApproval;
  const args = parseApprovalObject(request.argumentsText);
  if (policy === undefined || args === null || request.requestKind !== "tool_permission") return "deny";
  const name = request.toolName;
  if (name === "Read") return nativeReadAllowed(args, workspaceRoot) ? "allow_once" : "deny";
  if (profile === "review" && (name === "Glob" || name === "Grep")) {
    return allowsSearch(name, args, workspaceRoot) ? "allow_once" : "deny";
  }
  if (profile !== "edit" || args["tool"] !== name || request.targetPaths.length !== 1) return "deny";

  const input = { ...args };
  delete input["tool"];
  delete input["previousContent"];
  delete input["filePath"];
  if (name === "Edit") delete input["matchCount"];
  const prepared = name === "Write" && workspace.codebuddyWritePreview === true ? prepareSdkNativeWrite(input, workspaceRoot)
    : name === "Edit" && workspace.codebuddyWritePreview === true ? prepareCodebuddyNativeEdit(input, workspaceRoot)
    : name === "Bash" && workspace.codebuddyNativeDeletePreview === true ? prepareNativeDeleteCommand(input, workspaceRoot) : null;
  return prepared !== null && prepared.argumentsText === request.argumentsText &&
    prepared.targetPath === request.targetPaths[0] && allowsPath(policy.paths, prepared.targetPath) ? "allow_once" : "deny";
}

/** Only an attributed and current structured native request can use legacy path rules. */
export function decideOpencodeToolApproval(
  workspace: WorkspaceConfig, profile: WorkspaceProfile, request: ApprovalSummary,
  workspaceRoot: string, nativeWrite?: NativeWriteValidation,
): ApprovalDecision {
  const policy = workspace.opencodeAutoApproval;
  if (policy === undefined || profile !== "edit" || workspace.nativeWritePreview !== true) return "deny";
  const verified = validateNativeWriteApproval(request, workspaceRoot, nativeWrite);
  return verified !== null && allowsPath(policy.paths, verified.targetPath) ? "allow_once" : "deny";
}

export function decideOperationApproval(
  policy: OperationApprovalPolicy | undefined, operation: OperationRecord, requested: AutomaticOperations,
): ApprovalDecision | null {
  if (operation.kind === "patch_apply") {
    if (requested.patch !== true) return null;
    const paths = policy?.paths;
    return paths !== undefined && operation.targets.length > 0 && operation.targets.every(({ path }) => allowsPath(paths, path)) ? "allow_once" : "deny";
  }
  if (operation.kind === "shell_exec") {
    if (operation.policyVersion === TEMPORARY_COMMAND_POLICY_VERSION) {
      if (requested.temporaryCommand === undefined) return null;
      const actual = temporaryCommandSchema.safeParse(parseApprovalObject(operation.contentText)?.["temporaryCommand"]);
      return actual.success && canonicalJson(actual.data) === canonicalJson(requested.temporaryCommand) ? "allow_once" : "deny";
    }
    if (requested.commandId === undefined) return null;
    const id = parseApprovalObject(operation.contentText)?.["id"];
    return id === requested.commandId && policy?.commandIds.includes(requested.commandId) ? "allow_once" : "deny";
  }
  return null;
}
