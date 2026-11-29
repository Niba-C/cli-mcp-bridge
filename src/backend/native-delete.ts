import { isAbsolute } from "node:path";
import { MAX_VISIBLE_NATIVE_ARGUMENTS, nativeFileTarget, nativeWriteBaseline } from "./native-write.ts";

const DELETE_PREFIX = "/bin/rm -- ";
const MAX_DELETE_TIMEOUT_MS = 10_000;
const SDK_FIELDS = new Set(["command", "description", "timeout", "run_in_background", "dangerouslyDisableSandbox"]);
const OPENCODE_FIELDS = new Set(["command", "description", "timeout", "workdir"]);

export interface NativeDeleteRequest {
  readonly argumentsText: string;
  readonly targetPath: string;
  readonly filePath: string;
  readonly baselineIdentity: string;
  readonly input: Record<string, unknown>;
}

/** Accept a single absolute shell word, optionally quoted as a POSIX string literal. */
function deletePath(command: string): string | null {
  if (!command.startsWith(DELETE_PREFIX) || command.length > MAX_VISIBLE_NATIVE_ARGUMENTS) return null;
  const word = command.slice(DELETE_PREFIX.length);
  if (/[\r\n\0]/.test(word)) return null;
  const path = /^[\w./-]+$/.test(word) ? word : /^'((?:[^'\r\n]|'\\'')+)'$/.exec(word)?.[1]?.replaceAll("'\\''", "'");
  return path !== undefined && isAbsolute(path) ? path : null;
}

/** Verify the vendor's full Bash input and the previous bytes before asking for one-time approval. */
export function prepareNativeDeleteCommand(input: unknown, workspaceRoot: string, tool: "Bash" | "bash" = "Bash"): NativeDeleteRequest | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const parameters = input as Record<string, unknown>;
  const fields = tool === "bash" ? OPENCODE_FIELDS : SDK_FIELDS;
  if (Object.keys(parameters).some((field) => !fields.has(field))) return null;
  const { command, timeout, description, workdir, run_in_background: background, dangerouslyDisableSandbox } = parameters;
  if (typeof command !== "string" || (background !== undefined && background !== false) ||
    (dangerouslyDisableSandbox !== undefined && dangerouslyDisableSandbox !== false) ||
    (workdir !== undefined && workdir !== workspaceRoot) ||
    (description !== undefined && typeof description !== "string") ||
    (timeout !== undefined && (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_DELETE_TIMEOUT_MS))) {
    return null;
  }
  const filePath = deletePath(command);
  if (filePath === null) return null;
  try {
    const target = nativeFileTarget(filePath, workspaceRoot);
    if (filePath !== target.filePath) return null;
    const baseline = nativeWriteBaseline(target.filePath);
    if (baseline === null) return null;
    const approvedInput = {
      command,
      ...(description === undefined ? {} : { description }),
      ...(timeout === undefined ? {} : { timeout }),
      ...(workdir === undefined ? {} : { workdir }),
      ...(background === undefined ? {} : { run_in_background: background }),
      ...(dangerouslyDisableSandbox === undefined ? {} : { dangerouslyDisableSandbox }),
    };
    const argumentsText = JSON.stringify({ tool, ...approvedInput, filePath, previousContent: baseline.content });
    if (argumentsText.length > MAX_VISIBLE_NATIVE_ARGUMENTS) return null;
    return { argumentsText, filePath, targetPath: target.targetPath, baselineIdentity: baseline.identity, input: approvedInput };
  } catch {
    return null;
  }
}
