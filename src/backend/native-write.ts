import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { assertPatchTargetAllowed, assertRelativeTargetPath, OPERATION_LIMITS } from "../contracts/operation.ts";

/** 原生写入需完整显示在 operator 审批列表，避免批准被截断的参数。 */
export const MAX_VISIBLE_NATIVE_ARGUMENTS = 2_000;

/** Resolve only existing, unaliased parents within the registered work copy. */
export function nativeFileTarget(inputPath: string, workspaceRoot: string): { filePath: string; targetPath: string } {
  if (/[*?[\]{}]/.test(inputPath)) throw new Error("Ambiguous path");
  const absolute = isAbsolute(inputPath);
  assertRelativeTargetPath(absolute ? inputPath.slice(1) : inputPath);
  const root = realpathSync(workspaceRoot);
  const targetPath = absolute
    ? relative(inputPath.startsWith(`${root}/`) ? root : workspaceRoot, inputPath)
    : inputPath;
  // A control file remains protected in a nested project as well.
  const segments = targetPath.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    assertPatchTargetAllowed(segments.slice(index).join("/"));
  }
  const filePath = join(root, targetPath);
  if (realpathSync(dirname(filePath)) !== dirname(filePath)) throw new Error("Indirect parent path");
  return { filePath, targetPath };
}

export function nativeReadAllowed(input: unknown, workspaceRoot: string): boolean {
  if (input === null || typeof input !== "object" || !("file_path" in input) || typeof input.file_path !== "string") return false;
  try {
    const { filePath } = nativeFileTarget(input.file_path, workspaceRoot);
    const stat = lstatSync(filePath);
    return stat.isFile() && stat.nlink === 1 && realpathSync(filePath) === filePath;
  } catch {
    return false;
  }
}

/** Read a bounded UTF-8 baseline. Whole-file writes use the approval preview limit. */
export function nativeWriteBaseline(
  filePath: string,
  maxBytes = MAX_VISIBLE_NATIVE_ARGUMENTS * 3,
): { readonly content: string; readonly identity: string } | null {
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(filePath) !== filePath) throw new Error("Indirect or non-regular file");

  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.size > maxBytes) throw new Error("Unsupported file baseline");
    const buffer = Buffer.alloc(Number(opened.size));
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const current = fstatSync(fd, { bigint: true });
    if (bytes !== buffer.length || opened.mtimeNs !== current.mtimeNs || opened.ctimeNs !== current.ctimeNs) {
      throw new Error("File changed while reading the baseline");
    }
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
    if (content.includes("\0")) throw new Error("File is not text");
    return { content, identity: `${opened.dev}:${opened.ino}:${opened.ctimeNs}` };
  } finally {
    closeSync(fd);
  }
}

export interface SdkNativeWriteRequest {
  readonly argumentsText: string;
  readonly targetPath: string;
  readonly baselineIdentity: string | null;
  readonly input: { readonly file_path: string; readonly content: string };
}

export function prepareSdkNativeWrite(input: unknown, workspaceRoot: string, absoluteOnly = true): SdkNativeWriteRequest | null {
  if (input === null || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 2) return null;
  const { file_path: filePath, content } = input as Record<string, unknown>;
  if (typeof filePath !== "string" || (absoluteOnly && !isAbsolute(filePath)) || typeof content !== "string" ||
    content.length > MAX_VISIBLE_NATIVE_ARGUMENTS || content.includes("\0") || Buffer.from(content, "utf8").toString("utf8") !== content) {
    return null;
  }
  try {
    const target = nativeFileTarget(filePath, workspaceRoot);
    const baseline = nativeWriteBaseline(target.filePath);
    const approvedInput = { file_path: target.filePath, content };
    const argumentsText = JSON.stringify({
      tool: "Write", ...approvedInput,
      ...(baseline === null ? {} : { previousContent: baseline.content }),
    });
    if (argumentsText.length > MAX_VISIBLE_NATIVE_ARGUMENTS) return null;
    return { argumentsText, targetPath: target.targetPath, baselineIdentity: baseline?.identity ?? null, input: approvedInput };
  } catch {
    return null;
  }
}

export function isNativeEditText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_VISIBLE_NATIVE_ARGUMENTS && !/[\r\0]/.test(value) &&
    Buffer.from(value, "utf8").toString("utf8") === value;
}

/** Compute the exact non-overlapping replacements without interpreting replacement syntax. */
export function literalNativeEdit(before: string, oldText: string, newText: string, replaceAll: boolean) {
  if (oldText === "" || oldText === newText) return null;
  const parts = before.split(oldText);
  const matchCount = parts.length - 1;
  if (matchCount === 0 || (matchCount > 1 && !replaceAll)) return null;
  const bytes = Buffer.byteLength(before) + matchCount * (Buffer.byteLength(newText) - Buffer.byteLength(oldText));
  return bytes <= OPERATION_LIMITS.maxContentBytes ? { content: parts.join(newText), matchCount } : null;
}

export interface SdkNativeEditRequest {
  readonly argumentsText: string;
  readonly targetPath: string;
  readonly baselineIdentity: string;
  readonly input: { readonly file_path: string; readonly old_string: string; readonly new_string: string; readonly replace_all: boolean };
  readonly expectedContent: string;
}

const SDK_EDIT_FIELDS = new Set(["file_path", "old_string", "new_string", "replace_all"]);

/** Approve the complete literal replacement for the SDK's Edit input. */
export function prepareSdkNativeEdit(input: unknown, workspaceRoot: string, absoluteOnly = true): SdkNativeEditRequest | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const parameters = input as Record<string, unknown>;
  if (Object.keys(parameters).some((key) => !SDK_EDIT_FIELDS.has(key))) return null;
  const { file_path: filePath, old_string: oldText, new_string: newText, replace_all: replaceAll } = parameters;
  if (typeof filePath !== "string" || (absoluteOnly && !isAbsolute(filePath)) || !isNativeEditText(oldText) ||
      !isNativeEditText(newText) || (replaceAll !== undefined && typeof replaceAll !== "boolean")) return null;

  try {
    const target = nativeFileTarget(filePath, workspaceRoot);
    const baseline = nativeWriteBaseline(target.filePath, OPERATION_LIMITS.maxContentBytes);
    if (baseline === null || baseline.content.startsWith("\uFEFF") || baseline.content.includes("\r")) return null;
    // Some SDK CLIs consume the following newline for empty replacements unless it was selected explicitly.
    if (newText === "" && !oldText.endsWith("\n") && baseline.content.includes(`${oldText}\n`)) return null;
    const change = literalNativeEdit(baseline.content, oldText, newText, replaceAll ?? false);
    if (change === null) return null;
    const approvedInput = { file_path: target.filePath, old_string: oldText, new_string: newText, replace_all: replaceAll ?? false };
    const argumentsText = JSON.stringify({ tool: "Edit", ...approvedInput, matchCount: change.matchCount });
    if (argumentsText.length > MAX_VISIBLE_NATIVE_ARGUMENTS) return null;
    return { argumentsText, targetPath: target.targetPath, baselineIdentity: baseline.identity, input: approvedInput, expectedContent: change.content };
  } catch {
    return null;
  }
}
