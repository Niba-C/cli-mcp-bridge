import { dirname, isAbsolute } from "node:path";
import { payloadHash, sha256Hex } from "../../contracts/json.ts";
import {
  CODEBUDDY_NATIVE_WRITE_MODES, hasValidNativeWriteDigest, nativeWriteDigest, NATIVE_WRITE_VALIDATION_VERSION, type NativeWriteValidation,
} from "../../contracts/native-write.ts";
import { OPERATION_LIMITS } from "../../contracts/operation.ts";
import { checkedDirectoryIdentity } from "../../core/checked-file.ts";
import {
  isNativeEditText, literalNativeEdit, MAX_VISIBLE_NATIVE_ARGUMENTS, nativeChangedBytes, nativeFileTarget,
  nativeWriteBaseline, nativeWritePreview,
} from "../native-write.ts";
import type { CbPolicyWire } from "./protocol.ts";

export { prepareSdkNativeEdit as prepareCodebuddyNativeEdit, prepareSdkNativeWrite as prepareCodebuddyNativeWrite } from "../native-write.ts";

// Static denials cover registered outside capabilities. The allowlist and
// exact hooks also deny the shared edit family by registered name.
const NATIVE_DISALLOWED_TOOLS = [
  "A2ACancelTask", "A2AGetAgentCard", "A2AGetTask", "A2ASendMessage", "Agent", "Artifact",
  "ArtifactControl", "AskUserForStructuredInput", "AskUserQuestion", "AudioTranscribe", "Bash",
  "BashOutput", "ChannelTasks", "Compact", "Component", "ComputerProvider", "ComputerUse",
  "CreateChannel", "CreateColleague", "CreateGoal", "CronCreate", "CronDelete", "CronList",
  "DeferExecuteTool", "DelegateTool", "DeleteColleague", "Edit", "EnterPlanMode", "EnterWorktree",
  "ExitPlanMode", "GetGoal", "Glob", "Grep", "ImageEdit", "ImageGen", "InspectSelf",
  "InterruptAgent", "KillShell", "LS", "LSP", "LeaveWorktree", "LibraryUpload", "ListAgents",
  "ListColleagues", "ListMcpResources", "ManageChannel", "ManageColleague", "MemoryRecall",
  "MemoryUpdate", "MessageColleague", "Mods", "Monitor", "MultiEdit", "NotebookEdit",
  "NotebookRead", "PowerShell", "PushNotification", "REPL", "Read", "ReadMcpResource",
  "RemoteHostAutomation", "RemoteHostContext", "ReportFindings", "SaveMemory", "SendMessage",
  "SendUserMessage", "Skill", "SkillManage", "SlashCommand", "SpeakInChannel", "StructuredOutput",
  "Task", "TaskCreate", "TaskGet", "TaskList", "TaskOutput", "TaskStop", "TaskUpdate", "TeamCreate",
  "TeamDelete", "TodoWrite", "ToolSearch", "UpdateGoal", "VideoGen", "ViewImage",
  "WaitForMcpServers", "WeChatReply", "WeComChannel", "WeComReply", "WebFetch", "WebSearch",
  "Workflow",
] as const;

export function describeCodebuddyNativeWritePolicy(message: Record<string, unknown>): string {
  const mode = message["permissionMode"];
  const version = message["codebuddy_code_version"];
  const tools = message["tools"];
  const mcp = message["mcp_servers"];
  const knownTools = ["Read", "Write", "Bash", "Edit", "MultiEdit", "NotebookEdit", "Agent", "Task", "ToolSearch", "TodoWrite", "AskUserQuestion", "ExitPlanMode"];
  return [
    `mode=${mode === "default" ? "default" : mode === undefined ? "missing" : "other"}`,
    `version=${typeof version === "string" ? "reported" : version === undefined ? "missing" : "invalid"}`,
    `tools=${Array.isArray(tools) ? `${tools.length} (${knownTools.filter((name) => tools.includes(name)).join(",")})` : "missing"}`,
    `mcp=${Array.isArray(mcp) ? mcp.length : mcp === undefined ? "missing" : "invalid"}`,
    `plugins=${Array.isArray(message["plugins"]) ? message["plugins"].length
      : message["plugins"] === undefined ? "unreported" : "invalid"}`,
  ].join(" ");
}

export type CodebuddyNativeWriteMode = (typeof CODEBUDDY_NATIVE_WRITE_MODES)[number];

export function isCodebuddyNativeWriteMode(value: unknown): value is CodebuddyNativeWriteMode {
  return typeof value === "string" && (CODEBUDDY_NATIVE_WRITE_MODES as readonly string[]).includes(value);
}

export function codebuddyNativeWritePolicy(mode: CodebuddyNativeWriteMode) {
  const tools = mode === "write" ? ["Write"] : mode === "edit" ? ["Edit"] : ["Write", "Edit"];
  // Static denials match aliases. The exact registered-name filter and hooks
  // restrict these members of the shared edit family.
  const exactDenials: readonly string[] = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
  const disallowedTools = NATIVE_DISALLOWED_TOOLS.filter((name) => !exactDenials.includes(name));
  return {
    mode: "operator",
    auditHooks: true,
    toolMode: "cli",
    tools,
    disallowedTools,
    exactHookDenials: exactDenials.filter((tool) => !tools.includes(tool)),
    policyVersion: "stage2-native-write:codebuddy:operator:" + mode,
  } as const satisfies CbPolicyWire & {
    tools: readonly string[]; exactHookDenials: readonly string[]; toolMode: string;
  };
}

export function confirmsCodebuddyNativeWritePolicy(
  message: Record<string, unknown>, toolsExpected: readonly string[], cliVersion?: string,
): boolean {
  const { tools, permissionMode, mcp_servers: mcp, plugins, codebuddy_code_version: observed } = message;
  // Init includes registered tools filtered out before the model request.
  return permissionMode === "default" && Array.isArray(tools) && tools.every(tool => typeof tool === "string") &&
    toolsExpected.every(tool => tools.includes(tool)) && Array.isArray(mcp) && mcp.length === 0 &&
    (plugins === undefined || (Array.isArray(plugins) && plugins.length === 0)) &&
    (typeof observed === "string" || observed === undefined) &&
    (cliVersion === undefined || observed === undefined || observed === cliVersion);
}

type CallBinding = Pick<NativeWriteValidation, "attemptId" | "serverEpoch" | "backendSessionId" |
  "messageId" | "toolCallId" | "backendRequestId">;

export type CodebuddyNativeChange = {
  readonly nativeWrite: NativeWriteValidation;
  readonly argumentsText: string;
  readonly input: Readonly<Record<string, unknown>>;
};

function exactChange(
  tool: NativeWriteValidation["tool"], input: Record<string, unknown>, before: string | undefined,
) {
  const max = OPERATION_LIMITS.maxContentBytes;
  if (before?.startsWith("\uFEFF") || before?.includes("\r")) return null;
  if (tool === "write") {
    const { content } = input;
    if (Object.keys(input).length !== 2 || !isNativeEditText(content, max) ||
        content.startsWith("\uFEFF") || content === before) return null;
    return { content, replacements: 1, ...nativeChangedBytes(before ?? "", content) };
  }
  const { old_string: oldText, new_string: newText, replace_all: replaceAll } = input;
  if (before === undefined || Object.keys(input).some((key) => !["file_path", "old_string", "new_string", "replace_all"].includes(key)) ||
      !isNativeEditText(oldText, max) || !isNativeEditText(newText, max) ||
      Buffer.byteLength(oldText) + Buffer.byteLength(newText) > max ||
      (replaceAll !== undefined && typeof replaceAll !== "boolean") ||
      (newText === "" && !oldText.endsWith("\n") && before.includes(oldText + "\n"))) return null;
  const change = literalNativeEdit(before, oldText, newText, replaceAll ?? false);
  if (change === null || change.content.startsWith("\uFEFF") || change.content === before) return null;
  const bytes = nativeChangedBytes(oldText, newText);
  return {
    content: change.content, replacements: change.matchCount,
    addedBytes: bytes.addedBytes * change.matchCount, removedBytes: bytes.removedBytes * change.matchCount,
  };
}

/** Capture the exact, canonical SDK input and its independently computed bytes. */
export function prepareCodebuddyNativeChange(
  tool: "Write" | "Edit", rawInput: unknown, workspaceRoot: string, binding: CallBinding,
): CodebuddyNativeChange | null {
  if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const input = rawInput as Record<string, unknown>;
  if (typeof input.file_path !== "string" || !isAbsolute(input.file_path)) return null;
  try {
    const { filePath, targetPath } = nativeFileTarget(input.file_path, workspaceRoot);
    if (input.file_path !== filePath) return null;
    const parent = dirname(filePath);
    const parentIdentity = checkedDirectoryIdentity(parent);
    const baseline = nativeWriteBaseline(filePath, OPERATION_LIMITS.maxContentBytes);
    if (checkedDirectoryIdentity(parent) !== parentIdentity ||
        (baseline !== null && baseline.parentIdentity !== parentIdentity)) return null;
    const name = tool === "Write" ? "write" : "edit";
    const change = exactChange(name, input, baseline?.content);
    if (change === null) return null;
    const expected = Buffer.from(change.content, "utf8");
    const fields = {
      ...binding, version: NATIVE_WRITE_VALIDATION_VERSION, tool: name, targetPath,
      inputSha256: payloadHash(input), baselineIdentity: baseline?.identity ?? null,
      parentIdentity, beforeSha256: baseline?.sha256 ?? null, afterSha256: "sha256:" + sha256Hex(expected),
      beforeBytes: baseline?.bytes ?? 0, afterBytes: expected.length,
      replacements: change.replacements, addedBytes: change.addedBytes, removedBytes: change.removedBytes,
    } satisfies Omit<NativeWriteValidation, "digest">;
    const nativeWrite = { ...fields, digest: nativeWriteDigest(fields) };
    const argumentsText = nativeWritePreview(nativeWrite);
    return !hasValidNativeWriteDigest(nativeWrite) || argumentsText.length > MAX_VISIBLE_NATIVE_ARGUMENTS ? null :
      { input: { ...input }, nativeWrite, argumentsText };
  } catch {
    return null;
  }
}
