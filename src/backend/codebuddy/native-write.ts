import { CODEBUDDY_PINNED_CLI_VERSION } from "../../contracts/version.ts";
import type { CbPolicyWire } from "./protocol.ts";

export { prepareSdkNativeEdit as prepareCodebuddyNativeEdit, prepareSdkNativeWrite as prepareCodebuddyNativeWrite } from "../native-write.ts";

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

export function confirmsCodebuddyNativeWritePolicy(message: Record<string, unknown>, expectedTools: readonly string[] = NATIVE_TOOLS): boolean {
  const tools = message["tools"];
  const mcp = message["mcp_servers"];
  const version = message["codebuddy_code_version"];
  // The CLI reports a catalog even when tools are disabled. The worker checks
  // the bound executable first, then enforces the allowlist at execution time.
  return message["permissionMode"] === "default" && (version === undefined || version === CODEBUDDY_PINNED_CLI_VERSION) &&
    Array.isArray(tools) && expectedTools.every((name) => tools.includes(name)) && Array.isArray(mcp) && mcp.length === 0;
}

export function describeCodebuddyNativeWritePolicy(message: Record<string, unknown>): string {
  const mode = message["permissionMode"];
  const version = message["codebuddy_code_version"];
  const tools = message["tools"];
  const mcp = message["mcp_servers"];
  const knownTools = ["Read", "Write", "Bash", "Edit", "MultiEdit", "NotebookEdit", "Agent", "Task", "ToolSearch", "TodoWrite", "AskUserQuestion", "ExitPlanMode"];
  return [
    `mode=${mode === "default" ? "default" : mode === undefined ? "missing" : "other"}`,
    `version=${version === CODEBUDDY_PINNED_CLI_VERSION ? "pinned" : version === undefined ? "missing" : "other"}`,
    `tools=${Array.isArray(tools) ? `${tools.length} (${knownTools.filter((name) => tools.includes(name)).join(",")})` : "missing"}`,
    `mcp=${Array.isArray(mcp) ? mcp.length : mcp === undefined ? "missing" : "invalid"}`,
  ].join(" ");
}
