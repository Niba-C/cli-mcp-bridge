import { dirname } from "node:path";
import { payloadHash, sha256Hex } from "../../contracts/json.ts";
import {
  hasValidNativeWriteDigest, nativeWriteDigest,
  NATIVE_WRITE_VALIDATION_VERSION, type NativeWriteValidation,
} from "../../contracts/native-write.ts";
import { OPERATION_LIMITS } from "../../contracts/operation.ts";
import { checkedDirectoryIdentity } from "../../core/checked-file.ts";
import { matchesFileDiffPreview } from "../../core/workspace-patch.ts";
import {
  isNativeEditText, literalNativeEdit, MAX_VISIBLE_NATIVE_ARGUMENTS, nativeChangedBytes, nativeFileTarget,
  nativeWriteBaseline, nativeWritePreview,
} from "../native-write.ts";
import type { RawPermissionRequest } from "./protocol.ts";

export { nativeWriteBaselineMatches, nativeWriteResultMatches, validateNativeWriteApproval } from "../native-write.ts";

type NativeTool = NativeWriteValidation["tool"];
type CallBinding = Pick<NativeWriteValidation, "attemptId" | "serverEpoch">;
type FileEvidence = Pick<NativeWriteValidation, "tool" | "targetPath" | "inputSha256" |
  "baselineIdentity" | "parentIdentity" | "beforeSha256" | "afterSha256" | "beforeBytes" | "afterBytes" |
  "addedBytes" | "removedBytes" | "replacements">;

export interface OpenCodeV2FileChange {
  readonly toolName: NativeTool;
  readonly targetPath: string;
  readonly argumentsText: string;
  readonly baselineIdentity: string | null;
  readonly nativeWrite: NativeWriteValidation;
}

const editFields = new Set(["path", "oldString", "newString", "replaceAll"]);
const maxContentBytes = OPERATION_LIMITS.maxContentBytes;
const maxDiffBytes = 2 * maxContentBytes;

function proposedChange(tool: NativeTool, input: Record<string, unknown>, before: string | undefined) {
  if (before?.startsWith("\uFEFF") || before?.includes("\r")) return null;
  if (tool === "write") {
    const content = input["content"];
    if (Object.keys(input).length !== 2 || !isNativeEditText(content, maxContentBytes) ||
        content.startsWith("\uFEFF") || content === before) return null;
    return { content, replacements: 1, ...nativeChangedBytes(before ?? "", content) };
  }

  const { oldString, newString, replaceAll } = input;
  if (before === undefined || Object.keys(input).some((key) => !editFields.has(key)) ||
      !isNativeEditText(oldString, maxContentBytes) || !isNativeEditText(newString, maxContentBytes) ||
      Buffer.byteLength(oldString) + Buffer.byteLength(newString) > maxContentBytes ||
      (replaceAll !== undefined && typeof replaceAll !== "boolean")) return null;

  const change = literalNativeEdit(before, oldString, newString, replaceAll ?? false);
  if (change === null || change.content.startsWith("\uFEFF") || change.content === before) return null;
  const { addedBytes, removedBytes } = nativeChangedBytes(oldString, newString);
  return {
    content: change.content, replacements: change.matchCount,
    addedBytes: addedBytes * change.matchCount, removedBytes: removedBytes * change.matchCount,
  };
}

/** Both the tool input and its pre-write diff must describe the same exact change. */
export function prepareOpenCodeV2FileChange(
  tool: NativeTool, input: Record<string, unknown>, request: RawPermissionRequest, workspaceRoot: string,
  binding: CallBinding,
): OpenCodeV2FileChange | null {
  const inputPath = input["path"];
  const preview = request.filePreview;
  if (typeof inputPath !== "string" || !request.patternsWellFormed || request.patterns.length !== 1 ||
      request.toolMessageId === null || request.toolCallId === null || preview === undefined ||
      preview.file !== request.patterns[0] || !isNativeEditText(preview.patch, maxDiffBytes)) return null;
  try {
    const { filePath, targetPath } = nativeFileTarget(inputPath, workspaceRoot);
    if (preview.file !== targetPath && preview.file !== filePath) return null;
    const parentIdentity = checkedDirectoryIdentity(dirname(filePath));
    const baseline = nativeWriteBaseline(filePath, maxContentBytes);
    if (parentIdentity !== checkedDirectoryIdentity(dirname(filePath)) ||
        (baseline !== null && baseline.parentIdentity !== parentIdentity) ||
        preview.status !== (baseline === null ? "added" : "modified")) return null;
    const change = proposedChange(tool, input, baseline?.content);
    if (change === null ||
        !matchesFileDiffPreview(preview.patch, preview.file, baseline?.content ?? "", change.content)) return null;

    const file: FileEvidence = {
      tool, targetPath, inputSha256: payloadHash(input), baselineIdentity: baseline?.identity ?? null,
      parentIdentity, beforeSha256: baseline?.sha256 ?? null, afterSha256: "sha256:" + sha256Hex(Buffer.from(change.content, "utf8")),
      beforeBytes: baseline?.bytes ?? 0, afterBytes: Buffer.byteLength(change.content),
      addedBytes: change.addedBytes, removedBytes: change.removedBytes, replacements: change.replacements,
    };
    const fields: Omit<NativeWriteValidation, "digest"> = {
      ...binding, ...file, version: NATIVE_WRITE_VALIDATION_VERSION,
      backendSessionId: request.sessionId, messageId: request.toolMessageId,
      toolCallId: request.toolCallId, backendRequestId: request.id,
    };
    const nativeWrite: NativeWriteValidation = { ...fields, digest: nativeWriteDigest(fields) };
    const argumentsText = nativeWritePreview(nativeWrite);
    return !hasValidNativeWriteDigest(nativeWrite) || argumentsText.length > MAX_VISIBLE_NATIVE_ARGUMENTS ? null : {
      toolName: tool, targetPath, argumentsText, baselineIdentity: file.baselineIdentity, nativeWrite,
    };
  } catch {
    return null;
  }
}
