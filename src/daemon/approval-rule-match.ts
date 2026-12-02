/**
 * 审批规则目标匹配（确定性纯函数）。
 *
 * 边界
 * ----
 * - 调用方传入的 `target` 必须是**已经由服务端验证过**的结构化工具目标；
 *   本模块不解析命令、不解析 shell、不生成或推进审批生命周期，只回答「哪条规则命中」。
 * - 服务端分别传入当前 workspace 规则或 global 规则；本模块不假设也不硬编码
 *   两类 scope 的优先级。
 * - 匹配只做原始字符串比较：不做 Unicode 归一化，不忽略大小写。
 *
 * 目标合法性（不合法一律返回 null，绝不降级为宽松匹配）
 * ------------------------------------------------
 * - 拒绝绝对路径、盘符、反斜杠、控制字符、空段与 `..`；
 * - 拒绝含通配符的「目标」——目标是具体路径，不是 pattern；
 * - 拒绝嵌套出现受保护控制面文件的路径（如 `.git/config`、`src/.env.local`）；
 * - `.` 仅对 `glob`／`grep` 目标合法（表示工作副本根），其余工具视为非法。
 *
 * 选择顺序（单一 scope 内）
 * ----------------------
 * 1. backendId／profile／tool 必须完全一致；
 * 2. selector 为 exact 的命中优先于 glob；
 * 3. 同 selector 内 effect 按 deny > ask > allow；
 * 4. 仍并列时按 ruleId 升序（UTF-16 码元，确定性）。
 */
import { posix } from "node:path";
import type { ApprovalRule, ApprovalRuleInput } from "../contracts/approval-rule.ts";
import { assertRelativeTargetPath, isProtectedPatchPath } from "../contracts/operation.ts";

export type ApprovalRuleTarget = Pick<ApprovalRuleInput, "backendId" | "profile" | "tool" | "path">;

/** effect 的优先级：数字越小越优先。 */
const EFFECT_ORDER: Readonly<Record<ApprovalRuleInput["effect"], number>> = {
  deny: 0,
  ask: 1,
  allow: 2,
};

/** 目标必须是具体路径，出现 glob 通配符即视为不可匹配。 */
const WILDCARD_RE = /[*?[\]{}]/;

function isMatchableTarget(target: ApprovalRuleTarget): boolean {
  if (target.path === ".") return target.tool === "glob" || target.tool === "grep";
  try {
    assertRelativeTargetPath(target.path);
  } catch {
    return false;
  }
  if (WILDCARD_RE.test(target.path)) return false;
  const segments = target.path.split("/");
  // 任一层后缀落在受保护控制面都拒绝，避免 `a/.git/config` 这类嵌套绕过。
  for (let index = 0; index < segments.length; index += 1) {
    if (isProtectedPatchPath(segments.slice(index).join("/"))) return false;
  }
  return true;
}

function pathMatches(targetPath: string, rule: ApprovalRule): boolean {
  if (rule.selector === "exact") return rule.path === targetPath;
  // `.` 表示工作副本根，由 `**` 覆盖；显式处理以免依赖 glob 实现对 `.` 的细节。
  if (targetPath === "." && rule.path === "**") return true;
  return posix.matchesGlob(targetPath, rule.path);
}

export function matchApprovalRule(
  target: ApprovalRuleTarget,
  rules: readonly ApprovalRule[],
): ApprovalRule | null {
  if (!isMatchableTarget(target)) return null;

  let best: ApprovalRule | null = null;
  let bestExact = false;

  for (const rule of rules) {
    if (rule.backendId !== target.backendId) continue;
    if (rule.profile !== target.profile) continue;
    if (rule.tool !== target.tool) continue;
    if (!pathMatches(target.path, rule)) continue;

    const exact = rule.selector === "exact";
    if (best === null) {
      best = rule;
      bestExact = exact;
      continue;
    }
    if (exact !== bestExact) {
      if (exact) {
        best = rule;
        bestExact = true;
      }
      continue;
    }
    const rank = EFFECT_ORDER[rule.effect];
    const bestRank = EFFECT_ORDER[best.effect];
    if (rank < bestRank || (rank === bestRank && rule.ruleId < best.ruleId)) best = rule;
  }

  return best;
}
