/**
 * CodeBuddy 只读工具的路径裁决（review）。
 *
 * PreToolUse、canUseTool 与 daemon 三处必须从同一份输入得到同一个工作副本内
 * 相对路径；这里集中做边界、别名与参数形状校验，任何无法确定或超长的参数
 * 都返回 null，由调用方统一拒绝。
 */
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { assertRelativeTargetPath, isProtectedPatchPath } from "../../contracts/operation.ts";
import { nativeFileTarget, nativeReadAllowed } from "../native-write.ts";

/** 单个字符串参数上限；超长参数不进入审批／审计，直接判为不可确定。 */
const MAX_REVIEW_TEXT = 2_000;

const READ_FIELDS = new Set(["file_path", "offset", "limit"]);
const GLOB_FIELDS = new Set(["pattern", "path"]);
const GREP_FIELDS = new Set([
  "pattern", "path", "glob",
  "-A", "-B", "-C", "-i", "-n",
  "context", "head_limit", "offset", "multiline", "output_mode", "type",
]);
const GREP_NUMBER_FIELDS = new Set(["-A", "-B", "-C", "context", "head_limit", "offset"]);
const GREP_BOOLEAN_FIELDS = new Set(["-i", "-n", "multiline"]);
const GREP_OUTPUT_MODES = new Set(["content", "files_with_matches", "count"]);

function plainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedText(value: unknown, max = MAX_REVIEW_TEXT): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function nonNegativeInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** Glob pattern 与 Grep glob：只接受相对 POSIX glob，越界／绝对路径／控制字符一律拒绝。 */
function relativeGlob(value: unknown): value is string {
  if (!boundedText(value)) return false;
  try {
    assertRelativeTargetPath(value);
    return true;
  } catch {
    return false;
  }
}

/** 搜索根：默认 "."，否则规范化并校验为副本内已存在、无别名的文件或目录。 */
function searchRoot(value: unknown, workspaceRoot: string): string | null {
  let requested = ".";
  if (value !== undefined) {
    if (!boundedText(value)) return null;
    // 先拒绝显式 .. 段：即使规范化后仍在副本内，也不接受这类意图。
    if (value.split("/").includes("..")) return null;
    requested = value;
  }
  try {
    const root = realpathSync(workspaceRoot);
    const target = resolve(root, requested);
    const scoped = relative(root, target);
    if (scoped === "") {
      return lstatSync(target).isDirectory() && realpathSync(target) === target ? "." : null;
    }
    if (isAbsolute(scoped) || scoped === ".." || scoped.startsWith("../")) return null;
    assertRelativeTargetPath(scoped);
    const segments = scoped.split("/");
    for (let index = 0; index < segments.length; index += 1) {
      const suffix = segments.slice(index).join("/");
      if (isProtectedPatchPath(suffix) || isProtectedPatchPath(`${suffix}/`)) return null;
    }
    const stat = lstatSync(target);
    if (realpathSync(target) !== target) return null;
    if (stat.isFile()) return stat.nlink === 1 ? scoped : null;
    return stat.isDirectory() ? scoped : null;
  } catch {
    return null;
  }
}

function readPath(input: Record<string, unknown>, workspaceRoot: string): string | null {
  if (Object.keys(input).some((key) => !READ_FIELDS.has(key))) return null;
  const filePath = input["file_path"];
  if (!boundedText(filePath)) return null;
  if (input["offset"] !== undefined && !nonNegativeInteger(input["offset"])) return null;
  if (input["limit"] !== undefined && !nonNegativeInteger(input["limit"])) return null;
  // 与原生写入共用同一套边界：外部路径、符号链接、硬链接与保护区都会被拒。
  if (!nativeReadAllowed(input, workspaceRoot)) return null;
  return nativeFileTarget(filePath, workspaceRoot).targetPath;
}

function grepPath(input: Record<string, unknown>, workspaceRoot: string): string | null {
  if (Object.keys(input).some((key) => !GREP_FIELDS.has(key))) return null;
  const pattern = input["pattern"];
  // pattern 是普通正则文本，不是路径，只做长度限制。
  if (typeof pattern !== "string" || pattern.length > MAX_REVIEW_TEXT) return null;
  if (input["glob"] !== undefined && !relativeGlob(input["glob"])) return null;
  for (const key of Object.keys(input)) {
    if (GREP_NUMBER_FIELDS.has(key) && !nonNegativeInteger(input[key])) return null;
    if (GREP_BOOLEAN_FIELDS.has(key) && typeof input[key] !== "boolean") return null;
  }
  const outputMode = input["output_mode"];
  if (outputMode !== undefined && (typeof outputMode !== "string" || !GREP_OUTPUT_MODES.has(outputMode))) return null;
  if (input["type"] !== undefined && !boundedText(input["type"], 64)) return null;
  return searchRoot(input["path"], workspaceRoot);
}

function globPath(input: Record<string, unknown>, workspaceRoot: string): string | null {
  if (Object.keys(input).some((key) => !GLOB_FIELDS.has(key))) return null;
  if (!relativeGlob(input["pattern"])) return null;
  return searchRoot(input["path"], workspaceRoot);
}

/**
 * 只读工具（Read/Grep/Glob）的规范化目标路径。
 *
 * 返回工作副本内 POSIX 相对路径；默认搜索根为 "."，其它位置返回规范化后的
 * 相对路径。工具名未知、参数形状不符、越界、别名或无法确定时一律返回 null。
 */
export function codebuddyReviewPath(tool: string, input: unknown, workspaceRoot: string): string | null {
  if (typeof workspaceRoot !== "string" || workspaceRoot.length === 0) return null;
  const parameters = plainObject(input);
  if (parameters === null) return null;
  try {
    if (tool === "Read") return readPath(parameters, workspaceRoot);
    if (tool === "Grep") return grepPath(parameters, workspaceRoot);
    if (tool === "Glob") return globPath(parameters, workspaceRoot);
    return null;
  } catch {
    return null;
  }
}
