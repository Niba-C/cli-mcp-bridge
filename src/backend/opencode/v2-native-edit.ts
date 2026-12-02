import { OPERATION_LIMITS } from "../../contracts/operation.ts";
import { matchesFileDiffPreview } from "../../core/workspace-patch.ts";
import { isNativeEditText, literalNativeEdit, MAX_VISIBLE_NATIVE_ARGUMENTS, nativeFileTarget, nativeWriteBaseline } from "../native-write.ts";
import type { RawPermissionRequest } from "./protocol.ts";

export interface OpenCodeV2FileChange {
  readonly toolName: "write" | "edit";
  readonly targetPath: string;
  readonly argumentsText: string;
  readonly baselineIdentity: string | null;
}

const editFields = new Set(["path", "oldString", "newString", "replaceAll"]);

function proposedChange(tool: "write" | "edit", input: Record<string, unknown>, before: string | undefined) {
  if (tool === "write") {
    const content = input["content"];
    if (Object.keys(input).length !== 2 || !isNativeEditText(content) || content.startsWith("\uFEFF")) return null;
    return { content, preview: { content, ...(before === undefined ? {} : { previousContent: before }) } };
  }

  const { oldString, newString, replaceAll } = input;
  if (before === undefined || Object.keys(input).some((key) => !editFields.has(key)) ||
      !isNativeEditText(oldString) || !isNativeEditText(newString) ||
      (replaceAll !== undefined && typeof replaceAll !== "boolean")) return null;
  const change = literalNativeEdit(before, oldString, newString, replaceAll ?? false);
  if (change === null || change.content.startsWith("\uFEFF")) return null;
  return { content: change.content, preview: { oldString, newString, replaceAll: replaceAll ?? false, matchCount: change.matchCount } };
}

export function openCodeV2FileChangePreview(
  tool: "write" | "edit", filePath: string, input: Record<string, unknown>, previous: string | undefined,
) {
  // The backend preserves a file's BOM and line endings and can fall back to approximate matches.
  if (previous?.startsWith("\uFEFF") || previous?.includes("\r")) return null;
  const change = proposedChange(tool, input, previous);
  if (change === null || change.content === previous) return null;
  const argumentsText = JSON.stringify({ tool, filePath, ...change.preview });
  return argumentsText.length > MAX_VISIBLE_NATIVE_ARGUMENTS ? null : { argumentsText, content: change.content };
}

/** The runner supplies both tool inputs and its pre-write diff. Both must describe the same exact change. */
export function prepareOpenCodeV2FileChange(
  tool: "write" | "edit", input: Record<string, unknown>, request: RawPermissionRequest, workspaceRoot: string,
): OpenCodeV2FileChange | null {
  const inputPath = input["path"];
  const preview = request.filePreview;
  if (typeof inputPath !== "string" || !request.patternsWellFormed || request.patterns.length !== 1 ||
      preview === undefined || preview.file !== request.patterns[0] ||
      preview.patch.length > 2 * OPERATION_LIMITS.maxContentBytes) return null;
  try {
    const { filePath, targetPath } = nativeFileTarget(inputPath, workspaceRoot);
    if (preview.file !== targetPath && preview.file !== filePath) return null;
    const baseline = nativeWriteBaseline(filePath, tool === "edit" ? OPERATION_LIMITS.maxContentBytes : undefined);
    if (preview.status !== (baseline === null ? "added" : "modified")) return null;
    const change = openCodeV2FileChangePreview(tool, filePath, input, baseline?.content);
    if (change === null || !matchesFileDiffPreview(preview.patch, preview.file, baseline?.content ?? "", change.content)) return null;
    return { toolName: tool, argumentsText: change.argumentsText, targetPath, baselineIdentity: baseline?.identity ?? null };
  } catch {
    return null;
  }
}
