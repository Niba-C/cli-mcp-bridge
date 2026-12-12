/**
 * CodeBuddy SDK 适配器（OC-09-03）。
 *
 * daemon 进程内的 ManagedAdapter 实现：独占 worker 子进程承载 SDK，
 * worker 内再经 directExecute 绑定本机 CLI。本文件不 import SDK——
 * 协议（protocol.ts）是唯一边界，因此 fake SDK 测试无需替换本层。
 *
 * 粒度：一个 adapter 实例 = 一个产品会话（daemon 工厂按会话创建）。
 * worker 的进程身份经 onWorkerSpawned 回调交 daemon 落库（worker_processes），
 * 回收只作用于确认归属的进程树。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type {
  ApprovalAnswer,
  BackendApprovalRequest,
  BackendCapabilities,
  BackendEventSink,
  BackendSessionRef,
  StopOutcome,
  TurnOutcome,
  TurnSpec,
} from "../../contracts/backend.ts";
import type { NativeWriteValidation } from "../../contracts/native-write.ts";
import type { SessionSpec } from "../../contracts/backend.ts";
import { resolveCodebuddySystemSdk } from "./system-sdk.ts";
import { isProcessAlive, ownedProcesses, processIdentity, readProcessTable } from "../../core/proc.ts";
import { wrapWithSandbox } from "../../core/seatbelt.ts";
import { sandboxTempDir, scrubWorkerEnv } from "../sdk-env.ts";
import type { ManagedAdapter } from "../registry.ts";
import { ZBridgeError } from "../../contracts/errors.ts";
import type { RunId } from "../../contracts/ids.ts";
import type { InputAnswer } from "../../contracts/input.ts";
import {
  resolveExecutionPolicy,
  type NativeApprovalMode,
} from "../../contracts/execution-policy.ts";
import { CODEBUDDY_REVIEW_DISALLOWED_TOOLS } from "./mapping.ts";
import {
  codebuddyNativeWritePolicy, isCodebuddyNativeWriteMode, type CodebuddyNativeWriteMode,
} from "./native-write.ts";
import { codebuddyNativeEnv, codebuddyNativeFixtureEnv, type CodebuddyNativeFixture } from "./native-fixture.ts";
import { nativeWriteBaselineMatches, nativeWritePreview, nativeWriteResultMatches } from "../native-write.ts";
import { sdkApprovalExpiresAt } from "../sdk-approval.ts";
import {
  decodeWorkerReport,
  CODEBUDDY_STEER_MAX_CHARS,
  CODEBUDDY_STEER_TIMEOUT_MS,
  type CbPolicyWire,
  type WorkerCommand,
  type WorkerReport,
} from "./protocol.ts";

const WORKER_ENTRY = fileURLToPath(new URL("./worker-main.ts", import.meta.url));
const WORKER_STARTUP_TIMEOUT_MS = 20_000;
/** outcome 之后留给 SDK/CLI 自然退出的窗口；超窗即视为仍有执行，必须回收。 */
const QUIESCE_WINDOW_MS = 500;
/** 单轮后代回收后的静止确认窗口。 */
const REAP_SETTLE_MS = 400;
const PROCESS_POLL_MS = 50;

export interface CodebuddyAdapterOptions {
  /** 配置锁定版本的本机 codebuddy CLI 绝对路径。 */
  readonly executable: string;
  /** 桥接受控状态根目录（CODEBUDDY_CONFIG_DIR；会话/凭据落这里）。 */
  readonly stateRoot: string;
  /** 已 realpath 的工作副本根（worker cwd）。 */
  readonly workspaceRoot: string;
  /**
   * OC-10-05 隔离 profile 的落盘路径。给了就把整棵 worker 树包进 `sandbox-exec`；
   * 不给（或 null）保持历史行为，daemon 侧必须报告「未隔离」而不是默认已隔离。
   */
  readonly sandboxProfile?: string | null;
  /** Deprecated native mode flag. Requests using this flag alone are rejected. */
  readonly strictNativeWriteApprovals?: boolean;
  readonly nativeWriteMode?: CodebuddyNativeWriteMode;
  readonly nativeExpectedCliVersion?: string;
  /** Programmatic synthetic fixture. Product configuration cannot select its network. */
  readonly nativeFixture?: CodebuddyNativeFixture;
  readonly allowNativeWrite?: boolean;
  readonly allowNativeDelete?: boolean;
  readonly allowAutomaticApproval?: boolean;
  readonly manageReviewReads?: () => boolean;
  readonly controlledPatch?: boolean;
  readonly serverEpoch: number;
  /** 测试注入：worker 的 --sdk-module（默认真实 SDK 包名）。 */
  readonly sdkModuleId?: string;
  /**
   * 原生审批模式（OC-10-04）。daemon 只传已验证的配置值；缺省 `operator`。
   * 禁用清单由 adapter 用本方言的 review 名单组装。
   */
  readonly approvalMode?: NativeApprovalMode;
  /** 本地审批有效期；同时受 run deadline 约束。 */
  readonly approvalTimeoutMs?: number;
  /** deadline 之后的终态宽限（默认 worker 启动超时）；测试可缩短。 */
  readonly deadlineGraceMs?: number;
  /** worker spawn 后回调（daemon 落 worker_processes 身份记录）。 */
  readonly onWorkerSpawned?: (info: { pid: number; pgid: number; processIdentity: string | null }) => void;
  /** worker 退出后回调：daemon 据此把 worker 记录从 active 收敛（不依赖 daemon 关停）。 */
  readonly onWorkerExited?: (info: { pid: number; expected: boolean; remaining: number }) => void;
  readonly now?: () => string;
}

interface PendingRun {
  readonly spec: TurnSpec;
  readonly sink: BackendEventSink;
  resolve: (outcome: TurnOutcome) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  /** 本轮 assistant 消息观测到的模型；缺失时保持 null，不用配置值回填。 */
  observedModel: string | null;
  stopping: boolean;
  readonly requestedNative: Set<string>;
  readonly nativeCalls: Map<string, NativeWriteValidation>;
  nativeUnconfirmed: boolean;
}

type SteerState = Extract<WorkerReport, { kind: "steer_result" }>["state"];

export class CodebuddyAdapter implements ManagedAdapter {
  readonly backendId = "codebuddy" as const;
  private worker: ChildProcess | null = null;
  private workerReady: Promise<void> | null = null;
  /** 本代 worker 的进程组（detached，pgid == pid）；worker 退出后保留给残留下代回收。 */
  private workerGroupId: number | null = null;
  private shutdownRequested = false;
  private ownedPids = new Set<number>();
  private nativeSessionId: string | null = null;
  private cliVersionObserved: string | null = null;
  private readonly pending = new Map<string, PendingRun>();
  private readonly pendingSteers = new Map<string, { readonly runId: RunId; settle(state: SteerState): void }>();
  /** 已发往 worker、尚未收到终态 report 的 run；停止确认不能只看 pending。 */
  private readonly activeRuns = new Set<string>();
  private stderrTail = "";
  /** 本轮 worker 上报的错误原文（按到达顺序，最多 4 条）；终态时并入 error.message。 */
  private workerErrors: string[] = [];
  private closed = false;

  private readonly options: CodebuddyAdapterOptions;
  /** 本实例固定策略：模式来自已验证配置，禁用清单来自本方言 review 名单。 */
  private readonly policy: CbPolicyWire;

  constructor(options: CodebuddyAdapterOptions) {
    if (options.allowNativeDelete === true || ((options.strictNativeWriteApprovals === true || options.allowNativeWrite === true) &&
        options.nativeWriteMode === undefined)) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "CodeBuddy 原生文件变更需要显式的受控工具模式");
    }
    if (options.nativeWriteMode !== undefined && (!isCodebuddyNativeWriteMode(options.nativeWriteMode) ||
        !options.sandboxProfile?.trim() || (options.approvalMode ?? "operator") !== "operator" ||
        options.allowNativeWrite === false || options.allowAutomaticApproval === true || options.controlledPatch === true)) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "CodeBuddy 精确原生文件变更要求执行隔离和逐次 operator 审批");
    }
    if (options.nativeFixture !== undefined && (!options.sandboxProfile?.trim() ||
        !Number.isInteger(options.nativeFixture.ipcPort) || options.nativeFixture.ipcPort < 1024 || options.nativeFixture.ipcPort > 65535)) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "CodeBuddy 合成夹具要求执行隔离及有效回环端口");
    }
    if (options.controlledPatch === true && (!options.sandboxProfile?.trim() ||
        (options.approvalMode ?? "operator") !== "operator")) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "CodeBuddy 受控补丁要求独立隔离、operator 和只读工具");
    }
    this.options = options;
    this.policy = options.nativeWriteMode === undefined
      ? resolveExecutionPolicy(this.backendId, options.approvalMode ?? "operator", CODEBUDDY_REVIEW_DISALLOWED_TOOLS)
      : codebuddyNativeWritePolicy(options.nativeWriteMode);
  }

  get isWorkerAlive(): boolean {
    return this.worker !== null && this.worker.exitCode === null && this.worker.signalCode === null && isProcessAlive(this.worker.pid ?? 0);
  }

  get workerPid(): number | null {
    return this.worker?.pid ?? null;
  }

  /** OC-09：worker 上报的原生会话 ID；首轮前为 null（daemon 用占位绑定）。 */
  get backendSessionId(): string | null {
    return this.nativeSessionId;
  }

  /** 本轮实际观测到的 CLI 版本；未观测时为 null，不用配置值冒充。 */
  get observedCliVersion(): string | null {
    return this.cliVersionObserved;
  }

  ownedProcessIds(): readonly number[] {
    const live: number[] = [];
    if (this.workerPid !== null && isProcessAlive(this.workerPid)) live.push(this.workerPid);
    for (const pid of this.ownedPids) {
      if (isProcessAlive(pid)) live.push(pid);
    }
    return live;
  }

  async probe(): Promise<BackendCapabilities> {
    const now = this.options.now?.() ?? new Date().toISOString();
    return {
      adapterId: "codebuddy-sdk",
      policyProfile: this.options.nativeWriteMode === undefined ? "review" : "edit",
      runDirRef: "codebuddy-sdk-worker",
      versions: {
        adapter: { support: "supported", verifiedAt: null, evidenceRef: null,
          version: null },
        backendServer: { support: "unknown", verifiedAt: null, evidenceRef: null, version: this.cliVersionObserved },
        apiSchema: { support: "unknown", verifiedAt: null, evidenceRef: null, version: null, sourceRef: null },
      },
      methods: {
        health: { support: "supported", verifiedAt: null, evidenceRef: null },
        createSession: { support: "supported", verifiedAt: null, evidenceRef: null },
        loadSession: { support: "supported", verifiedAt: null, evidenceRef: null },
        execute: { support: "supported", verifiedAt: null, evidenceRef: null },
        stop: { support: "supported", verifiedAt: null, evidenceRef: null },
        close: { support: "supported", verifiedAt: null, evidenceRef: null },
        events: { support: "not_applicable", verifiedAt: null, evidenceRef: null },
        resolvePermission: { support: "supported", verifiedAt: null, evidenceRef: null },
      },
      reviewWriteBlocked: { support: "unknown", verifiedAt: null, evidenceRef: null },
      writeSandbox: { support: "unsupported", verifiedAt: null, evidenceRef: null },
      controlChannelIsolation: { support: "unknown", verifiedAt: null, evidenceRef: null },
      usageSource: "backend",
      hardBudget: { support: "supported", verifiedAt: null, evidenceRef: null },
      internalRetry: { support: "unknown", verifiedAt: null, evidenceRef: null },
      sessionResume: { support: "unknown", verifiedAt: null, evidenceRef: null },
      probedAt: now,
    };
  }

  async createSession(spec: SessionSpec): Promise<BackendSessionRef> {
    if (this.options.controlledPatch === true && (spec.profile !== "review" || spec.policyProfile !== "review")) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "CodeBuddy 受控补丁使用 review 会话");
    }
    if (this.options.nativeWriteMode !== undefined && (spec.profile !== "edit" || spec.policyProfile !== "edit")) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "CodeBuddy 原生写入预览仅支持 edit 会话");
    }
    // 会话 ID 由产品生成（SDK 支持自定义 sessionId 创建）；首轮 query 时物化。
    await this.ensureWorker();
    return { backendSessionId: `cb-${randomUUID()}`, serverEpoch: this.options.serverEpoch, backendVersion: null };
  }

  async loadSession(ref: BackendSessionRef): Promise<BackendSessionRef> {
    await this.ensureWorker();
    // 换代后同一 adapter 实例要 resume 已绑定的原生会话，而不是新建空会话。
    this.nativeSessionId = ref.backendSessionId;
    return ref;
  }

  async execute(spec: TurnSpec, sink: BackendEventSink): Promise<TurnOutcome> {
    if (this.closed) throw new Error("adapter 已关闭");
    await this.ensureWorker();
    const resume = this.nativeSessionId;
    spec.onDispatch?.onMessageId?.(spec.attemptId ?? spec.runId);

    const outcomePromise = new Promise<TurnOutcome>((resolve, reject) => {
      const grace = this.options.deadlineGraceMs ?? WORKER_STARTUP_TIMEOUT_MS;
      const timer = setTimeout(() => {
        const active = this.pending.get(spec.runId);
        if (active !== undefined) this.abandonNativeWrites(active);
        this.pending.delete(spec.runId);
        // 超时回收必须先完成再让调用方看到失败：调度器在这一步之后释放
        // 全局活动位置，异步回收会造成旧 run 与下一 run 重叠。
        void this.abortTimedOutRun(spec.runId).then(
          () => reject(new Error("worker 轮次超时未返回终态")),
          (error: unknown) => reject(error instanceof Error ? error : new Error("worker 超时回收失败")),
        );
      }, grace + Math.max(1, Date.parse(spec.deadlineAt) - Date.now()));
      const entry: PendingRun = {
        spec, sink, resolve, reject, timer, observedModel: null, stopping: false,
        requestedNative: new Set(), nativeCalls: new Map(), nativeUnconfirmed: false,
      };
      this.pending.set(spec.runId, entry);
    });

    this.activeRuns.add(spec.runId);
    // 每轮清空：上一轮的错误不能串到这一轮的终态里。
    this.workerErrors = [];
    this.send({
      kind: "run",
      runId: spec.runId,
      prompt: spec.prompt,
      model: spec.model.modelRef,
      deadlineAt: spec.deadlineAt,
      attemptId: spec.attemptId ?? spec.runId,
      serverEpoch: this.options.serverEpoch,
      resume,
      sessionId: resume === null ? this.pendingSessionId(spec) : null,
      policy: this.policy,
      ...(this.options.manageReviewReads?.() === true ? { manageReviewReads: true } : {}),
    });

    try {
      return await outcomePromise;
    } finally {
      const pending = this.pending.get(spec.runId);
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        this.pending.delete(spec.runId);
      }
    }
  }

  private pendingSessionId(spec: TurnSpec): string {
    // 首轮：会话尚未物化，用 createSession 记录的 ID（协调器在 prepareSession 绑定）。
    const ref = (spec.session as BackendSessionRef).backendSessionId;
    return ref;
  }

  async steer(runId: RunId, message: string): Promise<void> {
    if (!message.trim() || message.length > CODEBUDDY_STEER_MAX_CHARS) {
      throw new ZBridgeError("INVALID_ARGUMENT", "CodeBuddy 追加指令为空或超过上限");
    }
    if (this.closed || !this.activeRuns.has(runId) || !this.pending.has(runId)) {
      throw new ZBridgeError("RESULT_NOT_READY", "CodeBuddy 任务当前没有运行中的轮次");
    }
    const requestId = randomUUID();
    const state = await new Promise<SteerState>((resolve) => {
      const timer = setTimeout(() => settle("unconfirmed"), CODEBUDDY_STEER_TIMEOUT_MS + 1_000);
      const settle = (value: SteerState): void => {
        clearTimeout(timer);
        this.pendingSteers.delete(requestId);
        resolve(value);
      };
      this.pendingSteers.set(requestId, { runId, settle });
      this.send({ kind: "steer", runId, requestId, text: message });
    });
    if (state === "accepted") return;
    if (state === "not_ready") throw new ZBridgeError("RESULT_NOT_READY", "CodeBuddy 当前轮次暂不接受追加指令");
    if (state === "unsupported") throw new ZBridgeError("BACKEND_PROTOCOL_MISMATCH", "当前 CodeBuddy SDK 不支持原生追加指令");
    throw new ZBridgeError("BACKEND_UNAVAILABLE", "未收到 CodeBuddy 追加指令的受理回执", { retryable: false });
  }

  async stop(spec: import("../../contracts/backend.ts").StopSpec): Promise<StopOutcome> {
    const startedAt = this.options.now?.() ?? new Date().toISOString();
    const pending = this.pending.get(spec.runId);
    if (pending !== undefined) pending.stopping = true;
    this.send({ kind: spec.intent === "cancel" ? "cancel" : "interrupt", runId: spec.runId });
    // 先等终态 report：outcome 只说明迭代结束，不说明 SDK/CLI 已停止执行。
    const settled = await this.waitRunSettled(spec.runId, spec.graceMs);
    let confirmed = false;
    let method: "protocol" | "process_tree" | "none" = "none";
    let quiet = false;
    if (settled) {
      quiet = await this.waitRunProcessesGone(QUIESCE_WINDOW_MS);
      if (quiet) {
        confirmed = true;
        // worker 已被超时回收时，证据来自进程树而不是协议回执。
        method = this.isWorkerAlive ? "protocol" : "process_tree";
      } else {
        await this.reapRunProcesses();
        if (await this.waitRunProcessesGone(REAP_SETTLE_MS)) {
          confirmed = true;
          method = "process_tree";
        }
      }
    }
    if (!confirmed) {
      // 协议未收敛或本轮工具仍在执行：有界关停 worker 并回收整个归属进程树。
      this.send({ kind: "shutdown" });
      await this.waitWorkerStopped(2_000);
      this.reapOwnedProcesses();
      await this.waitRunProcessesGone(REAP_SETTLE_MS);
      this.reapOwnedProcesses();
      confirmed = !this.isWorkerAlive && this.liveRunProcesses()?.length === 0;
      method = "process_tree";
    }
    const settledAt = this.options.now?.() ?? new Date().toISOString();
    return {
      confirmed,
      method,
      settledAt: confirmed ? settledAt : null,
      detail: `codebuddy stop(${spec.intent}) settled=${settled} quiet=${quiet} owned=${this.liveRunProcesses()?.length ?? "unknown"} workerAlive=${this.isWorkerAlive} started=${startedAt}`,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const pending of this.pending.values()) pending.stopping = true;
    for (const pending of this.pendingSteers.values()) pending.settle("unconfirmed");
    const worker = this.worker;
    if (worker !== null && worker.exitCode === null) {
      this.send({ kind: "shutdown" });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      this.reapOwnedProcesses();
      if (worker.exitCode === null) worker.kill("SIGKILL");
    }
    this.worker = null;
    this.workerReady = null;
    this.workerGroupId = null;
    this.shutdownRequested = false;
    this.ownedPids.clear();
    this.activeRuns.clear();
  }

  // ---------------------------------------------------------------- worker 进程

  private ensureWorker(): Promise<void> {
    if (this.workerReady !== null) return this.workerReady;
    this.workerReady = this.startWorker();
    return this.workerReady;
  }

  private startWorker(): Promise<void> {
    const sdkModule = this.options.sdkModuleId ?? resolveCodebuddySystemSdk(this.options.executable);
    const workerArgs = [
      WORKER_ENTRY,
      "--executable",
      this.options.executable,
      "--exe-binding",
      `${this.options.stateRoot}/binding`,
      "--state-dir",
      `${this.options.stateRoot}/config`,
      "--cwd",
      this.options.workspaceRoot,
      ...(this.options.nativeWriteMode === undefined ? [] : ["--native-write-mode", this.options.nativeWriteMode]),
      ...(this.options.nativeExpectedCliVersion === undefined ? [] : ["--native-expected-cli-version", this.options.nativeExpectedCliVersion]),
      ...(this.options.nativeFixture === undefined ? [] : ["--native-fixture-port", String(this.options.nativeFixture.ipcPort)]),
      ...(this.options.controlledPatch === true ? ["--controlled-patch"] : []),
      "--sdk-module", sdkModule,
    ];
    // OC-10-05：有 profile 就把整棵 worker 树（worker → CLI → 工具子进程）包进 Seatbelt。
    const target =
      this.options.sandboxProfile === undefined || this.options.sandboxProfile === null
        ? { executable: process.execPath, args: workerArgs }
        : wrapWithSandbox(this.options.sandboxProfile, { executable: process.execPath, args: workerArgs });
    const env = this.options.nativeFixture !== undefined
      ? codebuddyNativeFixtureEnv(this.options.stateRoot, this.options.nativeFixture)
      : this.options.nativeWriteMode !== undefined ? codebuddyNativeEnv(this.options.stateRoot) : {
        ...scrubWorkerEnv(process.env),
        ...(this.options.sandboxProfile == null ? {} : { TMPDIR: sandboxTempDir(this.options.stateRoot) }),
      };
    const worker = spawn(
      target.executable,
      [...target.args],
      // detached：worker 自成进程组（pgid == pid），恢复时的组级回收才指向它自己；
      // daemon 崩溃后 worker 仍凭 stdin EOF 自尽。
      {
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
        env,
      },
    );
    this.worker = worker;
    this.workerGroupId = worker.pid ?? null;
    this.shutdownRequested = false;
    this.ownedPids.clear();
    worker.stdin?.on("error", () => {
      /* EPIPE：worker 退出后写命令的正常竞态，由退出处理收敛 */
    });
    worker.stderr?.on("data", (chunk) => {
      this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-2_000);
    });
    worker.on("exit", () => {
      // 旧代际的晚到 exit 不得清掉新代际状态。
      if (this.worker !== worker) return;
      this.worker = null;
      this.workerReady = null;
      this.activeRuns.clear();
      // 保留 ownedPids 与 workerGroupId：worker 异常退出时 CLI 可能仍是孤儿，
      // 先按最后归属回收，再让 stop/close 仍能把未死进程判为未确认。
      this.reapOwnedProcesses();
      this.options.onWorkerExited?.({
        pid: worker.pid ?? 0,
        expected: this.closed || this.shutdownRequested,
        remaining: this.ownedProcessIds().length,
      });
      for (const [runId, pending] of this.pending) {
        clearTimeout(pending.timer);
        this.pending.delete(runId);
        this.abandonNativeWrites(pending);
        pending.reject(new Error("worker 进程提前退出"));
      }
    });

    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("worker 启动超时")), WORKER_STARTUP_TIMEOUT_MS);
      const readline = createInterface({ input: worker.stdout!, crlfDelay: Infinity });
      const onSpawned = () => {
        if (this.options.onWorkerSpawned !== undefined && typeof worker.pid === "number") {
          // 与 daemon 恢复路径同一身份格式（ps lstart）；pgid=... 会与
          // verifyOwnership 的 current 永不相等，导致活 worker 被判 PID 复用。
          this.options.onWorkerSpawned({
            pid: worker.pid,
            pgid: worker.pid,
            processIdentity: processIdentity(worker.pid),
          });
        }
      };
      readline.on("line", (line) => {
        const report = decodeWorkerReport(line);
        if (report === null) return;
        if (report.kind === "ready") {
          onSpawned();
          clearTimeout(timer);
          resolve();
        }
        this.handleReport(report);
      });
    });
    return ready;
  }

  private handleReport(report: WorkerReport): void {
    if (report.kind === "owned_pids") {
      this.ownedPids = new Set(report.pids);
      return;
    }
    if (report.kind === "session") {
      this.nativeSessionId = report.backendSessionId;
      if (report.cliVersion !== null) this.cliVersionObserved = report.cliVersion;
      return;
    }
    if (report.kind === "steer_result") {
      const request = this.pendingSteers.get(report.requestId);
      if (request?.runId === report.runId) request.settle(report.state);
      return;
    }
    if (report.kind === "worker_error") {
      // worker 上报的错误（CLI 原文、迭代异常…）必须留到终态里：
      // 以前这里什么都不做，outcome 只剩「SDK 执行异常: unknown」，
      // 调用方看不到真正原因（审核复现的 P2）。
      if (report.message.length > 0) {
        this.workerErrors.push(report.message.slice(0, 500));
        if (this.workerErrors.length > 4) this.workerErrors.shift();
      }
      return;
    }
    const runId = (report as { runId?: string }).runId ?? "";
    // 终态以 worker 的 outcome report 为准：即使 pending 已被超时清掉，
    // 也必须把 run 从 activeRuns 移除，停止等待才能结束。
    if (report.kind === "outcome" && runId.length > 0) this.activeRuns.delete(runId);
    const pending = this.pending.get(runId);
    if (pending === undefined) return;

    switch (report.kind) {
      case "dispatch":
        if (report.accepted) {
          pending.spec.onDispatch?.onAccepted?.(report.messageId ?? pending.spec.attemptId ?? pending.spec.runId);
        } else {
          pending.spec.onDispatch?.onRejected?.();
        }
        return;
      case "observed_model":
        pending.observedModel = report.model;
        return;
      case "policy_audit": {
        pending.sink.emit({
          type: "policy",
          audit: {
            phase: report.phase,
            toolName: report.toolName,
            toolUseId: report.toolUseId,
            decisionSource: report.decisionSource,
            reasonText: report.reasonText,
            policyVersion: report.policyVersion,
            ...(report.errorText === undefined ? {} : { errorText: report.errorText }),
            ...(report.interrupted === undefined ? {} : { interrupted: report.interrupted }),
            ...(report.argumentsPreview === undefined ? {} : { argumentsPreview: report.argumentsPreview }),
          },
        });
        return;
      }
      case "policy_warning": {
        pending.sink.emit({ type: "warning", code: report.code, message: report.message });
        return;
      }
      case "event": {
        if (report.type === "message") {
          pending.sink.emit({ type: "message", text: report.text, final: report.final === true });
        } else if (report.type === "tool" && report.tool !== undefined) {
          pending.sink.emit({ type: "tool", tool: report.tool });
        } else if (report.type === "stderr") {
          pending.sink.emit({ type: "stderr", tail: report.text.slice(-500) });
        }
        return;
      }
      case "approval_requested": {
        this.forwardApproval(pending, report).catch(() => {
          this.send({ kind: "approval_decision", approvalId: report.approvalId, decision: "channel_lost" });
        });
        return;
      }
      case "native_write_result": {
        const evidence = pending.nativeCalls.get(report.toolCallId);
        if (evidence?.digest !== report.digest || evidence.attemptId !== report.attemptId) return;
        pending.nativeCalls.delete(report.toolCallId);
        const outcome = report.outcome === "completed" && (pending.stopping ||
          !nativeWriteResultMatches(this.options.workspaceRoot, evidence)) ? "unknown" : report.outcome;
        try {
          if (pending.sink.confirmNativeWrite?.(evidence, outcome) === true && outcome === "completed") {
            pending.sink.emit({ type: "tool", tool: {
              toolCallId: evidence.toolCallId, toolName: evidence.tool, phase: "completed", summary: "CodeBuddy 副本字节已核对",
            } });
            return;
          }
        } catch {
          // Keep delivery blocked if the durable receipt could not be written.
        }
        pending.nativeUnconfirmed = true;
        return;
      }
      case "input_requested": {
        pending.sink.emit({ type: "input_requested", schema: report.schema });
        void this.forwardInput(pending, report);
        return;
      }
      case "outcome": {
        this.abandonNativeWrites(pending);
        // 终态原因 = worker 的结构化 errors + 期间上报的错误原文（去重、截断）。
        // 只有前者时，CLI 原文（如 Authentication required）会被丢掉，调用方只看到泛化文案。
        const details: string[] = [];
        for (const item of [...report.errors, ...this.workerErrors]) {
          const text = item.trim();
          if (text.length > 0 && !details.some((seen) => seen.includes(text))) details.push(text);
        }
        const detailText = details.join("; ").slice(0, 500);
        const outcome: TurnOutcome = {
          kind: pending.nativeUnconfirmed || report.failureCode !== undefined ? "failed" : report.subtype === "success" && !report.isError ? "completed" : report.subtype === "unknown" ? "unknown" : "failed",
          stopReason: report.stopReason === "turn_complete" || report.stopReason === "output_limit" || report.stopReason === "backend_error" ? report.stopReason : report.stopReason === null ? null : `unknown:${report.stopReason}`,
          serverEpoch: this.options.serverEpoch,
          terminalObservedAfterStop: false,
          agentReported: report.resultText,
          observedModel: pending.observedModel,
          usage: report.usage === null
            ? { source: "unavailable", inputTokens: null, outputTokens: null }
            : { source: "backend", inputTokens: report.usage.inputTokens, outputTokens: report.usage.outputTokens },
          error: pending.nativeUnconfirmed
            ? { code: "NATIVE_WRITE_UNCONFIRMED", message: "CodeBuddy 原生文件变更缺少匹配的执行回执和副本字节证据" }
            : report.failureCode !== undefined
            ? { code: report.failureCode, message: report.failureMessage ?? detailText }
            : report.isError && detailText.length > 0
              ? { code: report.subtype === "unknown" ? "no_structured_result" : report.subtype, message: detailText }
              : null,
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
        };
        pending.resolve(outcome);
        return;
      }
      default:
        return;
    }
  }

  private async forwardInput(pending: PendingRun, report: Extract<WorkerReport, { kind: "input_requested" }>): Promise<void> {
    const worker = this.worker;
    let answer: InputAnswer | "unsupported";
    try {
      answer = await pending.sink.requestInput(report.schema);
    } catch {
      answer = "unsupported";
    }
    if (this.worker === worker && this.activeRuns.has(report.runId) && this.pending.get(report.runId) === pending) {
      this.send({ kind: "input_answer", runId: report.runId, requestId: report.requestId, answer });
    }
  }

  private abandonNativeWrites(pending: PendingRun): void {
    if (pending.nativeCalls.size === 0) return;
    pending.nativeUnconfirmed = true;
    for (const validation of pending.nativeCalls.values()) {
      try {
        pending.sink.confirmNativeWrite?.(validation, "unknown");
      } catch {
        // The persisted pending attempt remains available to recovery.
      }
    }
    pending.nativeCalls.clear();
  }

  private async forwardApproval(pending: PendingRun, report: Extract<WorkerReport, { kind: "approval_requested" }>): Promise<void> {
    const worker = this.worker;
    const { nativeWrite } = report;
    const request: BackendApprovalRequest = {
      requestKind: report.requestKind,
      toolName: report.toolName,
      toolCallId: report.toolCallId,
      attemptId: report.attemptId,
      serverEpoch: this.options.serverEpoch,
      backendRequestId: report.approvalId,
      argumentsText: report.argumentsText,
      targetPaths: report.targetPaths,
      expiresAt: sdkApprovalExpiresAt(
        pending.spec.deadlineAt,
        this.options.approvalTimeoutMs ?? 300_000,
      ),
      ...(nativeWrite === undefined ? {} : { nativeWrite }),
    };
    const strict = this.options.nativeWriteMode !== undefined;
    const current = () => this.worker === worker && this.pending.get(pending.spec.runId) === pending &&
      this.activeRuns.has(pending.spec.runId) && !pending.stopping;
    if (strict) {
      const mode = this.options.nativeWriteMode;
      if (report.requestKind !== "sandbox_write" || nativeWrite === undefined || (mode !== "both" && nativeWrite.tool !== mode) ||
          pending.sink.authorizeNativeWrite === undefined || pending.sink.confirmNativeWrite === undefined ||
          pending.requestedNative.has(report.toolCallId) || nativeWrite.tool !== report.toolName ||
          nativeWrite.attemptId !== pending.spec.attemptId || nativeWrite.attemptId !== report.attemptId ||
          nativeWrite.toolCallId !== report.toolCallId || nativeWrite.backendRequestId !== report.approvalId ||
          nativeWrite.serverEpoch !== this.options.serverEpoch || nativeWrite.backendSessionId !== pending.spec.session.backendSessionId ||
          this.nativeSessionId !== nativeWrite.backendSessionId ||
          report.argumentsText !== nativeWritePreview(nativeWrite) || report.targetPaths.length !== 1 ||
          report.targetPaths[0] !== nativeWrite.targetPath || !current() ||
          !nativeWriteBaselineMatches(this.options.workspaceRoot, nativeWrite)) {
        this.send({ kind: "approval_decision", approvalId: report.approvalId, decision: "channel_lost" });
        return;
      }
      pending.requestedNative.add(report.toolCallId);
    }
    const answer: ApprovalAnswer = await pending.sink.requestApproval(request);
    if (strict && !current()) return;
    let decision = answer.decision === "allow_once" && answer.actor !== "operator" &&
      (strict || this.options.allowAutomaticApproval !== true)
      ? "channel_lost" : answer.decision;
    if (strict && nativeWrite !== undefined && decision === "allow_once") {
      if (!(Date.now() < Date.parse(request.expiresAt)) ||
          !nativeWriteBaselineMatches(this.options.workspaceRoot, nativeWrite) ||
          pending.sink.authorizeNativeWrite?.({ ...request, nativeWrite }) !== true) {
        decision = "channel_lost";
      } else {
        pending.nativeCalls.set(nativeWrite.toolCallId, nativeWrite);
      }
    }
    this.send({
      kind: "approval_decision", approvalId: report.approvalId, decision,
      expiresAt: request.expiresAt,
      ...(strict && decision === "allow_once" && nativeWrite !== undefined ? { nativeWriteDigest: nativeWrite.digest } : {}),
    });
  }

  private send(command: WorkerCommand): void {
    if (command.kind === "shutdown") this.shutdownRequested = true;
    const worker = this.worker;
    const stdin = worker?.stdin ?? null;
    if (stdin === null || worker?.exitCode !== null || stdin.destroyed) return;
    try {
      stdin.write(`${JSON.stringify(command)}\n`);
    } catch {
      /* EPIPE：worker 已退出，命令无处可去 */
    }
  }

  private async waitRunSettled(runId: string, graceMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(200, graceMs);
    while (Date.now() < deadline) {
      if (!this.activeRuns.has(runId)) return true;
      await new Promise((resolve) => setTimeout(resolve, PROCESS_POLL_MS));
    }
    return !this.activeRuns.has(runId);
  }

  /** 超时后逐级停止：cancel → shutdown → 进程树回收；每级都有界。 */
  private async abortTimedOutRun(runId: string): Promise<void> {
    if (!this.activeRuns.has(runId)) return;
    this.send({ kind: "cancel", runId });
    if (await this.settleTimedOutExecution(runId, 1_000)) return;
    // worker 可能卡在 CLI 上：shutdown 让它中断并回收自己的子进程后退出。
    this.send({ kind: "shutdown" });
    if (await this.settleTimedOutExecution(runId, 1_500)) return;
    this.reapOwnedProcesses();
    await this.waitRunProcessesGone(REAP_SETTLE_MS);
    this.reapOwnedProcesses();
    // 回收后 worker 可能还没走完 exit 回调；下一轮派发必须看到旧 worker 已死。
    const workerStopped = await this.waitWorkerStopped(1_000);
    if (!workerStopped || !(await this.waitRunProcessesGone(0))) {
      throw new ZBridgeError("STOP_UNCONFIRMED", "超时执行尚未确认停止，暂停后续派发");
    }
  }

  /** 终态到达后仍要确认本轮工具静止：允许自然退出窗口，超窗即回收后代。 */
  private async settleTimedOutExecution(runId: string, budgetMs: number): Promise<boolean> {
    if (!(await this.waitRunSettled(runId, budgetMs))) return false;
    if (await this.waitRunProcessesGone(QUIESCE_WINDOW_MS)) return true;
    await this.reapRunProcesses();
    return this.waitRunProcessesGone(REAP_SETTLE_MS);
  }

  /**
   * 本轮执行拥有的子进程：优先用进程表按 worker 根的后代/同组枚举（比周期
   * 上报更及时）；不可读时返回 null，不能把未上报后代当作不存在。worker 自身不计入。
   */
  private liveRunProcesses(): number[] | null {
    const workerPid = this.workerPid;
    const group = this.workerGroupId;
    const pids = new Set<number>();
    if (group !== null && group > 1) {
      const read = readProcessTable();
      if (!read.ok) return null;
      if (read.ok) {
        // 组信号与后代枚举都覆盖；worker 已死时同组 CLI 仍在表里（pgid 不变）。
        for (const row of ownedProcesses(read.rows, workerPid ?? group, group)) pids.add(row.pid);
      }
    }
    for (const pid of this.ownedPids) {
      if (pid !== workerPid) pids.add(pid);
    }
    return [...pids].filter(isProcessAlive);
  }

  private async waitRunProcessesGone(budgetMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, budgetMs);
    for (;;) {
      if (this.liveRunProcesses()?.length === 0) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, PROCESS_POLL_MS));
    }
  }

  /** 只回收 worker 的后代，保留已静止的常驻 worker 供下一轮复用。 */
  private async reapRunProcesses(): Promise<void> {
    for (let pass = 0; pass < 3; pass += 1) {
      const pids = this.liveRunProcesses();
      if (pids === null || pids.length === 0) return;
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* ESRCH 等忽略 */
        }
      }
      if (await this.waitRunProcessesGone(150)) return;
    }
  }

  private async waitWorkerStopped(budgetMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, budgetMs);
    while (Date.now() < deadline) {
      if (!this.isWorkerAlive) return true;
      await new Promise((resolve) => setTimeout(resolve, PROCESS_POLL_MS));
    }
    return !this.isWorkerAlive;
  }

  /** 只回收确认归属的进程：worker 自身 + worker 上报过的子进程。 */
  private reapOwnedProcesses(): void {
    for (const pid of this.ownedPids) {
      try {
        if (isProcessAlive(pid)) process.kill(pid, "SIGKILL");
      } catch {
        /* ESRCH 等忽略 */
      }
    }
    // worker 以 detached 启动、自成进程组：组信号能在子进程尚未上报时
    // 也回收 directExecute 启动的 CLI。worker 已死时组号仍保留，
    // 用于回收异常退出留下的孤儿；组已空时 kill(-pgid) 返回 ESRCH。
    const group = this.workerGroupId;
    if (group !== null && group > 1) {
      try {
        process.kill(-group, "SIGKILL");
      } catch {
        /* 组不存在或已清空 */
      }
    }
    if (this.worker?.pid !== undefined && this.worker.exitCode === null) {
      try {
        this.worker.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
  }
}
