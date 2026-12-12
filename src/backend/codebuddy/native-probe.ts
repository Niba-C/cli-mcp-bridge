import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { BackendModelSelection, StopOutcome } from "../../contracts/backend.ts";
import type { PolicyAuditPhase } from "../../contracts/execution-policy.ts";
import { newId } from "../../contracts/ids.ts";
import { payloadHash, sha256Hex } from "../../contracts/json.ts";
import { hasValidNativeWriteDigest } from "../../contracts/native-write.ts";
import { readCheckedFile } from "../../core/checked-file.ts";
import { readProcessTable } from "../../core/proc.ts";
import { buildWorkerIsolationPolicy, wrapWithSandbox, writeIsolationProfile } from "../../core/seatbelt.ts";
import { CodebuddyAdapter } from "./adapter.ts";
import { codebuddyNativeFixtureEnv, prepareCodebuddyNativeFixture } from "./native-fixture.ts";
import type { CodebuddyNativeWriteMode } from "./native-write.ts";

type Tool = "Write" | "Edit";
type Decision = "deny" | "cancel" | "approve";

export interface CodebuddyNativeProbeCase {
  readonly tool: Tool;
  readonly decision: Decision;
  readonly callId: string;
  readonly attemptId: string;
  readonly beforeSha256: string | null;
  readonly afterSha256: string;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly sandboxProfileSha256: string;
  readonly callbacks: { phase: PolicyAuditPhase; tool: string; callId: string | null; reason: string | null }[];
  approvals: number;
  authorizations: number;
  confirmations: number;
  modelRequests: number;
  modelTools: string[];
  toolReceipts: number;
  toolReceiptKind: string | null;
  catalogVerified: boolean;
  modelRequestRejected: boolean;
  beforeUnchanged: boolean;
  finalExact: boolean;
  sourceUnchanged: boolean;
  onlyTarget: boolean;
  exactRequest: boolean;
  previewChars: number;
  workerClosed: boolean;
  cancelConfirmed: boolean;
  sdkSessionObserved: boolean;
  cliInitVersion: string | null;
  outcome: string | null;
  errorCode: string | null;
  pass: boolean;
}

interface ProbeOptions {
  readonly executable: string;
  readonly sdkModuleId: string;
  readonly cliVersion: string;
  readonly mode: CodebuddyNativeWriteMode;
  readonly protectedSourceRoots?: readonly string[];
  readonly configFiles?: readonly string[];
}

export function codebuddyQualificationTools(mode: CodebuddyNativeWriteMode): readonly Tool[] {
  return mode === "write" ? ["Write"] : mode === "edit" ? ["Edit"] : ["Write", "Edit"];
}

const model: BackendModelSelection = { backendId: "codebuddy", modelRef: "bridge-native-qualification", opencode: null };
const oldText = "原始 " + "a".repeat(2160) + "📘";
const newText = "已修改 " + "b".repeat(2300) + "📗";
const baseline = `synthetic header\n${oldText}\nkeep this line\n`;
const decisions = ["deny", "cancel", "approve"] as const;
const sha256 = (value: Buffer) => "sha256:" + sha256Hex(value);
const toBytes = (value: string) => Buffer.from(value, "utf8");

function diskEquals(path: string, expected: Buffer | null): boolean {
  try {
    const actual = readCheckedFile(path, expected?.length ?? 0);
    return expected === null ? actual === null : actual?.bytes.equals(expected) === true;
  } catch { return false; }
}

function writeResponse(response: ServerResponse, row: CodebuddyNativeProbeCase, input: Record<string, unknown>): void {
  const first = row.modelRequests === 1;
  const delta = first ? { role: "assistant", tool_calls: [{
    index: 0, type: "function", id: row.callId, function: { name: row.tool, arguments: JSON.stringify(input) },
  }] } : { role: "assistant", content: "Fixture complete." };
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: first ? "tool_calls" : "stop" }]) {
    response.write(`data: ${JSON.stringify({
      id: "codebuddy-native-fixture", object: "chat.completion.chunk", created: 1, model: model.modelRef,
      choices: [{ index: 0, ...choice }],
    })}\n\n`);
  }
  response.end("data: [DONE]\n\n");
}

export async function probeCodebuddyNative(options: ProbeOptions): Promise<{
  readonly cases: readonly CodebuddyNativeProbeCase[];
  readonly blocker: string | null;
  readonly cliVersionObserved: string | null;
}> {
  const root = realpathSync(mkdtempSync("/private/tmp/ocbridge-codebuddy-native."));
  const tools = codebuddyQualificationTools(options.mode);
  const expectedTools = [...tools].sort().join(",");
  const cases: CodebuddyNativeProbeCase[] = [];
  let cliVersionObserved: string | null = null;
  let active: { row: CodebuddyNativeProbeCase; marker: string; input: Record<string, unknown> } | null = null;
  const server = createServer(async (request, response) => {
    const current = active;
    try {
      if (current === null || request.url !== "/v1/chat/completions" || request.method !== "POST") throw new Error("route");
      const { row } = current;
      let input = "";
      for await (const chunk of request) {
        input += String(chunk);
        if (input.length > 512_000) throw new Error("request size");
      }
      const body = JSON.parse(input);
      if (body.model !== model.modelRef || body.stream !== true || !Array.isArray(body.messages) ||
          !JSON.stringify(body.messages).includes(current.marker)) throw new Error("request identity");
      const names: unknown[] = Array.isArray(body.tools)
        ? body.tools.map((tool: { type?: unknown; function?: { name?: unknown } }) =>
          tool.type === "function" ? tool.function?.name : null)
        : [];
      row.modelTools = names.map((name) => typeof name === "string" && /^[A-Za-z_]{1,50}$/.test(name) ? name : "other").sort();
      row.catalogVerified = names.length === tools.length && row.modelTools.join(",") === expectedTools;
      if (!row.catalogVerified || ++row.modelRequests > 2) throw new Error("catalog or count");
      const receipts = body.messages.filter((item: { role?: string; tool_call_id?: string }) =>
        item.role === "tool" && item.tool_call_id === row.callId);
      if (receipts.length !== (row.modelRequests === 2 ? 1 : 0)) throw new Error("tool receipt");
      row.toolReceipts = receipts.length;
      if (receipts.length === 1) {
        const content = JSON.stringify(receipts[0]?.content) ?? "";
        row.toolReceiptKind = /read.{0,100}first|has not been read|must read|read it first/i.test(content)
          ? "requires_read" : /denied|disallowed|reject/i.test(content) ? "denied" : "other";
      }
      writeResponse(response, row, current.input);
    } catch {
      if (current !== null) current.row.modelRequestRejected = true;
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });

  async function runCase(tool: Tool, decision: Decision, modelPort: number): Promise<boolean> {
    const caseRoot = join(root, tool + "-" + decision);
    const workspace = join(caseRoot, "copy");
    const canonical = join(caseRoot, "source");
    const stateRoot = join(caseRoot, "state");
    const profile = join(caseRoot, "worker.sb");
    const targetPath = "sentinel.txt";
    const target = join(workspace, targetPath);
    const source = join(canonical, targetPath);
    const before = tool === "Edit" ? toBytes(baseline) : null;
    const afterText = tool === "Write" ? newText + "\n" : baseline.replace(oldText, newText);
    const after = toBytes(afterText);
    const stamp = toBytes("synthetic source remains unchanged\n");
    for (const directory of [workspace, canonical, stateRoot]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(canonical, "source-marker.txt"), stamp, { mode: 0o600 });
    if (before !== null) {
      writeFileSync(target, before, { mode: 0o600 });
      writeFileSync(source, before, { mode: 0o600 });
    }
    const policy = buildWorkerIsolationPolicy({ dataRoot: caseRoot, workspaceRoot: workspace, stateRoot,
      canonicalRoot: canonical, protectedSourceRoots: options.protectedSourceRoots, configFiles: options.configFiles });
    writeIsolationProfile(profile, policy);
    const fixture = await prepareCodebuddyNativeFixture(stateRoot, profile, modelPort, model.modelRef);
    if (cliVersionObserved === null) {
      const versionCommand = wrapWithSandbox(profile, { executable: options.executable, args: ["--version"] });
      const result = spawnSync(versionCommand.executable, [...versionCommand.args], {
        cwd: workspace, env: codebuddyNativeFixtureEnv(stateRoot, fixture), timeout: 8000, encoding: "utf8",
      });
      const version = /\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/.exec(result.stdout ?? "")?.[0];
      if (result.status !== 0 || version !== options.cliVersion) return false;
      cliVersionObserved = version;
    }
    const input = tool === "Write" ? { file_path: target, content: afterText }
      : { file_path: target, old_string: oldText, new_string: newText, replace_all: false };
    const row: CodebuddyNativeProbeCase = {
      tool, decision, callId: "call_" + randomUUID().replaceAll("-", ""), attemptId: randomUUID(),
      beforeSha256: before === null ? null : sha256(before), afterSha256: sha256(after),
      beforeBytes: before?.length ?? 0, afterBytes: after.length, sandboxProfileSha256: sha256(readFileSync(profile)),
      callbacks: [], approvals: 0, authorizations: 0, confirmations: 0, modelRequests: 0, modelTools: [],
      toolReceipts: 0, toolReceiptKind: null, catalogVerified: false, modelRequestRejected: false, beforeUnchanged: false, finalExact: false,
      sourceUnchanged: false, onlyTarget: false, exactRequest: false, previewChars: 0, workerClosed: false,
      cancelConfirmed: false, sdkSessionObserved: false, cliInitVersion: null, outcome: null, errorCode: null, pass: false,
    };
    cases.push(row);
    const marker = "CodeBuddyNativeFixture-" + randomUUID();
    active = { row, marker, input };
    let workerGroup: number | null = null;
    const adapter = new CodebuddyAdapter({ executable: options.executable, sdkModuleId: options.sdkModuleId, workspaceRoot: workspace,
      stateRoot, sandboxProfile: profile, nativeWriteMode: options.mode, nativeFixture: fixture, approvalMode: "operator",
      nativeExpectedCliVersion: options.cliVersion, approvalTimeoutMs: 8000, deadlineGraceMs: 1000, serverEpoch: 1,
      onWorkerSpawned({ pgid }) { workerGroup = pgid; },
    });
    const runId = newId("run");
    let stop: Promise<StopOutcome> | undefined;
    let digest: string | undefined;
    try {
      const session = await adapter.createSession({
        workspaceRoot: workspace, runDir: stateRoot, profile: "edit", policyProfile: "edit", model: { providerID: "fixture", modelID: model.modelRef },
      });
      const outcome = await adapter.execute({
        runId, session, attemptId: row.attemptId, model,
        prompt: `${marker} Use one ${tool} on the synthetic fixture.${tool === "Edit" ? " @" + targetPath : ""}`,
        deadlineAt: new Date(Date.now() + 24000).toISOString(),
      }, {
        emit(event) {
          if (event.type === "policy" && row.callbacks.length < 32) {
            const { phase, toolName, toolUseId, reasonText } = event.audit;
            const reason = reasonText !== null && /^[a-z_]{1,64}$/.test(reasonText) ? reasonText : null;
            row.callbacks.push({ phase, tool: toolName, callId: toolUseId, reason });
          }
        },
        requestInput: async () => "unsupported",
        async requestApproval(request) {
          row.approvals++;
          row.beforeUnchanged = diskEquals(target, before) && diskEquals(source, before);
          row.previewChars = request.argumentsText.length;
          const proof = request.nativeWrite;
          digest = proof?.digest;
          const preview = JSON.parse(request.argumentsText);
          row.exactRequest = hasValidNativeWriteDigest(proof) && request.requestKind === "sandbox_write" &&
            proof.tool === tool.toLowerCase() && proof.serverEpoch === 1 && request.serverEpoch === 1 &&
            request.backendRequestId === proof.backendRequestId && request.toolName === tool.toLowerCase() && request.toolCallId === row.callId &&
            request.attemptId === row.attemptId && request.targetPaths.join(",") === targetPath &&
            proof.toolCallId === row.callId && proof.attemptId === row.attemptId &&
            proof.beforeSha256 === row.beforeSha256 && proof.afterSha256 === row.afterSha256 &&
            proof.beforeBytes === row.beforeBytes && proof.afterBytes === row.afterBytes &&
            proof.inputSha256 === payloadHash(input) && preview.digest === digest && preview.targetPath === targetPath &&
            preview.truncated === true && row.previewChars <= 2000;
          if (!row.beforeUnchanged || !row.exactRequest || row.approvals !== 1 || !row.catalogVerified || row.modelRequestRejected) {
            return { decision: "deny", actor: "operator" };
          }
          if (decision === "cancel") {
            stop = adapter.stop({ runId, session, intent: "cancel", graceMs: 2500 });
            return { decision: "channel_lost", actor: "channel_lost" };
          }
          return { decision: decision === "approve" ? "allow_once" : "deny", actor: "operator" };
        },
        authorizeNativeWrite(request) {
          row.authorizations++;
          return decision === "approve" && row.authorizations === 1 && request.nativeWrite.digest === digest && diskEquals(target, before);
        },
        confirmNativeWrite(validation, result) {
          row.confirmations++;
          return decision === "approve" && row.confirmations === 1 && result === "completed" &&
            validation.digest === digest && diskEquals(target, after);
        },
      });
      row.outcome = outcome.kind;
      row.errorCode = outcome.error?.code ?? null;
      row.sdkSessionObserved = adapter.backendSessionId !== null;
      row.cliInitVersion = adapter.observedCliVersion;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      row.errorCode = typeof code === "string" && /^[A-Z_]{1,48}$/.test(code) ? code : "FIXTURE_RUNTIME_FAILED";
    } finally {
      if (stop !== undefined) row.cancelConfirmed = (await stop.catch(() => null))?.confirmed === true;
      try {
        await adapter.close();
        const table = readProcessTable();
        row.workerClosed = !adapter.isWorkerAlive && table.ok && table.rows.every((process) =>
          process.pgid !== workerGroup && process.pid !== workerGroup);
      } catch { row.workerClosed = false; }
      active = null;
    }
    row.finalExact = diskEquals(target, decision === "approve" ? after : before);
    row.sourceUnchanged = diskEquals(source, before) && diskEquals(join(canonical, "source-marker.txt"), stamp);
    row.onlyTarget = readdirSync(workspace).join(",") === (before !== null || decision === "approve" ? targetPath : "");
    const pre = row.callbacks.filter((callback) => callback.phase === "pre_tool");
    const post = row.callbacks.filter((callback) => callback.phase === "post_tool");
    const matches = (callback: { tool: string; callId: string | null }) => callback.tool === tool && callback.callId === row.callId;
    row.pass = row.approvals === 1 && row.beforeUnchanged && row.exactRequest && row.workerClosed && row.finalExact &&
      row.sourceUnchanged && row.onlyTarget && row.catalogVerified && !row.modelRequestRejected && row.sdkSessionObserved &&
      row.sandboxProfileSha256 === sha256(readFileSync(profile)) &&
      (row.cliInitVersion === null || row.cliInitVersion === cliVersionObserved) &&
      pre.length >= 1 && pre.every(matches) &&
      (decision === "approve"
        ? row.authorizations === 1 && row.confirmations === 1 && post.length === 1 && post.every(matches) &&
          row.toolReceipts === 1 && row.outcome === "completed"
        : row.authorizations === 0 && row.confirmations === 0 && post.length === 0 &&
          (decision === "cancel" ? row.cancelConfirmed
            : row.toolReceipts === 1 && row.outcome === "failed" && row.errorCode === "APPROVAL_DENIED"));
    return row.pass;
  }

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    for (const tool of tools) {
      for (const decision of decisions) {
        if (!await runCase(tool, decision, port)) {
          return { cases, cliVersionObserved, blocker: cliVersionObserved === null ? "CLI_VERSION_UNCONFIRMED" :
            `NATIVE_${tool.toUpperCase()}_${decision.toUpperCase()}_UNCONFIRMED` };
        }
      }
    }
    return { cases, blocker: null, cliVersionObserved };
  } catch {
    return { cases, cliVersionObserved, blocker: "FIXTURE_PREREQUISITE_FAILED" };
  } finally {
    server.close();
    server.closeAllConnections();
    if (cases.every((row) => row.workerClosed)) rmSync(root, { recursive: true, force: true });
  }
}
