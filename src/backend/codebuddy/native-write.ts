import type { CbPolicyWire } from "./protocol.ts";

export { prepareSdkNativeEdit as prepareCodebuddyNativeEdit, prepareSdkNativeWrite as prepareCodebuddyNativeWrite } from "../native-write.ts";

// Adapter-only qualification for this official pair. Daemon keeps its existing native gate.
export const CODEBUDDY_NATIVE_CANDIDATE_TOOL = "Write";

// The 2.190 CLI reports its catalog in system/init. The model request and the
// two permission callbacks independently enforce the effective tool set.
export const CODEBUDDY_CANDIDATE_DISALLOWED_TOOLS = [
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

// CodeBuddy compares --tools against the registered name but compares
// --disallowedTools against aliases too. Write has the shared alias "edit".
// Deny the registered Edit via --tools Write, its own PreToolUse matcher,
// and the default-deny callbacks. Every other registered denial goes on the CLI.
export const CODEBUDDY_CANDIDATE_CLI_DENIALS = CODEBUDDY_CANDIDATE_DISALLOWED_TOOLS.filter(
  (name) => name !== "Edit",
);

export function confirmsCodebuddyNativeCandidatePolicy(message: Record<string, unknown>): boolean {
  const tools = message["tools"];
  const mcp = message["mcp_servers"];
  const plugins = message["plugins"];
  return message["permissionMode"] === "default" && Array.isArray(tools) &&
    tools.every((tool) => typeof tool === "string") && tools.includes(CODEBUDDY_NATIVE_CANDIDATE_TOOL) &&
    Array.isArray(mcp) && mcp.length === 0 &&
    (plugins === undefined || (Array.isArray(plugins) && plugins.length === 0));
}

const NATIVE_TOOLS = ["Read", "Write", "Edit"] as const;

export const CODEBUDDY_NATIVE_WRITE_POLICY = {
  mode: "operator",
  // The CLI treats static file-edit denial as a shared permission family.
  // The PreToolUse gate permits only the file mutations validated below.
  disallowedTools: ["Bash", "Agent", "Task"],
  auditHooks: true,
  policyVersion: "oc10-native-write-v3:codebuddy:operator",
} as const satisfies CbPolicyWire;

const CODEBUDDY_NATIVE_DELETE_POLICY = {
  ...CODEBUDDY_NATIVE_WRITE_POLICY,
  disallowedTools: ["Agent", "Task"],
  policyVersion: "oc10-native-delete-v2:codebuddy:operator",
} as const satisfies CbPolicyWire;

export function codebuddyNativeFilePolicy(deleteEnabled: boolean): CbPolicyWire {
  return deleteEnabled ? CODEBUDDY_NATIVE_DELETE_POLICY : CODEBUDDY_NATIVE_WRITE_POLICY;
}

export function nativeWriteQueryOptions(writeEnabled = true, deleteEnabled = false): {
  tools: string[];
  strictMcpConfig: true;
} {
  return { tools: [...(writeEnabled ? NATIVE_TOOLS : ["Read"]), ...(deleteEnabled ? ["Bash"] : [])], strictMcpConfig: true };
}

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
