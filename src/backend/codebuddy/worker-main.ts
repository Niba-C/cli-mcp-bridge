#!/usr/bin/env node
/**
 * CodeBuddy 受管 SDK worker（OC-09-03）。
 *
 * daemon 以独占子进程方式启动本文件；worker 是产品里唯一 import
 * @tencent-ai/agent-sdk 的代码。职责：
 * - 按 daemon 的 run 命令驱动 SDK query()（绑定本机受控 CLI、隔离状态目录）；
 * - 把 SDK 消息映射为 protocol.ts 的 WorkerReport 写到 stdout；
 * - canUseTool → review 硬拒绝优先，其余上报 daemon 审批队列并等待决定；
 * - 观察自身子进程（CLI/工具后代）并上报归属；
 * - interrupt/cancel/shutdown 的有界执行。
 *
 * 测试注入：--sdk-module 指向实现了同表面的 fake 模块（真实子进程边界不变）。
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  decodeWorkerCommand,
  encodeWorkerReport,
  CODEBUDDY_STEER_MAX_CHARS,
  CODEBUDDY_STEER_TIMEOUT_MS,
  type WorkerCommand,
  type WorkerReport,
} from "./protocol.ts";
import {
  assistantText,
  isReviewHardDenied,
  mapCbOutcome,
  observedModelFromAssistant,
  toolSummary,
  CODEBUDDY_REVIEW_DISALLOWED_TOOLS,
} from "./mapping.ts";
import {
  codebuddyNativeWritePolicy,
  confirmsCodebuddyNativeWritePolicy,
  isCodebuddyNativeWriteMode,
  describeCodebuddyNativeWritePolicy,
} from "./native-write.ts";
import { CodebuddyNativeTurn, nativeHookDecision } from "./native-turn.ts";
import { listProcessTable } from "../../core/proc.ts";
import { reserveLoopbackPort } from "../sdk-env.ts";
import { POLICY_REASON_MAX_CHARS, type PolicyAuditPhase } from "../../contracts/execution-policy.ts";
import { MAX_VISIBLE_NATIVE_ARGUMENTS } from "../native-write.ts";
import { codebuddyReviewPath } from "./review-read.ts";
import { isAnswerRepresentable, type InputAnswer, type QuestionSchema } from "../../contracts/input.ts";
import { codebuddyQuestions } from "./questions.ts";

const args = process.argv.slice(2);
const flag = (name: string): string | null => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? (args[i + 1] ?? null) : null;
};

const sdkModuleId = flag("sdk-module");
const executable = flag("executable");
const bindingDir = flag("exe-binding");
const stateDir = flag("state-dir");
const cwd = flag("cwd");
const nativeMode = flag("native-write-mode");
const nativePolicy = isCodebuddyNativeWriteMode(nativeMode) ? codebuddyNativeWritePolicy(nativeMode) : null;
const expectedCliVersion = flag("native-expected-cli-version") ?? undefined;
const nativeFixturePort = flag("native-fixture-port");
const controlledPatch = args.includes("--controlled-patch");

interface SdkQuery {
  connect(): Promise<void>;
  [Symbol.asyncIterator](): AsyncGenerator<Record<string, unknown>, void, unknown>;
  interrupt(): Promise<void>;
  return?(): Promise<unknown>;
  /** SDK 0.3.291 exposes this transport in its runtime object, but not in Query's declarations. */
  readonly transport?: {
    sendControlRequest(request: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>>;
  };
}

interface SdkModule {
  query(params: {
    prompt?: string;
    options?: Record<string, unknown>;
  }): SdkQuery;
}

/** SDK 迭代异常携带的结构终态证据（ExecutionError 的 errors/subtype）。 */
interface StructuredFailure {
  readonly subtype: string;
  readonly errors: readonly string[];
}

function structuredFailure(error: unknown): StructuredFailure | null {
  if (error === null || typeof error !== "object") return null;
  const record = error as Record<string, unknown>;
  const subtype = record["subtype"];
  if (typeof subtype !== "string" || subtype.length === 0) return null;
  const rawErrors = record["errors"];
  if (!Array.isArray(rawErrors)) return null;
  return {
    subtype,
    errors: rawErrors.filter((item): item is string => typeof item === "string" && item.length > 0).slice(0, 8),
  };
}

function send(report: WorkerReport): void {
  process.stdout.write(`${encodeWorkerReport(report)}\n`);
}

/**
 * 平台 hooks → 审计报告（OC-10-04）。与 Qoder 侧同语义、独立实现：
 * 只记录观测到的事实，不合成平台没给的 verdict；hooks 一律返回 `{}`，不参与决策。
 *
 * 两个易错点与 Qoder 侧一致：`PermissionRequest` 的 `tool_use_id` 只能来自 hook
 * 第二参数；`PostToolUseFailure` 的 `error`／`is_interrupt` 必须透传。
 */
function boundedText(value: unknown, max = POLICY_REASON_MAX_CHARS): string | null {
  if (typeof value !== "string") return null;
  return value.length > 0 ? value.slice(0, max) : null;
}

function reportPolicyAudit(
  runId: string,
  phase: PolicyAuditPhase,
  input: Record<string, unknown>,
  fallbackToolUseId: string | null,
  autoMode: boolean,
  callbackToolUseIds: ReadonlySet<string>,
  policyVersion: string,
  redact: boolean,
  nativeReason?: string,
): void {
  const toolName = typeof input["tool_name"] === "string" ? input["tool_name"] : "unknown";
  // input 里的编号优先；缺失时用 hook 第二参数（PermissionRequest 只有这条来源）。
  const toolUseId = boundedText(input["tool_use_id"], 256) ?? fallbackToolUseId;
  const reasonText = redact ? nativeReason ?? null : boundedText(input["denial_reason"]);
  const errorText = redact ? null : boundedText(input["error"]);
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
  if (phase === "pre_tool" && !redact) {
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

if (executable === null || bindingDir === null || stateDir === null || cwd === null) {
  fail("缺少 --executable/--exe-binding/--state-dir/--cwd 参数");
}

// SDK 0.3.291 只对 .exe 后缀走 directExecute（原生二进制 + 纯净参数）；
// 受控绑定目录里的符号链接指向配置的本机 CLI，不使用 SDK 包内自带版本。
fs.mkdirSync(bindingDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });
const exeBinding = path.join(bindingDir, "codebuddy.exe");
try {
  fs.rmSync(exeBinding, { force: true });
  fs.symlinkSync(fs.realpathSync(executable), exeBinding);
} catch (error) {
  fail(`建立 .exe 绑定失败: ${error instanceof Error ? error.message : String(error)}`);
}

type ApprovalDecisionCommand = Extract<WorkerCommand, { kind: "approval_decision" }>;
const pendingApprovals = new Map<string, (decision: ApprovalDecisionCommand) => void>();
const pendingInputs = new Map<string, (answer: InputAnswer | "unsupported") => void>();
interface ActiveInteraction {
  readonly runId: string;
  readonly deadline: number;
  readonly stop: AbortController;
  sessionId: string | null;
}
let activeInteraction: ActiveInteraction | null = null;
let activeQuery: SdkQuery | null = null;
let activeRunAbort: AbortController | null = null;
// shutdown 由 SIGTERM/命令路径触发；不保留额外标志。

/** 自身子进程（CLI 及其后代线索）观察：daemon 据此记录归属并核对回收。 */
function reportOwnedPids(): void {
  const table = listProcessTable();
  const children = table.filter((row) => row.ppid === process.pid).map((row) => row.pid);
  if (children.length > 0) send({ kind: "owned_pids", pids: children });
}

const ownedTimer = setInterval(() => {
  reportOwnedPids();
}, 2_000);
ownedTimer.unref();

let sdk: SdkModule | null = null;

async function main(): Promise<void> {
  if (["--strict-native-write-approvals", "--native-write-contract-probe", "--native-delete-preview"].some((name) =>
      args.includes(name))) fail("CodeBuddy 原生变更缺少经过验收的工具权限与审批契约");
  if ((args.includes("--native-write-mode") && nativePolicy === null) ||
      (nativePolicy !== null && controlledPatch)) {
    fail("CodeBuddy 精确原生文件变更工具策略无效");
  }
  if (sdkModuleId === null) { fail("CodeBuddy 缺少已解析的系统 SDK 入口"); }
  sdk = (await import(sdkModuleId)) as unknown as SdkModule;
  if (typeof sdk.query !== "function") fail("SDK 模块未导出 query()");

  send({ kind: "ready", workerProtocol: 1, sdkVersion: null, cliVersionObserved: null });

  const stdin = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // 孤儿防御：daemon 死亡/关闭 stdin 时 worker 必须自我了断并回收 CLI 后代，
  // 否则父进程崩溃会遗留无主 SDK/CLI 进程。
  stdin.on("close", () => {
    void shutdown("stdin_closed");
  });
  stdin.on("line", (line) => {
    const command = decodeWorkerCommand(line);
    if (command === null) return;
    void handleCommand(command).catch((error) => {
      send({
        kind: "worker_error",
        message: error instanceof Error ? error.message : String(error),
        fatal: false,
      });
    });
  });

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

async function handleCommand(command: WorkerCommand): Promise<void> {
  if (command.kind === "shutdown") {
    await shutdown("requested");
    return;
  }
  if (command.kind === "approval_decision") {
    pendingApprovals.get(command.approvalId)?.(command);
    return;
  }
  if (command.kind === "input_answer") {
    if (activeInteraction?.runId === command.runId && !activeInteraction.stop.signal.aborted) {
      pendingInputs.get(command.requestId)?.(command.answer);
    }
    return;
  }
  if (command.kind === "steer") {
    const state = await steerQuery(command);
    send({ kind: "steer_result", runId: command.runId, requestId: command.requestId, state });
    return;
  }
  if (command.kind === "interrupt" || command.kind === "cancel") {
    if (activeInteraction?.runId !== command.runId) return;
    activeInteraction.stop.abort();
    if (nativePolicy !== null) activeRunAbort?.abort();
    try {
      await activeQuery?.interrupt();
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

async function steerQuery(
  command: Extract<WorkerCommand, { kind: "steer" }>,
): Promise<Extract<WorkerReport, { kind: "steer_result" }>["state"]> {
  const interaction = activeInteraction;
  if (interaction?.runId !== command.runId || interaction.sessionId === null ||
    interaction.stop.signal.aborted || Date.now() >= interaction.deadline) return "not_ready";
  const transport = activeQuery?.transport;
  if (typeof transport?.sendControlRequest !== "function") return "unsupported";
  if (typeof command.text !== "string" || !command.text.trim() || command.text.length > CODEBUDDY_STEER_MAX_CHARS) {
    return "unsupported";
  }
  try {
    // CLI stream-json steering buffers content for the current native turn. The SDK's ordinary
    // user-message stream has a different queue and cannot replace this control request.
    const receipt = await transport.sendControlRequest({
      subtype: "steer",
      session_id: interaction.sessionId,
      content_blocks: [{ type: "text", text: command.text }],
    }, Math.min(CODEBUDDY_STEER_TIMEOUT_MS, Math.max(1, interaction.deadline - Date.now())));
    if (receipt["session_id"] !== interaction.sessionId) return "unconfirmed";
    return receipt["steered"] === true ? "accepted" : "not_ready";
  } catch {
    return "unconfirmed";
  }
}

async function requestInput(
  interaction: ActiveInteraction,
  schema: QuestionSchema,
  toolSignal: AbortSignal | undefined,
): Promise<InputAnswer | "unsupported"> {
  const stop = interaction.stop.signal;
  if (stop.aborted || toolSignal?.aborted === true || Date.now() >= interaction.deadline) return "unsupported";
  const requestId = randomUUID();
  const cancel = (): void => pendingInputs.get(requestId)?.("unsupported");
  try {
    return await new Promise<InputAnswer | "unsupported">((resolve) => {
      pendingInputs.set(requestId, resolve);
      stop.addEventListener("abort", cancel, { once: true });
      toolSignal?.addEventListener("abort", cancel, { once: true });
      send({ kind: "input_requested", runId: interaction.runId, requestId, schema });
    });
  } finally {
    pendingInputs.delete(requestId);
    stop.removeEventListener("abort", cancel);
    toolSignal?.removeEventListener("abort", cancel);
  }
}

async function runTurn(command: Extract<WorkerCommand, { kind: "run" }>): Promise<void> {
  if ((controlledPatch && (command.policy?.mode !== "operator" || command.policy.auditHooks !== true)) ||
      (nativePolicy !== null && (activeInteraction !== null || !Number.isFinite(Date.parse(command.deadlineAt)) ||
        command.policy?.mode !== "operator" || command.policy.policyVersion !== nativePolicy.policyVersion))) {
    send({ kind: "dispatch", runId: command.runId, accepted: false, messageId: null });
    send({
      kind: "outcome", runId: command.runId, subtype: "error_during_execution", isError: true,
      errors: [], resultText: null, stopReason: "backend_error", usage: null, numTurns: null,
      failureCode: "PROFILE_NOT_ALLOWED", failureMessage: controlledPatch ? "CodeBuddy 受控补丁缺少 operator 策略"
        : "CodeBuddy 原生写入缺少受控 operator 策略",
    });
    return;
  }
  const abort = new AbortController();
  activeRunAbort = abort;
  const interaction: ActiveInteraction = {
    runId: command.runId, deadline: Date.parse(command.deadlineAt), stop: new AbortController(), sessionId: null,
  };
  activeInteraction = interaction;
  /**
   * 本轮策略（OC-10-04）。CodeBuddy 当前只允许 operator（自动拒绝未取证），
   * 但 worker 仍按协议执行，缺省为 operator + worker 内置名单。
   */
  const policy = nativePolicy ?? command.policy ?? {
    mode: "operator" as const,
    disallowedTools: [...CODEBUDDY_REVIEW_DISALLOWED_TOOLS],
    auditHooks: true,
    policyVersion: "oc10-native-v1:codebuddy:operator",
  };
  const autoMode = policy.mode === "platform_auto";
  const manageReviewReads = (controlledPatch || command.manageReviewReads === true) && nativePolicy === null && !autoMode;
  const reviewTools = controlledPatch ? ["Read"] : ["Read", "Grep", "Glob"];
  const callbackToolUseIds = new Set<string>();
  const nativeStopped = (): boolean => abort.signal.aborted || interaction.stop.signal.aborted || Date.now() >= interaction.deadline;
  let fallbackWarningSent = false;
  const auditHook = (phase: PolicyAuditPhase) => async (input: unknown, toolUseId?: string, nativeReason?: string): Promise<Record<string, unknown>> => {
    try {
      if (input !== null && typeof input === "object" && !Array.isArray(input)) {
        // 第二参数是 PermissionRequest 唯一的工具调用编号来源（input 里没有该字段）。
        const fallback = typeof toolUseId === "string" && toolUseId.length > 0 ? toolUseId.slice(0, 256) : null;
        reportPolicyAudit(
          command.runId,
          phase,
          input as Record<string, unknown>,
          fallback,
          autoMode,
          callbackToolUseIds,
          policy.policyVersion,
          nativePolicy !== null,
          nativeReason,
        );
      }
    } catch {
      // 审计失败不能影响工具执行；hooks 只观测。
    }
    return {};
  };
  let resultObserved = false;
  let inputUnsupported = false;
  let answeringQuestions = false;
  let nativePolicyConfirmed = false;
  let nativeInitMessageId: string | null = null;
  let nativeFailure: { failureCode: string; failureMessage: string } | null = null;
  let resultFields: {
    subtype: string | null;
    isError: boolean;
    errors: readonly string[];
    resultText: string | null;
    usage: { inputTokens: number | null; outputTokens: number | null } | null;
    numTurns: number | null;
    stopReason: string | null;
  } | null = null;
  let messageId: string | null = null;
  let reportedSession = false;
  let resumeConfirmed = command.resume === null;
  /** SDK 迭代抛出的异常：结构终态证据按 subtype 映射，无证据保持 unknown。 */
  let iterationError: string | null = null;
  let iterationFailure: StructuredFailure | null = null;
  /** CLI 自报错误（`{"type":"error"}`）：启动失败/端口冲突/认证失败等确定失败。 */
  let cliError: string | null = null;

  // deadline：worker 侧有界兜底（coordinator 的绝对期限仍为主控）。
  const deadlineTimer = setTimeout(() => {
    interaction.stop.abort();
    if (nativePolicy !== null) abort.abort();
    void (async () => {
      try { await activeQuery?.interrupt(); } catch { /* 收敛走 outcome */ }
    })();
  }, Math.max(1, interaction.deadline - Date.now()));
  deadlineTimer.unref();

  const requestOperatorDecision = async (
    approval: Extract<WorkerReport, { kind: "approval_requested" }>, toolSignal?: AbortSignal,
  ): Promise<ApprovalDecisionCommand> => {
    const approvalId = approval.approvalId;
    const onAbort = (): void => {
      pendingApprovals.get(approvalId)?.({ kind: "approval_decision", approvalId, decision: "channel_lost" });
    };
    try {
      return await new Promise<ApprovalDecisionCommand>((resolve) => {
        pendingApprovals.set(approvalId, resolve);
        if (nativePolicy !== null) {
          if (abort.signal.aborted || toolSignal?.aborted === true) {
            onAbort();
            return;
          }
          abort.signal.addEventListener("abort", onAbort, { once: true });
          toolSignal?.addEventListener("abort", onAbort, { once: true });
        }
        send(approval);
      });
    } finally {
      abort.signal.removeEventListener("abort", onAbort);
      toolSignal?.removeEventListener("abort", onAbort);
      pendingApprovals.delete(approvalId);
    }
  };

  const nativeTurn = nativePolicy === null ? null : new CodebuddyNativeTurn({
    command, root: cwd!, tools: nativePolicy.tools, session: () => interaction.sessionId,
    initMessage: () => nativeInitMessageId,
    stopped: () => !nativePolicyConfirmed || nativeStopped(),
    requestDecision: requestOperatorDecision, send,
  });
  const canUseTool = async (
    toolName: string,
    input: Record<string, unknown>,
    options: { toolUseID?: string; signal?: AbortSignal },
  ): Promise<{ behavior: "allow"; updatedInput?: Record<string, unknown> } | { behavior: "deny"; message: string }> => {
    if (nativeTurn !== null) {
      await auditHook("permission_request")({ tool_name: toolName }, options.toolUseID);
      return nativeTurn.permission(toolName, input, options.toolUseID, options.signal);
    }
    if (toolName === "AskUserQuestion") {
      const stopped = (): boolean => interaction.stop.signal.aborted || options.signal?.aborted === true ||
        Date.now() >= interaction.deadline;
      if (autoMode || answeringQuestions || stopped()) {
        return { behavior: "deny", message: "当前无法受理用户提问" };
      }
      const questions = codebuddyQuestions(input);
      if (questions === null) return { behavior: "deny", message: "CodeBuddy 提问字段不受支持" };
      if (options.toolUseID !== undefined) callbackToolUseIds.add(options.toolUseID);
      answeringQuestions = true;
      try {
        const answers: Array<[string, string]> = [];
        for (const schema of questions) {
          const answer = await requestInput(interaction, schema, options.signal);
          if (stopped()) {
            return { behavior: "deny", message: "用户提问已停止" };
          }
          if (answer === "unsupported" || !isAnswerRepresentable(schema, answer) ||
            new Set(answer.selections).size !== answer.selections.length) {
            inputUnsupported = true;
            void activeQuery?.interrupt().catch(() => undefined);
            return { behavior: "deny", message: "本项不支持事实输入或未取得可用的用户答案" };
          }
          answers.push([schema.question, answer.selections.join(", ")]);
        }
        return { behavior: "allow", updatedInput: { ...input, answers: Object.fromEntries(answers) } };
      } finally {
        answeringQuestions = false;
      }
    }
    if (controlledPatch && toolName !== "Read") return { behavior: "deny", message: "受控补丁只使用 Read" };
    const managedRead = manageReviewReads && reviewTools.includes(toolName);
    const reviewPath = managedRead ? codebuddyReviewPath(toolName, input, cwd!) : null;
    if (managedRead && (reviewPath === null || options.toolUseID === undefined ||
        callbackToolUseIds.has(options.toolUseID) || interaction.stop.signal.aborted || options.signal?.aborted === true)) {
      return { behavior: "deny", message: "读取和搜索只允许核对工作副本中的目标" };
    }
    if (options.toolUseID !== undefined) callbackToolUseIds.add(options.toolUseID);
    if (autoMode && !fallbackWarningSent) {
      // 配了 platform_auto 却仍进回调：平台没按 auto 运行。不静默放行，转人工并写审计。
      fallbackWarningSent = true;
      send({
        kind: "policy_warning",
        runId: command.runId,
        code: "native_policy_fallback",
        message: "配置为 platform_auto 但平台仍调用接入方回调；已按 operator 路径处理，未静默放行",
      });
    }
    if (isReviewHardDenied(toolName)) {
      // review 硬拒绝：不进审批队列，operator 也无法放开本阶段禁用的能力。
      return { behavior: "deny", message: "review profile 禁止该工具" };
    }
    const approvalId = `cba_${options.toolUseID ?? `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`}`;
    let argumentsText: string;
    try {
      argumentsText = JSON.stringify(input) ?? "";
    } catch {
      argumentsText = String(input);
    }
    if (managedRead && argumentsText.length > MAX_VISIBLE_NATIVE_ARGUMENTS) {
      return { behavior: "deny", message: "读取和搜索参数超过审批显示上限" };
    }
    const targetPaths: string[] = reviewPath === null ? [] : [reviewPath];
    if (!managedRead) {
      for (const key of ["file_path", "path", "notebook_path", "filePath"]) {
        const value = input[key];
        if (typeof value === "string") targetPaths.push(value);
      }
    }
    const { decision, expiresAt } = await requestOperatorDecision({
      kind: "approval_requested",
      runId: command.runId,
      approvalId,
      toolName,
      toolCallId: options.toolUseID ?? approvalId,
      attemptId: command.attemptId,
      argumentsText: argumentsText.slice(0, 4_096),
      targetPaths: targetPaths.slice(0, 16),
      requestKind: "tool_permission",
    });
    if (managedRead && decision === "allow_once" &&
        (interaction.stop.signal.aborted || options.signal?.aborted === true || !(Date.now() < Date.parse(expiresAt ?? "")) ||
         codebuddyReviewPath(toolName, input, cwd!) !== reviewPath)) {
      return { behavior: "deny", message: "读取或搜索的目标已变化，或许可已失效" };
    }
    if (decision === "allow_once") return { behavior: "allow" };
    return { behavior: "deny", message: `approval ${decision}` };
  };

  if (sdk === null) fail("worker 尚未完成 SDK 初始化");
  // 每轮一个空闲端口；取不到就不传（CLI 用自己的默认），不因此让本轮失败。
  const fixturePort = nativeFixturePort ?? undefined;
  if (fixturePort !== undefined && (!/^\d+$/.test(fixturePort) || Number(fixturePort) < 1 || Number(fixturePort) > 65535)) {
    fail("CodeBuddy 验收 IPC 端口无效");
  }
  const cliPort = fixturePort === undefined ? await reserveLoopbackPort() : Number(fixturePort);
  const extraArgs = {
    ...(cliPort === null ? {} : { port: String(cliPort) }),
    ...(nativePolicy === null ? {} : { "tool-mode": nativePolicy.toolMode }),
    // extraArgs forwards the controlled --settings to the CLI.
    ...(nativePolicy !== null || manageReviewReads ? { settings: JSON.stringify({ permissions: {
      ask: nativePolicy?.tools ?? reviewTools,
    } }) } : {}),
  };
  const beforeTool = async (input: Record<string, unknown>, fallbackId?: string): Promise<Record<string, unknown>> => {
    if (nativeTurn !== null) {
      const output = nativeTurn.beforeTool(input, fallbackId);
      const reason = (output.hookSpecificOutput as Record<string, unknown>)["permissionDecisionReason"];
      await auditHook("pre_tool")(input, fallbackId, typeof reason === "string" && /^[a-z_]+$/.test(reason) ? reason : undefined);
      return output;
    }
    await auditHook("pre_tool")(input, fallbackId);
    if (controlledPatch && input["tool_name"] !== "Read") {
      return { hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "受控补丁只使用 Read",
      } };
    }
    if (input["tool_name"] === "AskUserQuestion" && !autoMode && !interaction.stop.signal.aborted) {
      return { hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "需要用户回答问题",
      } };
    }
    const reviewTool = input["tool_name"];
    if (manageReviewReads && typeof reviewTool === "string" && reviewTools.includes(reviewTool)) {
      const allowedPath = !abort.signal.aborted && codebuddyReviewPath(reviewTool, input["tool_input"], cwd!) !== null;
      return { hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: allowedPath ? "ask" : "deny",
        permissionDecisionReason: allowedPath ? "由本机规则检查读取和搜索请求" : "读取和搜索目标必须位于工作副本内",
      } };
    }
    return {};
  };
  const afterTool = (success: boolean) => async (input: Record<string, unknown>, id?: string) => {
    await auditHook(success ? "post_tool" : "post_tool_failure")(input, id);
    nativeTurn?.afterTool(input, id, success);
    return {};
  };
  const options = {
    pathToCodebuddyCode: exeBinding,
    cwd,
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    env: { CODEBUDDY_CONFIG_DIR: stateDir },
    // OC-10-04：模式由已验证配置驱动；缺省仍是 default（行为与 OC-09 一致）。
    permissionMode: autoMode ? "auto" : "default",
    includePartialMessages: false,
    model: command.model,
    ...(Object.keys(extraArgs).length === 0 ? {} : { extraArgs }),
    ...(command.sessionId !== null ? { sessionId: command.sessionId } : {}),
    ...(command.resume !== null ? { resume: command.resume } : {}),
    // OC-10-04：这里曾经是空数组——一旦切到 auto，canUseTool 不再被调用，
    // review 语义就没有任何一层在生效。现在恒下发非空清单。
    disallowedTools: [...policy.disallowedTools],
    ...(nativePolicy === null ? {} : { tools: [...nativePolicy.tools], plugins: [] }),
    ...(controlledPatch ? { tools: reviewTools, plugins: [] } : {}),
    canUseTool,
    ...(policy.auditHooks
      ? {
          hooks: {
            PreToolUse: [
              { hooks: [beforeTool] },
              ...(nativePolicy?.exactHookDenials.map((matcher) => ({
                matcher, hooks: [() => nativeHookDecision("deny")],
              })) ?? []),
            ],
            PostToolUse: [{ hooks: [afterTool(true)] }],
            PostToolUseFailure: [{ hooks: [afterTool(false)] }],
            ...(nativeTurn === null ? { PermissionRequest: [{ hooks: [auditHook("permission_request")] }] } : {}),
            PermissionDenied: [{ hooks: [auditHook("permission_denied")] }],
          },
        }
      : {}),
    abortController: abort,
    stderr: (data: string) => {
      if (nativeTurn === null) send({ kind: "event", runId: command.runId, type: "stderr", text: data.slice(-2_000) });
    },
  };
  let query: SdkQuery;
  try {
    query = sdk.query({ prompt: command.prompt, options });
    if (typeof query?.connect !== "function" || typeof query[Symbol.asyncIterator] !== "function" ||
        typeof query.interrupt !== "function") {
      throw new TypeError("CodeBuddy SDK query 接口不兼容");
    }
    activeQuery = query;
    await query.connect();
    send({ kind: "dispatch", runId: command.runId, messageId: null, accepted: true });
  } catch (error) {
    clearTimeout(deadlineTimer);
    abort.abort();
    interaction.stop.abort();
    activeInteraction = null;
    activeQuery = null;
    activeRunAbort = null;
    send({
      kind: "dispatch",
      runId: command.runId,
      messageId: null,
      accepted: false,
    });
    send({
      kind: "outcome",
      runId: command.runId,
      subtype: "unknown",
      isError: true,
      resultText: null,
      errors: [`connect 失败: ${error instanceof Error ? error.message : String(error)}`],
      stopReason: null,
      usage: null,
      numTurns: null,
    });
    return;
  }

  try {
    for await (const message of query) {
      if (abort.signal.aborted) break;
      const type = message["type"];
      if (type === "error") {
        // CLI 在产出任何结果前自报错误（典型：端口被占、未登录）。
        // 立即收敛为确定失败——旧实现忽略这条消息，让 run 白等到超时。
        const detail = typeof message["error"] === "string" ? message["error"] : JSON.stringify(message).slice(0, 500);
        cliError = detail.slice(0, 2_000);
        send({ kind: "worker_error", message: `CLI 错误: ${cliError}`, fatal: false });
        break;
      }
      if (command.resume !== null && (type === "result" || (type === "system" && message["subtype"] === "init"))) {
        const reportedId = message["session_id"];
        if (typeof reportedId === "string" && reportedId.length > 0) {
          if (reportedId !== command.resume) {
            nativeFailure = { failureCode: "BACKEND_PROTOCOL_MISMATCH", failureMessage: "CodeBuddy 续接返回了不同的原生会话 ID" };
            abort.abort();
            break;
          }
          resumeConfirmed = true;
        }
      }
      if (type === "system" && message["subtype"] === "init") {
        if (nativePolicy !== null) {
          const initId = message["uuid"];
          nativePolicyConfirmed = typeof initId === "string" && initId.trim().length > 0 && initId.length <= 128 &&
            message["session_id"] === (command.resume ?? command.sessionId) &&
            (message["cwd"] === undefined || message["cwd"] === cwd) &&
            confirmsCodebuddyNativeWritePolicy(message, nativePolicy.tools, expectedCliVersion);
          if (nativePolicyConfirmed && typeof initId === "string") nativeInitMessageId ??= initId;
          if (!nativePolicyConfirmed) {
            nativeFailure = {
              failureCode: "PROFILE_NOT_ALLOWED",
              failureMessage: `CodeBuddy 未确认原生写入策略：${describeCodebuddyNativeWritePolicy(message)}`,
            };
            abort.abort();
            break;
          }
        }
        if (!reportedSession && typeof message["session_id"] === "string") {
          reportedSession = true;
          interaction.sessionId = message["session_id"];
          send({
            kind: "session",
            backendSessionId: message["session_id"],
            cliVersion: typeof message["codebuddy_code_version"] === "string" ? message["codebuddy_code_version"] : null,
            modelReported: typeof message["model"] === "string" ? message["model"] : null,
            toolsCount: Array.isArray(message["tools"]) ? message["tools"].length : null,
          });
        }
        continue;
      }
      if (type === "user" && typeof message["uuid"] === "string" && messageId === null) {
        messageId = message["uuid"];
        send({ kind: "dispatch", runId: command.runId, messageId, accepted: true });
        continue;
      }
      if (type === "assistant") {
        nativeTurn?.observeAssistant(message);
        const inner = message["message"] as Record<string, unknown> | undefined;
        const model = observedModelFromAssistant(inner as { model?: unknown } | undefined);
        if (model !== null) send({ kind: "observed_model", runId: command.runId, model });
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
                  summary: nativeTurn === null ? toolSummary(record["name"], record["input"]) : "CodeBuddy 原生文件工具请求",
                },
              });
            }
          }
        }
        continue;
      }
      if (type === "result") {
        resultObserved = true;
        const subtype = typeof message["subtype"] === "string" ? message["subtype"] : null;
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
          numTurns: typeof message["num_turns"] === "number" ? message["num_turns"] : null,
          stopReason: null,
        };
        if (typeof message["session_id"] === "string" && !reportedSession) {
          reportedSession = true;
          send({ kind: "session", backendSessionId: message["session_id"], cliVersion: null, modelReported: null, toolsCount: null });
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
    interaction.stop.abort();
    activeInteraction = null;
    activeQuery = null;
    activeRunAbort = null;
  }

  // 结构化终态异常（真实 SDK 的 ExecutionError）保留 subtype/errors；
  // 无结构终态的传输/读取异常不能从「结果不明」提升为确定失败。
  // CLI 自报错误（`{"type":"error"}`）是例外：那是 CLI 自己给出的确定失败证据。
  nativeFailure ??= nativeTurn?.finishTurn() ?? null;
  const structuredIteration: StructuredFailure | null = resultObserved ? null : iterationFailure;
  const outcome = mapCbOutcome(
    resultObserved
      ? {
          subtype: resultFields?.subtype ?? null,
          isError: resultFields?.isError ?? true,
          errors: resultFields?.errors ?? [],
          resultObserved: true,
          cliError,
        }
      : structuredIteration !== null
        ? {
            subtype: structuredIteration.subtype,
            isError: true,
            errors: structuredIteration.errors,
            resultObserved: true,
            cliError,
          }
        : {
            subtype: null,
            isError: true,
            errors: cliError === null ? [] : [`cli: ${cliError}`],
            resultObserved: false,
            cliError,
          },
  );
  const outcomeSubtype: "success" | "error_during_execution" | "error_max_turns" | "error_max_budget_usd" | "aborted" | "unknown" =
    structuredIteration !== null
      ? (structuredIteration.subtype as typeof outcomeSubtype)
      : resultObserved && outcome.kind !== "unknown"
        ? ((resultFields?.subtype ?? "unknown") as typeof outcomeSubtype)
        : cliError !== null && outcome.kind === "failed"
          ? "error_during_execution"
          : "unknown";
  if (outcome.kind === "completed" && !resumeConfirmed) {
    nativeFailure ??= { failureCode: "BACKEND_PROTOCOL_MISMATCH", failureMessage: "CodeBuddy 未确认原生会话续接" };
  }
  if (nativePolicy !== null && outcome.kind === "completed" && !nativePolicyConfirmed) {
    nativeFailure ??= { failureCode: "PROFILE_NOT_ALLOWED", failureMessage: "CodeBuddy 未报告原生写入策略" };
  }
  // CLI 自报的原因必须进最终 errors：否则调用方只看到「SDK 执行异常: unknown」，
  // 真正的原因（端口被占／未登录）全丢——审核复现的 P2。
  const errorMessages: string[] = inputUnsupported
    ? ["后端要求事实输入，本项不支持自动回答"]
    : structuredIteration !== null
      ? [...structuredIteration.errors]
      : resultObserved
        ? outcome.kind === "unknown" && resultFields === null
          ? ["无结构化终态"]
          : [...(resultFields?.errors ?? [])]
        : [`SDK 执行异常: ${iterationError ?? "unknown"}`];
  if (cliError !== null && outcome.kind !== "completed" && !errorMessages.some((item) => item.includes(cliError))) {
    errorMessages.push(`cli: ${cliError}`);
  }
  send({
    kind: "outcome",
    runId: command.runId,
    subtype: outcomeSubtype,
    isError: inputUnsupported || nativeFailure !== null || outcome.kind !== "completed",
    resultText: resultFields?.resultText ?? null,
    errors: errorMessages.slice(0, 8),
    stopReason: resultObserved || structuredIteration !== null ? outcome.stopReason : null,
    usage: resultFields?.usage ?? null,
    numTurns: resultFields?.numTurns ?? null,
    ...(inputUnsupported
      ? { failureCode: "INPUT_REQUIRED_UNSUPPORTED", failureMessage: "后端要求事实输入，本项不支持自动回答" }
      : nativeFailure !== null ? nativeFailure : cliError !== null && outcome.kind === "failed" && outcome.errorCode === "cli_error"
        ? { failureCode: "cli_error", failureMessage: `CLI 错误: ${cliError}` }
        : {}),
  });
}

async function shutdown(_reason: string): Promise<void> {
  activeInteraction?.stop.abort();
  if (nativePolicy !== null) activeRunAbort?.abort();
  try {
    await activeQuery?.interrupt();
    await activeQuery?.return?.();
  } catch {
    /* 收尾尽力而为；daemon 侧按进程树回收 */
  }
  clearInterval(ownedTimer);
  // 退出前回收自己的全部子进程（SDK 的 return() 不保证收割 directExecute
  // CLI；周期上报也可能错过短轮次）。worker 是这些进程的父进程，这是
  // 归属最明确的一层；daemon 侧的 owned 回收是第二层（worker 崩溃时）。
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
