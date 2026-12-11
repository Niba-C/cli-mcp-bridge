#!/usr/bin/env node
/**
 * Qoder 受管 SDK worker（OC-09-04）。
 *
 * 与 codebuddy/worker-main.ts 平行但方言独立（不共享协议模块）：
 * - 认证：credential-file 使用私有 PAT；cli-login 经 SDK daemon 的账号面
 *   只读复用浏览器登录，会话配置仍放独立目录；
 * - 隔离：CLI 官方 --config-dir（extraArgs 透传）+ settingSources: []；
 * - interrupt 带回执上报（interrupt_ack，排队消息 UUID 是停止证据）；
 * - env 注入 QODER_SKIP_DOWNLOAD=1（绝不下载 SDK 自带 CLI；路径显式绑定本机 CLI）。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { SDKUserMessage } from "@qoder-ai/qoder-agent-sdk";
import { encodeQoderReport, type QoderWorkerCommand, type QoderWorkerReport } from "./protocol.ts";
import {
  assistantText,
  isReviewHardDenied,
  mapQdOutcome,
  observedModelFromAssistant,
  observedModelFromUsageKeys,
  toolSummary,
  QODER_REVIEW_DISALLOWED_TOOLS,
} from "./mapping.ts";
import { listProcessTable } from "../../core/proc.ts";
import { POLICY_REASON_MAX_CHARS, type PolicyAuditPhase } from "../../contracts/execution-policy.ts";
import { OPERATION_LIMITS } from "../../contracts/operation.ts";
import { QODER_PINNED_CLI_VERSION } from "../../contracts/version.ts";
import { prepareNativeDeleteCommand } from "../native-delete.ts";
import { nativeReadAllowed, nativeWriteBaseline, prepareSdkNativeEdit, prepareSdkNativeWrite, type SdkNativeEditRequest } from "../native-write.ts";

const args = process.argv.slice(2);
const flag = (name: string): string | null => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? (args[i + 1] ?? null) : null;
};

const sdkModuleId = flag("sdk-module") ?? "@qoder-ai/qoder-agent-sdk";
const executable = flag("executable");
const stateDir = flag("state-dir");
const cwd = flag("cwd");
const authFile = flag("auth-file");
const authMode = flag("auth-mode") ?? "credential-file";
const nativeWritePreview = args.includes("--native-write-preview");
const nativeDeletePreview = args.includes("--native-delete-preview");
const nativeEditPreview = nativeWritePreview || nativeDeletePreview;
const ephemeral = nativeEditPreview || args.includes("--ephemeral-review");
const liveSessionPreview = args.includes("--live-session-preview");
const nativeEditTools = ["Read", ...(nativeWritePreview ? ["Write", "Edit"] : []), ...(nativeDeletePreview ? ["Bash"] : [])];

function prepareNativeChange(tool: unknown, input: unknown) {
  if (tool === "Write" && nativeWritePreview) return prepareSdkNativeWrite(input, cwd!, false);
  if (tool === "Edit" && nativeWritePreview) return prepareSdkNativeEdit(input, cwd!, false);
  if (tool === "Bash" && nativeDeletePreview) return prepareNativeDeleteCommand(input, cwd!);
  return null;
}

interface QdQuery {
  [Symbol.asyncIterator](): AsyncGenerator<Record<string, unknown>, void, unknown>;
  interrupt(): Promise<{ uuid?: string }[] | unknown>;
  return?(): Promise<unknown>;
}

interface QdSdkModule {
  query(params: { prompt: unknown; options?: Record<string, unknown> }): QdQuery;
  accessToken(token: string): unknown;
  qodercliAuth?: () => unknown;
  startDaemon?: (options: Record<string, unknown>) => Promise<QdDaemon>;
}

interface QdDaemon {
  readonly state: string;
  auth(): Promise<boolean>;
  stop(): Promise<void>;
}

const HOOK_PHASES = {
  PreToolUse: "pre_tool",
  PostToolUse: "post_tool",
  PostToolUseFailure: "post_tool_failure",
  PermissionRequest: "permission_request",
  PermissionDenied: "permission_denied",
} as const satisfies Record<string, PolicyAuditPhase>;

interface TurnCallbacks {
  canUseTool(
    tool: string, input: Record<string, unknown>, options: { toolUseID?: string; signal?: AbortSignal },
  ): Promise<{ behavior: "allow" | "deny"; message?: string; updatedInput?: Record<string, unknown>; toolUseID?: string }>;
  hook(phase: PolicyAuditPhase, input: Record<string, unknown>, toolUseId?: string | null): Promise<Record<string, unknown>>;
  stderr(data: string): void;
}

function denyWriteHook(reason: string): Record<string, unknown> {
  return { hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason,
  } };
}

function sdkCallbacks(callbacks: TurnCallbacks, withHooks: boolean): Record<string, unknown> {
  return {
    canUseTool: callbacks.canUseTool,
    stderr: callbacks.stderr,
    ...(withHooks ? { hooks: Object.fromEntries(Object.entries(HOOK_PHASES).map(([name, phase]) => [name, [{
      hooks: [(input: Record<string, unknown>, id?: string | null) => callbacks.hook(phase, input, id)],
    }]])) } : {}),
  };
}

function promptSlot(): { promise: Promise<string | null>; resolve: (text: string | null) => void } {
  let resolve!: (text: string | null) => void;
  const promise = new Promise<string | null>((accept) => { resolve = accept; });
  return { promise, resolve };
}

/** 每个产品会话保留一个 Qoder query，回调只接收当前轮次的工具请求。 */
class LiveWriteQuery {
  readonly query: QdQuery;
  readonly messages: AsyncIterable<Record<string, unknown>>;
  readonly model: string;
  sessionId: string | null = null;
  private readonly abort = new AbortController();
  private input = promptSlot();
  private current: { callbacks: TurnCallbacks; detachAbort: () => void } | null = null;

  constructor(sdk: QdSdkModule, model: string, options: Record<string, unknown>) {
    this.model = model;
    const callbacks: TurnCallbacks = {
      canUseTool: async (...args) => this.current?.callbacks.canUseTool(...args) ?? { behavior: "deny", message: "没有活动的 Qoder 轮次" },
      hook: async (phase, input, id) => this.current?.callbacks.hook(phase, input, id) ??
        (phase === "pre_tool" ? denyWriteHook("没有活动的 Qoder 轮次") : {}),
      stderr: (data) => { this.current?.callbacks.stderr(data); },
    };
    this.query = sdk.query({
      prompt: this.prompts(), options: { ...options, ...sdkCallbacks(callbacks, true), abortController: this.abort },
    });
    const iterator = this.query[Symbol.asyncIterator]();
    // result 结束本轮。退出本轮循环时保留 SDK 迭代器给下一轮。
    this.messages = { [Symbol.asyncIterator]: () => ({ next: () => iterator.next() }) };
  }

  private async *prompts(): AsyncGenerator<SDKUserMessage> {
    while (!this.abort.signal.aborted) {
      const text = await this.input.promise;
      if (text === null || this.abort.signal.aborted) return;
      this.input = promptSlot();
      yield {
        type: "user", uuid: randomUUID(), parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "text", text }] },
      };
    }
  }

  beginTurn(prompt: string, callbacks: TurnCallbacks, signal: AbortSignal): void {
    if (this.current !== null || signal.aborted || this.abort.signal.aborted) throw new Error("Qoder 会话不能接收新轮次");
    const onAbort = (): void => this.close();
    signal.addEventListener("abort", onAbort, { once: true });
    this.current = { callbacks, detachAbort: () => signal.removeEventListener("abort", onAbort) };
    this.input.resolve(prompt);
  }

  endTurn(): void {
    this.current?.detachAbort();
    this.current = null;
  }

  close(): void {
    this.endTurn();
    this.input.resolve(null);
    this.abort.abort();
  }
}

let browserDaemon: QdDaemon | null = null;
let liveWriteQuery: LiveWriteQuery | null = null;
async function loggedInDaemon(sdk: QdSdkModule): Promise<QdDaemon> {
  if (browserDaemon?.state === "ready") return browserDaemon;
  if (typeof sdk.startDaemon !== "function" || typeof sdk.qodercliAuth !== "function") throw new Error("SDK 不支持 cli-login daemon");
  const daemon = await sdk.startDaemon({
    auth: sdk.qodercliAuth(), pathToQoderCLIExecutable: executable,
    env: { ...process.env, QODER_SKIP_DOWNLOAD: "1" }, initializeTimeoutMs: 15_000,
    debugFile: path.join(stateDir!, "sdk-daemon.log"), stderr: () => undefined,
  });
  if (!(await daemon.auth())) { await daemon.stop(); throw new Error("Qoder 浏览器登录不可用"); }
  browserDaemon = daemon;
  return daemon;
}

async function closeEphemeralQuery(): Promise<void> {
  liveWriteQuery?.close();
  liveWriteQuery = null;
  const daemon = browserDaemon;
  browserDaemon = null;
  try { await daemon?.stop(); } catch { /* adapter 核对进程退出 */ }
}

/** QoderCliInitializationError.result 携带的结构终态证据。 */
interface StructuredFailure {
  readonly subtype: string;
  readonly isError: boolean;
  readonly errors: readonly string[];
}

function structuredFailure(error: unknown): StructuredFailure | null {
  if (error === null || typeof error !== "object") return null;
  const result = (error as Record<string, unknown>)["result"];
  if (result === null || typeof result !== "object" || Array.isArray(result)) return null;
  const record = result as Record<string, unknown>;
  const subtype = record["subtype"];
  if (typeof subtype !== "string" || subtype.length === 0) return null;
  const rawErrors = record["errors"];
  return {
    subtype,
    isError: record["is_error"] !== false,
    errors: Array.isArray(rawErrors)
      ? rawErrors.filter((item): item is string => typeof item === "string" && item.length > 0).slice(0, 8)
      : [],
  };
}

function send(report: QoderWorkerReport): void {
  process.stdout.write(`${encodeQoderReport(report)}\n`);
}

/**
 * 平台 hooks → 审计报告（OC-10-04）。
 *
 * 只描述观测到的事实，不合成平台没给的 verdict：
 * - `permission_request`：真的问过接入方（auto 模式下不该出现）；
 * - `permission_denied`：平台拒绝，`denial_reason` 原样上报；
 * - `post_tool` / `post_tool_failure`：执行真的发生了，据此判断「谁放行的」。
 *
 * 字段来源（易错点，别退回）：
 * - **`tool_use_id` 不一定在 input 里**：`PermissionRequestHookInput` 没有这个字段，
 *   编号由 hook 第二参数提供，必须用 `fallbackToolUseId` 兜底，否则同名工具的多次
 *   请求在审计里全是 null、无法关联；
 * - `post_tool_failure` 的 `error`／`is_interrupt` 是失败详情与中断标记，不能丢。
 *
 * 决定来源只在 `platform_auto` 下区分 `platform_native`（无回调就执行）与
 * `callback`（执行前有接入方决定）；`operator` 模式一律记 `unknown`，
 * 因为只读工具本来就不进回调（CodeBuddy 实测），不能据此反推。
 */
function boundedText(value: unknown, max = POLICY_REASON_MAX_CHARS): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value;
  return trimmed.length > 0 ? trimmed.slice(0, max) : null;
}

function reportPolicyAudit(
  runId: string,
  phase: PolicyAuditPhase,
  input: Record<string, unknown>,
  fallbackToolUseId: string | null,
  autoMode: boolean,
  callbackToolUseIds: ReadonlySet<string>,
  policyVersion: string,
): void {
  const toolName = typeof input["tool_name"] === "string" ? input["tool_name"] : "unknown";
  // input 里的编号优先；缺失时用 hook 第二参数（PermissionRequest 只有这条来源）。
  const toolUseId = boundedText(input["tool_use_id"], 256) ?? fallbackToolUseId;
  const reasonText = boundedText(input["denial_reason"]);
  const errorText = boundedText(input["error"]);
  const interrupted = typeof input["is_interrupt"] === "boolean" ? input["is_interrupt"] : null;
  const decisionSource =
    phase === "permission_request"
      ? ("callback" as const)
      : phase === "permission_denied"
        ? autoMode
          ? ("platform_native" as const)
          : ("callback" as const)
        : phase === "post_tool" || phase === "post_tool_failure"
          ? autoMode
            ? toolUseId !== null && callbackToolUseIds.has(toolUseId)
              ? ("callback" as const)
              : ("platform_native" as const)
            : ("unknown" as const)
          : ("unknown" as const);
  let argumentsPreview: string | undefined;
  if (phase === "pre_tool") {
    try {
      const text = JSON.stringify(input["tool_input"]) ?? "";
      argumentsPreview = text.slice(0, 256);
    } catch {
      argumentsPreview = undefined;
    }
  }
  send({
    kind: "policy_audit",
    runId,
    phase,
    toolName,
    toolUseId,
    decisionSource,
    reasonText,
    policyVersion,
    ...(errorText === null ? {} : { errorText }),
    ...(interrupted === null ? {} : { interrupted }),
    ...(argumentsPreview === undefined ? {} : { argumentsPreview }),
  });
}

function fail(message: string): never {
  send({ kind: "worker_error", message, fatal: true });
  process.exit(1);
}

if (executable === null || stateDir === null || cwd === null) {
  fail("缺少 --executable/--state-dir/--cwd 参数");
}

fs.mkdirSync(stateDir, { recursive: true });

type ApprovalDecisionFrame = Extract<QoderWorkerCommand, { kind: "approval_decision" }>;
const pendingApprovals = new Map<string, (decision: ApprovalDecisionFrame) => void>();
let activeQuery: QdQuery | null = null;
let activeRunAbort: AbortController | null = null;

async function awaitApproval(approval: Extract<QoderWorkerReport, { kind: "approval_requested" }>, signal?: AbortSignal): Promise<ApprovalDecisionFrame> {
  const approvalId = approval.approvalId;
  const onAbort = (): void => pendingApprovals.get(approvalId)?.({ kind: "approval_decision", approvalId, decision: "channel_lost" });
  try {
    return await new Promise((resolve) => {
      pendingApprovals.set(approvalId, resolve);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted === true) onAbort();
      else send(approval);
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    pendingApprovals.delete(approvalId);
  }
}

function reportOwnedPids(): void {
  const table = listProcessTable();
  const children = table.filter((row) => row.ppid === process.pid).map((row) => row.pid);
  if (children.length > 0) send({ kind: "owned_pids", pids: children });
}

const ownedTimer = setInterval(() => {
  reportOwnedPids();
}, 2_000);
ownedTimer.unref();

/** 读取私有认证文件。文件内容约定为 {"accessToken": "..."}；只进 worker 内存。 */
function loadAuthToken(file: string | null): string | null {
  if (file === null) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const token = parsed["accessToken"];
    return typeof token === "string" && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

function hasBaselinePermissionRuntime(): boolean {
  try {
    return execFileSync(executable!, ["--version"], {
      encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "ignore"],
    }).trim() === QODER_PINNED_CLI_VERSION;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const sdk = (await import(sdkModuleId)) as unknown as QdSdkModule;
  if (typeof sdk.query !== "function" || typeof sdk.accessToken !== "function") {
    fail("SDK 模块未导出 query()/accessToken()");
  }
  if (authFile !== null && loadAuthToken(authFile) === null) {
    fail("认证文件不存在或不含 accessToken 字段");
  }
  if (liveSessionPreview && !nativeEditPreview) fail("Qoder 会话续接需要原生文件变更预览");
  if (ephemeral && (authMode !== "cli-login" || !hasBaselinePermissionRuntime())) {
    fail("Qoder 预览要求锁定的 CLI 版本及已有登录");
  }

  send({ kind: "ready", workerProtocol: 1, sdkVersion: null, cliVersionObserved: null });

  const stdin = createInterface({ input: process.stdin, crlfDelay: Infinity });
  stdin.on("close", () => {
    void shutdown("stdin_closed");
  });
  stdin.on("line", (line) => {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (typeof value["kind"] !== "string") return;
    void handleCommand(value as unknown as QoderWorkerCommand).catch((error) => {
      send({ kind: "worker_error", message: error instanceof Error ? error.message : String(error), fatal: false });
    });
  });

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

async function handleCommand(command: QoderWorkerCommand): Promise<void> {
  if (command.kind === "shutdown") {
    await shutdown("requested");
    return;
  }
  if (command.kind === "approval_decision") {
    pendingApprovals.get(command.approvalId)?.(command);
    return;
  }
  if (command.kind === "interrupt" || command.kind === "cancel") {
    if (ephemeral) activeRunAbort?.abort();
    try {
      const ack = await activeQuery?.interrupt();
      const uuids = Array.isArray(ack)
        ? ack.map((entry) => (entry !== null && typeof entry === "object" ? String((entry as { uuid?: unknown }).uuid ?? "") : "")).filter((v) => v.length > 0)
        : [];
      if (command.kind === "interrupt") {
        send({ kind: "interrupt_ack", runId: command.runId, queuedMessageUuids: uuids });
      }
    } catch {
      /* 中断失败由 outcome/超时路径收敛 */
    }
    if (command.kind === "cancel") activeRunAbort?.abort();
    return;
  }
  if (command.kind === "run") {
    await runTurn(command);
  }
}

async function runTurn(command: Extract<QoderWorkerCommand, { kind: "run" }>): Promise<void> {
  const sdk = (await import(sdkModuleId)) as unknown as QdSdkModule;
  /**
   * 本轮策略（OC-10-04）。adapter 总是下发；缺省按 operator + worker 内置名单，
   * 避免旧调用方（或缺字段的协议帧）退化成「没有执行前限制」。
   */
  const policy = command.policy ?? {
    mode: "operator" as const,
    disallowedTools: [...QODER_REVIEW_DISALLOWED_TOOLS],
    auditHooks: true,
    policyVersion: "oc10-native-v1:qoder:operator",
  };
  const autoMode = policy.mode === "platform_auto";
  // Auto skips operator callbacks. Its baseline evidence does not extend to a
  // different runtime just because that runtime can answer a catalog query.
  if (autoMode && !hasBaselinePermissionRuntime()) {
    send({ kind: "dispatch", runId: command.runId, accepted: false, messageId: null });
    send({ kind: "outcome", runId: command.runId, subtype: "error_during_execution", isError: true,
      resultText: null, errors: [], stopReason: "backend_error", terminalReason: null,
      usage: null, modelUsageKeys: [], numTurns: 0,
      failureCode: "PROFILE_NOT_ALLOWED", failureMessage: "Qoder 平台自动审批缺少该运行时的行为验证" });
    return;
  }
  const abort = new AbortController();
  activeRunAbort = abort;
  let live = liveWriteQuery;
  let nativePolicyConfirmed = live?.sessionId != null;
  let toolSessionId = live?.sessionId ?? null;
  let nativeFailure: { failureCode: string; failureMessage: string } | null = null;
  /** 本轮发生过接入方回调的 toolUseID：用来区分「平台放行」与「回调放行」。 */
  const callbackToolUseIds = new Set<string>();
  const nativePreflights = new Map<string, NonNullable<ReturnType<typeof prepareNativeChange>>>();
  const approvedEdits = new Map<string, SdkNativeEditRequest>();
  let fallbackWarningSent = false;
  const hook: TurnCallbacks["hook"] = async (phase, input, toolUseId) => {
    try {
      if (input !== null && typeof input === "object" && !Array.isArray(input)) {
        // 第二参数是 PermissionRequest 唯一的工具调用编号来源（input 里没有该字段）。
        const fallback = typeof toolUseId === "string" && toolUseId.length > 0 ? toolUseId.slice(0, 256) : null;
        reportPolicyAudit(
          command.runId,
          phase,
          input,
          fallback,
          autoMode,
          callbackToolUseIds,
          policy.policyVersion,
        );
      }
    } catch {
      // 审计失败不能影响工具执行；hooks 只观测。
    }
    const tool = input["tool_name"];
    const id = input["tool_use_id"] ?? toolUseId;
    if (phase === "post_tool" && tool === "Edit" && typeof id === "string" && input["session_id"] === toolSessionId) {
      const edit = approvedEdits.get(id);
      if (edit !== undefined) {
        let exact = false;
        try {
          exact = nativeWriteBaseline(edit.input.file_path, OPERATION_LIMITS.maxContentBytes)?.content === edit.expectedContent;
        } catch { /* The approved target must still be an ordinary text file. */ }
        if (exact) approvedEdits.delete(id);
        else {
          nativeFailure ??= { failureCode: "BACKEND_PROTOCOL_MISMATCH", failureMessage: "Qoder Edit 的文件内容与审批不符" };
          abort.abort();
        }
      }
    }
    if (phase !== "pre_tool" || !nativeEditPreview) return {};
    const parameters = input["tool_input"];
    if (!abort.signal.aborted && nativePolicyConfirmed && (live === null || input["session_id"] === live.sessionId)) {
      if (tool === "Read" && nativeReadAllowed(parameters, cwd!)) return {};
      if (tool === "Edit" && (toolSessionId === null || input["session_id"] !== toolSessionId)) {
        return denyWriteHook("Qoder Edit 缺少当前会话关联");
      }
      const prepared = prepareNativeChange(tool, parameters);
      if (prepared !== null) {
        if (live !== null || tool === "Bash" || tool === "Edit") {
          if (typeof id !== "string" || id.trim().length === 0 || id.length > 256) return denyWriteHook("Qoder 缺少本轮调用编号");
          const prior = nativePreflights.get(id);
          if (prior !== undefined && (prior.argumentsText !== prepared.argumentsText || prior.baselineIdentity !== prepared.baselineIdentity)) {
            return denyWriteHook("同次工具调用的参数或文件基线已变化");
          }
          nativePreflights.set(id, prepared);
        }
        return { hookSpecificOutput: {
          hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "文件变更须逐次经桥接审批",
        } };
      }
    }
    return denyWriteHook("写入预览只访问当前会话副本内批准的文本");
  };
  let resultObserved = false;
  let inputUnsupported = false;
  let resultFields: {
    subtype: string | null;
    isError: boolean;
    errors: readonly string[];
    resultText: string | null;
    usage: { inputTokens: number | null; outputTokens: number | null } | null;
    modelUsageKeys: string[];
    numTurns: number | null;
    stopReason: string | null;
    terminalReason: string | null;
  } | null = null;
  let reportedSession = false;
  let observedFromAssistant = false;
  /** SDK 迭代抛出的异常：结构终态证据按 subtype 映射，无证据保持 unknown。 */
  let iterationError: string | null = null;
  let iterationFailure: StructuredFailure | null = null;

  const deadlineTimer = setTimeout(() => {
    if (ephemeral) abort.abort();
    void (async () => {
      try { await activeQuery?.interrupt(); } catch { /* 收敛走 outcome */ }
    })();
  }, Math.max(1_000, Date.parse(command.deadlineAt) - Date.now()));
  deadlineTimer.unref();

  const canUseTool: TurnCallbacks["canUseTool"] = async (toolName, input, options) => {
    if (nativeEditPreview) {
      const id = options.toolUseID;
      const stopped = (): boolean => abort.signal.aborted || options.signal?.aborted === true ||
        Date.now() >= Date.parse(command.deadlineAt);
      if (toolName === "Read" && nativePolicyConfirmed && !stopped() && nativeReadAllowed(input, cwd!)) {
        return { behavior: "allow" };
      }
      if (!nativePolicyConfirmed || stopped() ||
        typeof id !== "string" || id.trim().length === 0 || id.length > 256 || callbackToolUseIds.has(id)) {
        return { behavior: "deny", message: "原生文件变更要求已确认的策略和唯一调用编号" };
      }
      callbackToolUseIds.add(id);
      const prepared = prepareNativeChange(toolName, input);
      if (prepared === null) return { behavior: "deny", message: "原生文件变更仅接受已启用的工具和完整副本参数" };
      const checked = nativePreflights.get(id);
      if ((live !== null || toolName === "Bash" || toolName === "Edit") && (checked?.argumentsText !== prepared.argumentsText ||
        checked.baselineIdentity !== prepared.baselineIdentity)) {
        return { behavior: "deny", message: "工具回调与执行前核对的文件或参数不一致" };
      }
      const reply = await awaitApproval({
        kind: "approval_requested", runId: command.runId, approvalId: `qda_${command.runId}_${id}`,
        toolName, toolCallId: id, attemptId: command.attemptId, argumentsText: prepared.argumentsText,
        targetPaths: [prepared.targetPath], requestKind: "tool_permission",
      }, abort.signal);
      if (reply.decision === "deny") {
        nativeFailure ??= { failureCode: "APPROVAL_DENIED", failureMessage: `Qoder 原生 ${toolName} 的审批已拒绝` };
        return { behavior: "deny", message: "approval denied", toolUseID: id };
      }
      const expiry = Date.parse(reply.expiresAt ?? "");
      const current = prepareNativeChange(toolName, input);
      if (reply.decision !== "allow_once" || stopped() || !Number.isFinite(expiry) || Date.now() >= expiry ||
        current?.argumentsText !== prepared.argumentsText || current.baselineIdentity !== prepared.baselineIdentity) {
        nativeFailure ??= { failureCode: "APPROVAL_EXPIRED", failureMessage: `Qoder ${toolName} 的审批期限、任务或目标已变化` };
        return { behavior: "deny", message: "文件变更审批已失效", toolUseID: id };
      }
      if ("expectedContent" in prepared) approvedEdits.set(id, prepared);
      return { behavior: "allow", updatedInput: prepared.input, toolUseID: id };
    }
    if (options.toolUseID !== undefined) callbackToolUseIds.add(options.toolUseID);
    if (autoMode && !fallbackWarningSent) {
      // 配了 platform_auto 却仍进回调：平台没按 auto 运行（版本差异／策略不生效）。
      // 不静默当成「全部允许」，继续走人工审批，并把降级事实写进审计。
      fallbackWarningSent = true;
      send({
        kind: "policy_warning",
        runId: command.runId,
        code: "native_policy_fallback",
        message: "配置为 platform_auto 但平台仍调用接入方回调；已按 operator 路径处理，未静默放行",
      });
    }
    if (isReviewHardDenied(toolName)) {
      return { behavior: "deny", message: "review profile 禁止该工具" };
    }
    if (toolName === "AskUserQuestion") {
      // 事实提问不是授权：走产品既有的「不支持输入」有界停止，不占用审批队列。
      if (!inputUnsupported) {
        inputUnsupported = true;
        send({
          kind: "input_requested",
          runId: command.runId,
          schema: { kind: "text", question: "后端要求补充信息（本项不支持自动回答）", options: [] },
        });
        void activeQuery?.interrupt();
      }
      return { behavior: "deny", message: "本项不支持事实输入" };
    }
    const approvalId = `qda_${options.toolUseID ?? `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`}`;
    let argumentsText: string;
    try {
      argumentsText = JSON.stringify(input) ?? "";
    } catch {
      argumentsText = String(input);
    }
    const targetPaths: string[] = [];
    for (const key of ["file_path", "path", "notebook_path", "filePath"]) {
      const value = input[key];
      if (typeof value === "string") targetPaths.push(value);
    }
    const reply = await awaitApproval({
      kind: "approval_requested",
      runId: command.runId,
      approvalId,
      toolName,
      toolCallId: options.toolUseID ?? approvalId,
      attemptId: command.attemptId,
      argumentsText: argumentsText.slice(0, 4_096),
      targetPaths: targetPaths.slice(0, 16),
      requestKind: "tool_permission",
    }, ephemeral ? abort.signal : undefined);
    const { decision } = reply;
    if (decision === "allow_once") return { behavior: "allow" };
    return { behavior: "deny", message: decision === "deny" ? "operator denied" : `approval ${decision}` };
  };

  // credential-file：token 只在 worker 内存；未配置认证文件时传占位 token——
  // CLI 会在首次推理前校验并返回结构化错误（fake 也不启动真实网络）。
  const authToken = loadAuthToken(authFile) ?? "oc09-unconfigured-placeholder";

  let query: QdQuery;
  try {
    if (ephemeral && command.resume !== null) throw new Error("Qoder 预览无法从其它 worker 恢复");
    if (nativeEditPreview && autoMode) throw new Error("原生文件变更要求 operator 审批");
    const callbacks: TurnCallbacks = {
      canUseTool,
      hook,
      stderr: (data) => send({ kind: "event", runId: command.runId, type: "stderr", text: data.slice(-2_000) }),
    };
    if (live !== null && (browserDaemon?.state !== "ready" || live.model !== command.model)) {
      throw new Error("Qoder 原会话或模型不可续接");
    }
    const daemon = authMode === "cli-login" ? await loggedInDaemon(sdk) : null;
    const options = {
      ...(daemon === null ? { pathToQoderCLIExecutable: executable, auth: sdk.accessToken(authToken), env: { QODER_SKIP_DOWNLOAD: "1" } } : { daemon }),
      cwd,
      settingSources: [],
      extraArgs: { "config-dir": stateDir },
      ...(ephemeral ? { persistSession: false } : {}),
      ...(nativeEditPreview ? { tools: nativeEditTools } : {}),
      // OC-10-04：模式由已验证配置驱动；缺省仍是 default（行为与 OC-09 一致）。
      permissionMode: autoMode ? "auto" : "default",
      includePartialMessages: false,
      model: command.model,
      ...(command.resume !== null ? { resume: command.resume } : {}),
      // auto 下 canUseTool 不被调用，执行前限制只剩这一层：恒非空。
      disallowedTools: nativeEditPreview ? policy.disallowedTools.filter((tool) => !nativeEditTools.includes(tool)) : [...policy.disallowedTools],
      strictMcpConfig: true,
      mcpServers: {},
    };
    if (liveSessionPreview) {
      live = liveWriteQuery ??= new LiveWriteQuery(sdk, command.model, options);
      live.beginTurn(command.prompt, callbacks, abort.signal);
      query = live.query;
    } else {
      query = sdk.query({
        prompt: command.prompt,
        options: { ...options, ...sdkCallbacks(callbacks, policy.auditHooks || nativeEditPreview), abortController: abort },
      });
    }
    if (typeof query?.[Symbol.asyncIterator] !== "function" || typeof query.interrupt !== "function") {
      throw new TypeError("Qoder SDK query 接口不兼容");
    }
  } catch {
    clearTimeout(deadlineTimer);
    abort.abort();
    if (ephemeral) await closeEphemeralQuery();
    activeRunAbort = null;
    send({ kind: "dispatch", runId: command.runId, messageId: null, accepted: false });
    send({ kind: "outcome", runId: command.runId, subtype: "error_during_execution", isError: true,
      resultText: null, errors: ["Qoder 登录或会话初始化失败"], stopReason: "backend_error", terminalReason: null,
      usage: null, modelUsageKeys: [], numTurns: 0 });
    return;
  }
  activeQuery = query;

  try {
    for await (const message of live?.messages ?? query) {
      if (abort.signal.aborted) break;
      const type = message["type"];
      const sessionId = message["session_id"];
      if (live !== null && live.sessionId !== null && typeof sessionId === "string" && sessionId !== live.sessionId) {
        nativeFailure = { failureCode: "BACKEND_PROTOCOL_MISMATCH", failureMessage: "Qoder 流中的原生会话 ID 已变化" };
        abort.abort();
        break;
      }
      if (type === "system" && message["subtype"] === "init") {
        if (nativeEditPreview) {
          const tools = message["tools"];
          const mcp = message["mcp_servers"];
          const mode = message["permissionMode"] ?? message["permission_mode"];
          nativePolicyConfirmed = Array.isArray(tools) && tools.length === nativeEditTools.length &&
            nativeEditTools.every((tool) => tools.includes(tool)) &&
            (mcp === undefined || (Array.isArray(mcp) && mcp.length === 0)) && (mode === undefined || mode === "default") &&
            (live === null || (typeof sessionId === "string" && sessionId.length > 0));
          if (!nativePolicyConfirmed) {
            nativeFailure = { failureCode: "PROFILE_NOT_ALLOWED", failureMessage: "Qoder 运行时未确认文件工具策略" };
            abort.abort();
            break;
          }
          if (typeof sessionId === "string") toolSessionId = sessionId;
          if (live !== null && typeof sessionId === "string") live.sessionId = sessionId;
        }
        if (!reportedSession && typeof message["session_id"] === "string") {
          reportedSession = true;
          send({
            kind: "session",
            backendSessionId: message["session_id"],
            cliVersion: typeof message["qodercli_version"] === "string" ? message["qodercli_version"] : null,
            protocolVersion: typeof message["protocol_version"] === "string" ? message["protocol_version"] : null,
            modelReported: typeof message["model"] === "string" ? message["model"] : null,
            toolsCount: Array.isArray(message["tools"]) ? message["tools"].length : null,
          });
        }
        continue;
      }
      if (type === "user" && typeof message["uuid"] === "string") {
        send({ kind: "dispatch", runId: command.runId, messageId: message["uuid"], accepted: true });
        continue;
      }
      if (type === "assistant") {
        const inner = message["message"] as Record<string, unknown> | undefined;
        const model = observedModelFromAssistant(inner as { model?: unknown } | undefined);
        if (model !== null) {
          observedFromAssistant = true;
          send({ kind: "observed_model", runId: command.runId, model });
        }
        const content = Array.isArray(inner?.["content"]) ? (inner?.["content"] as readonly unknown[]) : [];
        const text = assistantText(content);
        if (text.length > 0) {
          send({ kind: "event", runId: command.runId, type: "message", text: text.slice(0, 4_000), final: false });
        }
        for (const block of content) {
          if (block !== null && typeof block === "object" && !Array.isArray(block)) {
            const record = block as Record<string, unknown>;
            if (record["type"] === "tool_use" && typeof record["name"] === "string") {
              send({
                kind: "event",
                runId: command.runId,
                type: "tool",
                text: "",
                tool: {
                  toolCallId: typeof record["id"] === "string" ? record["id"] : "unknown",
                  toolName: record["name"],
                  phase: "requested",
                  summary: toolSummary(record["name"], record["input"]),
                },
              });
            }
          }
        }
        continue;
      }
      if (type === "result") {
        if (live !== null && (typeof sessionId !== "string" || sessionId !== live.sessionId)) {
          nativeFailure = { failureCode: "BACKEND_PROTOCOL_MISMATCH", failureMessage: "Qoder 终态缺少当前原生会话证据" };
          abort.abort();
          break;
        }
        resultObserved = true;
        const subtype = typeof message["subtype"] === "string" ? message["subtype"] : null;
        const modelUsage = message["modelUsage"] as Record<string, unknown> | undefined;
        resultFields = {
          subtype,
          isError: message["is_error"] === true,
          errors: Array.isArray(message["errors"]) ? (message["errors"] as string[]).slice(0, 8).map(String) : [],
          resultText: typeof message["result"] === "string" ? message["result"] : null,
          usage: (() => {
            const usage = message["usage"] as Record<string, unknown> | undefined;
            if (usage === undefined) return null;
            const num = (v: unknown) => (typeof v === "number" ? v : null);
            return { inputTokens: num(usage["input_tokens"]), outputTokens: num(usage["output_tokens"]) };
          })(),
          modelUsageKeys: modelUsage !== undefined && modelUsage !== null ? Object.keys(modelUsage).slice(0, 8) : [],
          numTurns: typeof message["num_turns"] === "number" ? message["num_turns"] : null,
          stopReason: typeof message["stop_reason"] === "string" ? message["stop_reason"] : null,
          terminalReason: typeof message["terminal_reason"] === "string" ? message["terminal_reason"] : null,
        };
        if (typeof message["session_id"] === "string" && !reportedSession) {
          reportedSession = true;
          send({ kind: "session", backendSessionId: message["session_id"], cliVersion: null, protocolVersion: null, modelReported: null, toolsCount: null });
        }
        break;
      }
    }
  } catch (error) {
    iterationError = error instanceof Error ? error.message : String(error);
    iterationFailure = structuredFailure(error);
    send({
      kind: "worker_error",
      message: `query 迭代异常: ${iterationError}`,
      fatal: false,
    });
  } finally {
    clearTimeout(deadlineTimer);
    live?.endTurn();
  }

  // 结构化终态（QoderCliInitializationError.result）保留 subtype/errors；
  // 无结构终态的传输/读取异常保持 unknown，不冒充确定失败。
  const structuredIteration: StructuredFailure | null = resultObserved ? null : iterationFailure;
  const outcome = mapQdOutcome(
    resultObserved
      ? {
          subtype: resultFields?.subtype ?? null,
          isError: resultFields?.isError ?? true,
          errors: resultFields?.errors ?? [],
          resultObserved: true,
        }
      : structuredIteration !== null
        ? {
            subtype: structuredIteration.subtype,
            isError: structuredIteration.isError,
            errors: structuredIteration.errors,
            resultObserved: true,
          }
        : { subtype: null, isError: true, errors: [], resultObserved: false },
  );
  // observedModel 后备：只在 assistant 消息未给出本轮身份时使用 modelUsageKeys。
  const usageModel = observedFromAssistant ? null : observedModelFromUsageKeys(resultFields?.modelUsageKeys ?? []);
  if (usageModel !== null) send({ kind: "observed_model", runId: command.runId, model: usageModel });

  const outcomeSubtype: "success" | "error_during_execution" | "error_max_turns" | "error_max_budget_usd" | "unknown" =
    structuredIteration !== null
      ? (structuredIteration.subtype as typeof outcomeSubtype)
      : resultObserved && outcome.kind !== "unknown"
        ? ((resultFields?.subtype ?? "unknown") as typeof outcomeSubtype)
        : "unknown";
  const baseStopReason = resultObserved || structuredIteration !== null ? outcome.stopReason : null;
  if (nativeEditPreview && !nativePolicyConfirmed && outcome.kind === "completed") {
    nativeFailure ??= { failureCode: "PROFILE_NOT_ALLOWED", failureMessage: "Qoder 未提供运行时文件工具策略" };
  }
  if (approvedEdits.size > 0 && outcome.kind === "completed") {
    nativeFailure ??= { failureCode: "BACKEND_PROTOCOL_MISMATCH", failureMessage: "Qoder 未确认已批准的 Edit 写入结果" };
  }
  if (ephemeral && (live === null || !resultObserved || outcome.kind !== "completed" || nativeFailure !== null || abort.signal.aborted)) {
    await closeEphemeralQuery();
  }
  activeQuery = null;
  activeRunAbort = null;
  send({
    kind: "outcome",
    runId: command.runId,
    subtype: outcomeSubtype,
    isError: nativeFailure !== null || inputUnsupported || outcome.kind !== "completed",
    resultText: resultFields?.resultText ?? null,
    errors: inputUnsupported
      ? ["后端要求事实输入，本项不支持自动回答"]
      : structuredIteration !== null
        ? structuredIteration.errors
        : resultObserved
          ? outcome.kind === "unknown" && resultFields === null
            ? ["无结构化终态"]
            : (resultFields?.errors ?? [])
          : [`SDK 执行异常: ${iterationError ?? "unknown"}`],
    stopReason: baseStopReason === "turn_complete" || baseStopReason === "output_limit" || baseStopReason === "backend_error" || baseStopReason === "aborted" || baseStopReason === "refusal" || baseStopReason === "tool_calls_pending" ? baseStopReason : baseStopReason === null ? null : `unknown:${String(baseStopReason)}`,
    terminalReason: resultFields?.terminalReason ?? null,
    usage: resultFields?.usage ?? null,
    modelUsageKeys: resultFields?.modelUsageKeys ?? [],
    numTurns: resultFields?.numTurns ?? null,
    ...(nativeFailure ?? (inputUnsupported
      ? { failureCode: "INPUT_REQUIRED_UNSUPPORTED", failureMessage: "后端要求事实输入，本项不支持自动回答" }
      : {})),
  });
}

async function shutdown(_reason: string): Promise<void> {
  const query = activeQuery ?? liveWriteQuery?.query;
  activeRunAbort?.abort();
  liveWriteQuery?.close();
  try {
    await query?.interrupt();
    await query?.return?.();
  } catch {
    /* 收尾尽力而为；daemon 侧按进程树回收 */
  }
  clearInterval(ownedTimer);
  await closeEphemeralQuery();
  try {
    const children = listProcessTable().filter((row) => row.ppid === process.pid);
    for (const child of children) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        /* ESRCH：已退出 */
      }
    }
  } catch {
    /* 进程表读不到时依赖 daemon 侧回收 */
  }
  process.exit(0);
}

void main().catch((error) => {
  fail(`worker 初始化失败: ${error instanceof Error ? error.message : String(error)}`);
});
void path;
