import { z } from "zod";
import { ZBridgeError } from "../contracts/errors.ts";
import { assertPatchTargetAllowed, isProtectedPatchPath, OPERATION_LIMITS } from "../contracts/operation.ts";
import type { PatchFileKind } from "../contracts/patch.ts";
import { planPatch, renderPatchDiff, sha256OfText, type PatchPlan } from "./patch-apply.ts";

export const WORKSPACE_PATCH_LABEL = "workspace-patch";
const HEADER = "# workspace-patch v1";
const TARGETS = "# targets ";
const NO_NEWLINE = "\\ No newline at end of file";
const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/).nullable();
const targetsSchema = z.array(z.strictObject({
  path: z.string(),
  before: hash,
  after: hash,
})).min(1).max(OPERATION_LIMITS.maxTargets);

export type WorkspacePatchTarget = Readonly<z.infer<typeof targetsSchema>[number]>;

export interface WorkspacePatchChange {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
}

function kind(target: WorkspacePatchTarget): PatchFileKind {
  return target.before === null ? "add" : target.after === null ? "delete" : "update";
}

/** UTF-8 text only. Preserve the BOM and reject NUL instead of emitting binary as text. */
export function workspacePatchText(buffer: Buffer): string | null {
  if (buffer.includes(0) || buffer.byteLength > OPERATION_LIMITS.maxContentBytes) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    return null;
  }
}

function validateTargets(targets: readonly WorkspacePatchTarget[]): void {
  const paths = new Set(targets.map(({ path }) => path));
  if (!targetsSchema.safeParse(targets).success || paths.size !== targets.length) {
    throw new ZBridgeError("INVALID_ARGUMENT", "工作区补丁的文件清单无效");
  }
  for (const target of targets) {
    if (target.before === target.after) {
      throw new ZBridgeError("INVALID_ARGUMENT", "工作区补丁含无变化的文件");
    }
    try {
      assertPatchTargetAllowed(target.path);
    } catch {
      throw new ZBridgeError("INVALID_ARGUMENT", "工作区补丁含不可应用的目标路径", { details: { path: target.path } });
    }
    const parts = target.path.split("/");
    if (parts.some((_part, index) => index > 0 && isProtectedPatchPath(parts.slice(index).join("/")))) {
      throw new ZBridgeError("INVALID_ARGUMENT", "工作区补丁含受保护的子目录控制文件", { details: { path: target.path } });
    }
    while (parts.length > 1) {
      parts.pop();
      if (paths.has(parts.join("/"))) {
        throw new ZBridgeError("INVALID_ARGUMENT", "同一补丁不能同时更新文件和其子路径", { details: { path: target.path } });
      }
    }
  }
}

/** Store the diff once. The manifest binds each old/new byte sequence to that diff. */
export function renderWorkspacePatch(changes: readonly WorkspacePatchChange[]): string {
  const targets = changes.map(({ path, before, after }) => ({
    path,
    before: before === null ? null : sha256OfText(before),
    after: after === null ? null : sha256OfText(after),
  }));
  validateTargets(targets);
  const diff = renderPatchDiff(changes.map(({ path, before, after }, index) => ({
    kind: kind(targets[index]!),
    path,
    oldText: before,
    newText: after,
  })), { fullContent: true });
  return [HEADER, TARGETS + JSON.stringify(targets), diff].join("\n");
}

function invalidDiff(): never {
  throw new ZBridgeError("BACKEND_PROTOCOL_MISMATCH", "工作区补丁逐行内容与文件清单不一致");
}

interface DiffCursor {
  readonly lines: readonly string[];
  index: number;
}

function takeFileDiff(cursor: DiffCursor, target: WorkspacePatchTarget, oldText: string): string {
  const expectedOld = target.before === null ? "/dev/null" : "a/" + target.path;
  const expectedNew = target.after === null ? "/dev/null" : "b/" + target.path;
  if (cursor.lines[cursor.index++] !== "--- " + expectedOld || cursor.lines[cursor.index++] !== "+++ " + expectedNew) {
    return invalidDiff();
  }
  return takeDiffHunks(cursor, oldText);
}

function takeDiffHunks(cursor: DiffCursor, oldText: string): string {
  const { lines } = cursor;
  const before = oldText.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const after: string[] = [];
  let base = 0;
  let hunks = 0;
  for (;;) {
    const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(lines[cursor.index] ?? "");
    if (header === null) break;
    cursor.index += 1;
    hunks += 1;
    let remainingOld = Number(header[2]);
    let remainingNew = Number(header[4]);
    const oldAt = Number(header[1]) - (remainingOld === 0 ? 0 : 1);
    const newAt = Number(header[3]) - (remainingNew === 0 ? 0 : 1);
    if (oldAt < base || oldAt + remainingOld > before.length ||
        after.length + oldAt - base !== newAt) return invalidDiff();

    for (; base < oldAt; base += 1) after.push(before[base]!);
    while (remainingOld > 0 || remainingNew > 0) {
      const line = lines[cursor.index++];
      const prefix = line?.[0];
      if (line === undefined || (prefix !== " " && prefix !== "+" && prefix !== "-")) return invalidDiff();
      const noNewline = lines[cursor.index] === NO_NEWLINE;
      if (noNewline) cursor.index += 1;
      const content = line.slice(1) + (noNewline ? "" : "\n");
      if (prefix !== "+") {
        if (remainingOld <= 0 || before[base++] !== content) return invalidDiff();
        remainingOld -= 1;
      }
      if (prefix !== "-") {
        if (remainingNew <= 0) return invalidDiff();
        after.push(content);
        remainingNew -= 1;
      }
    }
  }
  if (hunks === 0) return invalidDiff();
  for (; base < before.length; base += 1) after.push(before[base]!);
  return after.join("");
}

/** Confirm a single OpenCode unified diff against exact before and after text. */
export function matchesFileDiffPreview(patch: string, file: string, before: string, after: string): boolean {
  const lines = patch.split("\n");
  if (lines[0] !== `Index: ${file}` || lines[1] !== "=".repeat(67) ||
      lines[2] !== `--- ${file}` || lines[3] !== `+++ ${file}` || lines.at(-1) !== "") return false;
  if (lines.length === 5) return before === after;
  const cursor: DiffCursor = { lines, index: 4 };
  try {
    return takeDiffHunks(cursor, before) === after && cursor.index === lines.length - 1;
  } catch {
    return false;
  }
}

function parseWorkspacePatch(patch: string): {
  readonly lines: readonly string[];
  readonly targets: readonly WorkspacePatchTarget[];
} {
  let lines = patch.split("\n");
  // A manually applied patch already publishes a report. Its unified diff can
  // carry the same verified file manifest without publishing duplicate text.
  if (lines[0] === "# patch operation") {
    const diffHeading = lines.indexOf("## diff");
    if (diffHeading === -1) return invalidDiff();
    lines = lines.slice(diffHeading + 1);
  }
  const targetLine = lines[1];
  if (lines[0] !== HEADER || targetLine === undefined || !targetLine.startsWith(TARGETS)) {
    throw new ZBridgeError("INVALID_ARGUMENT", "这不是可应用的工作区补丁工件");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(targetLine.slice(TARGETS.length));
  } catch {
    return invalidDiff();
  }
  const targets = targetsSchema.safeParse(parsed);
  if (!targets.success) return invalidDiff();
  validateTargets(targets.data);
  return { lines, targets: targets.data };
}

export function workspacePatchTargets(patch: string): readonly WorkspacePatchTarget[] {
  return parseWorkspacePatch(patch).targets;
}

export function sameWorkspacePatchTargets(
  expected: readonly WorkspacePatchTarget[], actual: readonly WorkspacePatchTarget[],
): boolean {
  if (expected.length !== actual.length) return false;
  const byPath = new Map(expected.map((target) => [target.path, target]));
  return byPath.size === expected.length && new Set(actual.map(({ path }) => path)).size === actual.length &&
    actual.every(({ path, before, after }) => {
      const target = byPath.get(path);
      return target !== undefined && target.before === before && target.after === after;
    });
}

/** Rebuild the exact reviewed changes using the current source's verified baseline. */
export function planWorkspacePatch(root: string, patch: string): PatchPlan {
  const { lines, targets } = parseWorkspacePatch(patch);
  const plan = planPatch({
    root,
    files: targets.map((target) => ({ path: target.path, kind: kind(target), content: null })),
    targets: targets.map(({ path, before }) => ({ path, baseSha256: before })),
    baselineFiles: {},
  });
  const cursor: DiffCursor = { lines, index: 2 };
  const entries = plan.entries.map((entry, index) => {
    const target = targets[index]!;
    const text = takeFileDiff(cursor, target, entry.oldText ?? "");
    if (target.after === null ? text !== "" : sha256OfText(text) !== target.after) return invalidDiff();
    if (target.after !== null && workspacePatchText(Buffer.from(text, "utf8")) !== text) return invalidDiff();
    const content = target.after === null ? null : text;
    return { ...entry, content, newSha256: target.after, bytes: Buffer.byteLength(text, "utf8") };
  });
  if (cursor.index !== lines.length - 1 || lines[cursor.index] !== "") return invalidDiff();
  return { ...plan, entries };
}
