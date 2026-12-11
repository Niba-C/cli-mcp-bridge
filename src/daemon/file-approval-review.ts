import { nativeFileTarget, nativeWriteBaseline, prepareSdkNativeEdit, prepareSdkNativeWrite } from "../backend/native-write.ts";
import { validateNativeWriteApproval } from "../backend/opencode/v2-native-edit.ts";
import type { ApprovalSummary } from "../contracts/approval.ts";
import type { ReviewDescriptor } from "../contracts/model-review.ts";
import type { NativeWriteValidation } from "../contracts/native-write.ts";
import { OPERATION_LIMITS } from "../contracts/operation.ts";
import type { ApprovalRuleTarget } from "./approval-rule-match.ts";
import { parseApprovalObject } from "./automatic-approval.ts";

export interface FileReview {
  readonly kind: "review";
  readonly descriptor: ReviewDescriptor;
  readonly baseline: string | null;
}

export function fileArea(path: string): ReviewDescriptor["area"] {
  if (/(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\./i.test(path)) return "tests";
  if (/(?:^|\/)docs\/|\.(?:md|txt|rst)$/i.test(path)) return "docs";
  if (/\.(?:[cm]?[jt]sx?|py|rs|go|java|[ch](?:pp)?|swift|rb|kt|m)$/i.test(path)) return "source";
  return "other";
}

function changedBytes(before: string, after: string) {
  let start = 0;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (start < beforeEnd && start < afterEnd && before[start] === after[start]) start++;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  return { addedBytes: Buffer.byteLength(after.slice(start, afterEnd)), removedBytes: Buffer.byteLength(before.slice(start, beforeEnd)) };
}

function verifiedFileArguments(
  tool: "write" | "edit", args: Record<string, unknown>, root: string, baseline: ReturnType<typeof nativeWriteBaseline>,
): string | null {
  const prepared = tool === "write" ? prepareSdkNativeWrite({ file_path: args["file_path"], content: args["content"] }, root)
    : prepareSdkNativeEdit({ file_path: args["file_path"], old_string: args["old_string"],
        new_string: args["new_string"], replace_all: args["replace_all"] }, root);
  return prepared !== null && prepared.baselineIdentity === (baseline?.identity ?? null) ? prepared.argumentsText : null;
}

/** Recompute the trusted native request before disclosing only its numerical footprint. */
export function fileReview(
  approval: ApprovalSummary, target: ApprovalRuleTarget, root: string, nativeWrite?: NativeWriteValidation,
): FileReview | null {
  const { tool, backendId } = target;
  const area = fileArea(target.path);
  if (backendId === "opencode") {
    const validation = validateNativeWriteApproval(approval, root, nativeWrite);
    if (validation === null || validation.tool !== tool || validation.targetPath !== target.path) return null;
    const { baselineIdentity, beforeBytes, addedBytes, removedBytes, replacements } = validation;
    return { kind: "review", baseline: validation.digest, descriptor: {
      operation: tool === "edit" ? "edit" : baselineIdentity === null ? "create" : "replace",
      area, beforeBytes, addedBytes, removedBytes, replacements,
    } };
  }
  const args = parseApprovalObject(approval.argumentsText);
  if (args === null || (tool !== "read" && tool !== "write" && tool !== "edit")) return null;
  try {
    const path = nativeFileTarget(target.path, root);
    const baseline = nativeWriteBaseline(path.filePath, OPERATION_LIMITS.maxContentBytes);
    const beforeBytes = baseline?.bytes ?? 0;
    if (tool === "read") {
      return baseline === null ? null : { kind: "review", baseline: baseline.identity,
        descriptor: { operation: "read", area, beforeBytes, addedBytes: 0, removedBytes: 0, replacements: 0 } };
    }
    if (verifiedFileArguments(tool, args, root, baseline) !== approval.argumentsText) return null;
    if (tool === "write" && typeof args["content"] === "string") {
      return { kind: "review", baseline: baseline?.identity ?? null, descriptor: {
        operation: baseline === null ? "create" : "replace", area, beforeBytes, replacements: 1,
        ...changedBytes(baseline?.content ?? "", args["content"]),
      } };
    }
    const oldText = args["old_string"];
    const newText = args["new_string"];
    const replacements = args["matchCount"];
    if (baseline === null || typeof oldText !== "string" || typeof newText !== "string" || typeof replacements !== "number") return null;
    const change = changedBytes(oldText, newText);
    return { kind: "review", baseline: baseline.identity, descriptor: {
      operation: "edit", area, beforeBytes, replacements,
      addedBytes: change.addedBytes * replacements, removedBytes: change.removedBytes * replacements,
    } };
  } catch {
    return null;
  }
}
