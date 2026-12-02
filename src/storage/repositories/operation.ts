/**
 * 操作仓库（OC-10-02）。
 *
 * 只做本地持久化与状态迁移：登记不可变提议、记录授权、记录执行结果、标记失效。
 * 不应用补丁、不执行命令、不访问工作副本——那些属于 OC-10-03 的执行器。
 *
 * 状态迁移一律带 `WHERE state = ?` 前置条件并自增 revision：
 * 并发或重复调用只会有一次成功，其余得到 REVISION_CONFLICT，不会双写。
 */
import type { IsoTimestamp } from "../../contracts/common.ts";
import { ZBridgeError } from "../../contracts/errors.ts";
import type {
  DecisionActor,
  OperationKind,
  OperationRecord,
  OperationState,
  OperationTarget,
} from "../../contracts/index.ts";
import { canTransitionOperation } from "../../contracts/index.ts";
import type { ApprovalId, OperationId, PrincipalId, RunId, SessionId, WorkspaceId } from "../../contracts/ids.ts";
import type { BackendId } from "../../contracts/version.ts";
import type { ModelReviewReceipt } from "../../contracts/model-review.ts";
import type { SqliteConnection } from "../db.ts";
import { num, nullableStr, str, type SqlRow } from "../rows.ts";

export interface InsertOperationInput {
  readonly operationId: OperationId;
  readonly ownerId: PrincipalId;
  readonly runId: RunId;
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly workspaceGeneration: number;
  readonly serverEpoch: number;
  readonly attemptId: string;
  readonly backendId: BackendId;
  readonly kind: OperationKind;
  readonly targets: readonly OperationTarget[];
  readonly contentText: string;
  readonly contentHash: string;
  readonly baselineFiles: Readonly<Record<string, string>>;
  readonly payloadHash: string;
  readonly policyVersion: string;
  readonly expiresAt: IsoTimestamp;
  readonly approvalId: ApprovalId | null;
  readonly createdAt: IsoTimestamp;
}

function parseTargets(raw: string): readonly OperationTarget[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ZBridgeError("INVALID_ARGUMENT", "operations.target_paths 不是合法 JSON");
  }
  if (!Array.isArray(parsed)) throw new ZBridgeError("INVALID_ARGUMENT", "operations.target_paths 必须是数组");
  return parsed.map((item) => {
    if (typeof item !== "object" || item === null) {
      throw new ZBridgeError("INVALID_ARGUMENT", "operations.target_paths 元素必须是对象");
    }
    const record = item as Record<string, unknown>;
    const path = record.path;
    const baseSha256 = record.baseSha256;
    if (typeof path !== "string") throw new ZBridgeError("INVALID_ARGUMENT", "operations 目标缺少 path");
    if (baseSha256 !== null && typeof baseSha256 !== "string") {
      throw new ZBridgeError("INVALID_ARGUMENT", "operations 目标 baseSha256 必须是字符串或 null");
    }
    return { path, baseSha256 };
  });
}

function parseBaseline(raw: string): Readonly<Record<string, string>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ZBridgeError("INVALID_ARGUMENT", "operations.baseline_files 不是合法 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ZBridgeError("INVALID_ARGUMENT", "operations.baseline_files 必须是对象");
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new ZBridgeError("INVALID_ARGUMENT", "operations.baseline_files 值必须是字符串");
    }
    result[key] = value;
  }
  return result;
}

function mapOperation(row: SqlRow): OperationRecord {
  return {
    ...(typeof row["approval_rule_id"] === "string" ? { approvalRuleId: row["approval_rule_id"] } : {}),
    ...(typeof row["model_review"] === "string" ? { modelReview: JSON.parse(row["model_review"]) as ModelReviewReceipt } : {}),
    operationId: str(row, "operation_id") as OperationId,
    ownerId: str(row, "owner_id") as PrincipalId,
    runId: str(row, "run_id") as RunId,
    sessionId: str(row, "session_id") as SessionId,
    workspaceId: str(row, "workspace_id") as WorkspaceId,
    workspaceGeneration: num(row, "workspace_generation"),
    serverEpoch: num(row, "server_epoch"),
    attemptId: str(row, "attempt_id"),
    backendId: str(row, "backend_id") as BackendId,
    kind: str(row, "kind") as OperationKind,
    decisionSource: nullableStr(row, "decision_source") as DecisionActor | null,
    targets: parseTargets(str(row, "target_paths")),
    contentText: str(row, "content_text"),
    contentHash: str(row, "content_hash"),
    baselineFiles: parseBaseline(str(row, "baseline_files")),
    payloadHash: str(row, "payload_hash"),
    policyVersion: str(row, "policy_version"),
    expiresAt: str(row, "expires_at"),
    state: str(row, "state") as OperationState,
    approvalId: nullableStr(row, "approval_id") as ApprovalId | null,
    approvedAt: nullableStr(row, "approved_at"),
    appliedAt: nullableStr(row, "applied_at"),
    resultText: nullableStr(row, "result_text"),
    createdAt: str(row, "created_at"),
    revision: num(row, "revision"),
  };
}

export class OperationRepository {
  private readonly db: SqliteConnection;

  constructor(db: SqliteConnection) {
    this.db = db;
  }

  insert(input: InsertOperationInput): OperationRecord {
    this.db.raw
      .prepare(
        `INSERT INTO operations
           (operation_id, owner_id, run_id, session_id, workspace_id, workspace_generation,
            server_epoch, attempt_id, backend_id, kind, decision_source, target_paths,
            content_text, content_hash, baseline_files, payload_hash, policy_version,
            expires_at, state, approval_id, approved_at, applied_at, result_text,
            created_at, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?,
                 'proposed', ?, NULL, NULL, NULL, ?, 1)`,
      )
      .run(
        input.operationId,
        input.ownerId,
        input.runId,
        input.sessionId,
        input.workspaceId,
        input.workspaceGeneration,
        input.serverEpoch,
        input.attemptId,
        input.backendId,
        input.kind,
        JSON.stringify(input.targets),
        input.contentText,
        input.contentHash,
        JSON.stringify(input.baselineFiles),
        input.payloadHash,
        input.policyVersion,
        input.expiresAt,
        input.approvalId,
        input.createdAt,
      );
    return this.require(input.operationId);
  }

  get(operationId: OperationId): OperationRecord | null {
    const row = this.db.raw.prepare("SELECT * FROM operations WHERE operation_id = ?").get(operationId);
    return row === undefined ? null : mapOperation(row as SqlRow);
  }

  require(operationId: OperationId): OperationRecord {
    const operation = this.get(operationId);
    if (operation === null) {
      throw new ZBridgeError("NOT_FOUND", "操作不存在", { details: { operationId } });
    }
    return operation;
  }

  /** 幂等查询：同一次派发里同一 payload 只登记一条。 */
  findByPayload(attemptId: string, payloadHash: string): OperationRecord | null {
    const row = this.db.raw
      .prepare("SELECT * FROM operations WHERE attempt_id = ? AND payload_hash = ?")
      .get(attemptId, payloadHash);
    return row === undefined ? null : mapOperation(row as SqlRow);
  }

  listByRun(runId: RunId): readonly OperationRecord[] {
    const rows = this.db.raw
      .prepare("SELECT * FROM operations WHERE run_id = ? ORDER BY created_at")
      .all(runId);
    return rows.map((row) => mapOperation(row as SqlRow));
  }

  listByApproval(approvalId: ApprovalId): readonly OperationRecord[] {
    const rows = this.db.raw
      .prepare("SELECT * FROM operations WHERE approval_id = ? ORDER BY created_at")
      .all(approvalId);
    return rows.map((row) => mapOperation(row as SqlRow));
  }

  /** 可被授权的提议（不含已授权、已失效）。 */
  listProposed(): readonly OperationRecord[] {
    const rows = this.db.raw
      .prepare("SELECT * FROM operations WHERE state = 'proposed' ORDER BY created_at")
      .all();
    return rows.map((row) => mapOperation(row as SqlRow));
  }

  recordModelReview(id: OperationId, revision: number, review: ModelReviewReceipt): void {
    const updated = this.db.raw.prepare(`
      UPDATE operations SET model_review = ?, revision = revision + 1
      WHERE operation_id = ? AND revision = ? AND state = 'proposed'
    `).run(JSON.stringify(review), id, revision);
    if (Number(updated.changes) !== 1) throw new ZBridgeError("REVISION_CONFLICT", "提议在审批期间变化");
  }

  /** 全部操作（operator 列表用；按创建时间升序）。 */
  listAll(): readonly OperationRecord[] {
    const rows = this.db.raw.prepare("SELECT * FROM operations ORDER BY created_at").all();
    return rows.map((row) => mapOperation(row as SqlRow));
  }

  /** 某一工作区里尚未核对的操作（`unknown`）。执行器用它保证同一工作区不会叠着两笔不明写入。 */
  listUnresolvedByWorkspace(workspaceId: WorkspaceId): readonly OperationRecord[] {
    const rows = this.db.raw
      .prepare("SELECT * FROM operations WHERE workspace_id = ? AND state = 'unknown' ORDER BY created_at")
      .all(workspaceId);
    return rows.map((row) => mapOperation(row as SqlRow));
  }

  /** 所有未核对的操作（daemon 启动时提示，不自动收敛）。 */
  listAllUnresolved(): readonly OperationRecord[] {
    const rows = this.db.raw
      .prepare("SELECT * FROM operations WHERE state = 'unknown' ORDER BY created_at")
      .all();
    return rows.map((row) => mapOperation(row as SqlRow));
  }

  /**
   * 状态迁移的唯一写入口。`from` 由调用方给出并以 SQL 条件强制，
   * 保证同一操作只会被推进一次（重复调用 → REVISION_CONFLICT）。
   *
   * `from` 允许是**多个起始状态**（如 cancelled 既可来自 proposed 也可来自 approved）：
   * 此时 SQL 用 `state IN (...)` 一次性判条件，迁移仍是原子的，不会出现
   * 「先读后写」的竞态；每个起始状态都必须单独通过状态机校验，
   * 防止某个起点被漏掉后仍然写成功。
   */
  private transition(
    operationId: OperationId,
    from: OperationState | readonly OperationState[],
    to: OperationState,
    at: IsoTimestamp,
    patch: {
      actor?: DecisionActor;
      approvalId?: ApprovalId;
      approvalRuleId?: string;
      resultText?: string;
    } = {},
  ): OperationRecord {
    const sources: readonly OperationState[] = typeof from === "string" ? [from] : from;
    for (const source of sources) {
      if (!canTransitionOperation(source, to)) {
        throw new ZBridgeError("REVISION_CONFLICT", "操作状态不允许该迁移", {
          details: { operationId, from: source, to },
        });
      }
    }
    const sets: string[] = ["state = ?", "revision = revision + 1"];
    const params: Array<string | number | null> = [to];
    if (to === "approved") {
      sets.push("decision_source = ?", "approved_at = ?");
      params.push(patch.actor ?? null, at);
    } else if (to === "denied") {
      sets.push("decision_source = ?");
      params.push(patch.actor ?? null);
    } else if (to === "expired" || to === "cancelled") {
      // decision_source 记录「该状态的决定来源」：从未授权过时就是产品侧来源；
      // 由 approved 取消时它会覆盖授权方身份（approved_at 仍保留，见下方说明）。
      sets.push("decision_source = ?");
      params.push(patch.actor ?? null);
    } else if (to === "applied" || to === "failed" || to === "unknown") {
      if (to === "applied") sets.push("applied_at = ?");
      sets.push("result_text = ?");
      params.push(...(to === "applied" ? [at] : []), patch.resultText ?? null);
    }
    if (patch.approvalId !== undefined) {
      sets.push("approval_id = ?");
      params.push(patch.approvalId);
    }
    if (patch.approvalRuleId !== undefined) {
      sets.push("approval_rule_id = ?");
      params.push(patch.approvalRuleId);
    }
    const guard = sources.length === 1 ? "state = ?" : `state IN (${sources.map(() => "?").join(", ")})`;
    const result = this.db.raw
      .prepare(`UPDATE operations SET ${sets.join(", ")} WHERE operation_id = ? AND ${guard}`)
      .run(...params, operationId, ...sources);
    if (Number(result.changes) === 0) {
      throw new ZBridgeError("REVISION_CONFLICT", "操作已不在预期状态，拒绝重复推进", {
        details: {
          operationId,
          expected: sources.length === 1 ? (sources[0] ?? null) : [...sources],
          target: to,
        },
      });
    }
    return this.require(operationId);
  }

  /** 授权：proposed → approved。actor 只能由 daemon／适配层传入。 */
  approve(
    operationId: OperationId,
    actor: DecisionActor,
    at: IsoTimestamp,
    authorization: { approvalId?: ApprovalId; approvalRuleId?: string } = {},
  ): OperationRecord {
    return this.transition(operationId, "proposed", "approved", at, {
      actor,
      ...authorization,
    });
  }

  /** 拒绝：proposed → denied。 */
  deny(operationId: OperationId, actor: DecisionActor, at: IsoTimestamp): OperationRecord {
    return this.transition(operationId, "proposed", "denied", at, { actor });
  }

  expire(operationId: OperationId, at: IsoTimestamp, actor: DecisionActor = "product_expiry"): OperationRecord {
    return this.transition(operationId, "proposed", "expired", at, { actor });
  }

  /**
   * 作废：proposed → cancelled（还没授权）或 approved → cancelled（授权后、执行前窗口关闭）。
   *
   * 两条起点都必须在：契约允许 `approved → cancelled`，只认 proposed 会让已下发的许可
   * 永远停在 approved——既不能执行（run／通道已失效），也无法清理（OC-10-02 修正轮）。
   *
   * 由 approved 取消时会覆盖 `decision_source` 为作废来源，`approved_at` 保留，
   * 因此「是否曾被授权」仍可判定（见 `OperationRecord.decisionSource` 的语义说明）。
   * 本阶段不新增列来同时保存两者：该操作从未落盘，授权方身份对审计无后果。
   */
  cancel(operationId: OperationId, at: IsoTimestamp, actor: DecisionActor = "channel_lost"): OperationRecord {
    return this.transition(operationId, ["proposed", "approved"], "cancelled", at, { actor });
  }

  /**
   * 写入前的「已开始执行」标记：approved → unknown。
   *
   * 为什么需要它（OC-10-03 审核修正第 4 条）：进程可能在「文件已写」与「回执已落库」
   * 之间退出。若记录此时仍是 `approved`，重启后既不知道写过没有，也不满足
   * `verify` 只接受 `unknown` 的前置条件，只能人工翻文件。先把记录推进到 `unknown`
   * 并留下 `executing:` 说明，任何重启路径都能进入只读核对流程。
   *
   * 语义上 `unknown` 在这里表示「执行已开始、结果未回执」，与 `applyPatch` 返回
   * unknown（结果不明）用同一个状态表达，核对方式相同：只读比对实际哈希。
   */
  markExecuting(operationId: OperationId, at: IsoTimestamp, note: string): OperationRecord {
    return this.transition(operationId, "approved", "unknown", at, { resultText: note });
  }

  /**
   * 更新「结果仍不明」的说明，不推进状态。
   *
   * `settle` 拒绝 unknown → unknown（避免把重复回执当成推进），但执行器确实需要
   * 把 applyPatch 的 detail（写到第几个文件、errno）补进已有 unknown 记录里。
   */
  annotateUnknown(operationId: OperationId, at: IsoTimestamp, note: string): OperationRecord {
    const result = this.db.raw
      .prepare("UPDATE operations SET result_text = ?, revision = revision + 1 WHERE operation_id = ? AND state = 'unknown'")
      .run(note, operationId);
    if (Number(result.changes) === 0) {
      throw new ZBridgeError("REVISION_CONFLICT", "操作已不在 unknown 状态，拒绝写入说明", {
        details: { operationId, at },
      });
    }
    return this.require(operationId);
  }

  /**
   * 执行结果回执。`applied` 只允许由**实际完成写入**的执行器调用；
   * 结果不确定时必须记 `unknown` 并阻塞，不得记为 applied（任务书 §3 OC-10-03 工作项 7）。
   */
  settle(
    operationId: OperationId,
    outcome: "applied" | "failed" | "unknown",
    at: IsoTimestamp,
    resultText: string | null,
  ): OperationRecord {
    const current = this.require(operationId);
    if (current.state === "unknown") {
      if (outcome === "unknown") {
        throw new ZBridgeError("REVISION_CONFLICT", "操作已是 unknown，重复登记被拒绝");
      }
      // unknown → applied/failed 是人工核对后的收敛，单独走 transition 的同状态起点。
      return this.transition(operationId, "unknown", outcome, at, { resultText: resultText ?? undefined });
    }
    return this.transition(operationId, "approved", outcome, at, { resultText: resultText ?? undefined });
  }

  count(): number {
    const row = this.db.raw.prepare("SELECT COUNT(*) AS n FROM operations").get();
    return row === undefined ? 0 : num(row as SqlRow, "n");
  }
}
