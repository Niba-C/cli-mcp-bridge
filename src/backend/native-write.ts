import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { ApprovalSummary } from "../contracts/approval.ts";
import { hasValidNativeWriteDigest, nativeAwareApprovalPayloadHash, type NativeWriteValidation } from "../contracts/native-write.ts";
import { sha256Hex } from "../contracts/json.ts";
import { assertPatchTargetAllowed, assertRelativeTargetPath, OPERATION_LIMITS } from "../contracts/operation.ts";
import { checkedDirectoryIdentity, readCheckedFile } from "../core/checked-file.ts";

/** operator 预览使用独立上限。SDK 旧审批格式仍受该上限约束。 */
export const MAX_VISIBLE_NATIVE_ARGUMENTS = 2_000;

/** Resolve only existing, unaliased parents within the registered work copy. */
export function nativeFileTarget(inputPath: string, workspaceRoot: string): { filePath: string; targetPath: string } {
  if (/[*?[\]{}]/.test(inputPath) || Buffer.from(inputPath, "utf8").toString("utf8") !== inputPath) {
    throw new Error("Ambiguous path");
  }
  const absolute = isAbsolute(inputPath);
  assertRelativeTargetPath(absolute ? inputPath.slice(1) : inputPath);
  const root = realpathSync.native(workspaceRoot);
  const targetPath = absolute
    ? relative(inputPath.startsWith(`${root}/`) ? root : workspaceRoot, inputPath)
    : inputPath;
  // A control file remains protected in a nested project as well.
  const segments = targetPath.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    assertPatchTargetAllowed(segments.slice(index).join("/"));
  }
  const filePath = join(root, targetPath);
  if (realpathSync.native(dirname(filePath)) !== dirname(filePath)) throw new Error("Indirect parent path");
  return { filePath, targetPath };
}

export function nativeReadAllowed(input: unknown, workspaceRoot: string): boolean {
  if (input === null || typeof input !== "object" || !("file_path" in input) || typeof input.file_path !== "string") return false;
  try {
    const { filePath } = nativeFileTarget(input.file_path, workspaceRoot);
    const stat = lstatSync(filePath);
    return stat.isFile() && stat.nlink === 1 && realpathSync.native(filePath) === filePath;
  } catch {
    return false;
  }
}

/** Read the exact bytes from an identity-checked file before decoding. */
export function nativeWriteBaseline(
  filePath: string,
  maxBytes = MAX_VISIBLE_NATIVE_ARGUMENTS * 3,
): { readonly content: string; readonly identity: string; readonly parentIdentity: string; readonly sha256: string; readonly bytes: number } | null {
  const file = readCheckedFile(filePath, maxBytes);
  if (file === null) return null;
  const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes);
  if (content.includes("\0")) throw new Error("File is not text");
  return {
    content,
    identity: `${file.stat.dev}:${file.stat.ino}:${file.stat.ctimeNs}`,
    parentIdentity: file.parentIdentity,
    sha256: `sha256:${sha256Hex(file.bytes)}`,
    bytes: file.bytes.length,
  };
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

export function isNativeEditText(value: unknown, maxBytes?: number): value is string {
  return typeof value === "string" &&
    (maxBytes === undefined ? value.length <= MAX_VISIBLE_NATIVE_ARGUMENTS : Buffer.byteLength(value, "utf8") <= maxBytes) && !/[\r\0]/.test(value) &&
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

export function nativeChangedBytes(before: string, after: string) {
  const beforeText = Array.from(before);
  const afterText = Array.from(after);
  let start = 0;
  let beforeEnd = beforeText.length;
  let afterEnd = afterText.length;
  while (start < beforeEnd && start < afterEnd && beforeText[start] === afterText[start]) start++;
  while (beforeEnd > start && afterEnd > start && beforeText[beforeEnd - 1] === afterText[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  return {
    addedBytes: Buffer.byteLength(afterText.slice(start, afterEnd).join("")),
    removedBytes: Buffer.byteLength(beforeText.slice(start, beforeEnd).join("")),
  };
}

export function nativeWritePreview(validation: NativeWriteValidation): string {
  const { tool, targetPath, beforeBytes, afterBytes, addedBytes, removedBytes, replacements, digest } = validation;
  return JSON.stringify({ tool, targetPath, beforeBytes, afterBytes, addedBytes, removedBytes, replacements, digest, truncated: true });
}

/** Check the same bounded descriptor that the recorded approval commits to. */
export function validateNativeWriteApproval(
  approval: ApprovalSummary, workspaceRoot: string, validation?: NativeWriteValidation,
  expectedKind: "tool_permission" | "sandbox_write" = "tool_permission",
): NativeWriteValidation | null {
  if (validation === undefined || !hasValidNativeWriteDigest(validation) || approval.requestKind !== expectedKind ||
      approval.toolName !== validation.tool || approval.toolCallId !== validation.toolCallId ||
      approval.attemptId !== validation.attemptId || approval.serverEpoch !== validation.serverEpoch ||
      approval.targetPaths.length !== 1 || approval.targetPaths[0] !== validation.targetPath ||
      approval.argumentsText !== nativeWritePreview(validation) ||
      approval.payloadHash !== nativeAwareApprovalPayloadHash({ ...approval, nativeWrite: validation }, approval.attemptId, approval.serverEpoch)) return null;
  return nativeWriteBaselineMatches(workspaceRoot, validation) ? validation : null;
}

export function nativeWriteBaselineMatches(workspaceRoot: string, validation: NativeWriteValidation): boolean {
  try {
    const { filePath } = nativeFileTarget(validation.targetPath, workspaceRoot);
    const baseline = nativeWriteBaseline(filePath, OPERATION_LIMITS.maxContentBytes);
    return (baseline?.identity ?? null) === validation.baselineIdentity &&
      (baseline?.sha256 ?? null) === validation.beforeSha256 && (baseline?.bytes ?? 0) === validation.beforeBytes &&
      checkedDirectoryIdentity(dirname(filePath)) === validation.parentIdentity;
  } catch {
    return false;
  }
}

/** Confirm bytes independently of the tool's model-facing output. */
export function nativeWriteResultMatches(workspaceRoot: string, validation: NativeWriteValidation): boolean {
  try {
    const { filePath } = nativeFileTarget(validation.targetPath, workspaceRoot);
    const result = nativeWriteBaseline(filePath, OPERATION_LIMITS.maxContentBytes);
    return result !== null && result.sha256 === validation.afterSha256 && result.bytes === validation.afterBytes &&
      result.parentIdentity === validation.parentIdentity;
  } catch {
    return false;
  }
}
