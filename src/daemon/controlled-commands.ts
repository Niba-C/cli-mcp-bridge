import { accessSync, constants, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { IsoTimestamp } from "../contracts/common.ts";
import type { CommandToolConfig, CommandPreviewConfig } from "../contracts/config.ts";
import {
  commandPreviewInstruction, extractCommandProposal, temporaryCommandInstruction, temporaryCommandSchema,
  TEMPORARY_COMMAND_POLICY_VERSION, type TemporaryCommand,
} from "../contracts/controlled-command.ts";
import { ZBridgeError } from "../contracts/errors.ts";
import { nativeFileTarget, nativeWriteBaseline } from "../backend/native-write.ts";
import type { OperationId, RunId, WorkspaceId } from "../contracts/ids.ts";
import { canonicalJson, payloadHash } from "../contracts/json.ts";
import type { ReviewDescriptor } from "../contracts/model-review.ts";
import { OPERATION_LIMITS, recomputeOperationPayloadHash, type OperationRecord } from "../contracts/operation.ts";
import type { BackendId } from "../contracts/version.ts";
import type { Workspace } from "../contracts/workspace.ts";
import {
  controlledCommandEnvironment,
  controlledCommandReceiptPath,
  readControlledCommandExit,
  runControlledCommand,
} from "../core/controlled-command.ts";
import type { BridgeStore, WorkerProcessRecord } from "../storage/index.ts";
import type { ArtifactManager } from "./artifacts.ts";
import { resolveDaemonPaths } from "./layout.ts";
import { verifyOwnership } from "./ownership.ts";
import { assertWorkspaceWorkerRoots } from "./workspacemgr.ts";
import { checkedDirectoryIdentity } from "../core/checked-file.ts";

const POLICY_VERSION = "oc10-command-preview-v1";

interface ControlledCommandServiceOptions {
  readonly store: BridgeStore;
  readonly artifacts: ArtifactManager;
  readonly dataRoot: string;
  readonly daemonDir: string;
  readonly serviceEpoch: number;
  readonly protectedSourceRoots: () => readonly string[];
  readonly configFor: (backendId: BackendId, workspaceId: WorkspaceId) => readonly CommandPreviewConfig[];
  readonly toolsFor: (backendId: BackendId, workspaceId: WorkspaceId) => readonly CommandToolConfig[];
  readonly reserveSlot: (runId: RunId, operationId: OperationId) => (confirmedStopped: boolean) => void;
  readonly onEvent?: (message: string) => void;
}

interface CommandPlan {
  readonly id: string;
  readonly executable: string;
  readonly executableIdentity: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly cwdIdentity: string;
  readonly stateRoot: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly temporaryCommand?: TemporaryCommand;
}

interface CommandExecution {
  readonly claim: OperationRecord;
  readonly worker: WorkerProcessRecord;
}

interface ActiveCommand {
  readonly abort: AbortController;
  readonly completion: Promise<OperationRecord>;
  readonly execution: () => CommandExecution | null;
}

function nodeTestReview(plan: CommandPlan): { descriptor: ReviewDescriptor; baseline: string } | null {
  const [command, isolation, file, ...rest] = plan.args;
  if (plan.temporaryCommand === undefined || plan.executable !== realpathSync.native(process.execPath) ||
    command !== "--test" || isolation !== "--test-isolation=none" || file === undefined || rest.length !== 0 ||
    !/^(?:[\w.-]+\/)*[\w.-]+\.(?:test|spec)\.[cm]?js$/.test(file) || file.startsWith("-")) return null;
  const target = nativeFileTarget(file, plan.cwd);
  const baseline = nativeWriteBaseline(target.filePath, OPERATION_LIMITS.maxContentBytes);
  if (baseline === null) return null;
  return { baseline: payloadHash({ file, identity: baseline.identity, content: baseline.content }),
    descriptor: { operation: "node_test", area: "tests", beforeBytes: Buffer.byteLength(baseline.content),
      addedBytes: 0, removedBytes: 0, replacements: 0 } };
}

export class ControlledCommandService {
  private readonly options: ControlledCommandServiceOptions;
  private readonly active = new Map<OperationId, ActiveCommand>();

  constructor(options: ControlledCommandServiceOptions) {
    this.options = options;
  }

  get activeOperationId(): OperationId | null {
    return this.active.keys().next().value ?? null;
  }

  get activeOperationIds(): readonly OperationId[] {
    return [...this.active.keys()];
  }

  /** Match the persisted claim against this daemon's still-running, verified supervisor. */
  ownsLiveExecution(record: OperationRecord): boolean {
    const active = this.active.get(record.operationId);
    const execution = active?.execution();
    if (active === undefined || active.abort.signal.aborted || execution == null) return false;
    const { claim, worker } = execution;
    if (record.state !== "unknown" || record.revision !== claim.revision || record.runId !== claim.runId ||
      record.workspaceId !== claim.workspaceId || record.workspaceGeneration !== claim.workspaceGeneration ||
      record.payloadHash !== claim.payloadHash || recomputeOperationPayloadHash(record) !== claim.payloadHash) return false;
    const { store, serviceEpoch } = this.options;
    const persisted = store.getWorker(worker.serverEpoch);
    return persisted?.status === "active" && persisted.serviceEpoch === serviceEpoch &&
      persisted.pid === worker.pid && persisted.pgid === worker.pgid && persisted.processIdentity === worker.processIdentity &&
      store.currentServiceEpoch() === serviceEpoch && store.getServerInstance(worker.serverEpoch)?.status === "active" &&
      verifyOwnership(worker).kind === "confirmed";
  }

  instruction(backendId: BackendId, workspaceId: WorkspaceId, requested?: TemporaryCommand): string {
    const registered = commandPreviewInstruction(this.options.configFor(backendId, workspaceId).map(({ id }) => id));
    const temporary = temporaryCommandInstruction(this.options.toolsFor(backendId, workspaceId).map(({ id }) => id), requested);
    return [registered, temporary].filter(Boolean).join("\n\n");
  }

  intake(runId: RunId, text: string): OperationRecord | null {
    const { store } = this.options;
    const run = store.runs.require(runId);
    const session = store.sessions.require(run.sessionId);
    const available = this.options.configFor(run.backendId, session.workspaceId);
    const tools = this.options.toolsFor(run.backendId, session.workspaceId);
    if ((available.length === 0 && tools.length === 0) || run.backendAttemptId === null || session.serverEpoch === null) return null;
    const proposal = extractCommandProposal(text, tools.length > 0);
    if (proposal === null) return null;
    const temporary = typeof proposal === "string" ? undefined : proposal;
    const selected = typeof proposal === "string" ? available.find((entry) => entry.id === proposal) : this.temporaryDeclaration(tools, proposal);
    const workspace = store.workspaces.require(session.workspaceId);
    if (selected === undefined || workspace.copyRoot === null) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "命令未在当前工作副本登记");
    }
    const plan = this.plan(selected, workspace, runId, temporary);
    const at = store.now();
    return store.proposeOperation({
      runId, attemptId: run.backendAttemptId, serverEpoch: session.serverEpoch,
      kind: "shell_exec", targets: [], baselineFiles: {}, contentText: canonicalJson(plan),
      policyVersion: temporary === undefined ? POLICY_VERSION : TEMPORARY_COMMAND_POLICY_VERSION,
      expiresAt: new Date(Date.parse(at) + OPERATION_LIMITS.defaultTtlMs).toISOString(), at,
    });
  }

  private temporaryDeclaration(tools: readonly CommandToolConfig[], command: TemporaryCommand): CommandPreviewConfig | undefined {
    const tool = tools.find(({ id }) => id === command.tool);
    return tool && { ...tool, args: command.parameters, timeoutMs: command.timeoutMs };
  }

  private plan(entry: CommandPreviewConfig, workspace: Workspace, runId: RunId, temporaryCommand?: TemporaryCommand): CommandPlan {
    const stateRoot = join(realpathSync.native(this.options.dataRoot), "commands", runId);
    const copyRoot = workspace.copyRoot;
    if (copyRoot === null) throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "受控命令缺少工作副本");
    const protectedSources = this.options.protectedSourceRoots();
    assertWorkspaceWorkerRoots(workspace, resolveDaemonPaths(this.options.dataRoot), stateRoot, [], protectedSources);
    const executable = realpathSync.native(entry.executable);
    if (protectedSources.some((root) => {
      const fromSource = relative(root, executable);
      return fromSource !== ".." && !fromSource.startsWith(`..${sep}`);
    })) {
      throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "登记命令的可执行文件位于受保护的源目录");
    }
    const cwd = realpathSync.native(copyRoot);
    const fromCopy = relative(cwd, executable);
    const stat = statSync(executable, { bigint: true });
    if (!stat.isFile() || (fromCopy !== ".." && !fromCopy.startsWith(`..${sep}`))) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "登记命令必须使用副本外的可信可执行文件");
    }
    accessSync(executable, constants.X_OK);
    return {
      id: entry.id, executable,
      executableIdentity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}`,
      args: entry.args, cwd, cwdIdentity: checkedDirectoryIdentity(cwd), stateRoot, env: controlledCommandEnvironment(stateRoot), timeoutMs: entry.timeoutMs,
      ...(temporaryCommand === undefined ? {} : { temporaryCommand }),
    };
  }

  private approvedPlan(record: OperationRecord, copyRoot: string): CommandPlan {
    const submitted = JSON.parse(record.contentText) as Partial<CommandPlan>;
    const temporary = record.policyVersion === TEMPORARY_COMMAND_POLICY_VERSION
      ? temporaryCommandSchema.parse(submitted.temporaryCommand) : undefined;
    const declaration = temporary === undefined
      ? this.options.configFor(record.backendId, record.workspaceId).find((entry) => entry.id === submitted.id)
      : this.temporaryDeclaration(this.options.toolsFor(record.backendId, record.workspaceId), temporary);
    if ((temporary === undefined && record.policyVersion !== POLICY_VERSION) || declaration === undefined) throw new Error("policy_changed");
    const workspace = this.options.store.workspaces.require(record.workspaceId);
    if (workspace.copyRoot !== copyRoot || workspace.generation !== record.workspaceGeneration) throw new Error("workspace_changed");
    const plan = this.plan(declaration, workspace, record.runId, temporary);
    if (canonicalJson(plan) !== record.contentText) throw new Error("command_changed");
    if (record.decisionSource === "model_review" &&
      (record.modelReview?.verdict !== "allow" || nodeTestReview(plan)?.baseline !== record.modelReview.baseline)) {
      throw new Error("reviewed_test_changed");
    }
    return plan;
  }

  reviewTest(record: OperationRecord): ReturnType<typeof nodeTestReview> {
    if (record.kind !== "shell_exec" || record.policyVersion !== TEMPORARY_COMMAND_POLICY_VERSION) return null;
    const workspace = this.options.store.workspaces.require(record.workspaceId);
    if (workspace.copyRoot === null || workspace.generation !== record.workspaceGeneration) return null;
    try {
      return nodeTestReview(this.approvedPlan(record, workspace.copyRoot));
    } catch {
      return null;
    }
  }

  registeredApproval(record: OperationRecord): { commandId: string; definitionHash: string } | null {
    if (record.kind !== "shell_exec" || record.policyVersion !== POLICY_VERSION || record.backendId === "qoder") return null;
    const workspace = this.options.store.workspaces.require(record.workspaceId);
    if (workspace.copyRoot === null || workspace.generation !== record.workspaceGeneration) return null;
    try {
      const plan = this.approvedPlan(record, workspace.copyRoot);
      const declared = this.options.configFor(record.backendId, record.workspaceId).find(({ id }) => id === plan.id);
      if (declared === undefined) return null;
      return {
        commandId: plan.id,
        // HOME and TMPDIR are private to each run. Use their stable relative names in the rule.
        definitionHash: payloadHash({
          policyVersion: POLICY_VERSION, declared, executable: plan.executable,
          executableIdentity: plan.executableIdentity, cwd: plan.cwd, env: controlledCommandEnvironment("."),
        }),
      };
    } catch {
      return null;
    }
  }

  private profilePath(operationId: OperationId): string {
    return join(this.options.daemonDir, `${operationId}.sb`);
  }

  private exitBinding(record: OperationRecord, workerEpoch: number): string {
    return `${record.operationId}:${workerEpoch}:${record.payloadHash}`;
  }

  verifyUnknown(record: OperationRecord): { readonly operation: OperationRecord; readonly conclusion: string } {
    const { store } = this.options;
    const epochText = /^command_executing:([1-9]\d*)$/.exec(record.resultText ?? "")?.[1];
    const epoch = Number(epochText);
    if (this.active.has(record.operationId) || !Number.isSafeInteger(epoch) ||
      recomputeOperationPayloadHash(record) !== record.payloadHash) {
      return { operation: record, conclusion: "命令执行尚未核对或执行记录不完整；保持 unknown" };
    }
    const worker = store.getWorker(epoch);
    const stateRoot = join(realpathSync.native(this.options.dataRoot), "commands", record.runId);
    if (worker?.status !== "stopped" || worker.runDir !== stateRoot || worker.backendId !== record.backendId ||
      worker.processIdentity === null || worker.pid !== worker.pgid) {
      return { operation: record, conclusion: "命令进程归属或退出尚未确认；保持 unknown" };
    }
    const profilePath = this.profilePath(record.operationId);
    const exit = readControlledCommandExit(profilePath, worker.pid, this.exitBinding(record, epoch));
    if (exit === null) {
      return { operation: record, conclusion: "命令缺少可信退出回执，检查恢复记录及副本改动；保持 unknown" };
    }
    const state = exit.exitCode === 0 ? "applied" : "failed";
    const detail = `recovered:exit=${exit.exitCode ?? "unknown"}:signal=${exit.signal ?? "none"}`;
    const operation = store.settleOperation(record.operationId, state, detail);
    this.recordArtifact(record, [record.operationId, detail, "已核对原执行的退出回执。强退前的输出未保存。"]);
    this.removeState([profilePath, controlledCommandReceiptPath(profilePath), stateRoot]);
    return { operation, conclusion: `进程已确认退出，按原执行回执收敛为 ${state}` };
  }

  async execute(
    record: OperationRecord,
    copyRoot: string,
    at: IsoTimestamp,
    reserveSlot: ControlledCommandServiceOptions["reserveSlot"] = this.options.reserveSlot,
  ): Promise<OperationRecord> {
    let plan: CommandPlan;
    try {
      plan = this.approvedPlan(record, copyRoot);
    } catch {
      this.options.store.expireOperation(record.operationId, { actor: "channel_lost", cancel: true, at });
      throw new ZBridgeError("POLICY_REVOKED", "命令登记、可执行文件或工作副本与批准内容不一致");
    }
    const release = reserveSlot(record.runId, record.operationId);
    const abort = new AbortController();
    let execution: CommandExecution | null = null;
    const completion = this.run(record, plan, copyRoot, at, abort.signal, release, (current) => { execution = current; })
      .finally(() => { this.active.delete(record.operationId); });
    this.active.set(record.operationId, { abort, completion, execution: () => execution });
    return completion;
  }

  private async run(
    record: OperationRecord, plan: CommandPlan, copyRoot: string, at: IsoTimestamp, signal: AbortSignal,
    release: (confirmedStopped: boolean) => void, setExecution: (current: CommandExecution | null) => void,
  ): Promise<OperationRecord> {
    const { store } = this.options;
    let confirmedStopped = true;
    let claimed = false;
    let recordedWorker = false;
    let createdState = false;
    let settled = false;
    let serverEpoch: number | null = null;
    const profilePath = this.profilePath(record.operationId);
    try {
      const stateParent = join(realpathSync.native(this.options.dataRoot), "commands");
      mkdirSync(stateParent, { recursive: true, mode: 0o700 });
      if (realpathSync.native(stateParent) !== stateParent) throw new ZBridgeError("POLICY_REVOKED", "命令状态根已改变");
      mkdirSync(plan.stateRoot, { mode: 0o700 });
      createdState = true;
      const stateIdentity = checkedDirectoryIdentity(plan.stateRoot);
      const server = store.beginServerInstance({ serviceEpoch: this.options.serviceEpoch, backendId: record.backendId, runDir: plan.stateRoot });
      serverEpoch = server.serverEpoch;
      const claim = store.markOperationExecuting(record.operationId, `command_executing:${serverEpoch}`, at);
      claimed = true;
      const result = await runControlledCommand({
        executable: plan.executable, args: plan.args, workspaceRoot: plan.cwd, stateRoot: plan.stateRoot,
        readOnlyWorkspace: record.decisionSource === "model_review",
        protectedSourceRoots: this.options.protectedSourceRoots(),
        timeoutMs: plan.timeoutMs, profilePath, signal,
        exitReceiptBinding: this.exitBinding(record, server.serverEpoch),
        onStopRequested: (reason) => {
          setExecution(null);
          store.annotateOperationUnknown(record.operationId, `command_stop_requested:${server.serverEpoch}:${reason}`);
        },
        onSpawned: (identity) => {
          // The supervisor is waiting for go. Recheck the approved snapshot before allowing exec.
          if (Date.parse(store.now()) >= Date.parse(record.expiresAt) || checkedDirectoryIdentity(plan.stateRoot) !== stateIdentity) {
            throw new ZBridgeError("POLICY_REVOKED", "命令许可已过期或状态目录已改变");
          }
          this.approvedPlan(record, copyRoot);
          const worker = store.recordWorkerStart({ ...identity, serverEpoch: server.serverEpoch, serviceEpoch: this.options.serviceEpoch,
            executable: process.execPath, runDir: plan.stateRoot, backendId: record.backendId });
          recordedWorker = true;
          confirmedStopped = false;
          setExecution({ claim, worker });
        },
      });
      confirmedStopped = result.confirmedStopped;
      const reason = `${result.reason}:exit=${result.exitCode ?? "unknown"}:signal=${result.signal ?? "none"}`;
      const outcome = !confirmedStopped || result.reason === "unconfirmed"
        ? store.getOperation(record.operationId)
        : store.settleOperation(record.operationId, result.reason === "exit" && result.exitCode === 0 ? "applied" : "failed", reason);
      settled = outcome.state !== "unknown";
      this.recordArtifact(record, [record.operationId, reason, `outputTruncated=${result.outputTruncated}`, "",
        "stdout", result.stdout, "", "stderr", result.stderr]);
      return outcome;
    } catch (error) {
      if (!claimed) throw error;
      if (!confirmedStopped || recordedWorker) return store.getOperation(record.operationId);
      const operation = store.settleOperation(record.operationId, "failed", "command_start_failed");
      settled = true;
      return operation;
    } finally {
      setExecution(null);
      try {
        if (serverEpoch !== null && confirmedStopped) {
          if (recordedWorker) store.markWorkerStatus(serverEpoch, "stopped", { note: "controlled command stopped" });
          store.stopServer(serverEpoch, store.now(), "stopped");
        }
        if (createdState && confirmedStopped) this.removeState([plan.stateRoot]);
        if (settled) this.removeState([controlledCommandReceiptPath(profilePath)]);
      } finally {
        release(confirmedStopped);
      }
    }
  }

  private recordArtifact(record: OperationRecord, lines: readonly string[]): void {
    try {
      this.options.artifacts.recordText({
        runId: record.runId, ownerId: record.ownerId, name: "command-result", content: lines.join("\n"),
      });
    } catch {
      this.options.onEvent?.(`command artifact unavailable: ${record.operationId}`);
    }
  }

  private removeState(paths: readonly string[]): void {
    for (const path of paths) {
      try { rmSync(path, { recursive: true, force: true }); }
      catch { this.options.onEvent?.(`command state cleanup failed: ${path}`); }
    }
  }

  cancel(operationId: string): Promise<OperationRecord> | null {
    const active = this.active.get(operationId as OperationId);
    if (active === undefined) return null;
    active.abort.abort();
    return active.completion;
  }

  async shutdown(): Promise<void> {
    const commands = [...this.active.values()];
    for (const command of commands) command.abort.abort();
    await Promise.allSettled(commands.map((command) => command.completion));
  }
}
