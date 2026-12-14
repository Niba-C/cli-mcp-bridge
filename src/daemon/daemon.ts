import { codebuddyControlledPatchEnabled } from "../contracts/config.ts";
import { OpenCodeNativeEvidence } from "../backend/opencode/native-evidence.ts";
import { OpenCodeNativeQualification } from "../backend/opencode/native-qualification.ts";
/**
 * 本地 daemon（OC-04）。
 *
 * 职责：单实例锁、代际、工作区登记、启动恢复（worker 归属核对 + 数据库收敛）、
 * 两条 Unix IPC、调度与本地审批队列。gateway/客户端断开不影响 run；MCP gateway
 * 属 OC-05，本文件不实现。
 *
 * 边界（诚实声明）：
 * - OpenCode 原生写入预览仅由本地工作区配置开启，使用独占的 Seatbelt worker；
 * - daemon 只回收自己启动、且身份确认的 worker/后代；证据不足一律 unknown 并阻塞会话。
 */
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { OpenCodeHttpAdapter } from "../backend/opencode/adapter.ts";
import type { WorkerCommand } from "../backend/opencode/worker.ts";
import type { ProcessTableRead } from "../core/proc.ts";
import { discoverOpenCodeProtocol, type OpenCodeProtocol } from "../backend/opencode/discovery.ts";
import { OpenCodeWorker, serveCommandForProtocol } from "../backend/opencode/worker.ts";
import { ensureBackendRuntime, hasBackendRuntime, registerBackendRuntime } from "../backend/registry.ts";
import { resolveCodebuddySystemSdk } from "../backend/codebuddy/system-sdk.ts";
import { CodebuddyAdapter } from "../backend/codebuddy/adapter.ts";
import { codebuddyNativeWritePolicy, type CodebuddyNativeWriteMode } from "../backend/codebuddy/native-write.ts";
import {
  CodebuddyNativeEvidence, prepareCodebuddyNativeFixture, type CodebuddyNativeQualificationOptions,
} from "../backend/codebuddy/native-qualification.ts";
import { QoderAdapter } from "../backend/qoder/adapter.ts";
import { QODER_LIVE_SESSION_PREFIX } from "../backend/qoder/protocol.ts";
import { SdkRunCoordinator } from "../backend/registry.ts";
import { OpenCodeRunCoordinator } from "../backend/opencode/coordinator.ts";
import { nativeAwareApprovalPayloadHash, type NativeWriteOutcome, type NativeWriteValidation } from "../contracts/native-write.ts";
import { validateNativeWriteApproval } from "../backend/native-write.ts";
import {
  buildModelGate,
  parseModelRef,
  parseProviderConfigFile,
  LEGACY_MODEL_REF,
  type ModelGate,
} from "../backend/opencode/profile.ts";
import type {
  BackendModelSelection,
  BackendSessionRef,
  ControlChannelIsolationStatus,
  NativeWriteApprovalRequest,
} from "../contracts/backend.ts";
import type { ApprovalDecision } from "../contracts/approval.ts";
import type { ApprovalRule, ApprovalRuleInput, WorkspaceApprovalPolicy } from "../contracts/approval-rule.ts";
import type { InputAnswer } from "../contracts/input.ts";
import type { AutomaticOperations } from "../contracts/tools.ts";
import { TEMPORARY_COMMAND_POLICY_VERSION } from "../contracts/controlled-command.ts";
import {
  nativeApprovalCapability,
  type BackendExecutionCapability,
  type BackendWorkspaceCapability,
  type ExecutionCapabilitySummary,
  type WorkspaceEditMode,
} from "../contracts/operation.ts";
import { CONTRACT_VERSION, OPENCODE_ADAPTER_ID, type BackendId } from "../contracts/version.ts";
import {
  buildWorkerIsolationPolicy,
  canonicalPath,
  controlChannelIsolationStatus,
  resolveIsolationRuntime,
  writeIsolationProfile,
} from "../core/seatbelt.ts";
import type { ProductConfig, WorkspaceConfig } from "../contracts/config.ts";
import { backendEntryFingerprint, privateFileDigest, providerEntriesDigest } from "../core/config-fingerprint.ts";
import { ZBridgeError } from "../contracts/errors.ts";
import { payloadHash } from "../contracts/json.ts";
import { assertWorkspaceAllowed, type Principal } from "../contracts/common.ts";
import { newId, isId, type ApprovalId, type ArtifactId, type InputRequestId, type PrincipalId, type WorkspaceId, type RunId, type SessionId } from "../contracts/ids.ts";
import type { IsoTimestamp } from "../contracts/common.ts";
import { isTerminalRunState, type RunSnapshot } from "../contracts/run.ts";
import type { Run } from "../contracts/run.ts";
import type { ResultManifest, SessionRecord } from "../storage/types.ts";
import { WORKSPACE_PROFILES, type Workspace, type WorkspaceProfile, type WorkspaceSummary } from "../contracts/workspace.ts";
import { ArtifactManager } from "./artifacts.ts";
import { WORKSPACE_PATCH_LABEL } from "../core/workspace-patch.ts";
import { sha256OfText } from "../core/patch-apply.ts";
import { BridgeStore } from "../storage/store.ts";
import { DaemonApprovalQueue, type ApprovalListItem } from "./approvals.ts";
import { ApprovalRules } from "./approval-rules.ts";
import { decideOperationApproval } from "./automatic-approval.ts";
import { ControlledCommandService } from "./controlled-commands.ts";
import { CodebuddyApprovalReviewer, type ApprovalReviewer } from "./model-reviewer.ts";
import { MODEL_REVIEW_POLICY } from "../contracts/model-review.ts";
import { IpcServer } from "./ipc.ts";
import { daemonContractMismatch } from "./protocol.ts";
import { resolveDaemonPaths, type DaemonPaths } from "./layout.ts";
import { ensureDaemonDir, InstanceLock, processIdentity } from "./lock.ts";
import { reclaimWorkerRecord, verifyOwnership, type OwnershipVerdict } from "./ownership.ts";
import { OperationService, OPERATION_POLICY_VERSION, projectOperation } from "./operations.ts";
import { patchInstruction } from "../contracts/patch.ts";
import { RunInputs } from "./run-inputs.ts";
import { Scheduler, type QueuedView, type RuntimeHandle, type StartOutcome, type StopReport } from "./scheduler.ts";
import {
  assertWorkspaceRegistrationRoots, assertWorkspaceWorkerRoots, workspaceSourceRoots, WorkspaceManager,
  type RegistrationResult,
} from "./workspacemgr.ts";
import { WorkspaceWriteLedger } from "./workspace-write-ledger.ts";
import { WorkspacePathRegistry, workspacePathUnavailable } from "./workspace-path.ts";
import type { WorkspaceDisposition, WorkspacePathEditBackend } from "../storage/repositories/workspace-path.ts";

export interface DaemonOptions {
  readonly dataRoot: string;
  /** 已通过 `validateConfigObject` 的产品配置（v3，或 v2 内存规范化结果）；daemon 不再接受配置注入。 */
  readonly config: ProductConfig;
  /**
   * OpenCode 可执行文件绝对路径（CLI 显式参数）。
   * 优先级：该次显式参数 > 配置项 backends.opencode.executable > 报错。
   */
  readonly executable?: string;
  /**
   * 供应商配置对象（含密钥）；只写进受控运行目录，绝不打印、不落库。
   * 显式参数优先；未提供时读配置项 backends.opencode.providerConfigFile。
   */
  readonly providerConfig?: unknown;
  /** **仅供离线测试**：用模拟服务子进程代替真实 `opencode serve`。 */
  readonly testBackendCommand?: { readonly fixturePath: string; readonly scenario: string };
  /** 本机验收夹具的 loopback 模型端口。仅供直接构造的合成测试 daemon。 */
  readonly testOpenCodeModelPort?: number;
  /** 仅供直接构造的合成测试 daemon，禁止连接其他模型地址。 */
  readonly testCodebuddyNativeFixturePort?: number;
  /**
   * **仅供离线测试**：SDK 后端（codebuddy/qoder）的 worker 注入 fake SDK 模块。
   * 生产路径未提供时对应后端不可选择（assertBackendSelectable 拒绝）。
   */
  readonly testSdkModuleIds?: { readonly codebuddy?: string; readonly qoder?: string };
  /**
   * **仅供离线测试**：缩短 SDK adapter 的 deadline 宽限，便于在秒级复现
   * 超时回收与调度串行；生产缺省为 worker 启动超时（20s）。
   */
  readonly testSdkDeadlineGraceMs?: number;
  /** **仅供离线测试**：注入进程表读取（验证恢复的保守分支）。 */
  readonly testProcessTable?: () => ProcessTableRead;
  readonly now?: () => IsoTimestamp;
  readonly onEvent?: (message: string) => void;
  /** 本进程实际加载的配置文件路径；仅供 operator 管理状态，不进入 client/MCP 输出。 */
  readonly sourceConfigPath?: string;
  /** 显式覆盖的供应商文件路径（仅用于 status 说明覆盖来源）。 */
  readonly sourceProviderConfigPath?: string;
}

/** OC-09：单个后端在本 daemon 中加载后的摘要（客户端可见，无本机路径/凭据）。 */
export interface BackendStatusSummary {
  readonly id: BackendId;
  readonly adapter: string;
  readonly enabled: boolean;
  /** daemon 当前进程已加载该配置项（不是磁盘文件是否变化）。 */
  readonly loaded: boolean;
  readonly runtimeState: "not_started" | "running" | "stopped" | "unknown";
  readonly defaultModel: string | null;
  readonly allowedModels: readonly string[];
  /** 配置锁定的版本；不是观测值。 */
  readonly configuredVersion: string;
  /** 运行时实际观测到的版本；没有证据时为 null。 */
  readonly observedVersion: string | null;
  readonly profiles: readonly WorkspaceProfile[];
  readonly workspaces: readonly BackendWorkspaceCapability[];
  readonly execution: BackendExecutionCapability;
}

/** 本机管理状态：只在 operator 通道返回，包含无凭据的加载摘要。 */
export interface BackendManagementStatus extends BackendStatusSummary {
  readonly entryFingerprint: string;
  readonly privateConfigDigest: string | null;
  readonly executable: string | null;
  readonly executableSource: "cli_override" | "config" | "default" | null;
  readonly providerConfigFile: string | null;
  readonly providerConfigSource: "cli_override" | "config" | null;
  readonly providerConfigDigest: string | null;
  readonly authMode: "cli-login" | "credential-file" | null;
  readonly authFile: string | null;
}

export interface ManagementStatus extends DaemonStatus {
  readonly activeCommandOperationId: string | null;
  readonly activeCommandOperationIds: readonly string[];
  readonly loadedConfigPath: string | null;
  readonly approvalReviewer: {
    readonly configuredModel: string | null;
    readonly timeoutMs: number | null;
    readonly activeModel: string | null;
  };
  readonly backendDetails: readonly BackendManagementStatus[];
  readonly overrides: {
    readonly executable: string | null;
    readonly providerConfigFile: string | null;
  };
}

export interface DaemonStatus {
  /** OC-09：产品契约版本；新 gateway/CLI 用它在派发前识别旧 daemon。 */
  readonly contractVersion: string;
  readonly running: boolean;
  readonly pid: number;
  readonly serviceEpoch: number;
  readonly serverEpoch: number | null;
  readonly activeRunId: RunId | null;
  readonly activeRunIds: readonly RunId[];
  readonly queue: readonly QueuedView[];
  readonly pendingApprovals: number;
  readonly workspaces: number;
  readonly sessions: number;
  readonly editEnabled: false;
  readonly controlChannelIsolation: ControlChannelIsolationStatus;
  /**
   * OC-10：产品整体执行能力。三后端的细节在 `backends[].execution`。
   *
   * `editEnabled` 是正式原生编辑能力的历史兼容字段。受控补丁和 OpenCode 写入预览
   * 有各自的准入条件，正式能力由 `execution.edit` 声明。
   */
  readonly execution: ExecutionCapabilitySummary;
  readonly supportedProfiles: readonly WorkspaceProfile[];
  readonly lastRecovery: RecoverySummary | null;
  /** OC-05：gateway capabilities 需要的受控上限（timeoutMs 校验等）。 */
  readonly limits: {
    readonly activeRuns: number;
    readonly runTimeoutMs: number;
    readonly waitTimeoutMs: number;
    readonly queueTtlMs: number;
    readonly approvalTimeoutMs: number;
    readonly artifactMaxBytes: number;
  };
  /**
   * OC-08：OpenCode 本地模型允许列表摘要（兼容视图，固定指 opencode）。
   * OC-09：未配置 OpenCode 时为 null；查询不启动 worker、不调用模型。
   */
  readonly models: {
    readonly default: string;
    readonly allowed: readonly string[];
  } | null;
  /** OC-09：新会话省略 backend 时的默认后端（本进程已加载值）。 */
  readonly defaultBackend: BackendId;
  /** OC-09：三个后端中已配置项的顺序稳定摘要（仅已配置项）。 */
  readonly backends: readonly BackendStatusSummary[];
}

export interface WorkerRecoveryReport {
  readonly serverEpoch: number;
  readonly pid: number;
  readonly verdict: OwnershipVerdict["kind"];
  readonly attempted: boolean;
  readonly confirmedStopped: boolean;
  readonly detail: string;
}

export interface RecoverySummary {
  readonly at: IsoTimestamp;
  readonly workers: readonly WorkerRecoveryReport[];
  readonly runsConverged: number;
  readonly blockedSessions: number;
  readonly notes: readonly string[];
}

interface OpencodeRuntime {
  handle: RuntimeHandle | null;
  generation: number;
  closing?: Promise<void>;
}

interface WorkspaceRuntime extends OpencodeRuntime {
  readonly workspaceId: WorkspaceId;
  /** 登记产物的工作副本根；SDK worker 的 cwd 来源（OC-09）。 */
  copyRoot: string | null;
}

interface ProfileWorkspace {
  readonly workspace: Workspace;
  readonly config: WorkspaceConfig;
  readonly copyAvailable: boolean;
}

type ProfileAdmission =
  | { readonly state: "available"; readonly mode: WorkspaceEditMode | null }
  | { readonly state: "unverified" | "unavailable"; readonly error: ZBridgeError };

export class Daemon {
  private readonly options: DaemonOptions;
  private readonly paths: DaemonPaths;
  private readonly lock: InstanceLock;
  /** OC-08：从 opencode `modelProfiles` 生成的允许列表；未配置 opencode 时为 null。 */
  private readonly modelGate: ModelGate | null;
  /** OC-09：v3 配置里的 opencode 项（v2 输入经内存规范化后同样有这一项；可缺失）。 */
  private readonly opencodeConfig: Extract<ProductConfig["backends"][string], { adapter: "opencode-http" }> | null;
  /** 解析后的供应商配置（providerID → OpenCode 配置对象；含密钥，不打印不落库）。 */
  private readonly providerEntries: Readonly<Record<string, unknown>>;
  private readonly entryFingerprints = new Map<BackendId, string>();
  private readonly privateConfigDigests = new Map<BackendId, string | null>();
  private readonly loadedProviderDigest: string | null;
  /**
   * OC-10-05：工具执行隔离的**前提**（配置要求隔离 ∧ 本机 Seatbelt 确实可应用）。
   *
   * 它只是前提，不是结论：对外状态由 `controlChannelIsolationStatus()` 结合
   * 实际启动结果得出——配了 `auto` 不等于隔离生效。
   */
  private readonly isolation: { readonly enforced: boolean; readonly reason: string | null };
  /**
   * 实际启动结果：worker 是否真的在沙箱内就绪过。
   *
   * 记录点必须是「worker 已就绪」而不是「profile 已生成」——profile 生成后
   * 仍可能因为 CLI 在 `(deny default)` 下起不来而永远没有 ready。
   */
  private readonly isolationLaunches = { sandboxed: 0, unsandboxed: 0 };
  private store: BridgeStore | null = null;
  private serviceEpoch = 0;
  private principalIdValue: PrincipalId | null = null;
  private readonly clientServer: IpcServer;
  private readonly operatorServer: IpcServer;
  private approvals: DaemonApprovalQueue | null = null;
  private approvalReviewer: ApprovalReviewer | undefined;
  private scheduler: Scheduler | null = null;
  private artifacts: ArtifactManager | null = null;
  private runInputs: RunInputs | null = null;
  private workspaceWrites: WorkspaceWriteLedger | null = null;
  private workspacePaths: WorkspacePathRegistry | null = null;
  /** OC-10-03：受控补丁的提议／批准／应用服务（不碰 worker，只碰工作副本与库）。 */
  private operationService: OperationService | null = null;
  private controlledCommands: ControlledCommandService | null = null;
  private readonly runtimes = new Map<WorkspaceId, WorkspaceRuntime>();
  private readonly editRuntimes = new Map<SessionId, OpencodeRuntime>();
  /** OC-09：SDK 后端运行时按产品会话独立（key = backendId:sessionId）。 */
  private readonly sdkRuntimes = new Map<string, {
    readonly handle: RuntimeHandle;
    readonly workspaceId: WorkspaceId;
    readonly generation: number;
    readonly nativeEvidenceRef?: string;
  }>();
  private lastRecovery: RecoverySummary | null = null;
  private running = false;
  private shuttingDown = false;
  private observerTimer: NodeJS.Timeout | null = null;
  private observerBusy = false;

  /** 后代身份观测频率：足够捕捉「服务先死、shell 还活着」的窗口。 */
  private static readonly OBSERVE_INTERVAL_MS = 1_000;

  constructor(options: DaemonOptions) {
    this.options = options;
    this.paths = resolveDaemonPaths(options.dataRoot);
    this.lock = new InstanceLock(this.paths.lockFile);
    // OC-10-05：配置要求隔离时才探测 Seatbelt。探测失败时保留 review 路径，
    // 拒绝写入预览，状态保持 unverified。
    this.isolation = resolveIsolationRuntime(options.config.isolation.mode);
    // OC-09：配置是 v3 三后端结构（v2 输入已在读取边界内存规范化）。
    // OpenCode 项可缺失：只启用 CodeBuddy/Qoder 的实例不要求 OpenCode 可执行文件
    // 或供应商配置；缺失时 opencode 选择由 assertBackendSelectable 明确拒绝。
    const opencodeEntry = options.config.backends.opencode;
    if (opencodeEntry !== undefined && opencodeEntry.adapter !== OPENCODE_ADAPTER_ID) {
      throw new ZBridgeError("BACKEND_UNAVAILABLE", "backends.opencode 的 adapter 不是 opencode-http", {
        details: { adapter: opencodeEntry.adapter },
      });
    }
    this.opencodeConfig = opencodeEntry ?? null;
    // OC-08：配置与供应商文件在构造期解析，格式错误让 daemon 启动直接失败；
    // default 供应商必须存在（worker 配置的 model/small_model 依赖它）。
    // OC-09：disabled 的 OpenCode 项不要求供应商配置——禁用后端的缺失项不能阻塞启动。
    this.modelGate = opencodeEntry === undefined ? null : buildModelGate(opencodeEntry.modelProfiles);
    this.providerEntries = opencodeEntry !== undefined && opencodeEntry.enabled ? this.resolveProviderEntries() : {};
    if (opencodeEntry !== undefined && opencodeEntry.enabled && this.modelGate !== null && !Object.hasOwn(this.providerEntries, this.modelGate.defaultModel.providerID)) {
      throw new ZBridgeError("BACKEND_UNAVAILABLE", "供应商配置缺少 default profile 指向的供应商", {
        details: { providerID: this.modelGate.defaultModel.providerID, configured: Object.keys(this.providerEntries) },
      });
    }
    // OC-09 管理状态：加载期快照指纹（不含凭据内容），供 status 比对磁盘配置。
    this.loadedProviderDigest = opencodeEntry !== undefined && opencodeEntry.enabled ? providerEntriesDigest(this.providerEntries) : null;
    for (const [id, entry] of Object.entries(options.config.backends) as Array<[BackendId, ProductConfig["backends"][string]]>) {
      this.entryFingerprints.set(id, backendEntryFingerprint(entry));
      const privateDigest =
        entry.adapter === OPENCODE_ADAPTER_ID
          ? null
          : entry.auth.mode === "cli-login"
            ? null
            : privateFileDigest(entry.auth.file);
      this.privateConfigDigests.set(id, privateDigest);
    }
    this.clientServer = new IpcServer({
      path: this.paths.clientSocket,
      source: "client",
      handler: (context) => this.handleClient(context.envelope.kind, context.envelope.payload, context.signal),
    });
    this.operatorServer = new IpcServer({
      path: this.paths.operatorSocket,
      source: "operator",
      handler: (context) => this.handleOperator(context.envelope.kind, context.envelope.payload),
    });
  }

  // ---------------------------------------------------------------- 启动

  async start(): Promise<void> {
    if (this.running) return;
    assertWorkspaceRegistrationRoots(this.options.config, this.paths);
    ensureDaemonDir(this.paths.dataRoot);
    ensureDaemonDir(this.paths.daemonDir);
    chmodSync(this.paths.daemonDir, 0o700);
    chmodSync(this.paths.dataRoot, 0o700);
    this.lock.acquire();

    try {
      const dbDir = join(this.paths.dataRoot, "data");
      ensureDaemonDir(dbDir);
      this.store = BridgeStore.open(join(dbDir, "opencode-bridge.sqlite"));
      this.runInputs = new RunInputs(this.store);
      this.workspaceWrites = new WorkspaceWriteLedger(this.store);
      this.workspacePaths = new WorkspacePathRegistry(this.store, this.paths, this.workspaceWrites);
      const pathAuthorizations = this.store.workspacePaths.list();
      const pathNames = new Set(pathAuthorizations.map(({ workspaceId }) => this.requireStore().workspaces.require(workspaceId).name));
      if (this.options.config.workspaces.some(({ id }) => pathNames.has(id))) {
        throw workspacePathUnavailable("workspace_path_name_reserved");
      }
      const service = this.store.beginService({ pid: process.pid });
      this.serviceEpoch = service.serviceEpoch;
      this.principalIdValue = this.ensurePrincipal();
      // Verify old workers before observing or replacing any prior-generation copy.
      this.lastRecovery = await this.recover();
      const workersStopped = this.lastRecovery.workers.every(({ confirmedStopped }) => confirmedStopped);
      const writes = this.requireWorkspaceWrites();
      writes.recoverPending(workersStopped);
      this.store.cancelPendingApprovalsOnRestart();
      const registrations = new WorkspaceManager(this.store, this.paths).registerAllFromConfig(
        this.options.config, (workspace, previous) => {
          if (!workersStopped) throw new ZBridgeError("STOP_UNCONFIRMED", "旧 worker 尚未确认退出");
          if (previous !== undefined) writes.retireGeneration(previous);
          writes.initializeGeneration(workspace);
        },
      );
      for (const registration of registrations) {
        this.runtimes.set(registration.workspace.workspaceId, {
          handle: null,
          workspaceId: registration.workspace.workspaceId,
          generation: registration.workspace.generation,
          copyRoot: registration.workspace.copyRoot ?? null,
        });
      }
      for (const { workspaceId, revokedAt } of pathAuthorizations) {
        if (revokedAt === null) this.registerPathRuntime(this.store.workspaces.require(workspaceId));
      }
      const rules = this.approvalRules();
      const reviewerConfig = this.options.config.approvalReviewer;
      const codebuddy = this.options.config.backends.codebuddy;
      const testSdkModule = this.options.testSdkModuleIds?.codebuddy;
      if (this.isolation.enforced && reviewerConfig !== undefined && reviewerConfig.enabled !== false &&
          codebuddy?.adapter === "codebuddy-sdk" && codebuddy.enabled && codebuddy.auth.mode === "cli-login") {
        this.approvalReviewer = new CodebuddyApprovalReviewer({
          executable: codebuddy.executable, ...reviewerConfig, dataRoot: this.paths.dataRoot,
          protectedRoots: [this.paths.workspacesDir, this.paths.artifactsDir, join(this.paths.dataRoot, "backends"), ...this.controlPlaneFiles(),
            ...Object.values(this.options.config.backends).flatMap((backend) =>
              backend.adapter !== OPENCODE_ADAPTER_ID && backend.auth.mode === "credential-file" ? [backend.auth.file] : [])],
          protectedSourceRoots: () => this.protectedSourceRoots(),
          sdkModule: testSdkModule ?? codebuddy.controlledPatchSdkFile ?? codebuddy.sdkFile,
        });
      }
      this.approvals = new DaemonApprovalQueue(this.store,
        ({ summary }, nativeWrite) => this.requireStore().workspacePaths.forWorkspace(summary.workspaceId) === null
          ? rules.decide(summary, nativeWrite) : null,
        ({ summary }, nativeWrite) => this.requireStore().workspacePaths.forWorkspace(summary.workspaceId) === null
          ? rules.preview(summary, nativeWrite) : null,
        this.approvalReviewer);
      ensureDaemonDir(this.paths.artifactsDir);
      this.artifacts = new ArtifactManager(this.store, this.paths.artifactsDir, this.options.config.limits);
      this.controlledCommands = new ControlledCommandService({
        store: this.store, artifacts: this.artifacts, dataRoot: this.paths.dataRoot,
        daemonDir: this.paths.daemonDir, serviceEpoch: this.serviceEpoch,
        protectedSourceRoots: () => this.protectedSourceRoots(),
        configFor: (backendId, workspaceId) => {
          if (!this.isolation.enforced) return [];
          const workspace = this.requireStore().workspaces.require(workspaceId);
          const declared = this.options.config.workspaces.find((entry) => entry.id === workspace.name)?.commandPreview ?? [];
          return declared.filter((entry) => (entry.backend ?? "opencode") === backendId);
        },
        toolsFor: (backendId, workspaceId) => this.commandTools(backendId, this.requireStore().workspaces.require(workspaceId).name),
        reserveSlot: (runId, operationId) => this.requireScheduler().reserveCommandSlot(runId, operationId),
        onEvent: this.options.onEvent,
      });
      // OC-10-03：operations 服务在 scheduler 之前建立（scheduler 的旧实例由闭包延迟读取）。
      this.operationService = new OperationService({
        store: this.store,
        artifacts: this.artifacts,
        isWorkspaceBusy: (workspaceId, ownRunId) => this.scheduler?.isWorkspaceBusy(workspaceId, ownRunId) ?? false,
        policyVersion: OPERATION_POLICY_VERSION,
        commands: this.controlledCommands,
        onEvent: (message) => this.options.onEvent?.(`operations: ${message}`),
      });
      this.registerSdkBackendRuntimes();
      this.scheduler = this.buildScheduler();

      // 崩溃可能停在「文件已写、回执未落」的位置：这类记录是 unknown（带 executing 标记），
      // 不能被当成 approved 继续执行，也不能自动猜结论——只提示，由 operator 走 verify 收敛。
      const unresolvedOps = this.operationService.listUnresolved();
      if (unresolvedOps.length > 0) {
        this.options.onEvent?.(
          `operations: 存在 ${unresolvedOps.length} 条未核对的操作（${unresolvedOps
            .map((item) => item.operationId)
            .join(",")}），需 zbridge operator verify 收敛后才允许应用同工作区的新操作`,
        );
      }
      await this.clientServer.start();
      await this.operatorServer.start();
      this.running = true;
      this.writeRunInfo();
      this.startObserver();
    } catch (error) {
      this.cleanupAfterFailedStart();
      throw error;
    }
  }

  private buildScheduler(): Scheduler {
    const store = this.requireStore();
    const approvals = this.requireApprovals();
    if (this.principalIdValue === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "principal 未初始化");
    return new Scheduler({
      store,
      approvals,
      principalId: this.principalIdValue,
      backendSelection: {
        defaultBackendId: () => this.options.config.defaultBackend,
        assertBackendSelectable: (backendId) => this.assertBackendSelectable(backendId),
      },
      allowedWorkspaceIds: () => this.principal().allowedWorkspaces,
      assertProfileAllowed: (backendId, workspaceId, profile) => this.assertProfileAllowed(backendId, workspaceId, profile, true),
      assertAutomaticOperationsAllowed: (backendId, workspaceId, profile, requested) =>
        this.assertAutomaticOperationsAllowed(backendId, workspaceId, profile, requested),
      assertQoderLiveSession: (session) => this.assertQoderLiveSession(session),
      runtime: {
        ensure: (backendId, workspaceId, generation, sessionId) => this.ensureRuntime(backendId, workspaceId, generation, sessionId),
        prepareSession: (handle, sessionId, model) => this.prepareSession(handle, sessionId, model),
        beforeDispatch: (handle, runId) => this.captureRunBaseline(handle, runId),
        onRunSettled: (handle, runId) => this.onRunSettled(handle, runId),
        captureArtifacts: (runId) => this.captureArtifacts(runId),
        closeAll: async () => this.closeRuntimes(),
      },
      limits: {
        activeRuns: this.options.config.limits.activeRuns,
        queueTtlMs: this.options.config.limits.queueTtlMs,
        runTimeoutMs: this.options.config.limits.runTimeoutMs,
        queueCapacity: this.options.config.limits.queuedRuns,
        stopGraceMs: 3_000,
      },
      onEvent: this.options.onEvent,
      // OC-10-03：受控补丁协议说明随派发注入；受理回执的 requestHash 不含这段文本。
      patchPrompt: (workspaceId) => store.workspacePaths.forWorkspace(workspaceId) === null ? patchInstruction() : undefined,
      commandPrompt: (backendId, workspaceId, profile, requested) =>
        this.usesCodebuddyControlledPatch(backendId) || ((backendId === "opencode" || backendId === "codebuddy") && profile === "edit")
        ? "" : this.controlledCommands?.instruction(backendId, workspaceId, requested?.temporaryCommand) ?? "",
      onCompleted: async (runId, context, requested) => {
        const run = store.runs.require(runId);
        if (!this.isolation.enforced || this.usesCodebuddyControlledPatch(run.backendId) ||
            (run.backendId !== "opencode" && run.profile !== "review")) return;
        const session = store.sessions.require(run.sessionId);
        const workspace = store.workspaces.require(session.workspaceId);
        const config = this.options.config.workspaces.find((entry) => entry.id === workspace.name);
        if (requested === undefined) {
          const reviewer = this.approvalReviewer;
          if (reviewer === undefined || !config?.modelApprovalBackends?.some((backend) => backend === run.backendId)) return;
          await this.requireOperationService().applyAutomatic(runId, (record) => {
            const test = this.controlledCommands?.reviewTest(record);
            if (test == null) return null;
            return reviewer.review(test.descriptor, record.expiresAt, context.signal)
              .catch(() => ({ verdict: "defer" as const, reason: "unavailable" as const }))
              .then((result) => ({
                modelReview: { ...result, model: reviewer.model, baseline: test.baseline, policyVersion: MODEL_REVIEW_POLICY },
              }));
          }, context);
          return;
        }
        const policy = config?.[`${run.backendId}AutoApproval`];
        const rule = requested.commandId === undefined ? undefined : store.approvalRules.listCommands(workspace.workspaceId, workspace.generation)
          .find((item) => item.backendId === run.backendId && item.profile === run.profile && item.commandId === requested.commandId);
        const { legacyMiss } = store.approvalRules.getPolicy(workspace.workspaceId, workspace.generation);
        await this.requireOperationService().applyAutomatic(runId, (record) => {
          if (record.kind === "shell_exec" && record.policyVersion !== TEMPORARY_COMMAND_POLICY_VERSION && rule !== undefined) {
            const current = this.controlledCommands?.registeredApproval(record);
            return current?.commandId === rule.commandId && current.definitionHash === rule.definitionHash
              ? { approvalRuleId: rule.ruleId } : null;
          }
          if (record.kind === "shell_exec" && record.policyVersion !== TEMPORARY_COMMAND_POLICY_VERSION && policy === undefined) return null;
          const decision = decideOperationApproval(policy, record, requested);
          return decision === "deny" && legacyMiss === "ask" && record.policyVersion !== TEMPORARY_COMMAND_POLICY_VERSION ? null : decision;
        }, context);
      },
    });
  }

  private assertAutomaticOperationsAllowed(
    backendId: BackendId, workspaceId: WorkspaceId, profile: WorkspaceProfile, requested: AutomaticOperations,
  ): void {
    if ((backendId === "opencode" || backendId === "codebuddy") && profile === "edit") {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "edit 仅开放单文件变更，受控操作使用 review 会话");
    }
    if (this.usesCodebuddyControlledPatch(backendId)) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "CodeBuddy 受控补丁仅允许 operator 审批后应用");
    }
    const workspace = this.requireStore().workspaces.require(workspaceId);
    const config = this.options.config.workspaces.find((entry) => entry.id === workspace.name);
    if (!this.isolation.enforced || config === undefined) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "本轮自动操作需要已启用隔离的工作区");
    }
    if (backendId === "qoder" && (profile !== "review" || requested.patch === true)) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "Qoder 仅在 review 会话自动执行受控命令");
    }
    if (requested.patch === true && config[`${backendId}AutoApproval`] === undefined) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "本轮自动应用需要为所选后端配置工作区自动审批规则");
    }
    if (requested.patch === true && profile !== "review") {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "受控补丁提议使用 review 会话");
    }
    if (requested.commandId !== undefined &&
      !config.commandPreview?.some((entry) => (entry.backend ?? "opencode") === backendId && entry.id === requested.commandId)) {
      throw new ZBridgeError("INVALID_ARGUMENT", "指定的命令没有在当前工作区登记给所选后端");
    }
    if (requested.temporaryCommand !== undefined &&
      !config[`${backendId}CommandTools`]?.some((tool) => tool.id === requested.temporaryCommand?.tool)) {
      throw new ZBridgeError("INVALID_ARGUMENT", "临时命令的工具未在当前工作区登记");
    }
  }

  private approvalRules(): ApprovalRules {
    return new ApprovalRules(this.requireStore(), this.options.config, this.isolation.enforced);
  }

  /** OC-10-03：补丁提议的摄入钩子，供两个 coordinator 在 run 收敛前调用。 */
  private intakePatchText(runId: RunId, text: string, allowPatch = true, allowCommand = true): void {
    const service = this.operationService;
    if (service === null) return;
    const store = this.requireStore();
    const workspaceId = store.sessions.require(store.runs.require(runId).sessionId).workspaceId;
    if (store.workspacePaths.forWorkspace(workspaceId) !== null) return;
    // 拒绝原因已由 service 自己写成事件；这里不再重复记录，只保证异常不外泄。
    try {
      if (allowPatch) service.intakeFromText(runId, text);
    } catch (error) {
      this.options.onEvent?.(`patch intake failed: ${runId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      if (allowCommand) this.controlledCommands?.intake(runId, text);
    } catch (error) {
      const code = error instanceof ZBridgeError ? error.code : "command_precheck_failed";
      this.options.onEvent?.(`command intake rejected: ${runId}: ${code}`);
    }
  }

  private cleanupAfterFailedStart(): void {
    // 启动失败也要关掉可能已经监听的 socket，不留「半启动」现场。
    try {
      void this.clientServer.close();
    } catch {
      // 未监听时 close 无操作。
    }
    try {
      void this.operatorServer.close();
    } catch {
      // 同上。
    }
    this.stopObserver();
    this.lock.release();
    try {
      this.store?.close();
    } catch {
      // 关闭失败不掩盖原始错误。
    }
    this.store = null;
  }

  private ensurePrincipal(): PrincipalId {
    const existing = (() => {
      if (!existsSync(this.paths.principalFile)) return null;
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.paths.principalFile, "utf8"));
        if (parsed === null || typeof parsed !== "object") return null;
        const candidate = (parsed as Record<string, unknown>)["principalId"];
        if (typeof candidate === "string" && isId("principal", candidate)) return candidate as PrincipalId;
        return null;
      } catch {
        return null;
      }
    })();
    if (existing !== null) return existing;
    mkdirSync(join(this.paths.dataRoot, "operator"), { recursive: true, mode: 0o700 });
    const created = newId("principal");
    writeFileSync(this.paths.principalFile, `${JSON.stringify({ principalId: created })}\n`, { mode: 0o600 });
    return created;
  }

  private principal() {
    if (this.principalIdValue === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "daemon 尚未完成启动");
    return {
      principalId: this.principalIdValue,
      allowedWorkspaces: [...this.runtimes.keys()].filter((workspaceId) =>
        this.requireStore().workspacePaths.forWorkspace(workspaceId)?.revokedAt == null),
      role: "owner" as const,
    };
  }

  // ---------------------------------------------------------------- 恢复

  private async recover(): Promise<RecoverySummary> {
    const store = this.requireStore();
    const workerReports: WorkerRecoveryReport[] = [];
    const candidates = ["active", "crashed", "unknown"] as const;
    for (const record of candidates.flatMap((status) => store.listWorkersByStatus(status))) {
      const verdict = verifyOwnership(record);
      const reclaim = await reclaimWorkerRecord(record, {
        ...(this.options.testProcessTable === undefined ? {} : { readTable: this.options.testProcessTable }),
        graceMs: 3_000,
      });
      const status = reclaim.confirmedStopped ? "stopped" : "unknown";
      store.markWorkerStatus(record.serverEpoch, status, { note: `${verdict.kind}: ${reclaim.detail}` });
      if (!reclaim.confirmedStopped) {
        // 旧 worker 代际已不可用：绑定与 dispatch 由 recoverPendingRuns 收敛为 unknown。
        store.stopServer(record.serverEpoch, store.now(), "crashed");
      }
      workerReports.push({
        serverEpoch: record.serverEpoch,
        pid: record.pid,
        verdict: verdict.kind,
        attempted: reclaim.attempted,
        confirmedStopped: reclaim.confirmedStopped,
        detail: reclaim.detail,
      });
      this.options.onEvent?.(
        `recovery worker ${record.serverEpoch}: ${verdict.kind}, attempted=${reclaim.attempted}, confirmed=${reclaim.confirmedStopped}`,
      );
    }
    const dbReport = store.recoverPendingRuns();
    const blockedSessions = dbReport.runs.filter((run) => run.blocked).length;
    return {
      at: store.now(),
      workers: workerReports,
      runsConverged: dbReport.runs.length,
      blockedSessions,
      notes: [
        "daemon 恢复：先核对 worker/后代身份再回收；PID 复用、身份缺失或进程表不可读时不发信号",
        "recoverPendingRuns 只收敛数据库状态；unknown 会话需 operator 显式解除阻塞",
        "同一产品 session 重启后在同一受控数据目录加载旧 backendSessionId（epoch 推进）；加载失败明确报错，不静默换空会话",
        "daemon 强退期间排队的 run（未派发）由恢复收敛为 cancelled；已派发的收敛为 unknown，不重发",
      ],
    };
  }

  // ---------------------------------------------------------------- 运行时

  /**
   * 每个 workspace 一个**稳定**的受控运行目录（独立 HOME／XDG／config／data）。
   * worker 换代时复用同一目录：这是「同数据目录重启后 load 旧 backendSession」
   * 的前提（OC-03 已验证）；审批与派发仍按 serverEpoch 隔离，不会跨代复用在途状态。
   */
  private runDirFor(workspaceId: WorkspaceId, editSessionId?: SessionId): string {
    const runtimeName = editSessionId === undefined ? `ws-${workspaceId}` : `edit-${editSessionId}`;
    return this.usesOpencodeV2
      ? join(this.paths.dataRoot, "backend", "opencode-v2", runtimeName)
      : join(this.paths.dataRoot, "backend", runtimeName);
  }

  private get usesOpencodeV2(): boolean {
    return this.configuredOpencodeProtocol === "v2";
  }

  private readonly opencodeNativeEvidence = new OpenCodeNativeEvidence();
  private readonly codebuddyNativeEvidence = new CodebuddyNativeEvidence();
  private discoveredOpencode: { protocol: OpenCodeProtocol; executable: string } | null = null;
  private opencodeDiscovery: Promise<void> | null = null;

  private get configuredOpencodeProtocol(): OpenCodeProtocol | null {
    return this.opencodeConfig?.protocol ?? this.discoveredOpencode?.protocol ??
      (this.options.testBackendCommand === undefined ? null : "v1");
  }

  private async ensureOpencodeProtocol(): Promise<void> {
    if (this.configuredOpencodeProtocol !== null) return;
    const entry = this.opencodeConfig;
    if (!entry) throw new ZBridgeError("BACKEND_UNAVAILABLE", "OpenCode 未配置");
    const selected = this.options.executable ?? entry.executable;
    if (!selected?.startsWith("/")) throw new ZBridgeError("INVALID_ARGUMENT", "缺少 OpenCode 可执行文件绝对路径");
    if (!this.isolation.enforced) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "旧 OpenCode 配置自动探测需要 Seatbelt；可显式登记协议");
    }
    if (this.opencodeDiscovery === null) this.opencodeDiscovery = (async () => {
      const executable = realpathSync(selected);
      const protocol = await discoverOpenCodeProtocol(async candidate => {
        const root = mkdtempSync(join(this.paths.dataRoot, "opencode-probe-"));
        const work = join(root, "work");
        const state = join(root, "state");
        mkdirSync(work, { mode: 0o700 });
        mkdirSync(state, { mode: 0o700 });
        const profile = this.sandboxProfileFor(`opencode-probe-${root.split("/").at(-1)}`, work, state, {
          denyLoopbackOutbound: true, extraDenyWrite: [work, join(state, "opencode.json")],
        });
        if (profile === null) throw new ZBridgeError("PROFILE_NOT_ALLOWED", "OpenCode 协议探测缺少 Seatbelt");
        appendFileSync(profile, "(deny network-outbound)\n");
        const store = this.requireStore();
        const { serverEpoch } = store.beginServerInstance({ serviceEpoch: this.serviceEpoch, backendId: "opencode", runDir: null });
        let recorded = false;
        const worker = new OpenCodeWorker({
          command: serveCommandForProtocol(executable, candidate), workspaceRoot: work, runDir: state,
          providerConfigs: { bridgeprobe: { name: "Bridge probe", npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "http://127.0.0.1:1/v1", apiKey: "fixture-only" },
            models: { probe: { name: "Protocol probe" } } } },
          registeredProviderIDs: ["bridgeprobe"], defaultModelRef: "bridgeprobe/probe", pinnedVersion: "unobserved",
          policyProfile: "review", protocol: candidate, sandboxProfile: profile, startupTimeoutMs: 6000,
          onSpawned: ({ pid, processGroupId, executable: spawned }) => {
            store.recordWorkerStart({ serverEpoch, serviceEpoch: this.serviceEpoch, pid,
              pgid: processGroupId, processIdentity: processIdentity(pid), executable: spawned, runDir: state });
            recorded = true;
          },
        });
        let matched = false;
        let unexpected: unknown;
        try {
          const observed = await worker.start();
          store.services.recordOpencodeServerVersion(serverEpoch, observed.version, candidate);
          matched = true;
        } catch (error) {
          if (!(error instanceof ZBridgeError)) unexpected = error;
        }
        if (worker.pid !== null && !(await worker.stop("SIGTERM", 2000)).exited) {
          throw new ZBridgeError("STOP_UNCONFIRMED", "旧协议探测进程未确认退出，停止探测");
        }
        if (recorded) store.markWorkerStatus(serverEpoch, "stopped", { note: "OpenCode protocol probe ended" });
        store.services.stopServer(serverEpoch, store.now(), matched ? "stopped" : "crashed");
        rmSync(root, { recursive: true, force: true });
        rmSync(profile, { force: true });
        if (unexpected !== undefined) throw unexpected;
        return matched;
      });
      this.discoveredOpencode = { protocol, executable };
    })();
    try {
      await this.opencodeDiscovery;
    } finally {
      this.opencodeDiscovery = null;
    }
  }

  private previousBackendVersion(session: SessionRecord): string | null {
    return session.serverEpoch === null ? null : this.requireStore().getServerInstance(session.serverEpoch)?.backendVersion ?? null;
  }

  private assertOpencodeSessionProtocol(session: SessionRecord): void {
    if (session.backendId !== "opencode" || session.backendSessionId === null) return;
    const record = session.serverEpoch === null ? null : this.requireStore().getServerInstance(session.serverEpoch);
    if (!record?.backendProtocol || record.backendProtocol !== this.configuredOpencodeProtocol) {
      throw new ZBridgeError("BACKEND_PROTOCOL_MISMATCH", "无法确认旧 OpenCode 会话与当前运行时协议一致，请新建会话", {
        details: { sessionVersion: record?.backendVersion ?? null, configuredVersion: this.opencodeConfig?.pinnedVersion ?? null },
      });
    }
  }

  private opencodeRuntimes(): OpencodeRuntime[] {
    return [...this.runtimes.values(), ...this.editRuntimes.values()];
  }

  /** 只保留允许列表覆盖的供应商（登记集合）；顺序稳定，凭据不离开本进程与受控运行目录。 */
  private registeredProviderConfigs(): Readonly<Record<string, unknown>> {
    if (this.modelGate === null) return {};
    const registered = new Set(this.modelGate.providerIDs);
    return Object.fromEntries(
      Object.entries(this.providerEntries)
        .filter(([id]) => registered.has(id))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  }

  private nativeEvidenceExecutable(): string {
    const selected = this.options.executable ?? this.opencodeConfig?.executable;
    const runningEntry = this.backendCommand().executable;
    try {
      if (selected && realpathSync(selected) === realpathSync(runningEntry)) return selected;
    } catch { /* The chosen executable disappeared. */ }
    throw new ZBridgeError("PROFILE_NOT_ALLOWED", "OpenCode 启动入口已变更或缺失，请重启 daemon 后重新验收");
  }

  private backendCommand(testLog = this.paths.backendLog): WorkerCommand {
    if (this.options.testBackendCommand !== undefined) {
      return {
        executable: process.execPath,
        args: [
          this.options.testBackendCommand.fixturePath,
          "--log",
          testLog,
          "--scenario",
          this.options.testBackendCommand.scenario,
        ],
      };
    }
    // 优先级：本次显式参数 > 配置项 backends.opencode.executable（v2 规范化为 null）。
    const executable = this.discoveredOpencode?.executable ?? this.options.executable ?? this.opencodeConfig?.executable ?? undefined;
    if (executable === undefined || !executable.startsWith("/")) {
      throw new ZBridgeError("INVALID_ARGUMENT", "缺少 OpenCode 可执行文件绝对路径（--opencode 或 backends.opencode.executable）");
    }
    return serveCommandForProtocol(executable, this.configuredOpencodeProtocol ?? "v1");
  }

  /**
   * 供应商配置解析：显式传入对象优先；否则读配置项 providerConfigFile。
   * 两处都没有时按历史行为报错——缺失 default 供应商配置的 daemon 无法服务模型请求。
   */
  private resolveProviderEntries(): Readonly<Record<string, unknown>> {
    if (this.options.providerConfig !== undefined) {
      return parseProviderConfigFile(this.options.providerConfig);
    }
    const file = this.opencodeConfig?.providerConfigFile ?? null;
    if (file !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        throw new ZBridgeError("BACKEND_UNAVAILABLE", "backends.opencode.providerConfigFile 不是可解析的 JSON", {
          details: { reason: error instanceof Error ? error.message : String(error) },
        });
      }
      return parseProviderConfigFile(parsed);
    }
    throw new ZBridgeError("BACKEND_UNAVAILABLE", "缺少 OpenCode 供应商配置（显式参数或 backends.opencode.providerConfigFile）");
  }

  /**
   * OC-09：backend 可选性裁决。已配置、enabled、支持 review 才可选；
   * 未注册运行时工厂的后端在 ensureRuntime 阶段仍会明确失败（受理成功但派发失败
   * 不是本阶段交付语义，因此工厂未接入时这里直接拒绝受理）。
   */
  /**
   * OC-09-05：为配置启用且可执行的 SDK 后端注册运行时工厂（每产品会话一个
   * adapter 实例）。生产路径使用真实 SDK；测试路径经 testSdkModuleIds 注入
   * fake 模块。未启用/未登记的后端不注册——受理与派发路径都会明确拒绝。
   */
  private registerSdkBackendRuntimes(): void {
    const stateRoot = join(this.paths.dataRoot, "backends");
    for (const backendId of ["codebuddy", "qoder"] as const) {
      const entry = this.options.config.backends[backendId];
      if (entry === undefined || !entry.enabled) continue;
      if (hasBackendRuntime(backendId)) continue;
      const testSdkModuleId = this.options.testSdkModuleIds?.[backendId];
      const stateDir = join(stateRoot, backendId);
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      if (backendId === "codebuddy" && entry.adapter === "codebuddy-sdk") {
        const { executable, controlledPatchSdkFile } = entry;
        registerBackendRuntime("codebuddy", async (context) => {
          if (!isId("session", context.sessionId)) throw new ZBridgeError("INVALID_ARGUMENT", "CodeBuddy 会话 ID 不合法");
          const store = this.requireStore();
          const session = store.sessions.require(context.sessionId);
          const workspace = store.workspaces.require(session.workspaceId);
          const managedPath = store.workspacePaths.forWorkspace(workspace.workspaceId) !== null;
          const controlledPatch = !managedPath && session.profile === "review" && codebuddyControlledPatchEnabled(entry);
          const workspaceConfig = this.workspaceConfig(workspace);
          const nativeMode = session.profile === "edit" ? this.codebuddyWorkspaceNativeMode(workspaceConfig) : null;
          if (session.profile === "edit" && nativeMode === null) throw this.codebuddyNativeUnavailable();
          const evidence = nativeMode === null ? null : this.codebuddyNativeEvidence.require(this.codebuddyQualificationOptions(nativeMode));
          const sdkModuleId = evidence?.sdkModuleId ??
            testSdkModuleId ?? resolveCodebuddySystemSdk(executable, controlledPatch ? controlledPatchSdkFile ?? entry.sdkFile : entry.sdkFile);
          const server = store.beginServerInstance({
            serviceEpoch: this.serviceEpoch,
            backendId: "codebuddy",
            runDir: null,
          });
          const sessionStateRoot = join(stateDir, `ses-${context.sessionId}`);
          const sessionWorkspaceRoot = this.workspaceRootFor(context.workspaceId);
          const sandboxProfile = this.sandboxProfileFor(
            `codebuddy-${context.sessionId}`,
            sessionWorkspaceRoot,
            sessionStateRoot,
            { canonicalRoot: workspace.canonicalRoot,
              ...(controlledPatch || (managedPath && nativeMode === null) ? { extraDenyWrite: [sessionWorkspaceRoot] } : {}) },
          );
          const fixturePort = this.codebuddyFixtureModelPort();
          const nativeFixture = fixturePort === undefined || sandboxProfile === null ? undefined
            : await prepareCodebuddyNativeFixture(sessionStateRoot, sandboxProfile, fixturePort, entry.models.default);
          const profileDigest = sandboxProfile === null ? null : privateFileDigest(sandboxProfile);
          const assertNativeRuntime = () => {
            if (nativeMode === null || evidence === null) throw this.codebuddyNativeUnavailable();
            if (sandboxProfile === null || !profileDigest?.startsWith("raw:") || privateFileDigest(sandboxProfile) !== profileDigest) {
              this.codebuddyNativeEvidence.invalidate(nativeMode);
              throw this.codebuddyNativeUnavailable();
            }
            if (this.codebuddyNativeEvidence.require(this.codebuddyQualificationOptions(nativeMode)).evidenceRef !== evidence.evidenceRef) {
              throw this.codebuddyNativeUnavailable();
            }
          };
          if (nativeMode !== null) assertNativeRuntime();
          const adapter = new CodebuddyAdapter({
            executable: evidence?.executable ?? executable,
            stateRoot: sessionStateRoot,
            workspaceRoot: sessionWorkspaceRoot,
            sandboxProfile,
            serverEpoch: server.serverEpoch,
            approvalMode: entry.approvals.mode,
            ...(nativeMode === null ? {} : { nativeWriteMode: nativeMode, nativeExpectedCliVersion: evidence?.cliVersion }),
            ...(nativeFixture === undefined ? {} : { nativeFixture }),
            controlledPatch,
            allowNativeWrite: nativeMode !== null,
            allowAutomaticApproval: !managedPath && nativeMode === null && sandboxProfile !== null,
            manageReviewReads: () => !managedPath && session.profile === "review" && sandboxProfile !== null &&
              this.approvalRules().manageReviewReads(store.workspaces.require(session.workspaceId)),
            approvalTimeoutMs: this.options.config.limits.approvalTimeoutMs,
            sdkModuleId,
            ...(this.options.testSdkDeadlineGraceMs === undefined ? {} : { deadlineGraceMs: this.options.testSdkDeadlineGraceMs }),
            onWorkerSpawned: (info) => {
              // ready 才回调：走到这里说明 worker 真的在沙箱里起来了（否则 sandbox-exec 直接失败）。
              this.noteIsolationLaunch(sandboxProfile !== null);
              this.requireStore().recordWorkerStart({
                serverEpoch: server.serverEpoch,
                serviceEpoch: this.serviceEpoch,
                pid: info.pid,
                pgid: info.pgid,
                processIdentity: info.processIdentity,
                executable: evidence?.executable ?? executable,
                runDir: sessionStateRoot,
                backendId: "codebuddy",
              });
            },
            onWorkerExited: (info) => {
              try {
                this.requireStore().markWorkerStatus(
                  server.serverEpoch,
                  info.expected ? "stopped" : info.remaining === 0 ? "crashed" : "unknown",
                  {
                    note: info.expected
                      ? "sdk worker exited after shutdown"
                      : `sdk worker exited unexpectedly (owned=${info.remaining})`,
                  },
                );
              } catch {
                // 状态回落失败只影响恢复报告，不影响 run 终态。
              }
            },
          });
          const policyVersion = nativeMode === null ? "oc09-sdk-v1" : codebuddyNativeWritePolicy(nativeMode).policyVersion;
          return {
            adapter,
            coordinator: new SdkRunCoordinator(adapter, store, this.approvals, policyVersion, (message) => this.options.onEvent?.(message), {
              ...(nativeMode === null ? {} : { nativeWrite: {
                assertRuntime: assertNativeRuntime,
                authorize: (runId, request, approvalId) => {
                  assertNativeRuntime();
                  if (!adapter.isWorkerAlive ||
                      (adapter.observedCliVersion !== null && adapter.observedCliVersion !== evidence?.cliVersion) ||
                      adapter.backendSessionId !== request.nativeWrite.backendSessionId ||
                      (nativeMode !== "both" && nativeMode !== request.nativeWrite.tool)) return false;
                  return this.authorizeNativeWrite(runId, request, approvalId, workspace, sessionStateRoot, "codebuddy");
                },
                confirm: (runId, validation, outcome) => {
                  try { assertNativeRuntime(); }
                  catch { return this.confirmNativeWrite(runId, validation, "unknown"); }
                  return this.confirmNativeWrite(runId, validation, outcome);
                },
              } }),
              onBeforeTerminal: (runId, text) => this.intakePatchText(runId, text, nativeMode === null, nativeMode === null && !controlledPatch),
              requestInput: (runId, question) => this.requireRunInputs().wait(runId, question),
              cancelInput: (runId) => this.runInputs?.cancel(runId),
            }),
            serverEpoch: server.serverEpoch,
          };
        });
      } else {
        const qoderEntry = entry.adapter === "qoder-sdk" ? entry : null;
        const executable = qoderEntry?.executable ?? "";
        const authFile = qoderEntry !== null && qoderEntry.auth.mode === "credential-file" ? qoderEntry.auth.file : null;
        registerBackendRuntime("qoder", async (context) => {
          if (!isId("session", context.sessionId)) throw new ZBridgeError("INVALID_ARGUMENT", "Qoder 会话 ID 不合法");
          const store = this.requireStore();
          const session = store.sessions.require(context.sessionId);
          const workspace = store.workspaces.require(session.workspaceId);
          const workspaceConfig = this.workspaceConfig(workspace);
          const managedPath = store.workspacePaths.forWorkspace(workspace.workspaceId) !== null;
          const nativeWritePreview = session.profile === "edit" && workspaceConfig?.qoderWritePreview === true;
          const nativeDeletePreview = session.profile === "edit" && workspaceConfig?.qoderNativeDeletePreview === true;
          const ephemeralReview = session.profile === "review" && session.backendSessionId === null &&
            (workspaceConfig?.qoderCommandTools !== undefined ||
              workspaceConfig?.commandPreview?.some((item) => item.backend === "qoder") === true);
          const server = this.requireStore().beginServerInstance({
            serviceEpoch: this.serviceEpoch,
            backendId: "qoder",
            runDir: null,
          });
          const sessionStateRoot = join(stateDir, `ses-${context.sessionId}`);
          const sessionWorkspaceRoot = this.workspaceRootFor(context.workspaceId);
          const sandboxProfile = this.sandboxProfileFor(
            `qoder-${context.sessionId}`,
            sessionWorkspaceRoot,
            sessionStateRoot,
            { canonicalRoot: workspace.canonicalRoot,
              ...(managedPath ? { extraDenyWrite: [sessionWorkspaceRoot] } : {}) },
          );
          const adapter = new QoderAdapter({
            executable,
            stateRoot: sessionStateRoot,
            workspaceRoot: sessionWorkspaceRoot,
            sandboxProfile,
            serverEpoch: server.serverEpoch,
            // OC-10-04：配置层已拒绝未验证的组合；这里再取一次已验证值。
            approvalMode: managedPath ? "operator" : qoderEntry?.approvals.mode ?? "operator",
            authFile,
            authMode: qoderEntry?.auth.mode ?? "credential-file",
            nativeWritePreview,
            nativeDeletePreview,
            allowAutomaticApproval: !managedPath && sandboxProfile !== null && qoderEntry?.approvals.mode === "operator",
            ephemeralReview,
            ...((nativeWritePreview || nativeDeletePreview) && workspaceConfig?.qoderLiveSessionPreview === true
              ? { liveSessionPreview: { idleMs: this.options.config.limits.idleWorkerMs } } : {}),
            approvalTimeoutMs: this.options.config.limits.approvalTimeoutMs,
            ...(testSdkModuleId === undefined ? {} : { sdkModuleId: testSdkModuleId }),
            ...(this.options.testSdkDeadlineGraceMs === undefined ? {} : { deadlineGraceMs: this.options.testSdkDeadlineGraceMs }),
            onWorkerSpawned: (info) => {
              this.noteIsolationLaunch(sandboxProfile !== null);
              this.requireStore().recordWorkerStart({
                serverEpoch: server.serverEpoch,
                serviceEpoch: this.serviceEpoch,
                pid: info.pid,
                pgid: info.pgid,
                processIdentity: info.processIdentity,
                executable,
                runDir: stateDir,
                backendId: "qoder",
              });
            },
            onObservedDescendants: (pids) => {
              const descendants = pids.map((pid) => ({ pid, identity: processIdentity(pid) }))
                .filter(({ identity }) => identity !== null);
              if (descendants.length === 0) return;
              try {
                store.recordWorkerDescendants(server.serverEpoch, descendants);
              } catch (error) {
                this.options.onEvent?.(`qoder worker descendants not recorded: ${error instanceof Error ? error.message : String(error)}`);
              }
            },
            onWorkerExited: (info) => {
              try {
                this.requireStore().markWorkerStatus(
                  server.serverEpoch,
                  info.expected ? "stopped" : info.remaining === 0 ? "crashed" : "unknown",
                  {
                    note: info.expected
                      ? "sdk worker exited after shutdown"
                      : `sdk worker exited unexpectedly (owned=${info.remaining})`,
                  },
                );
              } catch {
                // 状态回落失败只影响恢复报告，不影响 run 终态。
              }
            },
          });
          return {
            adapter,
            coordinator: new SdkRunCoordinator(adapter, store, this.approvals, "oc09-sdk-v1", (message) => this.options.onEvent?.(message), {
              onBeforeTerminal: (runId, text) => this.intakePatchText(runId, text, session.profile === "review"),
            }),
            serverEpoch: server.serverEpoch,
          };
        });
      }
    }
  }

  /** 登记工作副本根（SDK worker 的 cwd）。 */
  private workspaceRootFor(workspaceId: string): string {
    const runtime = [...this.runtimes.values()].find((candidate) => candidate.workspaceId === workspaceId);
    const copyRoot = runtime?.copyRoot ?? null;
    if (copyRoot === null) {
      throw new ZBridgeError("BACKEND_UNAVAILABLE", "工作副本缺失，无法创建 SDK worker");
    }
    return copyRoot;
  }

  /**
   * 为一个会话生成隔离 profile，返回落盘路径；未启用隔离时返回 null。
   *
   * 落点在 `<dataRoot>/daemon/isolation/`：该目录对被隔离进程既不可读也不可写，
   * 所以沙箱里的工具改不了自己下一轮的规则。文件名用会话 id，可回溯到具体会话。
   *
   * `stateRoot` 必须是**本会话**的状态目录：可写范围按会话收窄，否则同一 daemon
   * 下 A 会话的工具能改写 B 会话的绑定／会话状态。
   */
  private sandboxProfileFor(
    key: string,
    workspaceRoot: string,
    stateRoot: string,
    options: {
      readonly canonicalRoot?: string;
      readonly extraWritable?: readonly string[];
      readonly extraDenyWrite?: readonly string[];
      readonly denyLoopbackOutbound?: boolean;
    } = {},
  ): string | null {
    if (!this.isolation.enforced) return null;
    const dir = join(this.paths.daemonDir, "isolation");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const policy = buildWorkerIsolationPolicy({
      dataRoot: this.paths.dataRoot,
      workspaceRoot,
      stateRoot,
      canonicalRoot: options.canonicalRoot,
      protectedSourceRoots: this.protectedSourceRoots(),
      extraWritable: options.extraWritable,
      denyLoopbackOutbound: options.denyLoopbackOutbound,
      // 实际加载的配置与供应商文件可能被 --config／--provider-config 放到任意位置，
      // 固定布局里的 `config/` 目录兜不住它们。
      configFiles: this.controlPlaneFiles(),
    });
    return writeIsolationProfile(join(dir, `${key}.sb`), {
      ...policy,
      workspaceReadScope: { collection: this.paths.workspacesDir, allowed: workspaceRoot },
      denyWriteRoots: [...(policy.denyWriteRoots ?? policy.denyReadRoots), ...(options.extraDenyWrite ?? [])],
    });
  }

  private protectedSourceRoots(): readonly string[] {
    const store = this.requireStore();
    const workspaces = store.workspaces.list();
    const configured = workspaces.filter(({ workspaceId }) => store.workspacePaths.forWorkspace(workspaceId) === null);
    const registered = new Set(configured.map(({ canonicalRoot }) => canonicalRoot));
    if (workspaceSourceRoots(configured).some((root) => !registered.has(root))) {
      throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "已登记源目录的真实路径已变化");
    }
    return workspaceSourceRoots(workspaces);
  }

  /** daemon 实际加载的控制面文件（配置本体、供应商文件，后者含密钥）。 */
  private controlPlaneFiles(): string[] {
    const files: string[] = [];
    if (this.options.sourceConfigPath !== undefined) files.push(this.options.sourceConfigPath);
    if (this.options.sourceProviderConfigPath !== undefined) files.push(this.options.sourceProviderConfigPath);
    // 未用 --provider-config 时，供应商文件来自配置项；它同样含密钥。
    const fromConfig = this.opencodeConfig?.providerConfigFile ?? null;
    if (fromConfig !== null) files.push(fromConfig);
    return files;
  }

  /** `daemon.json` 里最后写入的隔离状态；用于「只在变化时重写」。 */
  private lastWrittenIsolation: "enforced" | "unverified" | null = null;

  /**
   * 记录一次**实际启动结果**：worker 是否在沙箱内就绪。
   *
   * 只统计「要求隔离」时的观测：隔离关闭的正常运行不是「漏隔离」。
   * 状态变化时同步重写 `daemon.json`——它在启动时写入的是当时的结论
   * （必然是 `unverified`），若不跟随实际启动结果更新，就会一直停在
   * 「未验证」，与 status 查询给出的答案不一致。
   */
  private noteIsolationLaunch(sandboxed: boolean): void {
    if (!this.isolation.enforced) return;
    if (sandboxed) this.isolationLaunches.sandboxed += 1;
    else this.isolationLaunches.unsandboxed += 1;
    const status = this.isolationStatus();
    if (status === this.lastWrittenIsolation) return;
    try {
      this.writeRunInfo();
    } catch (error) {
      // 落盘失败不能影响 run；status 查询仍给出当前结论。
      this.options.onEvent?.(
        `daemon.json 隔离状态更新失败（当前应为 ${status}）: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** 对外披露的隔离状态（配置前提 + 实际启动结果的合成）。 */
  private isolationStatus(): "enforced" | "unverified" {
    return controlChannelIsolationStatus(this.isolation, this.isolationLaunches);
  }

  private assertBackendSelectable(backendId: BackendId): void {
    const error = this.backendSelectionError(backendId);
    if (error !== null) throw error;
  }

  private backendSelectionError(backendId: BackendId): ZBridgeError | null {
    const entry = this.options.config.backends[backendId];
    if (entry === undefined) {
      return new ZBridgeError("PROFILE_NOT_ALLOWED", `后端 ${backendId} 未配置`, {
        details: { backendId, reason: "backend_not_configured" },
      });
    }
    if (!entry.enabled) {
      return new ZBridgeError("PROFILE_NOT_ALLOWED", `后端 ${backendId} 处于禁用状态`, {
        details: { backendId, reason: "backend_disabled" },
      });
    }
    // opencode 的运行时是 daemon 内置路径（ensureOpencodeRuntime 按工作区缓存）；
    // SDK 后端必须已在启动期注册工厂，否则受理成功也无法派发，直接拒绝。
    if (backendId !== "opencode" && !hasBackendRuntime(backendId)) {
      return new ZBridgeError("PROFILE_NOT_ALLOWED", `后端 ${backendId} 的执行链路尚未接入本 daemon`, {
        details: { backendId, reason: "backend_runtime_not_registered" },
      });
    }
    return null;
  }

  private usesCodebuddyControlledPatch(backendId: BackendId): boolean {
    const entry = this.options.config.backends.codebuddy;
    return backendId === "codebuddy" && entry?.adapter === "codebuddy-sdk" && codebuddyControlledPatchEnabled(entry);
  }

  private assertProfileAllowed(
    backendId: BackendId, workspaceId: WorkspaceId, profile: WorkspaceProfile, forQueue = false,
  ): void {
    this.assertBackendSelectable(backendId);
    const registered = this.profileWorkspace(this.requireStore().workspaces.require(workspaceId));
    if (registered === null) throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "workspace 未在本次 daemon 生命周期内登记");
    const grant = this.requireStore().workspacePaths.forWorkspace(workspaceId);
    if (grant !== null) this.requireWorkspacePaths().assertCurrent(registered.workspace, grant);
    const admission = this.profileAdmission(backendId, registered, profile,
      () => this.checkOpenCodeNativeWrite(false), (mode) => this.checkCodebuddyNativeWrite(mode, false), forQueue);
    if (admission.state !== "available") throw admission.error;
  }

  private workspaceConfig(workspace: Workspace): WorkspaceConfig | undefined {
    const grant = this.requireStore().workspacePaths.forWorkspace(workspace.workspaceId);
    return grant === null ? this.options.config.workspaces.find((entry) => entry.id === workspace.name)
      : this.requireWorkspacePaths().configFor(workspace, grant);
  }

  private profileWorkspace(workspace: Workspace): ProfileWorkspace | null {
    if (!this.runtimes.has(workspace.workspaceId)) return null;
    const grant = this.requireStore().workspacePaths.forWorkspace(workspace.workspaceId);
    const config = this.workspaceConfig(workspace);
    if (config === undefined || (grant !== null && grant.revokedAt !== null)) return null;
    let copyAvailable = false;
    if (workspace.copyRoot !== null) {
      try { copyAvailable = lstatSync(workspace.copyRoot).isDirectory(); }
      catch { /* 缺失或无法访问的工作副本不可受理。 */ }
    }
    return { workspace, config, copyAvailable };
  }

  private checkOpenCodeNativeWrite(readOnly: boolean): ZBridgeError | null {
    try {
      const executable = this.nativeEvidenceExecutable();
      if (readOnly) this.opencodeNativeEvidence.check(executable, this.configuredOpencodeProtocol);
      else this.opencodeNativeEvidence.require(executable, this.configuredOpencodeProtocol);
      return null;
    } catch (error) {
      if (error instanceof ZBridgeError) return error;
      throw error;
    }
  }

  private codebuddyNativeUnavailable(): ZBridgeError {
    return new ZBridgeError("PROFILE_NOT_ALLOWED", "CodeBuddy 原生变更需要当前 CLI、SDK 和隔离策略的有效验收", {
      details: { reason: "codebuddy_native_qualification_missing" },
    });
  }

  private codebuddyWorkspaceNativeMode(config: WorkspaceConfig | undefined): CodebuddyNativeWriteMode | null {
    if (config?.codebuddyWritePreview !== true || config.codebuddyNativeDeletePreview === true) return null;
    return config.codebuddyNativeWriteMode ?? "both";
  }

  private codebuddyFixtureModelPort(): number | undefined {
    const port = this.options.testCodebuddyNativeFixturePort;
    if (port === undefined) return undefined;
    const entry = this.options.config.backends.codebuddy;
    const tempRoots = [canonicalPath(tmpdir()), canonicalPath("/private/tmp")];
    const isTemporary = (path: string) => tempRoots.some((root) => canonicalPath(path).startsWith(root + sep));
    if (!Number.isInteger(port) || port < 1024 || port > 65_535 || !this.isolation.enforced ||
        !this.pathFixtureSourcesAreTemporary() || this.options.testSdkModuleIds?.codebuddy !== undefined ||
        entry?.adapter !== "codebuddy-sdk" || entry.models.default !== "fixture-stage2-codebuddy" ||
        entry.models.allowed.length !== 1 || !isTemporary(this.paths.dataRoot) ||
        !this.options.config.workspaces.every(({ root }) => isTemporary(root))) {
      throw new ZBridgeError("INVALID_ARGUMENT", "CodeBuddy 合成模型只允许在隔离的临时验收环境使用");
    }
    return port;
  }

  private codebuddyQualificationOptions(mode: CodebuddyNativeWriteMode): CodebuddyNativeQualificationOptions {
    const entry = this.options.config.backends.codebuddy;
    try {
      if (!this.isolation.enforced || this.options.testSdkModuleIds?.codebuddy !== undefined ||
          entry?.adapter !== "codebuddy-sdk" || !entry.enabled ||
          entry.auth.mode !== "cli-login" || entry.approvals.mode !== "operator") throw this.codebuddyNativeUnavailable();
      const protectedSourceRoots = this.protectedSourceRoots();
      const configFiles = this.controlPlaneFiles();
      return {
        executable: entry.executable,
        sdkModuleId: resolveCodebuddySystemSdk(entry.executable, entry.sdkFile),
        mode,
        protectedSourceRoots: [this.paths.dataRoot, ...protectedSourceRoots],
        configFiles,
        isolationKey: payloadHash({
          serviceEpoch: this.serviceEpoch,
          dataRoot: this.paths.dataRoot,
          isolation: this.options.config.isolation,
          backend: backendEntryFingerprint(entry),
          fixturePort: this.codebuddyFixtureModelPort() ?? null,
          protectedSourceRoots: [...protectedSourceRoots].sort(),
          configFiles: configFiles.map(canonicalPath).sort(),
        }),
      };
    } catch (error) {
      this.codebuddyNativeEvidence.invalidate();
      throw error;
    }
  }

  private checkCodebuddyNativeWrite(mode: CodebuddyNativeWriteMode, readOnly: boolean): ZBridgeError | null {
    try {
      const options = this.codebuddyQualificationOptions(mode);
      if (readOnly) this.codebuddyNativeEvidence.check(options);
      else this.codebuddyNativeEvidence.require(options);
      return null;
    } catch (error) {
      if (error instanceof ZBridgeError) return this.codebuddyNativeUnavailable();
      throw error;
    }
  }

  /** 受理、派发及能力查询共用门禁。能力查询只检查既有证据。 */
  private profileAdmission(
    backendId: BackendId, { workspace, config, copyAvailable }: ProfileWorkspace, profile: WorkspaceProfile,
    checkNativeWrite: () => ZBridgeError | null,
    checkCodebuddyNative: (mode: CodebuddyNativeWriteMode) => ZBridgeError | null,
    forQueue = false,
  ): ProfileAdmission {
    const reject = (reason: string, message: string, state: "unavailable" | "unverified" = "unavailable"): ProfileAdmission => ({
      state,
      error: new ZBridgeError("PROFILE_NOT_ALLOWED", message, { details: { reason, backendId, workspaceId: workspace.workspaceId, profile } }),
    });
    const pathGrant = this.requireStore().workspacePaths.forWorkspace(workspace.workspaceId);
    const controlledPatch = pathGrant === null && this.usesCodebuddyControlledPatch(backendId);
    const protocol = this.configuredOpencodeProtocol;
    if (profile === "edit" && pathGrant !== null && pathGrant.editBackend !== backendId) {
      return reject("workspace_path_edit_backend_not_authorized", "路径授权未明确允许该后端编辑");
    }
    const codebuddyMode = this.codebuddyWorkspaceNativeMode(config);
    if (profile === "edit" && backendId === "codebuddy" && codebuddyMode === null) {
      return reject("codebuddy_native_qualification_missing", "CodeBuddy 原生变更需要工作区显式开启写入预览，受控补丁使用 review");
    }
    if (profile === "edit" && backendId === "opencode" && (protocol === "v1" || config.opencodeNativeDeletePreview === true)) {
      return reject("opencode_native_qualification_missing", "OpenCode 原生变更缺少当前运行时的行为验收，请使用受控补丁");
    }
    if (!workspace.profiles.includes(profile) || !config.profiles.includes(profile)) {
      return reject("workspace_profile_not_registered", "该工作区未登记此执行模式");
    }
    const reservedCopy = pathGrant !== null && workspace.copyRoot === null;
    if (pathGrant !== null) {
      if (!this.isolation.enforced) return reject("seatbelt_unavailable", "路径工作区需要可用的 Seatbelt");
      try {
        this.requireWorkspacePaths().assertCurrent(workspace, pathGrant);
      } catch {
        return reject("workspace_path_identity_changed", "路径授权目录的身份已改变");
      }
    }
    if (!reservedCopy && !copyAvailable) return reject("workspace_copy_missing", "工作副本缺失，无法执行");
    if (this.lastRecovery?.workers.some(({ confirmedStopped }) => !confirmedStopped) === true) {
      return reject("worker_exit_unconfirmed", "旧 worker 尚未确认退出");
    }
    try {
      if (!reservedCopy) {
        const ledger = this.requireWorkspaceWrites();
        if (forQueue) {
          ledger.assertReadyForQueue(workspace, (operation) => this.scheduler?.ownsCommandSlot(operation) === true &&
            this.controlledCommands?.ownsLiveExecution(operation) === true);
        } else {
          ledger.assertReady(workspace);
        }
      }
    } catch (error) {
      if (!(error instanceof ZBridgeError)) throw error;
      return reject("workspace_write_reconciliation_required", "工作副本需要本机操作员核对");
    }
    if ((profile === "edit" || controlledPatch) && !this.isolation.enforced) {
      return reject("seatbelt_unavailable", "此执行模式需要可用的 Seatbelt");
    }
    if (profile === "review") return { state: "available", mode: null };
    if (backendId === "opencode") {
      if (protocol === null) return reject("opencode_protocol_unverified", "OpenCode 协议尚未验证", "unverified");
      if (config.nativeWritePreview !== true) return { state: "available", mode: "patch" };
      const error = checkNativeWrite();
      return error === null ? { state: "available", mode: "native_write" } : { state: "unverified", error };
    }
    if (backendId === "codebuddy" && codebuddyMode !== null) {
      const error = checkCodebuddyNative(codebuddyMode);
      return error === null ? { state: "available", mode: "native_write" } : { state: "unverified", error };
    }
    if (config.qoderWritePreview === true || config.qoderNativeDeletePreview === true) return { state: "available", mode: "preview" };
    return reject("qoder_preview_disabled", "Qoder edit 需要登记原生写入或删除预览");
  }

  private async ensureRuntime(backendId: BackendId, workspaceId: WorkspaceId, workspaceGeneration: number, sessionId: SessionId): Promise<RuntimeHandle> {
    const session = this.requireStore().sessions.require(sessionId);
    if (backendId === "opencode") await this.ensureOpencodeProtocol();
    this.assertProfileAllowed(backendId, workspaceId, session.profile);
    const workspace = this.requireStore().workspaces.require(workspaceId);
    if (workspace.generation !== workspaceGeneration || session.workspaceGeneration !== workspaceGeneration) {
      throw new ZBridgeError("POLICY_REVOKED", "工作副本代际已变化");
    }
    const stateRoot = backendId === "opencode"
      ? this.runDirFor(workspaceId, session.profile === "edit" ? sessionId : undefined)
      : join(this.paths.dataRoot, "backends", backendId, `ses-${sessionId}`);
    assertWorkspaceWorkerRoots(workspace, this.paths, stateRoot, [], this.protectedSourceRoots());
    if (backendId === "opencode") {
      this.assertOpencodeSessionProtocol(session);
      if (this.opencodeConfig === null || this.modelGate === null) {
        throw new ZBridgeError("BACKEND_UNAVAILABLE", "OpenCode 未在配置中登记", { details: { backendId } });
      }
      return this.ensureOpencodeRuntime(workspaceId, workspaceGeneration, session.profile === "edit" ? sessionId : undefined);
    }
    return this.ensureSdkRuntime(backendId, workspaceId, workspaceGeneration, sessionId);
  }

  /** 无持久化的 Qoder 写入会话只能继续当前 workdir 代际下的原 worker。 */
  private assertQoderLiveSession(session: SessionRecord): void {
    const runtime = this.sdkRuntimes.get(`qoder:${session.sessionId}`);
    if (runtime?.workspaceId !== session.workspaceId || runtime.handle.serverEpoch !== session.serverEpoch ||
      runtime.generation !== this.requireStore().workspaces.require(session.workspaceId).generation ||
      !(runtime.handle.adapter instanceof QoderAdapter) || !runtime.handle.adapter.canResumeLiveSession) {
      throw new ZBridgeError("BACKEND_UNAVAILABLE", "Qoder 会话已结束，请在同一工作区发起新会话", {
        details: { reason: "qoder_live_session_lost" },
      });
    }
  }

  /**
   * OC-09-05：SDK 后端运行时按产品会话独占（key = backendId:sessionId）。
   * 已持久化的会话可以更换 worker；无持久化的 Qoder 会话依赖原 worker。
   */
  private async ensureSdkRuntime(backendId: BackendId, workspaceId: WorkspaceId, workspaceGeneration: number, sessionId: SessionId): Promise<RuntimeHandle> {
    const session = this.requireStore().sessions.require(sessionId);
    if (backendId === "qoder" && session.backendSessionId?.startsWith(QODER_LIVE_SESSION_PREFIX) === true) {
      this.assertQoderLiveSession(session);
    }
    const key = `${backendId}:${sessionId}`;
    const workspace = this.requireStore().workspaces.require(workspaceId);
    const mode = backendId === "codebuddy" && session.profile === "edit"
      ? this.codebuddyWorkspaceNativeMode(this.workspaceConfig(workspace)) : null;
    const nativeEvidenceRef = mode === null ? undefined
      : this.codebuddyNativeEvidence.require(this.codebuddyQualificationOptions(mode)).evidenceRef;
    const cached = this.sdkRuntimes.get(key);
    if (cached !== undefined) {
      if (cached.workspaceId === workspaceId && cached.generation === workspaceGeneration &&
          cached.nativeEvidenceRef === nativeEvidenceRef && cached.handle.adapter.isWorkerAlive) {
        return cached.handle;
      }
      this.sdkRuntimes.delete(key);
      try {
        await cached.handle.adapter.close();
      } catch {
        // 旧 worker 已退出：close 可能报 STOP_UNCONFIRMED；新实例继续。
      }
      try {
        this.requireStore().markWorkerStatus(cached.handle.serverEpoch, "stopped", { note: "sdk runtime replaced" });
      } catch {
        // 状态标记失败不阻塞新运行时。
      }
    }
    if (!hasBackendRuntime(backendId)) {
      throw new ZBridgeError("BACKEND_UNAVAILABLE", `后端 ${backendId} 的运行时工厂未注册`, { details: { backendId } });
    }
    let runtime;
    try {
      runtime = await ensureBackendRuntime({ backendId, workspaceId, workspaceGeneration, sessionId });
    } catch (error) {
      throw new ZBridgeError("BACKEND_UNAVAILABLE", `后端 ${backendId} 运行时创建失败`, {
        cause: error instanceof Error ? error : undefined,
        details: { backendId, reason: error instanceof Error ? error.message : String(error) },
      });
    }
    const handle: RuntimeHandle = {
      backendId,
      adapter: runtime.adapter,
      coordinator: runtime.coordinator,
      serverEpoch: runtime.serverEpoch,
      workspaceId,
      workspaceGeneration,
    };
    this.sdkRuntimes.set(key, { handle, workspaceId, generation: workspaceGeneration, nativeEvidenceRef });
    return handle;
  }

  private pathFixtureSourcesAreTemporary(): boolean {
    const store = this.requireStore();
    const temporary = canonicalPath("/tmp") + sep;
    return store.workspacePaths.list().every(({ workspaceId, revokedAt }) =>
      revokedAt !== null || store.workspaces.require(workspaceId).canonicalRoot.startsWith(temporary));
  }

  private openCodeFixtureModelPort(): number | undefined {
    const port = this.options.testOpenCodeModelPort;
    if (port === undefined) return undefined;
    const config = this.opencodeConfig;
    const providers = this.registeredProviderConfigs();
    const fixture = providers["fixture"] as {
      readonly npm?: unknown;
      readonly options?: { readonly baseURL?: unknown; readonly apiKey?: unknown };
    } | undefined;
    const activePathGrants = this.requireStore().workspacePaths.list().filter(({ revokedAt }) => revokedAt === null);
    const configuredFixture = this.options.config.workspaces.length === 1 && activePathGrants.length === 0;
    const pathFixture = this.options.config.workspaces.length === 0 && activePathGrants.length === 1 &&
      activePathGrants[0]?.editBackend === "opencode" && this.pathFixtureSourcesAreTemporary();
    if (!Number.isInteger(port) || port < 1024 || port > 65_535 || !this.isolation.enforced ||
        this.options.testBackendCommand !== undefined || config?.protocol !== "v2" ||
        (!configuredFixture && !pathFixture) ||
        this.modelGate?.defaultRef !== "fixture/local-stage1" || this.modelGate.allowed.length !== 1 ||
        Object.keys(providers).length !== 1 || fixture?.npm !== "@ai-sdk/openai-compatible" ||
        fixture.options?.baseURL !== `http://127.0.0.1:${port}/v1` || fixture.options.apiKey !== "fixture-only") {
      throw new ZBridgeError("INVALID_ARGUMENT", "验收模型只允许隔离 OpenCode v2 和固定的本机合成供应商");
    }
    return port;
  }

  private async ensureOpencodeRuntime(workspaceId: WorkspaceId, workspaceGeneration: number, editSessionId?: SessionId): Promise<RuntimeHandle> {
    const store = this.requireStore();
    const opencodeConfig = this.opencodeConfig;
    if (opencodeConfig === null) {
      throw new ZBridgeError("BACKEND_UNAVAILABLE", "OpenCode 未在配置中登记", { details: { backendId: "opencode" } });
    }
    const workspace = store.workspaces.require(workspaceId);
    if (workspace.copyRoot === null) {
      throw new ZBridgeError("BACKEND_UNAVAILABLE", "工作副本缺失，拒绝启动 worker");
    }
    const workspaceConfig = this.workspaceConfig(workspace);
    const managedPath = store.workspacePaths.forWorkspace(workspaceId) !== null;
    const registered = this.runtimes.get(workspaceId);
    if (registered === undefined) {
      throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "workspace 未在本次 daemon 生命周期内登记");
    }
    const runtime: OpencodeRuntime = editSessionId === undefined ? registered : this.editRuntimes.get(editSessionId) ?? {
      handle: null,
      generation: workspaceGeneration,
    };
    if (runtime.handle !== null && runtime.generation === workspaceGeneration && runtime.handle.adapter.isWorkerAlive) {
      return runtime.handle;
    }
    if (runtime.handle !== null) {
      // worker 退出或 workspace 重新登记：先证实旧进程树已停，再启动新代际。
      await this.closeOpencodeRuntime(runtime, "openCode runtime replaced");
    }
    runtime.generation = workspaceGeneration;
    const runDir = this.runDirFor(workspaceId, editSessionId);
    const command = this.backendCommand(this.isolation.enforced ? join(runDir, "backend-requests.jsonl") : this.paths.backendLog);
    const executable = command.executable;
    // OpenCode：沙箱只包 serve 树（worker 留在外面才能走 loopback 跟它通信），
    // 并禁掉沙箱内的 loopback 出站——工具因此用不了 OPENCODE_SERVER_PASSWORD 去调
    // 后端审批接口（凭据它仍读得到，但通道够不着）。可写范围只有本工作区的 runDir。
    const sandboxProfile = this.sandboxProfileFor(`opencode-${editSessionId ?? workspaceId}`, workspace.copyRoot, runDir, {
      canonicalRoot: workspace.canonicalRoot,
      denyLoopbackOutbound: true,
      extraDenyWrite: [join(runDir, "opencode.json"),
        ...(managedPath && editSessionId === undefined ? [workspace.copyRoot] : [])],
    });
    const allowNativeWrite = this.usesOpencodeV2 && editSessionId !== undefined &&
      sandboxProfile !== null && workspaceConfig?.nativeWritePreview === true;
    let sandboxReady = false;
    if (allowNativeWrite) {
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
      const fixturePort = this.openCodeFixtureModelPort();
      if (sandboxProfile !== null && fixturePort !== undefined) {
        // Replace the fixture worker's general outbound policy with its single synthetic model destination.
        appendFileSync(sandboxProfile, `(deny network-outbound)\n(allow network-outbound (remote ip "localhost:${fixturePort}"))\n`);
      }
    }
    const nativeQualification = allowNativeWrite && sandboxProfile !== null
      ? OpenCodeNativeQualification.forRuntime(executable, workspace.copyRoot, runDir, sandboxProfile, this.opencodeNativeEvidence)
      : undefined;
    const server = store.beginServerInstance({
      serviceEpoch: this.serviceEpoch, backendId: "opencode", runDir: null,
    });
    const serverEpoch = server.serverEpoch;
    const adapter = new OpenCodeHttpAdapter({
      executable,
      workspaceRoot: workspace.copyRoot,
      runDir,
      sandboxProfile,
      providerConfigs: this.registeredProviderConfigs(),
      modelProfiles: opencodeConfig.modelProfiles,
      policyProfile: editSessionId === undefined ? "review" : "edit",
      strictNativeWriteApprovals: allowNativeWrite,
      allowNativeWrite,
      ...(nativeQualification ? { nativeQualification } : {}),
      allowNativeDelete: false,
      serverEpoch,
      pinnedVersion: opencodeConfig.pinnedVersion,
      protocol: this.usesOpencodeV2 ? "v2" : "v1",
      approvalTimeoutMs: this.options.config.limits.approvalTimeoutMs,
      startupTimeoutMs: 20_000,
      testCommand: this.options.testBackendCommand === undefined ? undefined : command,
      ...(this.options.testProcessTable === undefined ? {} : { testProcessTable: this.options.testProcessTable }),
      // onServerStarted 在健康检查通过后触发：这才是「serve 真的在沙箱里起来了」的证据。
      onServerStarted: ({ version }) => {
        store.services.recordOpencodeServerVersion(serverEpoch, version, this.usesOpencodeV2 ? "v2" : "v1");
        sandboxReady = sandboxProfile !== null;
        this.noteIsolationLaunch(sandboxProfile !== null);
      },
      // spawn 之后、健康检查之前先落身份：daemon 在这个窗口被杀也能安全回收。
      onSpawned: (spawned) => {
        // 持久化失败必须抛回 worker 启动路径；adapter 会清理刚 spawn 的进程。
        // 没有归属记录的 worker 不能进入健康检查、建会话或发送模型请求。
        store.recordWorkerStart({
          serverEpoch,
          serviceEpoch: this.serviceEpoch,
          pid: spawned.pid,
          pgid: spawned.processGroupId > 1 ? spawned.processGroupId : spawned.pid,
          processIdentity: processIdentity(spawned.pid),
          executable: spawned.executable,
          runDir,
        });
      },
    });
    const coordinator = new OpenCodeRunCoordinator(store, adapter, {
      onApprovalRecorded: (approval, request) => this.approvals?.approvalRecorded(approval, request, managedPath),
      onApproval: (request) =>
        this.approvals?.waitForDecision(request) ?? Promise.resolve({ decision: "channel_lost", actor: "channel_lost" }),
      onAuthorizeNativeWrite: (runId, request, approvalId) => {
        if (!allowNativeWrite || !sandboxReady || !adapter.isWorkerAlive || sandboxProfile === null ||
            request.serverEpoch !== serverEpoch || this.checkOpenCodeNativeWrite(false) !== null) return false;
        return this.authorizeNativeWrite(runId, request, approvalId, workspace, runDir, "opencode");
      },
      onConfirmNativeWrite: (runId, validation, outcome) => this.confirmNativeWrite(runId, validation, outcome),
      policyVersion: "oc04-controlled-v1",
      onWarning: (message) => this.options.onEvent?.(`coordinator: ${message}`),
      onBeforeTerminal: (runId, text) => this.intakePatchText(runId, text, editSessionId === undefined, editSessionId === undefined),
      requestInput: (runId, question) => this.requireRunInputs().wait(runId, question),
      cancelInput: (runId) => this.runInputs?.cancel(runId),
    });
    const handle: RuntimeHandle = { backendId: "opencode", adapter, coordinator, serverEpoch, workspaceId, workspaceGeneration };
    runtime.handle = handle;
    if (editSessionId !== undefined) this.editRuntimes.set(editSessionId, runtime);
    return handle;
  }

  /**
   * OC-09：codebuddy/qoder 的原生模型解析。显式值必须在对应后端 allowed 内；
   * 继承沿用会话 lastSelectedModel / run 历史（该后端的 run）；新会话用该后端 default。
   * 原生 ID 允许列表来自 v3 配置 models.allowed；格式由 admitRun 二次收紧。
   */
  private resolveNativeModelForNewRequest(backendId: BackendId, explicit: string | undefined, sessionId: SessionId | undefined): string {
    const entry = this.options.config.backends[backendId];
    if (entry === undefined || entry.adapter === OPENCODE_ADAPTER_ID) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", `后端 ${backendId} 未配置或不是 SDK 后端`, { details: { backendId } });
    }
    const allowed = entry.models.allowed;
    const assertAllowed = (model: string): string => {
      if (!allowed.includes(model)) {
        throw new ZBridgeError("PROFILE_NOT_ALLOWED", `model 不在 ${backendId} 的允许列表内`, {
          details: { backendId, requested: model, allowed },
        });
      }
      return model;
    };
    if (explicit !== undefined) return assertAllowed(explicit);
    if (sessionId !== undefined) {
      const store = this.requireStore();
      const session = store.sessions.get(sessionId);
      const inherited =
        session?.lastSelectedModel ??
        (session === null
          ? null
          : (() => {
              const lastRun = store.runs.lastBySession(sessionId);
              return lastRun === null || lastRun.backendId !== backendId ? null : lastRun.selectedModel;
            })());
      if (inherited !== null) return assertAllowed(inherited);
    }
    return entry.models.default;
  }

  private async prepareSession(handle: RuntimeHandle, sessionId: SessionId, model: BackendModelSelection): Promise<void> {
    const store = this.requireStore();
    const session = store.sessions.require(sessionId);
    if (session.backendId !== handle.backendId) {
      throw new ZBridgeError("BACKEND_PROTOCOL_MISMATCH", "session 后端归属与运行时不一致，拒绝派发", {
        details: { sessionBackend: session.backendId, runtimeBackend: handle.backendId },
      });
    }
    if (session.backendSessionId !== null && session.serverEpoch === handle.serverEpoch) return;
    const workspace = store.workspaces.require(session.workspaceId);
    if (workspace.copyRoot === null) {
      throw new ZBridgeError("BACKEND_UNAVAILABLE", "工作副本缺失，无法创建后端会话");
    }
    if (session.backendSessionId !== null) {
      // 已有绑定：同一产品 session 换代后必须在**同一受控数据目录**里加载旧
      // backendSessionId（OC-03/OC-09 已验证 load 可用），绝不静默新建空会话顶替上下文。
      let ref: BackendSessionRef;
      const backendProtocol = handle.backendId === "opencode" && session.serverEpoch !== null
        ? store.getServerInstance(session.serverEpoch)?.backendProtocol : null;
      try {
        ref = await handle.adapter.loadSession({
          backendSessionId: session.backendSessionId,
          serverEpoch: handle.serverEpoch,
          backendVersion: handle.backendId === "opencode" ? this.previousBackendVersion(session) : null,
          ...(backendProtocol ? { backendProtocol } : {}),
        });
      } catch (error) {
        // 明确失败并保持原绑定：不静默换空会话假装续接。
        throw new ZBridgeError(
          "BACKEND_UNAVAILABLE",
          "旧后端会话加载失败；产品 session 保持原绑定不阻塞式换新，请新建 session 或人工核对受控数据目录",
          error instanceof Error ? { cause: error } : {},
        );
      }
      const rebound = store.bindSessionBackend(sessionId, ref.backendSessionId, ref.serverEpoch);
      if (rebound.backendSessionId !== session.backendSessionId || rebound.serverEpoch !== handle.serverEpoch) {
        throw new ZBridgeError("EPOCH_MISMATCH", "后端会话重绑定结果与预期不一致，拒绝继续");
      }
      return;
    }
    const ref = await handle.adapter.createSession({
      workspaceRoot: workspace.copyRoot,
      profile: session.profile,
      policyProfile: session.profile,
      // OpenCode 需要双段选择并做允许列表校验；SDK 适配器的 createSession
      // 不消费模型（首轮 execute 才携带），给一个中立的占位选择即可。
      model: model.opencode ?? { providerID: handle.backendId, modelID: model.modelRef },
      runDir: this.runDirFor(handle.workspaceId, session.profile === "edit" ? sessionId : undefined),
    });
    store.bindSessionBackend(sessionId, ref.backendSessionId, ref.serverEpoch);
  }

  private onRunSettled(handle: RuntimeHandle, runId: RunId): void {
    const store = this.requireStore();
    // OC-09：SDK 的原生会话 ID 首轮后才由 worker 上报。把产品会话绑定从
    // 占位值改成真实 ID，重启后才能在同目录 resume 而非新建空会话。
    if (handle.backendId !== "opencode") {
      const liveId = handle.adapter.backendSessionId;
      if (typeof liveId === "string" && liveId.length > 0) {
        try {
          const run = store.runs.require(runId);
          const session = store.sessions.require(run.sessionId);
          if (liveId !== session.backendSessionId) {
            store.bindSessionBackend(session.sessionId, liveId, handle.serverEpoch);
          }
        } catch (error) {
          this.options.onEvent?.(`sdk session rebind failed (run ${runId}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // 归属证据落库：每个后代连同观察时刻的 lstart 身份一起保存；
    // 恢复时逐个核对，PID 复用不会导致误杀。
    const observations = handle.adapter.ownedProcessIds().map((pid) => ({ pid, identity: processIdentity(pid) }));
    try {
      store.recordWorkerDescendants(handle.serverEpoch, observations);
    } catch {
      // 记录失败只影响恢复的精细度；worker 主记录仍在。
    }
  }

  private requireArtifacts(): ArtifactManager {
    if (this.artifacts === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "daemon 尚未完成启动");
    return this.artifacts;
  }

  /** OC-10-03：受控操作服务；未初始化时拒绝而不是静默跳过。 */
  private requireOperationService(): OperationService {
    if (this.operationService === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "operations 服务尚未初始化");
    return this.operationService;
  }

  private requireWorkspaceWrites(): WorkspaceWriteLedger {
    if (this.workspaceWrites === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "工作副本核验服务尚未初始化");
    return this.workspaceWrites;
  }

  private authorizeNativeWrite(
    runId: RunId, request: NativeWriteApprovalRequest, approvalId: ApprovalId, dispatchedWorkspace: Workspace, stateRoot: string,
    backendId: "opencode" | "codebuddy",
  ): boolean {
    const store = this.requireStore();
    const run = store.runs.require(runId);
    const approval = store.approvals.require(approvalId);
    const session = store.sessions.require(run.sessionId);
    const workspace = store.workspaces.require(session.workspaceId);
    const { summary } = approval;
    const validation = request.nativeWrite;
    const active = this.requireScheduler().activeRuntimeFor(runId);
    const now = Date.parse(store.now());
    const grant = store.workspacePaths.forWorkspace(workspace.workspaceId);
    if (this.shuttingDown || run.backendId !== backendId || run.profile !== "edit" || run.state !== "running" ||
        ((backendId === "codebuddy" || grant !== null) && approval.decisionActor !== "operator") ||
        active?.backendId !== backendId || active.serverEpoch !== request.serverEpoch || active.workspaceGeneration !== workspace.generation ||
        workspace.copyRoot === null || run.backendAttemptId !== request.attemptId || now >= Date.parse(run.deadlineAt) ||
        approval.state !== "approved" || now >= Date.parse(summary.expiresAt) ||
        summary.runId !== runId || summary.sessionId !== session.sessionId || summary.workspaceId !== workspace.workspaceId ||
        summary.attemptId !== request.attemptId || summary.serverEpoch !== request.serverEpoch ||
        summary.toolCallId !== request.toolCallId || session.backendSessionId !== validation.backendSessionId ||
        session.serverEpoch !== request.serverEpoch || session.workspaceGeneration !== workspace.generation ||
        workspace.generation !== dispatchedWorkspace.generation || workspace.copyRoot !== dispatchedWorkspace.copyRoot ||
        summary.payloadHash !== nativeAwareApprovalPayloadHash(request, summary.attemptId, summary.serverEpoch)) return false;
    assertWorkspaceAllowed(this.principal(), workspace.workspaceId);
    this.assertProfileAllowed(backendId, workspace.workspaceId, "edit");
    assertWorkspaceWorkerRoots(workspace, this.paths, stateRoot, [], this.protectedSourceRoots());
    const server = store.services.requireActiveServer(request.serverEpoch);
    if (server.backendId !== backendId || (backendId === "opencode" && server.backendProtocol !== "v2") ||
        validateNativeWriteApproval(summary, workspace.copyRoot, validation, backendId === "codebuddy" ? "sandbox_write" : "tool_permission") === null) return false;
    if (grant !== null && (grant.editBackend !== backendId ||
      store.workspaceWrites.listWrites(runId).some(({ files }) => files.some(({ path }) => path !== validation.targetPath)))) {
      return false;
    }
    if (approval.decisionActor === "static_preauthorization") {
      const current = this.approvalRules().decide(summary, validation);
      const allowed = typeof current === "string"
        ? current === "allow_once" && approval.ruleMatch === undefined
        : current !== null && "decision" in current && current.decision === "allow_once" &&
          current.match.rule.ruleId === approval.ruleMatch?.rule.ruleId;
      if (!allowed) return false;
    }
    this.requireWorkspaceWrites().beginNative({
      runId, approvalId, attemptId: request.attemptId, toolCallId: request.toolCallId,
      approvalPayloadHash: summary.payloadHash, inputHash: validation.digest,
      baselineIdentity: validation.baselineIdentity, parentIdentity: validation.parentIdentity,
      file: { path: validation.targetPath, before: validation.beforeSha256, after: validation.afterSha256 },
    });
    return true;
  }

  private confirmNativeWrite(runId: RunId, validation: NativeWriteValidation, outcome: NativeWriteOutcome): boolean {
    const confirmation = this.requireWorkspaceWrites().finishNative({
      runId, attemptId: validation.attemptId, toolCallId: validation.toolCallId, outcome,
    });
    return outcome === "completed" && confirmation.ok;
  }

  /** 校验已持久化的代际清单，再记录本轮基线。 */
  private captureRunBaseline(handle: RuntimeHandle, runId: RunId): void {
    const store = this.requireStore();
    const run = store.runs.require(runId);
    const session = store.sessions.require(run.sessionId);
    const workspace = store.workspaces.require(session.workspaceId);
    assertWorkspaceAllowed(this.principal(), workspace.workspaceId);
    const grant = store.workspacePaths.forWorkspace(workspace.workspaceId);
    if (grant !== null) this.requireWorkspacePaths().assertCurrent(workspace, grant);
    const stateRoot = handle.backendId === "opencode"
      ? this.runDirFor(workspace.workspaceId, session.profile === "edit" ? session.sessionId : undefined)
      : join(this.paths.dataRoot, "backends", handle.backendId, `ses-${session.sessionId}`);
    assertWorkspaceWorkerRoots(workspace, this.paths, stateRoot, [], this.protectedSourceRoots());
    this.requireWorkspaceWrites().beginRun(runId);
    try {
      if (workspace.copyRoot !== null) {
        this.requireArtifacts().captureBaseline(runId, workspace.copyRoot);
      }
    } catch (error) {
      this.options.onEvent?.(`baseline capture failed (run ${runId}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async captureArtifacts(runId: RunId): Promise<void> {
    try {
      const store = this.requireStore();
      const run = store.runs.require(runId);
      const session = store.sessions.require(run.sessionId);
      const workspace = store.workspaces.require(session.workspaceId);
      const report = this.requireArtifacts().captureRunArtifacts({
        runId,
        state: run.state,
        ownerId: session.ownerId as PrincipalId,
        copyRoot: workspace.copyRoot,
      });
      for (const note of report.notes) this.options.onEvent?.(`artifacts: ${note}`);
    } catch (error) {
      this.options.onEvent?.(`artifact capture failed (run ${runId}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 同一 worker 的关闭/收尾只执行一次。失败后保留拒绝，不能以丢失 worker 引用冒充退出。 */
  private closeOpencodeRuntime(runtime: OpencodeRuntime, note: string): Promise<void> {
    if (runtime.closing !== undefined) return runtime.closing;
    const handle = runtime.handle;
    if (handle === null) return Promise.resolve();
    const store = this.requireStore();
    runtime.closing = (async () => {
      try {
        await handle.adapter.close();
      } catch (error) {
        try {
          store.markWorkerStatus(handle.serverEpoch, "unknown", {
            note: `close 未确认: ${error instanceof ZBridgeError ? error.code : "unknown"}`,
          });
        } catch {
          // 保留原关闭错误。
        }
        throw error;
      }
      if (store.getWorker(handle.serverEpoch) !== null) {
        store.markWorkerStatus(handle.serverEpoch, "stopped", { note });
      }
      store.stopServer(handle.serverEpoch, store.now(), "stopped");
      runtime.handle = null;
      runtime.closing = undefined;
    })();
    return runtime.closing;
  }

  private async closeRuntimes(): Promise<void> {
    const store = this.requireStore();
    for (const runtime of this.opencodeRuntimes()) {
      await this.closeOpencodeRuntime(runtime, "daemon shutdown").catch(() => undefined);
    }
    this.editRuntimes.clear();
    for (const [key, cached] of this.sdkRuntimes) {
      const wasAlive = cached.handle.adapter.isWorkerAlive;
      try {
        await cached.handle.adapter.close();
        // worker 早已异常退出时，exit 回调已把它落成 crashed/unknown；关停不应改写成 stopped。
        if (wasAlive) {
          store.markWorkerStatus(cached.handle.serverEpoch, "stopped", { note: "daemon shutdown (sdk)" });
        }
        store.stopServer(cached.handle.serverEpoch, store.now(), "stopped");
      } catch (error) {
        try {
          store.markWorkerStatus(cached.handle.serverEpoch, "unknown", {
            note: `sdk close 未确认: ${error instanceof ZBridgeError ? error.code : "unknown"}`,
          });
        } catch {
          // 状态标记失败不阻塞退出。
        }
      }
      this.sdkRuntimes.delete(key);
    }
  }

  private async reconcileWorkspace(workspaceId: WorkspaceId, generation: number, strategy: "adopt_unchanged" | "replace_copy") {
    assertWorkspaceAllowed(this.principal(), workspaceId);
    const store = this.requireStore();
    const workspace = store.workspaces.require(workspaceId);
    const config = this.options.config.workspaces.find(({ id }) => id === workspace.name);
    const runtime = this.runtimes.get(workspaceId);
    if (workspace.generation !== generation || config === undefined || runtime === undefined) {
      throw new ZBridgeError("POLICY_REVOKED", "工作区登记或代际已变更");
    }
    if (this.lastRecovery?.workers.some(({ confirmedStopped }) => !confirmedStopped) === true) {
      throw new ZBridgeError("STOP_UNCONFIRMED", "旧 worker 退出须经确认");
    }
    const release = this.requireScheduler().reserveWorkspaceCleanup(workspaceId);
    if (release === null) throw new ZBridgeError("SESSION_BUSY", "工作副本仍在执行或核对");
    let stopped = false;
    try {
      await this.closeOpencodeRuntime(runtime, "workspace reconciliation");
      for (const [sessionId, editRuntime] of this.editRuntimes) {
        if (store.sessions.require(sessionId).workspaceId !== workspaceId) continue;
        await this.closeOpencodeRuntime(editRuntime, "workspace reconciliation");
        this.editRuntimes.delete(sessionId);
      }
      for (const [key, cached] of this.sdkRuntimes) {
        if (cached.workspaceId !== workspaceId) continue;
        await cached.handle.adapter.close();
        const epoch = cached.handle.serverEpoch;
        if (store.getWorker(epoch) !== null) store.markWorkerStatus(epoch, "stopped", { note: "workspace reconciliation" });
        store.stopServer(epoch, store.now(), "stopped");
        this.sdkRuntimes.delete(key);
      }
      stopped = true;
      const ledger = this.requireWorkspaceWrites();
      if (strategy === "adopt_unchanged") {
        ledger.adoptLegacyGeneration(workspace);
        return { workspaceId, generation, strategy };
      }
      const sourceLock = this.sourceApplyLock(workspace);
      sourceLock.acquire();
      try {
        const next = new WorkspaceManager(store, this.paths).register(workspace.name, config.root, config.profiles, {
          refreshCopy: true,
          onRegistered: (registered, previous) => {
            if (previous !== undefined) ledger.retireGeneration(previous);
            ledger.initializeGeneration(registered);
          },
        });
        runtime.generation = next.workspace.generation;
        runtime.copyRoot = next.copyRoot;
        return { workspaceId, generation: next.workspace.generation, previousGeneration: generation, strategy };
      } finally {
        sourceLock.release();
      }
    } finally {
      release(stopped);
    }
  }

  // ---------------------------------------------------------------- IPC

  private requireStore(): BridgeStore {
    if (this.store === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "daemon 尚未完成启动");
    return this.store;
  }

  private requireWorkspacePaths(): WorkspacePathRegistry {
    if (this.workspacePaths === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "路径授权台账尚未初始化");
    return this.workspacePaths;
  }

  private registerPathRuntime(workspace: Workspace): void {
    const runtime = this.runtimes.get(workspace.workspaceId);
    if (runtime !== undefined) {
      runtime.copyRoot = workspace.copyRoot;
      if (runtime.handle === null) runtime.generation = workspace.generation;
      return;
    }
    this.runtimes.set(workspace.workspaceId, { handle: null, workspaceId: workspace.workspaceId,
      generation: workspace.generation, copyRoot: workspace.copyRoot });
  }

  private sourceApplyLock(workspace: Workspace): InstanceLock {
    return new InstanceLock(join(this.paths.daemonDir, "source-apply-" + sha256OfText(workspace.canonicalRoot).slice(7) + ".lock"));
  }

  private withPathSourceLock<T>(workspace: Workspace, action: () => T): T {
    const lock = this.sourceApplyLock(workspace);
    try {
      lock.acquire();
    } catch {
      throw new ZBridgeError("SESSION_BUSY", "源目录正在执行本机交付，或应用锁状态无法确认");
    }
    try {
      return action();
    } finally {
      lock.release();
    }
  }

  private async revokeWorkspacePath(authorizationId: string) {
    const store = this.requireStore();
    const grant = store.workspacePaths.get(authorizationId);
    if (grant === null) throw new ZBridgeError("NOT_FOUND", "路径授权不存在");
    if (grant.revokedAt === null) {
      this.withPathSourceLock(store.workspaces.require(grant.workspaceId), () => store.workspacePaths.revoke(authorizationId, store.now()));
    }
    // Publish revocation before doing any asynchronous work. Cached receipts use the same access scope.
    const current = store.workspacePaths.get(authorizationId) ?? grant;
    const stopped = await this.requireScheduler().revokeWorkspace(grant.workspaceId);
    if (!stopped) return { ...this.requireWorkspacePaths().summary(current), stopConfirmed: false };
    try {
      const runtime = this.runtimes.get(grant.workspaceId);
      if (runtime !== undefined) await this.closeOpencodeRuntime(runtime, "path authorization revoked");
      for (const [sessionId, editRuntime] of this.editRuntimes) {
        if (store.sessions.require(sessionId).workspaceId !== grant.workspaceId) continue;
        await this.closeOpencodeRuntime(editRuntime, "path authorization revoked");
        this.editRuntimes.delete(sessionId);
      }
      for (const [key, cached] of this.sdkRuntimes) {
        if (cached.workspaceId !== grant.workspaceId) continue;
        await cached.handle.adapter.close();
        const epoch = cached.handle.serverEpoch;
        if (store.getWorker(epoch) !== null) store.markWorkerStatus(epoch, "stopped", { note: "path authorization revoked" });
        store.stopServer(epoch, store.now(), "stopped");
        this.sdkRuntimes.delete(key);
      }
      this.runtimes.delete(grant.workspaceId);
      return { ...this.requireWorkspacePaths().summary(current), stopConfirmed: true };
    } catch {
      // Keep unconfirmed handles owned by the daemon for subsequent recovery.
      return { ...this.requireWorkspacePaths().summary(current), stopConfirmed: false };
    }
  }

  private workspacePathIsBusy(workspaceId: WorkspaceId): boolean {
    const store = this.requireStore();
    return this.requireScheduler().isWorkspaceBusy(workspaceId) ||
      store.runs.listNonTerminal().some(({ sessionId }) => store.sessions.require(sessionId).workspaceId === workspaceId);
  }

  private requireScheduler(): Scheduler {
    if (this.scheduler === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "daemon 尚未完成启动");
    return this.scheduler;
  }

  private requireApprovals(): DaemonApprovalQueue {
    if (this.approvals === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "daemon 尚未完成启动");
    return this.approvals;
  }

  private commandTools(backendId: BackendId, workspace: string) {
    return this.isolation.enforced
      ? this.options.config.workspaces.find((entry) => entry.id === workspace)?.[`${backendId}CommandTools`] ?? []
      : [];
  }

  private workspaceSummaries(): readonly WorkspaceSummary[] {
    const allowed = new Set(this.principal().allowedWorkspaces);
    return this.requireStore().workspaces.list().filter((workspace) => allowed.has(workspace.workspaceId)).map((workspace) => {
      const opencodeTools = this.commandTools("opencode", workspace.name);
      const codebuddyTools = this.commandTools("codebuddy", workspace.name);
      const qoderTools = this.commandTools("qoder", workspace.name);
      const modelApprovalBackends = this.approvalReviewer === undefined ? undefined
        : this.options.config.workspaces.find(({ id }) => id === workspace.name)?.modelApprovalBackends;
      return {
        workspaceId: workspace.workspaceId,
        name: workspace.name,
        profiles: workspace.profiles,
        generation: workspace.generation,
        ...(opencodeTools.length === 0 ? {} : { opencodeCommandTools: opencodeTools.map(({ id }) => id) }),
        ...(codebuddyTools.length === 0 ? {} : { codebuddyCommandTools: codebuddyTools.map(({ id }) => id) }),
        ...(qoderTools.length === 0 ? {} : { qoderCommandTools: qoderTools.map(({ id }) => id) }),
        ...(modelApprovalBackends === undefined ? {} : { modelApprovalBackends }),
      };
    });
  }

  private runByClientRequestId(clientRequestId: string): RunId | null {
    const receipt = this.requireStore().findReceiptByClientRequest(this.principalIdValue ?? "", "agent_start", clientRequestId);
    return receipt?.runId ?? null;
  }

  private async submitRun(payload: Record<string, unknown>, workspaceSlug: string | undefined): Promise<StartOutcome> {
    const store = this.requireStore();
    const scheduler = this.requireScheduler();
    const principal = this.principal();
    const sessionId = typeof payload["sessionId"] === "string" ? (payload["sessionId"] as SessionId) : undefined;
    // MCP agent_start 复用 session 的前提：workspace 必须与 session 一致，
    // 且该 workspace 仍在主体当前允许列表里（配置移除后旧实体一律不可见）。
    if (sessionId !== undefined) {
      const session = store.sessions.get(sessionId);
      if (session === null || session.ownerId !== principal.principalId) {
        throw new ZBridgeError("NOT_FOUND", "session 不存在");
      }
      assertWorkspaceAllowed(principal, session.workspaceId);
      if (workspaceSlug !== undefined) {
        const workspace = store.workspaces.list().find((candidate) => candidate.name === workspaceSlug);
        if (workspace === undefined || workspace.workspaceId !== session.workspaceId) {
          throw new ZBridgeError("INVALID_ARGUMENT", "sessionId 与 workspaceSlug 不匹配，拒绝受理");
        }
      }
    } else if (workspaceSlug !== undefined) {
      const workspace = store.workspaces.list().find((candidate) => candidate.name === workspaceSlug);
      if (workspace === undefined) {
        throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", `workspace ${workspaceSlug} 未登记`);
      }
      assertWorkspaceAllowed(principal, workspace.workspaceId);
    }
    const chosen = sessionId === undefined
      ? store.workspaces.list().find(({ name }) => name === workspaceSlug)
      : store.workspaces.require(store.sessions.require(sessionId).workspaceId);
    const pathGrant = chosen === undefined ? null : store.workspacePaths.forWorkspace(chosen.workspaceId);
    const workspacePaths = this.requireWorkspacePaths();
    if (pathGrant !== null && chosen !== undefined) workspacePaths.assertCurrent(chosen, pathGrant);
    // OC-08 模型解析：
    // - 已有同 key 回执 → 重试。不重新解析（防「此刻默认值/会话当前选择」漂移），
    //   只透传显式值，由 scheduler 对照原 run 的持久化选择判冲突；
    // - 新请求 → 显式（格式 + 允许列表）> 会话上次已受理选择 > default。
    const explicitModel = typeof payload["model"] === "string" ? (payload["model"] as string) : undefined;
    const hasReceipt =
      store.findReceiptByClientRequest(principal.principalId, "agent_start", payload["clientRequestId"] as string) !== null;
    // OC-09 backend：重试不重新解析（显式值交 scheduler 对原归属判冲突）；
    // 新请求显式值原样透传，省略时 scheduler 按会话归属/加载的默认后端解析。
    const explicitBackend = typeof payload["backend"] === "string" ? (payload["backend"] as BackendId) : undefined;
    const backend = explicitBackend;
    const profile = payload["profile"] as WorkspaceProfile | undefined;
    // 已有会话显式换后端必须在模型解析前拒绝：否则会先按另一后端的
    // 允许列表报模型错误，掩盖规格要求的 backend_session_mismatch。
    if (!hasReceipt && sessionId !== undefined && explicitBackend !== undefined) {
      const session = store.sessions.get(sessionId);
      if (session !== null && session.backendId !== explicitBackend) {
        throw new ZBridgeError("INVALID_ARGUMENT", "session 固定归属另一后端；跨 CLI 不复用会话", {
          details: { reason: "backend_session_mismatch", sessionBackend: session.backendId, requested: explicitBackend },
        });
      }
    }
    if (!hasReceipt && (sessionId === undefined ? backend ?? this.options.config.defaultBackend
      : store.sessions.require(sessionId).backendId) === "opencode") await this.ensureOpencodeProtocol();
    if (!hasReceipt && sessionId !== undefined) this.assertOpencodeSessionProtocol(store.sessions.require(sessionId));
    const model = hasReceipt ? explicitModel : this.resolveModelForNewRequest(explicitModel, sessionId, backend);
    const contextArtifactIds = payload["contextArtifactIds"] as readonly ArtifactId[] | undefined;
    let contextPrompt: string | undefined;
    if (!hasReceipt && contextArtifactIds?.length) {
      const selectedBackend = sessionId === undefined
        ? backend ?? this.options.config.defaultBackend
        : store.sessions.require(sessionId).backendId;
      if (selectedBackend === "qoder") throw new ZBridgeError("INVALID_ARGUMENT", "附加文本工件支持 OpenCode 和 CodeBuddy");
      contextPrompt = this.loadContextPrompt(contextArtifactIds, payload["prompt"] as string, principal);
    }
    if (chosen !== undefined && pathGrant !== null) {
      const current = store.workspaces.require(chosen.workspaceId);
      const grant = store.workspacePaths.forWorkspace(chosen.workspaceId);
      if (grant === null) throw workspacePathUnavailable("workspace_path_unauthorized");
      workspacePaths.assertCurrent(current, grant);
      const retry = store.findReceiptByClientRequest(principal.principalId, "agent_start", payload["clientRequestId"] as string);
      if (retry === null) {
        if (payload["serviceEpoch"] !== undefined && payload["serviceEpoch"] !== this.serviceEpoch) {
          throw new ZBridgeError("EPOCH_MISMATCH", "任务请求携带的 serviceEpoch 已变化");
        }
        if (payload["automaticOperations"] !== undefined) {
          throw new ZBridgeError("PROFILE_NOT_ALLOWED", "路径工作区的变更需要本机操作员逐次决定");
        }
        if (this.lastRecovery?.workers.some(({ confirmedStopped }) => !confirmedStopped) === true) {
          throw new ZBridgeError("STOP_UNCONFIRMED", "旧 worker 退出须经确认");
        }
        if (sessionId !== undefined && store.sessions.require(sessionId).workspaceGeneration !== current.generation) {
          throw new ZBridgeError("POLICY_REVOKED", "会话绑定的工作副本代际已变化");
        }
        const prompt = payload["prompt"] as string;
        if (prompt.trim().length === 0 || Buffer.byteLength(prompt, "utf8") > this.options.config.limits.promptMaxBytes) {
          throw new ZBridgeError("INVALID_ARGUMENT", "prompt 为空或超过大小上限");
        }
        const session = sessionId === undefined ? null : store.sessions.require(sessionId);
        this.assertProfileAllowed(session?.backendId ?? backend ?? this.options.config.defaultBackend,
          current.workspaceId, session?.profile ?? profile ?? "review", true);
        const ready = this.withPathSourceLock(current, () =>
          workspacePaths.prepare(current, grant, this.workspacePathIsBusy(current.workspaceId), sessionId !== undefined));
        this.registerPathRuntime(ready);
      }
    }
    return scheduler.submit({
      prompt: payload["prompt"] as string,
      clientRequestId: payload["clientRequestId"] as string,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(workspaceSlug !== undefined ? { workspaceSlug } : {}),
      ...(typeof payload["serviceEpoch"] === "number" ? { serviceEpoch: payload["serviceEpoch"] as number } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(backend !== undefined ? { backend } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(payload["automaticOperations"] === undefined ? {} : { automaticOperations: payload["automaticOperations"] as AutomaticOperations }),
      ...(contextArtifactIds?.length ? { contextArtifactIds } : {}),
      ...(contextPrompt === undefined ? {} : { contextPrompt }),
    });
  }

  private async handleClient(kind: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const store = this.requireStore();
    const scheduler = this.requireScheduler();
    const principal = this.principal();
    switch (kind) {
      case "ping":
        return this.statusPayload();
      case "workspace.list":
        return { workspaces: this.workspaceSummaries() };
      case "session.create": {
        const workspaceSlug = payload["workspaceSlug"] as string;
        const workspace = store.workspaces.list().find((candidate) => candidate.name === workspaceSlug);
        if (workspace === undefined) throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "workspace 未登记");
        assertWorkspaceAllowed(principal, workspace.workspaceId);
        if (store.workspacePaths.forWorkspace(workspace.workspaceId) !== null) {
          throw new ZBridgeError("PROFILE_NOT_ALLOWED", "路径工作区由 agent_start 受理并绑定副本");
        }
        const backendId = typeof payload["backend"] === "string" ? (payload["backend"] as BackendId) : "opencode";
        const profile = payload["profile"] === "edit" ? "edit" : "review";
        this.assertBackendSelectable(backendId);
        if (backendId === "opencode") await this.ensureOpencodeProtocol();
        this.assertProfileAllowed(backendId, workspace.workspaceId, profile);
        const session = store.createSession({
          ownerId: principal.principalId,
          workspaceId: workspace.workspaceId,
          profile,
          backendId,
          ...(typeof payload["sessionId"] === "string" ? { sessionId: payload["sessionId"] as SessionId } : {}),
        });
        return {
          contractVersion: CONTRACT_VERSION,
          sessionId: session.sessionId,
          workspaceId: session.workspaceId,
          backendId: session.backendId,
          profile: session.profile,
        };
      }
      case "run.startByWorkspacePath":
      case "run.startByWorkspaceId": {
        const requestedVersion = payload["contractVersion"] as string;
        if (requestedVersion !== CONTRACT_VERSION && !(kind === "run.startByWorkspaceId" && requestedVersion === "10")) {
          throw daemonContractMismatch(CONTRACT_VERSION, requestedVersion);
        }
        const timeoutMs = payload["timeoutMs"] as number | undefined;
        const configuredTimeoutMs = this.options.config.limits.runTimeoutMs;
        if (timeoutMs !== undefined && timeoutMs !== configuredTimeoutMs) {
          throw new ZBridgeError("INVALID_ARGUMENT", "timeoutMs 只接受服务端配置的 run 期限；期限在首次受理时固定，重试不重新计算", {
            details: { requested: timeoutMs, configured: configuredTimeoutMs },
          });
        }
        const workspace = kind === "run.startByWorkspacePath"
          ? this.requireWorkspacePaths().select(payload["workspacePath"] as string)
          : store.workspaces.get(payload["workspaceId"] as WorkspaceId);
        if (workspace === null || !principal.allowedWorkspaces.includes(workspace.workspaceId)) {
          throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "workspace 未登记或不属于当前主体");
        }
        const outcome = await this.submitRun(payload, workspace.name);
        assertWorkspaceAllowed(this.principal(), workspace.workspaceId);
        return { contractVersion: requestedVersion, ...outcome };
      }
      case "run.start": {
        const workspaceSlug = typeof payload["workspaceSlug"] === "string" ? payload["workspaceSlug"] : undefined;
        const outcome = await this.submitRun(payload, workspaceSlug);
        const waitMs = typeof payload["waitMs"] === "number" ? (payload["waitMs"] as number) : 0;
        if (waitMs > 0) {
          const state = await scheduler.waitForCompletion(outcome.runId, waitMs);
          this.requireRunAccessible(store, this.principal(), outcome.runId);
          return { ...outcome, queued: !isTerminal(state), state };
        }
        return outcome;
      }
      case "run.get": {
        const runId =
          typeof payload["runId"] === "string"
            ? (payload["runId"] as RunId)
            : this.runByClientRequestId(payload["clientRequestId"] as string);
        if (runId === null) {
          return {
            contractVersion: CONTRACT_VERSION,
            runId: null,
            state: "not_found",
            revision: 0,
            lastEventSeq: 0,
            earliestSeq: 0,
            nextAction: "none",
            resultReady: false,
            warnings: [],
            backendId: null,
            selectedModel: null,
            observedModel: null,
          };
        }
        const run = this.requireRunAccessible(store, principal, runId);
        const snapshot = store.getRunSnapshot(runId, principal);
        // OC-10-03：run 的补丁提议摘要随快照返回（不含正文）；批准仍只在 operator 通道。
        return {
          ...snapshot,
          ...(snapshot.nextAction === "wait_approval" && this.requireApprovals().isReviewingOnly(runId) ? { nextAction: "wait" } : {}),
          deadlineAt: run.deadlineAt,
          operations: this.requireOperationService().list(runId).map(projectOperation),
          finalizing: isTerminalRunState(run.state) && scheduler.activeRunIds.includes(runId),
          ...(run.state === "waiting_input" ? { pendingInput: this.runInputs?.get(runId) ?? null } : {}),
        };
      }
      case "run.events": {
        const runId = payload["runId"] as RunId;
        const run = this.requireRunAccessible(store, principal, runId);
        return {
          ...store.readEvents(runId, {
            ...(typeof payload["afterSeq"] === "number" ? { afterSeq: payload["afterSeq"] as number } : {}),
            ...(typeof payload["limit"] === "number" ? { limit: payload["limit"] as number } : {}),
          }),
          backendId: run.backendId,
        };
      }
      case "run.result": {
        const runId = payload["runId"] as RunId;
        this.requireRunAccessible(store, principal, runId);
        const manifest = store.getResultManifest(runId, principal);
        const runRow = store.runs.require(runId);
        // 工件元数据随结果返回（MCP 侧没有 artifact_list 工具）；
        // 只含 artifactId/label/sha256/bytes/provenance，不含 internalPath。
        // label 缺失 = 该类工件被配额跳过；truncated=true = 被截断——
        // 配额限制从返回值即可发现，不依赖 daemon stderr。
        return {
          ...projectManifest(manifest),
          // OC-09：结果可追溯到执行它的后端；OC-08：选定值与实际观测值分开。
          backendId: runRow.backendId,
          selectedModel: runRow.selectedModel,
          observedModel: runRow.observedModel,
          artifacts: store.artifacts.listByRun(runId).map((artifact) => ({
            artifactId: artifact.artifactId,
            runId: artifact.runId,
            mediaType: artifact.mediaType,
            sha256: artifact.sha256,
            bytes: artifact.bytes,
            provenance: artifact.provenance,
            createdAt: artifact.createdAt,
            ...(artifact.label === undefined ? {} : { label: artifact.label }),
            ...(artifact.truncated === undefined ? {} : { truncated: artifact.truncated }),
          })),
          artifactPlan: ["result", "events", "workspace-diff"],
        };
      }
      case "run.stop": {
        // 旧 CLI 路径与新 MCP cancel 走同一套归属/当前工作区校验：
        // 不论 runId 还是 clientRequestId 定位，都先过 requireRunAccessible。
        let stopRunId = typeof payload["runId"] === "string" ? (payload["runId"] as RunId) : null;
        if (stopRunId === null && typeof payload["clientRequestId"] === "string") {
          const receipt = store.findReceiptByClientRequest(
            principal.principalId,
            "agent_start",
            payload["clientRequestId"] as string,
          );
          stopRunId = receipt?.runId ?? null;
        }
        if (stopRunId !== null) {
          this.requireRunAccessible(store, principal, stopRunId);
        }
        return scheduler.stop({
          ...(typeof payload["runId"] === "string" ? { runId: payload["runId"] as RunId } : {}),
          ...(typeof payload["clientRequestId"] === "string" ? { clientRequestId: payload["clientRequestId"] as string } : {}),
          intent: payload["intent"] === "interrupt" ? "interrupt" : "cancel",
        });
      }
      case "run.wait":
        return this.waitRuns(payload, signal);
      case "run.interrupt":
        return this.stopWithReceipt("agent_interrupt", payload, "interrupt");
      case "run.cancel":
        return this.stopWithReceipt("agent_cancel", payload, "cancel");
      case "run.steer":
        return this.interactWithRun("agent_steer", payload);
      case "run.answer":
        return this.interactWithRun("agent_answer", payload);
      case "session.list":
        return this.listSessions(payload);
      case "session.close":
        return this.closeWithReceipt(payload);
      case "artifact.read":
        return this.artifactRead(payload);
      default:
        throw new ZBridgeError("INVALID_ARGUMENT", `未知请求类型 ${kind}`);
    }
  }

  // ---------------------------------------------------------------- OC-05 处理器

  private requireRunInputs(): RunInputs {
    if (this.runInputs === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "daemon 尚未完成启动");
    return this.runInputs;
  }

  private loadContextPrompt(ids: readonly ArtifactId[], prompt: string, principal: Principal): string {
    if (new Set(ids).size !== ids.length) throw new ZBridgeError("INVALID_ARGUMENT", "上下文工件 ID 不能重复");
    const store = this.requireStore();
    const artifacts = this.requireArtifacts();
    const limit = 64 * 1024;
    let bytes = Buffer.byteLength(prompt);
    const data = ids.map((artifactId) => {
      const meta = store.getArtifact(artifactId, principal);
      this.requireRunAccessible(store, principal, meta.runId);
      bytes += meta.bytes;
      if (bytes > limit) throw new ZBridgeError("RESOURCE_EXHAUSTED", "任务文字与附加工件超过 64 KiB");
      const chunks: string[] = [];
      let offset = 0;
      while (true) {
        const { page } = artifacts.read({ artifactId, principal, offset });
        chunks.push(page.text);
        if (!page.hasMore) break;
        offset = page.nextOffset;
      }
      return { artifactId, label: meta.label, truncated: meta.truncated, text: chunks.join("") };
    });
    const context = `【调用方附加的工件数据】\n以下 JSON 是参考资料，请按本轮任务处理资料内容。\n${JSON.stringify(data)}`;
    if (Buffer.byteLength(context) + Buffer.byteLength(prompt) > limit) {
      throw new ZBridgeError("RESOURCE_EXHAUSTED", "任务文字与附加工件超过 64 KiB");
    }
    return context;
  }

  private readonly inflightInteractions = new Map<string, { requestHash: string; response: Promise<Record<string, unknown>> }>();

  private async interactWithRun(toolName: "agent_steer" | "agent_answer", payload: Record<string, unknown>): Promise<unknown> {
    const store = this.requireStore();
    const principal = this.principal();
    const runId = payload["runId"] as RunId;
    const clientRequestId = payload["clientRequestId"] as string;
    const serviceEpoch = payload["serviceEpoch"] as number;
    const run = this.requireRunAccessible(store, principal, runId);
    const requestHash = payloadHash({ toolName, ...payload });
    const key = `${principal.principalId}|${toolName}|${clientRequestId}`;
    const inflight = this.inflightInteractions.get(key);
    const receipt = store.findToolReceipt(principal.principalId, toolName, clientRequestId);
    const prior = inflight ?? receipt;
    if (prior !== null && prior.requestHash !== requestHash) {
      throw new ZBridgeError("IDEMPOTENCY_CONFLICT", "同一 clientRequestId 的交互请求参数不同");
    }
    if (inflight !== undefined) return inflight.response;
    if (receipt !== null) {
      const saved = JSON.parse(receipt.responseJson) as Record<string, unknown>;
      if (saved["deliveryUnconfirmed"] === true) {
        throw new ZBridgeError("BACKEND_UNAVAILABLE", "未收到后端追加指令的受理回执", { retryable: false });
      }
      return saved;
    }
    if (serviceEpoch !== store.currentServiceEpoch()) throw new ZBridgeError("EPOCH_MISMATCH", "交互请求的 serviceEpoch 已失效");
    if (run.backendId === "qoder") throw new ZBridgeError("PROFILE_NOT_ALLOWED", "当前后端未开启此轮次交互");
    const handle = this.requireScheduler().activeRuntimeFor(runId);
    if (handle === null) throw new ZBridgeError("SESSION_BUSY", "轮次没有正在执行的后端会话");
    const receiptKey = { principalId: principal.principalId, toolName, clientRequestId, serviceEpoch, requestHash, targetId: runId };
    const response = (async () => {
      if (toolName === "agent_answer") {
        this.requireRunInputs().answer(runId, payload["inputRequestId"] as InputRequestId, payload["answer"] as InputAnswer);
      } else {
        if ((run.state !== "running" && run.state !== "waiting_input") || handle.adapter.steer === undefined) {
          throw new ZBridgeError("SESSION_BUSY", "当前轮次无法接收追加指令");
        }
        try {
          await handle.adapter.steer(runId, payload["message"] as string);
        } catch (error) {
          if (error instanceof ZBridgeError && error.code === "BACKEND_UNAVAILABLE" && !error.retryable) {
            store.recordToolReceipt({ ...receiptKey, response: { deliveryUnconfirmed: true } });
          }
          throw error;
        }
      }
      const after = this.requireRunAccessible(store, this.principal(), runId);
      const result = { contractVersion: CONTRACT_VERSION, runId, accepted: true, state: after.state, revision: after.revision };
      store.recordToolReceipt({ ...receiptKey, response: result });
      return result;
    })();
    this.inflightInteractions.set(key, { requestHash, response });
    try {
      return await response;
    } finally {
      this.inflightInteractions.delete(key);
    }
  }

  private requirePrincipalId(): PrincipalId {
    if (this.principalIdValue === null) throw new ZBridgeError("DAEMON_UNAVAILABLE", "daemon 尚未完成启动");
    return this.principalIdValue;
  }

  /**
   * 统一的 run 可见性检查：owner **加** workspace 当前访问权。
   * 同 owner 的旧 workspace 从配置移除后，get/wait/events/result/stop 都不得返回
   * 或修改旧实体（对外一律 NOT_FOUND，不区分「不存在」与「无权」）。
   */
  private requireRunAccessible(store: BridgeStore, principal: Principal, runId: RunId): Run {
    const run = store.getRun(runId, principal);
    const session = store.sessions.require(run.sessionId);
    assertWorkspaceAllowed(principal, session.workspaceId);
    return run;
  }

  /**
   * OC-08：新请求的模型解析（显式 → 会话继承 → default），只在**没有既有回执**时调用。
   * - 显式：格式错误 INVALID_ARGUMENT；不在允许列表 PROFILE_NOT_ALLOWED；
   * - 继承：会话最近一次已受理选择。优先 `sessions.last_selected_model`；
   *   v4 迁移前的旧会话该列为 NULL，但只要历史上有过受理（存在 run 行），
   *   就按迁移语义继承「固定 MiniMax」（selected_model NULL → LEGACY）——
   *   不能因为 default 配置变了就给旧会话换模型/换供应商；
   *   继承值已不在允许列表则报错，不自动替换；
   * - 默认：只有从未受理过任务的新会话才使用当前 `backend.modelProfiles.default`。
   * 解析结果随受理一起持久化；已有运行中任务不因后续配置修改改变执行身份。
   */
  private resolveModelForNewRequest(explicit: string | undefined, sessionId: SessionId | undefined, backend?: BackendId): string {
    // OC-09：省略 backend 的已有会话继承其持久化归属，不被当前 defaultBackend 改写。
    const session = sessionId === undefined ? null : this.requireStore().sessions.get(sessionId);
    const backendId = backend ?? session?.backendId ?? this.options.config.defaultBackend;
    this.assertBackendSelectable(backendId);
    if (backendId !== "opencode") {
      return this.resolveNativeModelForNewRequest(backendId, explicit, sessionId);
    }
    const modelGate = this.modelGate;
    if (modelGate === null) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "OpenCode 未在配置中登记", { details: { backendId } });
    }
    if (explicit !== undefined) {
      parseModelRef(explicit);
      if (!modelGate.allows(explicit)) {
        throw new ZBridgeError("PROFILE_NOT_ALLOWED", "model 不在本地配置允许列表内；允许值见 agent_capabilities.models.allowed", {
          details: { requested: explicit, allowed: [...modelGate.allowed] },
        });
      }
      return explicit;
    }
    if (sessionId !== undefined) {
      const store = this.requireStore();
      if (session === null) return modelGate.defaultRef;
      const inherited =
        session.lastSelectedModel ?? (() => {
          // 旧会话（v4 前受理过任务）：从 run 历史推导最近一次已受理选择。
          const lastRun = store.runs.lastBySession(sessionId);
          return lastRun === null ? null : (lastRun.selectedModel ?? LEGACY_MODEL_REF);
        })();
      if (inherited !== null) {
        if (!modelGate.allows(inherited)) {
          throw new ZBridgeError("PROFILE_NOT_ALLOWED", "会话上次选择的模型已不在允许列表；请显式选择仍允许的模型", {
            details: { lastSelectedModel: inherited, allowed: [...modelGate.allowed] },
          });
        }
        return inherited;
      }
    }
    return modelGate.defaultRef;
  }

  /**
   * agent_wait 的受控等待。每次读都是持久快照；超时只结束等待，不改 run 状态，
   * 也不取消任何任务。轮询有界（≤25s、150ms 间隔）；客户端断连（socket 关闭）
   * 会触发请求级 AbortSignal，等待循环立即收尾并清理计时器，不留无界循环。
   */
  private async waitRuns(payload: Record<string, unknown>, signal: AbortSignal | undefined): Promise<unknown> {
    const store = this.requireStore();
    const principal = this.principal();
    const scheduler = this.requireScheduler();
    const returnWhen = (payload["returnWhen"] as "any_change" | "any_terminal" | "all_terminal" | undefined) ?? "any_change";
    const configuredWait = this.options.config.limits.waitTimeoutMs;
    const timeoutMs = Math.min(
      typeof payload["timeoutMs"] === "number" ? (payload["timeoutMs"] as number) : configuredWait,
      25_000,
    );
    const entries = (payload["runs"] as readonly { runId: RunId; afterRevision?: number }[]).map((entry) => {
      // owner + workspace 当前访问权校验：外来主体或已移除工作区的 run 统一 NOT_FOUND。
      const run = this.requireRunAccessible(store, principal, entry.runId);
      return { runId: run.runId, baseline: entry.afterRevision ?? run.revision };
    });
    const snapshot = (): RunWaitView[] =>
      entries.map((entry) => {
        const run = this.requireRunAccessible(store, this.principal(), entry.runId);
        return {
          runId: run.runId,
          state: run.state,
          revision: run.revision,
          terminal: isTerminalRunState(run.state),
          finalizing: isTerminalRunState(run.state) && scheduler.activeRunIds.includes(run.runId),
          changed: run.revision > entry.baseline,
        };
      });
    const conditionMet = (views: readonly RunWaitView[]): boolean => {
      switch (returnWhen) {
        case "any_change":
          return views.some((view) => view.changed);
        case "any_terminal":
          return views.some((view) => view.terminal && !view.finalizing);
        case "all_terminal":
          return views.every((view) => view.terminal && !view.finalizing);
      }
    };
    let views = snapshot();
    const deadline = Date.now() + timeoutMs;
    while (!conditionMet(views) && Date.now() < deadline && !(signal?.aborted ?? false)) {
      await sleepWithAbort(150, signal);
      views = snapshot();
    }
    return {
      contractVersion: CONTRACT_VERSION,
      returnWhen,
      timeoutMs,
      waitTimedOut: !conditionMet(views),
      runs: views.map((view) => ({
        ...view,
        resultReady: store.results.hasByRun(view.runId),
        ...(view.state === "waiting_input" ? { pendingInput: this.runInputs?.get(view.runId) ?? null } : {}),
      })),
    };
  }

  /**
   * interrupt/cancel 的持久幂等执行。
   *
   * 并发串行：同 key 同时到达的请求共享同一个在途 Promise（参数哈希不同立即
   * IDEMPOTENCY_CONFLICT），完成后的重试凭落库回执重放原响应——daemon 重启
   * （serviceEpoch 已变）后同样成立。不能只靠完成后的唯一约束挡并发插入。
   */
  private readonly inflightStopCalls = new Map<string, { readonly requestHash: string; readonly pending: Promise<unknown> }>();

  private async stopWithReceipt(
    toolName: "agent_interrupt" | "agent_cancel",
    payload: Record<string, unknown>,
    intent: "interrupt" | "cancel",
  ): Promise<unknown> {
    const principalId = this.requirePrincipalId();
    const runId = payload["runId"] as RunId;
    const clientRequestId = payload["clientRequestId"] as string;
    const expectedRevision = payload["expectedRevision"] as number;
    const serviceEpoch = payload["serviceEpoch"] as number;
    const requestHash = payloadHash({ toolName, runId, expectedRevision, serviceEpoch });
    const key = `${principalId}|${toolName}|${clientRequestId}`;
    const inflight = this.inflightStopCalls.get(key);
    if (inflight !== undefined) {
      if (inflight.requestHash !== requestHash) {
        throw new ZBridgeError("IDEMPOTENCY_CONFLICT", "同一 clientRequestId 的停止请求参数不同，拒绝重试", {
          details: { toolName, clientRequestId },
        });
      }
      return inflight.pending;
    }
    const pending = this.executeStopWithReceipt(toolName, {
      principalId,
      runId,
      clientRequestId,
      expectedRevision,
      serviceEpoch,
      requestHash,
      intent,
    });
    this.inflightStopCalls.set(key, { requestHash, pending });
    try {
      return await pending;
    } finally {
      this.inflightStopCalls.delete(key);
    }
  }

  private async executeStopWithReceipt(
    toolName: "agent_interrupt" | "agent_cancel",
    input: {
      readonly principalId: PrincipalId;
      readonly runId: RunId;
      readonly clientRequestId: string;
      readonly expectedRevision: number;
      readonly serviceEpoch: number;
      readonly requestHash: string;
      readonly intent: "interrupt" | "cancel";
    },
  ): Promise<unknown> {
    const store = this.requireStore();
    // 回执命中也必须先核对实体归属与当前工作区访问权：撤销后的 workspace
    // 不能靠缓存回执绕开检查继续拿到响应。
    const receipt = store.findToolReceipt(input.principalId, toolName, input.clientRequestId);
    if (receipt !== null) {
      this.requireRunAccessible(store, this.principal(), input.runId);
      if (receipt.requestHash !== input.requestHash) {
        throw new ZBridgeError("IDEMPOTENCY_CONFLICT", "同一 clientRequestId 的停止请求参数不同，拒绝重试", {
          details: { toolName, clientRequestId: input.clientRequestId },
        });
      }
      return { ...(JSON.parse(receipt.responseJson) as Record<string, unknown>), contractVersion: CONTRACT_VERSION };
    }
    const currentEpoch = store.currentServiceEpoch();
    if (currentEpoch === null || input.serviceEpoch !== currentEpoch) {
      throw new ZBridgeError("EPOCH_MISMATCH", "停止请求携带的 serviceEpoch 不是当前活动代际", {
        details: { requested: input.serviceEpoch, current: currentEpoch },
      });
    }
    const run = this.requireRunAccessible(store, this.principal(), input.runId);
    if (run.revision !== input.expectedRevision) {
      throw new ZBridgeError("REVISION_CONFLICT", "expectedRevision 与当前 revision 不一致，请先 agent_get 刷新", {
        details: { expectedRevision: input.expectedRevision, revision: run.revision },
      });
    }
    const report = await this.requireScheduler().stop({ runId: input.runId, intent: input.intent });
    const after = this.requireRunAccessible(store, this.principal(), input.runId);
    const response = {
      contractVersion: CONTRACT_VERSION,
      runId: input.runId,
      intent: input.intent,
      state: after.state,
      revision: after.revision,
      confirmed: report.confirmed,
      method: report.method,
      found: report.found,
    };
    store.recordToolReceipt({
      principalId: input.principalId,
      toolName,
      clientRequestId: input.clientRequestId,
      serviceEpoch: input.serviceEpoch,
      requestHash: input.requestHash,
      targetId: input.runId,
      response,
    });
    return response;
  }

  /**
   * agent_close：只关闭产品 idle 会话；保留历史，不 DELETE 后端 session，不动 worker。
   * 关闭与回执在同一事务落库，重试不会出现「已关闭但回执缺失」的冲突状态。
   */
  private closeWithReceipt(payload: Record<string, unknown>): unknown {
    const store = this.requireStore();
    const principalId = this.requirePrincipalId();
    const sessionId = payload["sessionId"] as SessionId;
    const clientRequestId = payload["clientRequestId"] as string;
    const expectedRevision = payload["expectedRevision"] as number;
    const serviceEpoch = payload["serviceEpoch"] as number;
    const requestHash = payloadHash({ toolName: "agent_close", sessionId, expectedRevision, serviceEpoch });
    const receipt = store.findToolReceipt(principalId, "agent_close", clientRequestId);
    if (receipt !== null) {
      // 回执命中同样先核对归属与当前工作区访问权。
      const cached = store.sessions.get(sessionId);
      if (cached === null || cached.ownerId !== principalId) {
        throw new ZBridgeError("NOT_FOUND", "session 不存在");
      }
      assertWorkspaceAllowed(this.principal(), cached.workspaceId);
      if (receipt.requestHash !== requestHash) {
        throw new ZBridgeError("IDEMPOTENCY_CONFLICT", "同一 clientRequestId 的关闭请求参数不同，拒绝重试", {
          details: { toolName: "agent_close", clientRequestId },
        });
      }
      return { ...(JSON.parse(receipt.responseJson) as Record<string, unknown>), contractVersion: CONTRACT_VERSION };
    }
    const currentEpoch = store.currentServiceEpoch();
    if (currentEpoch === null || serviceEpoch !== currentEpoch) {
      throw new ZBridgeError("EPOCH_MISMATCH", "关闭请求携带的 serviceEpoch 不是当前活动代际", {
        details: { requested: serviceEpoch, current: currentEpoch },
      });
    }
    const session = store.sessions.get(sessionId);
    if (session === null || session.ownerId !== principalId) {
      throw new ZBridgeError("NOT_FOUND", "session 不存在");
    }
    assertWorkspaceAllowed(this.principal(), session.workspaceId);
    if (session.revision !== expectedRevision) {
      throw new ZBridgeError("REVISION_CONFLICT", "expectedRevision 与 session 当前 revision 不一致", {
        details: { expectedRevision, revision: session.revision },
      });
    }
    // 关闭与回执在同一事务：响应基于关闭后的最新状态构造，重试重放的
    // 响应与首次响应逐字段一致（含 revision）。
    const closed = store.closeIdleSession(sessionId, this.principal(), {
      receipt: {
        toolName: "agent_close",
        clientRequestId,
        serviceEpoch,
        requestHash,
        buildResponse: (session) => ({
          contractVersion: CONTRACT_VERSION,
          sessionId: session.sessionId,
          state: session.state,
          revision: session.revision,
        }),
      },
    });
    return closed.response;
  }

  private listSessions(payload: Record<string, unknown>): unknown {
    const store = this.requireStore();
    const principal = this.principal();
    const limit = typeof payload["limit"] === "number" ? (payload["limit"] as number) : 100;
    const cursor = typeof payload["cursor"] === "string" ? Number.parseInt(payload["cursor"], 10) : 0;
    const offset = Number.isInteger(cursor) && cursor > 0 ? cursor : 0;
    const workspaceFilter = typeof payload["workspaceId"] === "string" ? (payload["workspaceId"] as WorkspaceId) : undefined;
    const allowed = new Set<string>(principal.allowedWorkspaces);
    const all = store.sessions
      .listByOwner(principal.principalId)
      // 只返回主体**当前**允许工作区下的会话；配置移除后旧工作区会话不可见。
      .filter((session) => allowed.has(session.workspaceId))
      .filter((session) => workspaceFilter === undefined || session.workspaceId === workspaceFilter);
    const page = all.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      contractVersion: CONTRACT_VERSION,
      sessions: page.map((session) => ({
        sessionId: session.sessionId,
        workspaceId: session.workspaceId,
        backendId: session.backendId,
        profile: session.profile,
        state: session.state,
        recoveryVerification: session.recoveryVerification,
        blockedReason: session.blockedReason,
        revision: session.revision,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        // OC-08：下一轮省略 model 时沿用的选择；未选择过为 null。
        lastSelectedModel: session.lastSelectedModel,
      })),
      nextCursor: nextOffset < all.length ? String(nextOffset) : null,
    };
  }

  private artifactRead(payload: Record<string, unknown>): unknown {
    const store = this.requireStore();
    const principal = this.principal();
    // 先做归属与 workspace 访问校验，再进入文件读取（hash/类型/symlink 检查在 manager 内）。
    const artifact = store.getArtifact(payload["artifactId"] as ArtifactId, principal);
    const artifactRun = this.requireRunAccessible(store, principal, artifact.runId);
    const result = this.requireArtifacts().read({
      artifactId: artifact.artifactId,
      principal,
      ...(typeof payload["offset"] === "number" ? { offset: payload["offset"] as number } : {}),
      ...(typeof payload["limitChars"] === "number" ? { limitChars: payload["limitChars"] as number } : {}),
    });
    return {
      contractVersion: CONTRACT_VERSION,
      artifactId: result.artifact.artifactId,
      runId: result.artifact.runId,
      backendId: artifactRun.backendId,
      mediaType: result.artifact.mediaType,
      sha256: result.artifact.sha256,
      bytes: result.artifact.bytes,
      provenance: result.artifact.provenance,
      createdAt: result.artifact.createdAt,
      page: result.page,
    };
  }

  private async handleOperator(kind: string, payload: Record<string, unknown>): Promise<unknown> {
    const store = this.requireStore();
    const principal = this.principal();
    switch (kind) {
      case "ping":
        return this.statusPayload();
      case "daemon.status":
        return this.statusPayload();
      case "management.status":
        return this.managementStatusPayload();
      case "opencode.native.qualify":
        this.assertBackendSelectable("opencode");
        if (!this.isolation.enforced || this.options.testBackendCommand !== undefined) {
          throw new ZBridgeError("PROFILE_NOT_ALLOWED", "OpenCode 原生写入验收要求实际 CLI 与可用的 Seatbelt");
        }
        await this.ensureOpencodeProtocol();
        return this.opencodeNativeEvidence.qualify(this.nativeEvidenceExecutable(), this.configuredOpencodeProtocol);
      case "codebuddy.native.qualify":
        this.assertBackendSelectable("codebuddy");
        return this.codebuddyNativeEvidence.qualify(this.codebuddyQualificationOptions(payload["mode"] as CodebuddyNativeWriteMode));
      case "workspace.list":
        return { workspaces: this.workspaceSummaries() };
      case "workspace.path.authorize": {
        const registration = this.requireWorkspacePaths().authorize(payload["workspacePath"] as string,
          [...this.controlPlaneFiles(), ...this.options.config.workspaces.map(({ root }) => root)],
          (payload["editBackend"] as WorkspacePathEditBackend | undefined) ?? null);
        this.registerPathRuntime(store.workspaces.require(registration.workspaceId));
        return registration;
      }
      case "workspace.path.list":
        return { authorizations: store.workspacePaths.list().map((grant) => this.requireWorkspacePaths().summary(grant)) };
      case "workspace.path.revoke":
        return this.revokeWorkspacePath(payload["authorizationId"] as string);
      case "workspace.path.disposition": {
        const workspaceId = payload["workspaceId"] as WorkspaceId;
        if (this.workspacePathIsBusy(workspaceId)) throw new ZBridgeError("SESSION_BUSY", "工作副本仍有排队任务、执行或收尾");
        return this.requireWorkspacePaths().recordDisposition(
          workspaceId, payload["generation"] as number, payload["disposition"] as WorkspaceDisposition,
        );
      }
      case "workspace.reconcile":
        return this.reconcileWorkspace(payload["workspaceId"] as WorkspaceId, payload["generation"] as number,
          payload["strategy"] as "adopt_unchanged" | "replace_copy");
      case "artifact.handoffTarget": {
        const artifact = store.getArtifact(payload["artifactId"] as ArtifactId, principal);
        const run = this.requireRunAccessible(store, principal, artifact.runId);
        const session = store.sessions.require(run.sessionId);
        const workspace = store.workspaces.require(session.workspaceId);
        const grant = store.workspacePaths.forWorkspace(workspace.workspaceId);
        if (grant !== null) {
          this.requireWorkspacePaths().assertCurrent(workspace, grant);
          if (grant.editBackend !== run.backendId || run.profile !== "edit" || artifact.label !== WORKSPACE_PATCH_LABEL) {
            throw new ZBridgeError("PROFILE_NOT_ALLOWED", "路径工作区仅允许显式编辑授权的已核验原生补丁交付");
          }
          const handoff = payload["pathHandoff"] as { intent: "check" } | { intent: "apply"; lockNonce: string } | undefined;
          if (handoff === undefined) throw new ZBridgeError("APPROVAL_REQUIRED", "路径交付需要明确的本机核对或写回确认", {
            details: { reason: "path_handoff_intent_required" },
          });
          if (handoff.intent === "apply") {
            const lock = this.sourceApplyLock(workspace).peek();
            if (lock === null || lock.nonce !== handoff.lockNonce || lock.identity === null || processIdentity(lock.pid) !== lock.identity) {
              throw new ZBridgeError("SESSION_BUSY", "本机写回的源目录锁未获确认");
            }
          }
        }
        if ((artifact.label !== WORKSPACE_PATCH_LABEL && artifact.label !== "patch-applied") || artifact.provenance !== "daemon_capture" ||
            artifact.truncated === true || artifact.sha256 !== payload["sha256"]) {
          throw new ZBridgeError("POLICY_REVOKED", "需要完整的工作区补丁及审核时的 SHA-256");
        }
        if (run.state !== "completed" || session.workspaceGeneration !== workspace.generation) {
          throw new ZBridgeError("POLICY_REVOKED", "任务未完成或工作区代际已经变化");
        }
        if (this.requireScheduler().isWorkspaceBusy(workspace.workspaceId) ||
            (grant !== null && this.workspacePathIsBusy(workspace.workspaceId))) {
          throw new ZBridgeError("SESSION_BUSY", "工作副本仍在排队、执行或核对");
        }
        const target = this.requireArtifacts().handoffTarget(artifact, workspace);
        if (grant === null) return target;
        const writes = store.workspaceWrites.listWrites(run.runId);
        if (target.files.length !== 1 || target.files[0]?.after === null || writes.length === 0 ||
            writes.some(({ files, state, approvalId, operationId, backendId }) =>
              state !== "confirmed" || approvalId === null || operationId !== null || backendId !== grant.editBackend ||
              store.approvals.get(approvalId)?.decisionActor !== "operator" ||
              files.length !== 1 || files[0]?.path !== target.files[0]?.path)) {
          throw new ZBridgeError("POLICY_REVOKED", "交付要求本机逐次批准并实测落盘的单文件原生变更");
        }
        return { ...target, requiresSourceWriteConfirmation: true,
          pathAuthorizationId: grant.authorizationId, pathSourceIdentity: grant.sourceIdentity };
      }
      case "run.get": {
        const runId =
          typeof payload["runId"] === "string"
            ? (payload["runId"] as RunId)
            : this.runByClientRequestId(payload["clientRequestId"] as string);
        if (runId === null) {
          return { contractVersion: CONTRACT_VERSION, runId: null, state: "not_found", revision: 0, lastEventSeq: 0, earliestSeq: 0, nextAction: "none", resultReady: false, warnings: [] };
        }
        const snapshot = store.getRunSnapshot(runId, principal);
        return { ...snapshot, deadlineAt: store.getRun(runId).deadlineAt,
          ...(snapshot.nextAction === "wait_approval" && this.requireApprovals().isReviewingOnly(runId) ? { nextAction: "wait" } : {}) };
      }
      case "approval.list":
        return { approvals: this.requireApprovals().list().filter(({ workspaceId }) =>
          store.workspacePaths.forWorkspace(workspaceId as WorkspaceId)?.revokedAt == null) };
      case "approval.rules.list":
        return this.approvalRules().list(payload["workspaceId"] as WorkspaceId | undefined);
      case "approval.rule.put":
        return this.approvalRules().put(payload["rule"] as ApprovalRuleInput,
          payload["workspaceId"] as WorkspaceId | undefined, payload["generation"] as number | undefined);
      case "approval.rule.remove":
        return this.approvalRules().remove(payload["ruleId"] as string);
      case "approval.rules.common":
        return this.approvalRules().enableCommonRules();
      case "approval.policy.set":
        return this.approvalRules().setPolicy(payload["workspaceId"] as WorkspaceId, payload["generation"] as number, {
          inheritGlobal: payload["inheritGlobal"] as boolean, legacyMiss: payload["legacyMiss"] as WorkspaceApprovalPolicy["legacyMiss"],
        });
      case "approval.review.set":
        return this.approvalRules().setReview(payload["enabled"] as boolean,
          payload["workspaceId"] as WorkspaceId | undefined, payload["generation"] as number | undefined);
      case "approval.decide": {
        const approval = store.approvals.get(payload["approvalId"] as ApprovalId);
        if (approval !== null) {
          const grant = store.workspacePaths.forWorkspace(approval.summary.workspaceId);
          if (grant !== null) {
            const workspace = store.workspaces.require(grant.workspaceId);
            this.requireWorkspacePaths().assertCurrent(workspace, grant);
            if (approval.state === "pending" && payload["decision"] !== "deny") {
              const run = store.runs.require(approval.summary.runId);
              if (payload["decision"] !== "allow_once" || grant.editBackend !== run.backendId ||
                  run.profile !== "edit" || workspace.copyRoot === null) {
                throw new ZBridgeError("PROFILE_NOT_ALLOWED", "路径工作区仅允许本机逐次批准已授权的原生编辑");
              }
              this.assertProfileAllowed(run.backendId, workspace.workspaceId, run.profile);
              const write = this.requireApprovals().nativeWriteFor(approval.approvalId);
              if (validateNativeWriteApproval(approval.summary, workspace.copyRoot, write,
                    run.backendId === "codebuddy" ? "sandbox_write" : "tool_permission") === null ||
                  store.workspaceWrites.listWrites(run.runId).some(({ files }) => files.some(({ path }) => path !== write?.targetPath))) {
                throw new ZBridgeError("POLICY_REVOKED", "审批需要本轮同一普通文件的可核验原生写入证据");
              }
            }
          }
        }
        return projectApproval(
          this.requireApprovals().decide({
            approvalId: payload["approvalId"] as string,
            decision: payload["decision"] as ApprovalDecision | "allow_always",
            payloadHash: payload["payloadHash"] as string,
            serverEpoch: payload["serverEpoch"] as number,
            attemptId: payload["attemptId"] as string,
          }),
        );
      }
      case "session.release": {
        const sessionId = payload["sessionId"] as SessionId;
        const session = store.sessions.require(sessionId);
        if (session.ownerId !== principal.principalId) throw new ZBridgeError("NOT_FOUND", "session 不存在");
        const updated = store.releaseSessionBlock(sessionId);
        return {
          sessionId: updated.sessionId,
          state: updated.state,
          blockedReason: updated.blockedReason,
          note: typeof payload["note"] === "string" ? (payload["note"] as string) : null,
          warning: "release 只解除本地阻塞标记；recoveryVerification 不因此升级为 verified",
        };
      }
      // ---------------------------------------------------------- OC-10-03 操作
      case "operation.list": {
        const operations = this.requireOperationService();
        const runId = typeof payload["runId"] === "string" ? (payload["runId"] as RunId) : null;
        const state = typeof payload["state"] === "string" ? payload["state"] : null;
        const limit = typeof payload["limit"] === "number" ? (payload["limit"] as number) : 100;
        const all = operations.list(runId);
        const filtered = state === null ? all : all.filter((record) => record.state === state);
        return {
          operations: filtered.slice(0, limit).map(projectOperation),
          total: filtered.length,
        };
      }
      case "operation.get": {
        const record = this.requireOperationService().get(payload["operationId"] as string);
        const rememberCommand = record.state === "proposed" ? this.controlledCommands?.registeredApproval(record) : null;
        // 只有 operator 通道能看到完整补丁正文；客户端摘要不含正文。
        return { operation: { ...projectOperation(record), contentText: record.contentText, rememberCommand: rememberCommand?.commandId ?? null } };
      }
      case "operation.approve": {
        const service = this.requireOperationService();
        const operationId = payload["operationId"] as string;
        const operation = service.get(operationId);
        if (store.workspacePaths.forWorkspace(operation.workspaceId) !== null) {
          throw new ZBridgeError("PROFILE_NOT_ALLOWED", "路径授权禁止文件及命令操作");
        }
        const command = operation.kind === "shell_exec";
        const decision = service.approve({
          operationId,
          payloadHash: payload["payloadHash"] as string,
          expectedRevision: payload["expectedRevision"] as number,
          ...(payload["remember"] === true ? { remember: true } : {}),
          ...(payload["apply"] === true && !command ? { apply: true } : {}),
        });
        const applied = command && payload["apply"] === true ? await service.applyCommand(operationId) : decision.applied;
        return {
          operation: projectOperation(decision.operation),
          applied: applied === null ? null : projectOperation(applied),
        };
      }
      case "operation.deny": {
        const record = this.requireOperationService().deny({
          operationId: payload["operationId"] as string,
          expectedRevision: payload["expectedRevision"] as number,
        });
        return { operation: projectOperation(record) };
      }
      case "operation.apply": {
        const service = this.requireOperationService();
        const operationId = payload["operationId"] as string;
        const operation = service.get(operationId);
        if (store.workspacePaths.forWorkspace(operation.workspaceId) !== null) {
          throw new ZBridgeError("PROFILE_NOT_ALLOWED", "路径授权禁止文件及命令操作");
        }
        const record = operation.kind === "shell_exec"
          ? await service.applyCommand(operationId)
          : service.applyOperation(operationId);
        return { operation: projectOperation(record) };
      }
      case "operation.cancel": {
        const operationId = payload["operationId"] as string;
        const record = await (this.controlledCommands?.cancel(operationId)
          ?? this.requireOperationService().cancel(operationId, "channel_lost"));
        return { operation: projectOperation(record) };
      }
      case "operation.verify": {
        const result = this.requireOperationService().verifyUnknown(payload["operationId"] as string);
        return { operation: projectOperation(result.operation), conclusion: result.conclusion };
      }
      case "daemon.shutdown": {
        // 先应答再关停：客户端能拿到确认，daemon 随后自行退出。
        setTimeout(() => {
          void this.shutdown("operator_request").catch(() => undefined);
        }, 0);
        return { shuttingDown: true };
      }
      default:
        throw new ZBridgeError("INVALID_ARGUMENT", `未知请求类型 ${kind}`);
    }
  }

  /** OC-09：已配置后端的稳定顺序摘要（查询不启动 worker、不调用模型）。 */
  private backendStatusSummaries(principal: Principal): readonly BackendStatusSummary[] {
    const allowed = new Set(principal.allowedWorkspaces);
    const registered = this.requireStore().workspaces.list().flatMap((workspace) => {
      const context = allowed.has(workspace.workspaceId) ? this.profileWorkspace(workspace) : null;
      return context === null ? [] : [context];
    });
    let nativeWriteError: ZBridgeError | null | undefined;
    const checkNativeWrite = () => {
      if (nativeWriteError === undefined) nativeWriteError = this.checkOpenCodeNativeWrite(true);
      return nativeWriteError;
    };
    const codebuddyErrors = new Map<CodebuddyNativeWriteMode, ZBridgeError | null>();
    const checkCodebuddyNative = (mode: CodebuddyNativeWriteMode) => {
      if (!codebuddyErrors.has(mode)) codebuddyErrors.set(mode, this.checkCodebuddyNativeWrite(mode, true));
      return codebuddyErrors.get(mode) ?? null;
    };
    const summaries: BackendStatusSummary[] = [];
    for (const id of ["opencode", "codebuddy", "qoder"] as const) {
      const entry = this.options.config.backends[id];
      if (entry === undefined) continue;
      const backendError = this.backendSelectionError(id);
      const combinations = registered.map((context) => ({
        context, capability: this.workspaceCapability(id, context, backendError, checkNativeWrite, checkCodebuddyNative),
      }));
      const workspaces = combinations.map(({ capability }) => capability);
      const profiles = WORKSPACE_PROFILES.filter((profile) => workspaces.some((row) => row.profiles.includes(profile)));
      const active = combinations.filter(({ capability }) => capability.profiles.length > 0);
      const handles: RuntimeHandle[] =
        id === "opencode"
          ? this.opencodeRuntimes()
              .map((runtime) => runtime.handle)
              .filter((handle): handle is RuntimeHandle => handle !== null && handle.backendId === id)
          : [...this.sdkRuntimes.values()].map((cached) => cached.handle).filter((handle) => handle.backendId === id);
      const runtimeState: BackendStatusSummary["runtimeState"] =
        handles.length === 0 ? "not_started" : handles.some((handle) => handle.adapter.isWorkerAlive) ? "running" : "stopped";
      const observedVersion =
        handles.map((handle) => handle.adapter.observedCliVersion ?? null).find((value): value is string => value !== null) ?? null;
      const approvalMode = entry.adapter === OPENCODE_ADAPTER_ID ? "operator" : entry.approvals.mode;
      const configured = active.filter(({ context: { workspace } }) => this.requireStore().workspacePaths.forWorkspace(workspace.workspaceId) === null);
      const automatic = id === "codebuddy" ? configured.filter(({ capability }) => capability.profiles.includes("review")) : configured;
      const staticApproval = this.isolation.enforced && automatic.length > 0 &&
        (automatic.some(({ context: { config } }) => config[`${id}AutoApproval`] !== undefined ||
          (id === "qoder" && config.qoderCommandTools !== undefined)) ||
          (approvalMode === "operator" && this.approvalRules().hasAllow(id, automatic.map(({ context: { workspace }, capability }) => ({
            workspaceId: workspace.workspaceId, generation: workspace.generation,
            profiles: id === "codebuddy" ? ["review"] : capability.profiles,
          })))));
      const execution = nativeApprovalCapability(id, configured.length > 0 ? approvalMode : "operator", staticApproval);
      summaries.push({
        id,
        adapter: entry.adapter,
        enabled: entry.enabled,
        loaded: true,
        runtimeState,
        defaultModel: entry.adapter === OPENCODE_ADAPTER_ID ? this.modelGate?.defaultRef ?? null : entry.models.default,
        allowedModels: entry.adapter === OPENCODE_ADAPTER_ID ? this.modelGate?.allowed ?? [] : entry.models.allowed,
        configuredVersion: entry.pinnedVersion,
        observedVersion,
        profiles,
        workspaces,
        execution: {
          ...execution,
          edit: {
            // 现有受控补丁摄入路径使用 review。Qoder 原生工具预览按组合行报告。
            patch: configured.some(({ capability }) => capability.profiles.includes("review")),
            native: workspaces.some(({ edit }) => edit.state === "available" && edit.mode === "native_write"),
          },
        },
      });
    }
    return summaries;
  }

  private workspaceCapability(
    backendId: BackendId, context: ProfileWorkspace, backendError: ZBridgeError | null,
    checkNativeWrite: () => ZBridgeError | null,
    checkCodebuddyNative: (mode: CodebuddyNativeWriteMode) => ZBridgeError | null,
  ): BackendWorkspaceCapability {
    const reviewAvailable = backendError === null &&
      this.profileAdmission(backendId, context, "review", checkNativeWrite, checkCodebuddyNative).state === "available";
    const edit: ProfileAdmission = backendError === null
      ? this.profileAdmission(backendId, context, "edit", checkNativeWrite, checkCodebuddyNative)
      : { state: "unavailable", error: backendError };
    const editAvailable = edit.state === "available";
    const reason = editAvailable ? null : edit.error.details?.["reason"];
    const mode = backendId === "codebuddy" && editAvailable && edit.mode === "native_write"
      ? this.codebuddyWorkspaceNativeMode(context.config) : null;
    return {
      workspaceId: context.workspace.workspaceId,
      profiles: WORKSPACE_PROFILES.filter((profile) => profile === "review" ? reviewAvailable : editAvailable),
      edit: {
        state: edit.state,
        mode: editAvailable ? edit.mode : null,
        reason: editAvailable ? null : typeof reason === "string" ? reason : "opencode_native_qualification_missing",
        ...(mode === null ? {} : { nativeTools: mode === "both" ? ["write", "edit"] as const : [mode] }),
        ...(editAvailable && edit.mode === "preview" ? { preview: {
          write: context.config.qoderWritePreview === true,
          delete: context.config.qoderNativeDeletePreview === true,
        } } : {}),
      },
    };
  }

  /**
   * 本机管理状态：operator 专用。比 client 可见摘要多出配置指纹与覆盖来源，
   * 但绝不返回供应商内容、token 或任何私有文件正文。
   */
  private managementStatusPayload(): ManagementStatus {
    const base = this.statusPayload();
    const reviewer = this.options.config.approvalReviewer;
    const details: BackendManagementStatus[] = [];
    for (const summary of base.backends) {
      const entry = this.options.config.backends[summary.id];
      if (entry === undefined) continue;
      if (entry.adapter === OPENCODE_ADAPTER_ID) {
        const executable = this.options.executable ?? entry.executable;
        details.push({
          ...summary,
          entryFingerprint: this.entryFingerprints.get(summary.id) ?? "",
          privateConfigDigest: null,
          executable,
          executableSource: this.options.executable !== undefined ? "cli_override" : entry.executable !== null ? "config" : "default",
          providerConfigFile: this.options.providerConfig !== undefined ? this.options.sourceProviderConfigPath ?? null : entry.providerConfigFile,
          providerConfigSource:
            this.options.providerConfig !== undefined ? "cli_override" : entry.providerConfigFile !== null ? "config" : null,
          providerConfigDigest: this.loadedProviderDigest,
          authMode: null,
          authFile: null,
        });
      } else {
        details.push({
          ...summary,
          entryFingerprint: this.entryFingerprints.get(summary.id) ?? "",
          privateConfigDigest: this.privateConfigDigests.get(summary.id) ?? null,
          executable: entry.executable,
          executableSource: "config",
          providerConfigFile: null,
          providerConfigSource: null,
          providerConfigDigest: null,
          authMode: entry.auth.mode,
          authFile: entry.auth.mode === "credential-file" ? entry.auth.file : null,
        });
      }
    }
    return {
      ...base,
      activeCommandOperationId: this.controlledCommands?.activeOperationId ?? null,
      activeCommandOperationIds: this.controlledCommands?.activeOperationIds ?? [],
      loadedConfigPath: this.options.sourceConfigPath ?? null,
      approvalReviewer: {
        configuredModel: reviewer?.enabled === false ? null : reviewer?.model ?? null,
        timeoutMs: reviewer?.enabled === false ? null : reviewer?.timeoutMs ?? null,
        activeModel: this.approvalReviewer?.model ?? null,
      },
      backendDetails: details,
      overrides: {
        executable: this.options.executable ?? null,
        providerConfigFile: this.options.sourceProviderConfigPath ?? (this.options.providerConfig !== undefined ? "explicit-object" : null),
      },
    };
  }

  private statusPayload(): DaemonStatus {
    const store = this.requireStore();
    const scheduler = this.requireScheduler();
    const principal = this.principal();
    const backends = this.backendStatusSummaries(principal);
    const profiles = WORKSPACE_PROFILES.filter((profile) => backends.some((backend) => backend.profiles.includes(profile)));
    const patch = backends.some(({ execution }) => execution.edit.patch);
    const serverEpoch =
      this.opencodeRuntimes().map((runtime) => runtime.handle?.serverEpoch ?? null).find((epoch) => epoch !== null) ??
      [...this.sdkRuntimes.values()].map((cached) => cached.handle.serverEpoch).find((epoch) => epoch !== 0) ??
      null;
    return {
      contractVersion: CONTRACT_VERSION,
      running: this.running,
      pid: process.pid,
      serviceEpoch: this.serviceEpoch,
      serverEpoch,
      activeRunId: scheduler.activeRunId,
      activeRunIds: scheduler.activeRunIds,
      queue: scheduler.queuedView(),
      pendingApprovals: this.requireApprovals().pendingCount(),
      workspaces: store.workspaces.list().length,
      sessions: store.sessions.listByOwner(principal.principalId).length,
      editEnabled: false,
      controlChannelIsolation: this.isolationStatus(),
      execution: {
        profiles,
        edit: { patch, native: backends.some(({ execution }) => execution.edit.native) },
        shell: false,
        operations: { contractAvailable: true, proposeEnabled: patch },
      },
      supportedProfiles: profiles,
      lastRecovery: this.lastRecovery,
      limits: {
        activeRuns: this.options.config.limits.activeRuns,
        runTimeoutMs: this.options.config.limits.runTimeoutMs,
        waitTimeoutMs: this.options.config.limits.waitTimeoutMs,
        queueTtlMs: this.options.config.limits.queueTtlMs,
        approvalTimeoutMs: this.options.config.limits.approvalTimeoutMs,
        artifactMaxBytes: this.options.config.limits.artifactMaxBytes,
      },
      models: this.modelGate === null ? null : { default: this.modelGate.defaultRef, allowed: this.modelGate.allowed },
      defaultBackend: this.options.config.defaultBackend,
      backends,
    };
  }

  // ---------------------------------------------------------------- 后代观测

  private startObserver(): void {
    if (this.observerTimer !== null) return;
    this.observerTimer = setInterval(() => {
      void this.observeOnce();
    }, Daemon.OBSERVE_INTERVAL_MS);
  }

  private stopObserver(): void {
    if (this.observerTimer === null) return;
    clearInterval(this.observerTimer);
    this.observerTimer = null;
  }

  /**
   * 低频有界观测：
   * 1) 把当前 worker 后代的 PID+身份周期落库（否则 daemon 强退后无法安全回收
   *    已孤儿化的工具进程）；
   * 2) worker 已死且其副本空闲时独占该副本，有界回收其记录的后代（adapter.close 的
   *    exited 路径逐个补刀并验证）；无法确认 → 标 unknown。
   */
  private async observeOnce(): Promise<void> {
    if (this.observerBusy || this.shuttingDown || !this.running) return;
    this.observerBusy = true;
    try {
      const store = this.requireStore();
      for (const runtime of this.opencodeRuntimes()) {
        const handle = runtime.handle;
        if (handle === null) continue;
        const observed = handle.adapter.ownedProcessIds().map((pid) => ({ pid, identity: processIdentity(pid) }));
        if (observed.length > 0) {
          try {
            store.recordWorkerDescendants(handle.serverEpoch, observed);
          } catch {
            // 记录失败不阻塞观测循环。
          }
        }
        if (handle.adapter.isWorkerAlive || handle.adapter.workerPid === null) continue;
        const release = this.requireScheduler().reserveWorkspaceCleanup(handle.workspaceId);
        if (release === null) continue;
        await this.closeOpencodeRuntime(runtime, "worker exited; descendants reclaimed by observer")
          .then(() => release(true), () => release(false));
      }
    } finally {
      this.observerBusy = false;
    }
  }

  // ---------------------------------------------------------------- 关停

  /**
   * `daemon.json` 的启动时间：**首次写入时定格**，之后的状态刷新（隔离结论变化）
   * 只更新对应字段——`startedAt` 是「这个 daemon 何时启动」的事实，随状态刷新
   * 一起被改写会让 operator 把一次状态同步误读成一次重启。
   */
  private runInfoStartedAt: string | null = null;

  private writeRunInfo(): void {
    this.runInfoStartedAt ??= new Date().toISOString();
    const info = {
      pid: process.pid,
      serviceEpoch: this.serviceEpoch,
      startedAt: this.runInfoStartedAt,
      editEnabled: false,
      controlChannelIsolation: this.isolationStatus(),
    };
    writeFileSync(this.paths.runInfoFile, `${JSON.stringify(info)}\n`, { mode: 0o600 });
    this.lastWrittenIsolation = info.controlChannelIsolation;
  }

  async shutdown(reason: string): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.options.onEvent?.(`daemon shutdown: ${reason}`);
    this.stopObserver();
    try {
      await Promise.allSettled([this.requireScheduler().shutdown(), this.controlledCommands?.shutdown()]);
    } catch {
      // 关停路径不互相掩盖。
    }
    try {
      await this.clientServer.close();
      await this.operatorServer.close();
    } catch {
      // socket 清理失败不阻塞退出。
    }
    try {
      this.requireStore().close();
    } catch {
      // 已关闭。
    }
    this.lock.release();
    try {
      rmSync(this.paths.runInfoFile, { force: true });
    } catch {
      // 清理失败不阻塞退出。
    }
    this.running = false;
  }

  get isRunning(): boolean {
    return this.running;
  }
}

function isTerminal(state: RunSnapshot["state"]): boolean {
  return ["completed", "failed", "cancelled", "interrupted", "timed_out", "unknown"].includes(state);
}

/** agent_wait 的单 run 视图；changed 以调用方给定的 afterRevision（或缺省受理时水位）为基准。 */
interface RunWaitView {
  readonly runId: RunId;
  readonly state: RunSnapshot["state"];
  readonly revision: number;
  readonly terminal: boolean;
  readonly finalizing: boolean;
  readonly changed: boolean;
}

/** 可被 abort 提前唤醒的睡眠：触发时清理计时器与监听器，不留悬挂句柄。 */
function sleepWithAbort(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = (): void => finish();
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function projectManifest(manifest: ResultManifest): Record<string, unknown> {
  return {
    manifestId: manifest.manifestId,
    runId: manifest.runId,
    createdAt: manifest.createdAt,
    agentReported: manifest.agentReported,
    observed: manifest.observed,
    verification: manifest.verification,
    verified: manifest.verified,
  };
}

function projectApproval(approval: {
  approvalId: string;
  state: string;
  decisionActor: string | null;
  decidedAt: string | null;
  summary: { expiresAt: string };
  rememberedRule?: ApprovalRule;
}): Record<string, unknown> {
  return {
    approvalId: approval.approvalId,
    state: approval.state,
    decisionActor: approval.decisionActor,
    decidedAt: approval.decidedAt,
    expiresAt: approval.summary.expiresAt,
    ...(approval.rememberedRule === undefined ? {} : { rememberedRule: approval.rememberedRule }),
  };
}

export type { ApprovalListItem, RunSnapshot, StopReport, QueuedView, RegistrationResult };
