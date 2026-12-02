/**
 * approval rule 仓库。
 *
 * 作用域只有两种：(null, null) 表示全局；(workspaceId, generation) 表示某一代工作区。
 * list 只返回精确匹配的作用域，旧 generation 的规则不会因为 generation 递增而自动扩权。
 *
 * SQLite 的普通 UNIQUE INDEX 把 NULL 视为互不相等，直接用 (workspace_id, ...) 无法约束
 * 全局规则。因此拆成两个 partial UNIQUE INDEX：一个只覆盖 workspace_id IS NULL 的全局行，
 * 另一个只覆盖 workspace_id IS NOT NULL 的工作区行。put 使用单条
 * INSERT ... ON CONFLICT DO UPDATE ... RETURNING 完成 upsert；省略冲突目标时，SQLite
 * 会对任一唯一约束生效，因此两个 partial index 共用同一条语句。冲突时只更新 effect，
 * 原 ruleId 与 createdAt 保持不变。
 *
 * 本仓库不开启事务：BridgeStore 在自己的事务里调用 approve + remember，保证规则与
 * 批准状态一起提交。
 */
import { randomUUID } from "node:crypto";
import {
  DEFAULT_WORKSPACE_APPROVAL_POLICY,
  approvalRuleInput,
  type ApprovalRule,
  type ApprovalRuleInput,
  type RegisteredCommandApprovalRule,
  type WorkspaceApprovalPolicy,
} from "../../contracts/approval-rule.ts";
import { ZBridgeError } from "../../contracts/errors.ts";
import type { WorkspaceId } from "../../contracts/ids.ts";
import type { SqliteConnection } from "../db.ts";
import { boolInt, nullableNum, nullableStr, num, str, type SqlRow } from "../rows.ts";

export const APPROVAL_RULE_STATEMENTS: readonly string[] = [
  `CREATE TABLE approval_rules (
     rule_id TEXT PRIMARY KEY,
     workspace_id TEXT REFERENCES workspaces(workspace_id),
     workspace_generation INTEGER,
     backend_id TEXT NOT NULL CHECK (backend_id IN ('opencode','codebuddy','qoder')),
     profile TEXT NOT NULL CHECK (profile IN ('review','edit')),
     tool TEXT NOT NULL CHECK (tool IN ('read','glob','grep','write','edit','delete')),
     selector TEXT NOT NULL CHECK (selector IN ('exact','glob')),
     path TEXT NOT NULL,
     effect TEXT NOT NULL CHECK (effect IN ('allow','ask','deny')),
     created_at TEXT NOT NULL,
     CHECK ((workspace_id IS NULL) = (workspace_generation IS NULL)),
     CHECK (workspace_generation IS NULL OR workspace_generation >= 1)
   )`,
  `CREATE UNIQUE INDEX ux_approval_rules_global
     ON approval_rules(backend_id, profile, tool, selector, path)
     WHERE workspace_id IS NULL`,
  `CREATE UNIQUE INDEX ux_approval_rules_workspace
     ON approval_rules(workspace_id, workspace_generation, backend_id, profile, tool, selector, path)
     WHERE workspace_id IS NOT NULL`,
  `CREATE TABLE workspace_approval_policies (
     workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
     workspace_generation INTEGER NOT NULL CHECK (workspace_generation >= 1),
     inherit_global INTEGER NOT NULL CHECK (inherit_global IN (0,1)),
     legacy_miss TEXT NOT NULL CHECK (legacy_miss IN ('deny','ask')),
     PRIMARY KEY (workspace_id, workspace_generation)
   )`,
  `CREATE TABLE approval_review_scopes (
     scope TEXT PRIMARY KEY NOT NULL
   )`,
  `CREATE TABLE registered_command_approval_rules (
     rule_id TEXT PRIMARY KEY NOT NULL,
     workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
     workspace_generation INTEGER NOT NULL CHECK (workspace_generation >= 1),
     backend_id TEXT NOT NULL CHECK (backend_id IN ('opencode','codebuddy')),
     profile TEXT NOT NULL CHECK (profile IN ('review','edit')),
     command_id TEXT NOT NULL,
     definition_hash TEXT NOT NULL,
     created_at TEXT NOT NULL,
     UNIQUE(workspace_id, workspace_generation, backend_id, profile, command_id)
   )`,
];

function defaultPolicy(): WorkspaceApprovalPolicy {
  return {
    inheritGlobal: DEFAULT_WORKSPACE_APPROVAL_POLICY.inheritGlobal,
    legacyMiss: DEFAULT_WORKSPACE_APPROVAL_POLICY.legacyMiss,
  };
}

function mapRule(row: SqlRow): ApprovalRule {
  return {
    ruleId: str(row, "rule_id"),
    backendId: str(row, "backend_id") as ApprovalRule["backendId"],
    profile: str(row, "profile") as ApprovalRule["profile"],
    tool: str(row, "tool") as ApprovalRule["tool"],
    selector: str(row, "selector") as ApprovalRule["selector"],
    path: str(row, "path"),
    effect: str(row, "effect") as ApprovalRule["effect"],
    workspaceId: nullableStr(row, "workspace_id") as WorkspaceId | null,
    workspaceGeneration: nullableNum(row, "workspace_generation"),
    createdAt: str(row, "created_at"),
  };
}

function mapCommandRule(row: SqlRow): RegisteredCommandApprovalRule {
  return {
    ruleId: str(row, "rule_id"),
    workspaceId: str(row, "workspace_id") as WorkspaceId,
    workspaceGeneration: num(row, "workspace_generation"),
    backendId: str(row, "backend_id") as RegisteredCommandApprovalRule["backendId"],
    profile: str(row, "profile") as RegisteredCommandApprovalRule["profile"],
    commandId: str(row, "command_id"),
    definitionHash: str(row, "definition_hash"),
    createdAt: str(row, "created_at"),
  };
}

function assertScope(workspaceId: WorkspaceId | null, generation: number | null): void {
  if ((workspaceId === null) !== (generation === null)) {
    throw new ZBridgeError("INVALID_ARGUMENT", "approvalRule scope 必须成对为 null 或成对非 null");
  }
  if (generation !== null && (!Number.isInteger(generation) || generation < 1)) {
    throw new ZBridgeError("INVALID_ARGUMENT", "approvalRule.workspaceGeneration 必须是 ≥1 的整数");
  }
}

function assertPolicy(policy: WorkspaceApprovalPolicy): void {
  if (typeof policy.inheritGlobal !== "boolean") {
    throw new ZBridgeError("INVALID_ARGUMENT", "approvalPolicy.inheritGlobal 必须是布尔值");
  }
  if (policy.legacyMiss !== "deny" && policy.legacyMiss !== "ask") {
    throw new ZBridgeError("INVALID_ARGUMENT", "approvalPolicy.legacyMiss 必须是 deny 或 ask");
  }
}

export class ApprovalRuleRepository {
  private readonly db: SqliteConnection;

  constructor(db: SqliteConnection) {
    this.db = db;
  }

  list(workspaceId: WorkspaceId | null, generation: number | null): readonly ApprovalRule[] {
    assertScope(workspaceId, generation);
    const rows =
      workspaceId === null
        ? this.db.raw
            .prepare(
              `SELECT * FROM approval_rules
                WHERE workspace_id IS NULL AND workspace_generation IS NULL
                ORDER BY created_at, rule_id`,
            )
            .all()
        : this.db.raw
            .prepare(
              `SELECT * FROM approval_rules
                WHERE workspace_id = ? AND workspace_generation = ?
                ORDER BY created_at, rule_id`,
            )
            .all(workspaceId, generation);
    return rows.map((row) => mapRule(row as SqlRow));
  }

  put(
    input: ApprovalRuleInput,
    workspaceId: WorkspaceId | null,
    generation: number | null,
    at: string,
  ): ApprovalRule {
    assertScope(workspaceId, generation);
    const parsed = approvalRuleInput.safeParse(input);
    if (!parsed.success) throw new ZBridgeError("INVALID_ARGUMENT", parsed.error.issues[0]?.message ?? "审批规则无效");
    const current = this.list(workspaceId, generation);
    if (current.length >= 128 && !current.some((rule) => rule.backendId === input.backendId && rule.profile === input.profile &&
        rule.tool === input.tool && rule.selector === input.selector && rule.path === input.path)) {
      throw new ZBridgeError("INVALID_ARGUMENT", "当前范围的审批规则已达上限");
    }
    const row = this.db.raw
      .prepare(
        `INSERT INTO approval_rules
           (rule_id, workspace_id, workspace_generation, backend_id, profile, tool, selector, path, effect, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET effect = excluded.effect
         RETURNING *`,
      )
      .get(
        randomUUID(),
        workspaceId,
        generation,
        input.backendId,
        input.profile,
        input.tool,
        input.selector,
        input.path,
        input.effect,
        at,
      );
    if (row === undefined) throw new Error("approval rule upsert 未返回结果");
    return mapRule(row as SqlRow);
  }

  remove(ruleId: string): boolean {
    const result = this.db.raw.prepare("DELETE FROM approval_rules WHERE rule_id = ?").run(ruleId);
    if (Number(result.changes) > 0) return true;
    return Number(this.db.raw.prepare("DELETE FROM registered_command_approval_rules WHERE rule_id = ?").run(ruleId).changes) > 0;
  }

  listCommands(workspaceId: WorkspaceId, generation: number): readonly RegisteredCommandApprovalRule[] {
    const rows = this.db.raw.prepare(
      `SELECT * FROM registered_command_approval_rules WHERE workspace_id = ? AND workspace_generation = ? ORDER BY created_at, rule_id`,
    ).all(workspaceId, generation);
    return rows.map((row) => mapCommandRule(row as SqlRow));
  }

  putCommand(input: Omit<RegisteredCommandApprovalRule, "ruleId" | "createdAt">, at: string): RegisteredCommandApprovalRule {
    const row = this.db.raw.prepare(
      `INSERT INTO registered_command_approval_rules
         (rule_id, workspace_id, workspace_generation, backend_id, profile, command_id, definition_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, workspace_generation, backend_id, profile, command_id)
       DO UPDATE SET definition_hash = excluded.definition_hash RETURNING *`,
    ).get(randomUUID(), input.workspaceId, input.workspaceGeneration, input.backendId, input.profile,
      input.commandId, input.definitionHash, at);
    if (row === undefined) throw new Error("登记命令审批规则写入失败");
    return mapCommandRule(row as SqlRow);
  }

  reviewEnabled(workspaceId: WorkspaceId | null, generation: number | null): boolean {
    assertScope(workspaceId, generation);
    return this.db.raw.prepare("SELECT scope FROM approval_review_scopes WHERE scope = ?")
      .get(workspaceId === null ? "global" : `${workspaceId}:${generation}`) !== undefined;
  }

  setReviewEnabled(workspaceId: WorkspaceId | null, generation: number | null, enabled: boolean): void {
    assertScope(workspaceId, generation);
    const scope = workspaceId === null ? "global" : `${workspaceId}:${generation}`;
    const sql = enabled ? "INSERT OR IGNORE INTO approval_review_scopes(scope) VALUES (?)" :
      "DELETE FROM approval_review_scopes WHERE scope = ?";
    this.db.raw.prepare(sql).run(scope);
  }

  getPolicy(workspaceId: WorkspaceId, generation: number): WorkspaceApprovalPolicy {
    if (!Number.isInteger(generation) || generation < 1) {
      throw new ZBridgeError("INVALID_ARGUMENT", "approvalPolicy.workspaceGeneration 必须是 ≥1 的整数");
    }
    const row = this.db.raw
      .prepare(
        `SELECT inherit_global, legacy_miss
           FROM workspace_approval_policies
          WHERE workspace_id = ? AND workspace_generation = ?`,
      )
      .get(workspaceId, generation);
    if (row === undefined) return defaultPolicy();
    const data = row as SqlRow;
    const legacyMiss = str(data, "legacy_miss");
    if (legacyMiss !== "deny" && legacyMiss !== "ask") {
      throw new ZBridgeError("INVALID_ARGUMENT", "approvalPolicy.legacyMiss 数据损坏");
    }
    return { inheritGlobal: num(data, "inherit_global") === 1, legacyMiss };
  }

  setPolicy(
    workspaceId: WorkspaceId,
    generation: number,
    policy: WorkspaceApprovalPolicy,
  ): WorkspaceApprovalPolicy {
    if (!Number.isInteger(generation) || generation < 1) {
      throw new ZBridgeError("INVALID_ARGUMENT", "approvalPolicy.workspaceGeneration 必须是 ≥1 的整数");
    }
    assertPolicy(policy);
    this.db.raw
      .prepare(
        `INSERT INTO workspace_approval_policies
           (workspace_id, workspace_generation, inherit_global, legacy_miss)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id, workspace_generation) DO UPDATE SET
           inherit_global = excluded.inherit_global,
           legacy_miss = excluded.legacy_miss`,
      )
      .run(workspaceId, generation, boolInt(policy.inheritGlobal), policy.legacyMiss);
    return { inheritGlobal: policy.inheritGlobal, legacyMiss: policy.legacyMiss };
  }
}
