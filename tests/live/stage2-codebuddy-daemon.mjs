/**
 * Opt-in CodeBuddy acceptance using local CLI/SDK, a synthetic model, and real daemon/MCP entry points.
 * Pass --path-grants to test dynamic operator grants and explicit single-file source handoff.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resetBackendRuntimes } from "../../src/backend/registry.ts";
import { validateConfigObject } from "../../src/contracts/config.ts";
import { sha256Hex } from "../../src/contracts/json.ts";
import { PATCH_BEGIN, PATCH_END, PATCH_MARKER_CLOSE, PATCH_MARKER_OPEN } from "../../src/contracts/patch.ts";
import { isTerminalRunState } from "../../src/contracts/run.ts";
import { CONTRACT_VERSION } from "../../src/contracts/version.ts";
import { checkedDirectoryIdentity } from "../../src/core/checked-file.ts";
import { resolveDataPaths } from "../../src/core/paths.ts";
import { Daemon } from "../../src/daemon/daemon.ts";
import { ipcCall } from "../../src/daemon/ipc.ts";
import { resolveDaemonPaths } from "../../src/daemon/layout.ts";

if (process.platform !== "darwin" || process.env.ZB_STAGE2_CODEBUDDY_LIVE !== "1") {
  console.error("Set ZB_STAGE2_CODEBUDDY_LIVE=1 on macOS and pass --codebuddy with the installed CLI path.");
  process.exit(3);
}

const { values } = parseArgs({ options: {
  codebuddy: { type: "string" }, "sdk-file": { type: "string" }, "path-grants": { type: "boolean" },
} });
const pathGrants = values["path-grants"] === true;
assert.ok(values.codebuddy && isAbsolute(values.codebuddy), "Pass the absolute installed --codebuddy path.");
assert.ok(values["sdk-file"] === undefined || isAbsolute(values["sdk-file"]), "--sdk-file must be an absolute installed SDK entry.");
const executable = values.codebuddy;
const model = "fixture-stage2-codebuddy";
const cli = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const execFileAsync = promisify(execFile);
const oldSection = "阶段二草稿 " + "a".repeat(2240) + "🟩";
const newSection = "阶段二定稿 " + "b".repeat(2380) + "🟦";
const before = "首行\n" + oldSection + "\n尾行\n";
const edited = before.replace(oldSection, newSection);
const written = "阶段二新增 " + "c".repeat(2420) + "🟧\n";
const keep = "工作区保留内容\n";
const fallback = "桥接受控补丁\n";
const editFile = "fixture.txt";
const writeFile = "created.txt";
const writeModes = {
  write: ["Write"],
  edit: ["Edit"],
  both: ["Edit", "Write"],
};
const report = {
  mode: pathGrants ? "stage3-path-grants" : "stage2-static-workspaces",
  contractVersion: CONTRACT_VERSION, node: process.version, qualification: {}, runs: [], catalogs: {}, pass: false,
};
const roots = new Map();
const scenarios = new Map();
let daemon;
let gateway;
let server;
let paths;
let dbPath;
let serviceEpoch;
let fixtureFailure;
let phase = "setup";

const bytesOf = (text) => text === null ? null : Buffer.from(text, "utf8");
const hashOf = (text) => text === null ? null : "sha256:" + sha256Hex(bytesOf(text));
const bytesAt = (path) => existsSync(path) ? readFileSync(path) : null;
const operator = (kind, payload = {}, timeoutMs = 5_000) => ipcCall(paths.operatorSocket, kind, payload, { timeoutMs });
const localClient = (kind, payload = {}) => ipcCall(paths.clientSocket, kind, payload, { timeoutMs: 5_000 });

function redact(message) {
  const privatePaths = [executable, values["sdk-file"], ...roots.keys(), process.env.HOME].filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return privatePaths.reduce((safe, path) => safe.replaceAll(path, "<local>"), String(message));
}

function scratch(prefix) {
  const directory = realpathSync(mkdtempSync(prefix));
  roots.set(directory, checkedDirectoryIdentity(directory));
  return directory;
}

async function until(label, check, timeoutMs = 35_000) {
  const stopAt = Date.now() + timeoutMs;
  do {
    if (fixtureFailure !== undefined) throw fixtureFailure;
    const result = await check();
    if (result !== undefined) return result;
    await delay(50);
  } while (Date.now() < stopAt);
  throw new Error("Timed out waiting for " + label);
}

async function connectGateway() {
  gateway = new Client({ name: "stage2-codebuddy-acceptance", version: "1" }, { capabilities: {} });
  await gateway.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, "mcp", "serve", "--data-dir", paths.dataRoot], stderr: "pipe",
  }));
}

async function mcp(name, args = {}, errorCode) {
  const result = await gateway.callTool({ name, arguments: args });
  const value = result.structuredContent;
  assert.ok(value && value.contractVersion === CONTRACT_VERSION, "Missing structured MCP response for " + name);
  if (errorCode !== undefined) {
    assert.equal(result.isError, true);
    assert.equal(value.error?.code, errorCode);
  } else {
    assert.notEqual(result.isError, true, name + " failed (" + (value.error?.code ?? "unknown") + ")");
  }
  return value;
}

async function qualificationView(expected, workspaces) {
  const calls = Object.values(report.catalogs).flat().length;
  const caps = await mcp("agent_capabilities");
  assert.equal(caps.defaultBackend, "codebuddy");
  const backend = caps.backends.find(({ id }) => id === "codebuddy");
  assert.equal(backend.execution.shell, false);
  if (!pathGrants) assert.equal(backend.execution.edit.patch, true);
  assert.equal(backend.execution.edit.native, expected.size > 0);
  for (const [mode, workspace] of workspaces.entries()) {
    const edit = backend.workspaces.find(({ workspaceId }) => workspaceId === workspace.workspaceId)?.edit;
    assert.ok(edit, "Workspace edit capability missing");
    assert.equal(edit.mode === "native_write" && edit.state === "available", expected.has(mode));
  }
  assert.equal(Object.values(report.catalogs).flat().length, calls, "Capabilities must not call the model");
  return caps.serviceEpoch;
}

async function qualify(mode) {
  let exit = 0;
  let stdout;
  try {
    ({ stdout } = await execFileAsync(process.execPath, [cli, "operator", "qualify-codebuddy-native",
      "--mode", mode, "--data-dir", paths.dataRoot, "--json"], { timeout: 245_000, maxBuffer: 512 * 1024 }));
  } catch (error) {
    if (error.code !== 4) throw new Error("Operator qualification CLI failed (" + String(error.code) + ")");
    exit = error.code;
    stdout = error.stdout;
  }
  const result = JSON.parse(stdout);
  assert.equal(result.mode, mode);
  assert.equal(result.qualified, exit === 0);
  return { ...result, exit };
}

function workspaceSelector(workspace, byId = !pathGrants) {
  return byId ? { workspaceId: workspace.workspaceId } : { workspacePath: workspace.source };
}

async function start(workspace, label, profile, { byId = !pathGrants } = {}) {
  const input = {
    ...workspaceSelector(workspace, byId), prompt: label, clientRequestId: "fixture-" + randomUUID(),
    serviceEpoch, backend: "codebuddy", profile,
  };
  const started = await mcp("agent_start", input);
  const replay = await mcp("agent_start", input);
  assert.equal(replay.runId, started.runId);
  assert.equal(replay.reused, true);
  return started.runId;
}

async function terminal(runId) {
  return until("terminal and artifact capture", async () => {
    const snapshot = await mcp("agent_get", { runId });
    if (!isTerminalRunState(snapshot.state)) {
      await mcp("agent_wait", { runs: [{ runId, afterRevision: snapshot.revision }], returnWhen: "any_change", timeoutMs: 250 });
      return;
    }
    const status = await operator("daemon.status");
    if (!status.activeRunIds.includes(runId)) return snapshot;
  });
}

function selectRows(sql, ...args) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
}

function ledger(runId) {
  return selectRows(
    "SELECT e.attempt_id, e.tool_call_id, e.approval_id, e.input_hash, e.state, e.backend_id, e.workspace_id, e.generation, " +
    "f.path, f.before_sha256, f.after_sha256, f.observed_sha256, f.verified_written FROM workspace_write_evidence e " +
    "JOIN workspace_write_files f ON e.sequence = f.sequence WHERE e.run_id = ? ORDER BY e.sequence", runId,
  );
}

function workspaceCopyRoot(workspace) {
  const [row] = selectRows("SELECT copy_root, generation FROM workspaces WHERE workspace_id = ?", workspace.workspaceId);
  assert.equal(row?.generation, workspace.generation);
  assert.ok(typeof row.copy_root === "string" && dirname(row.copy_root) === paths.workspacesDir, "Expected a private workspace copy");
  return row.copy_root;
}

function planned(workspace, tool, effect = "allow_once") {
  const file = tool === "Write" ? writeFile : editFile;
  return {
    tool, file, effect, before: tool === "Write" ? null : before, after: tool === "Write" ? written : edited,
    get target() {
      return join(workspaceCopyRoot(workspace), file);
    },
    get input() {
      return tool === "Write" ? { file_path: this.target, content: written }
        : { file_path: this.target, old_string: oldSection, new_string: newSection };
    },
  };
}

async function pendingApproval(runId) {
  return until("native approval", async () => {
    const { approvals } = await operator("approval.list");
    const pending = approvals.filter((approval) => approval.runId === runId && approval.waitlisted);
    assert.ok(pending.length <= 1, "Expected exactly one waiting call at a time");
    if (pending.length === 1) return pending[0];
    const snapshot = await mcp("agent_get", { runId });
    if (isTerminalRunState(snapshot.state)) {
      const { events } = await mcp("agent_events", { runId, limit: 100 });
      const terminalEvent = events.find(({ type }) => type === "run.terminal" || type === "run.unknown");
      throw new Error("Run ended before approval (" + snapshot.state + ", " + (terminalEvent?.payload.reason ?? "no reason") + ")");
    }
  });
}

async function readPatch(artifacts, runId) {
  const patch = artifacts.find(({ label }) => label === "workspace-patch");
  assert.ok(patch && !patch.truncated, "Full workspace patch missing");
  let text = "";
  for (let offset = 0;;) {
    const page = await mcp("artifact_read", { artifactId: patch.artifactId, offset, limitChars: 117 });
    assert.equal(page.sha256, patch.sha256);
    assert.equal(page.runId, runId);
    text += page.page.text;
    assert.ok(text.length <= 20_000);
    if (!page.page.hasMore) break;
    assert.ok(page.page.nextOffset > offset);
    offset = page.page.nextOffset;
  }
  assert.equal(sha256Hex(bytesOf(text)), patch.sha256);
  assert.equal(Buffer.byteLength(text, "utf8"), patch.bytes);
  assert.ok(!text.includes("keep.txt"));
  return { artifactId: patch.artifactId, sha256: patch.sha256 };
}

async function exerciseNative(workspace, scenario, actions, { reconnect = false } = {}) {
  phase = scenario;
  const marker = "Stage2Fixture:" + scenario;
  const catalog = writeModes[pathGrants ? "both" : workspace.name];
  scenarios.set(marker, { catalog, actions, requests: 0, receipts: [] });
  report.catalogs[scenario] = [];
  const label = marker + (actions.some(({ tool }) => tool === "Edit") ? " @fixture.txt" : "");
  const runId = await start(workspace, label, "edit");
  const checked = [];
  const source = workspace.source;
  for (const action of actions) {
    const row = await pendingApproval(runId);
    assert.equal(row.requestKind, "sandbox_write");
    assert.equal(row.toolName.toLowerCase(), action.tool.toLowerCase());
    assert.deepEqual(row.targetPaths, [action.file]);
    const preview = JSON.parse(row.argumentsText);
    assert.equal(preview.targetPath, action.file);
    assert.equal(preview.beforeBytes, bytesOf(action.before)?.byteLength ?? 0);
    assert.equal(preview.afterBytes, bytesOf(action.after).byteLength);
    assert.equal(preview.truncated, true);
    assert.ok(/^sha256:[a-f0-9]{64}$/.test(preview.digest));
    assert.ok(row.argumentsText.length <= 2000);
    assert.equal(row.remember, undefined, "Native approval must be single-use");
    assert.deepEqual(bytesAt(action.target), bytesOf(action.before), "Disk changed before decision");
    assert.deepEqual(bytesAt(join(source, action.file)), bytesOf(action.before), "Source changed before decision");
    const bound = {
      approvalId: row.approvalId, payloadHash: row.payloadHash, serverEpoch: row.serverEpoch, attemptId: row.attemptId,
    };
    if (pathGrants && action.effect === "allow_once") {
      await assert.rejects(operator("approval.decide", { ...bound, decision: "allow_always" }), { code: "PROFILE_NOT_ALLOWED" });
      assert.deepEqual(bytesAt(action.target), bytesOf(action.before), "Permanent approval must not write");
    }
    if (reconnect && checked.length === 0) {
      await gateway.close();
      await connectGateway();
      assert.equal((await mcp("agent_get", { runId })).state, "waiting_approval");
    }
    if (action.effect === "cancel") {
      const current = await mcp("agent_get", { runId });
      const input = { runId, expectedRevision: current.revision, clientRequestId: "cancel-" + scenario, serviceEpoch };
      const result = await mcp("agent_cancel", input);
      assert.equal(result.confirmed, true);
      assert.deepEqual(await mcp("agent_cancel", input), result);
    } else {
      const decision = await operator("approval.decide", { ...bound, decision: action.effect });
      assert.equal(decision.state, action.effect === "allow_once" ? "approved" : "denied");
      assert.equal(decision.decisionActor, "operator");
    }
    const replayCode = action.effect === "cancel" ? "APPROVAL_EXPIRED" : "APPROVAL_DENIED";
    await assert.rejects(operator("approval.decide", { ...bound, decision: "allow_once" }), { code: replayCode });
    checked.push({
      replayCode,
      effect: action.effect, tool: action.tool, toolCallId: row.toolCallId, attemptId: row.attemptId,
      approvalId: row.approvalId, digest: preview.digest, previewChars: row.argumentsText.length,
      before: hashOf(action.before), after: hashOf(action.after),
      ...(pathGrants && action.effect === "allow_once" ? { allowAlwaysRejected: true } : {}),
    });
  }

  const snapshot = await terminal(runId);
  const cancelled = actions.some(({ effect }) => effect === "cancel");
  const denied = actions.some(({ effect }) => effect === "deny");
  assert.equal(snapshot.state, cancelled ? "cancelled" : denied ? "failed" : "completed");
  if (!cancelled) assert.equal(snapshot.observedModel, model);
  const events = (await mcp("agent_events", { runId, limit: 100 })).events;
  const eventText = JSON.stringify(events);
  for (const raw of [source, paths.workspacesDir, "阶段二草稿", "阶段二定稿", "阶段二新增", "previousContent", "nativeWrite"]) {
    assert.ok(!eventText.includes(raw), "Public events exposed an internal file input");
  }
  assert.equal(events.filter(({ type }) => type === "run.approval_required").length, actions.length);
  if (denied) assert.ok(events.some(({ type, payload }) => type === "run.terminal" && payload.reason === "APPROVAL_DENIED"));
  const confirmed = ledger(runId).filter(({ state }) => state === "confirmed");
  const approved = checked.filter(({ effect }) => effect === "allow_once");
  assert.equal(confirmed.length, approved.length);
  for (const [index, proof] of approved.entries()) {
    const row = confirmed[index];
    const action = actions.find(({ tool }) => tool === proof.tool);
    assert.ok(row.backend_id === "codebuddy" && row.workspace_id === workspace.workspaceId && row.generation === workspace.generation);
    assert.ok(row.attempt_id === proof.attemptId && row.tool_call_id === proof.toolCallId && row.approval_id === proof.approvalId);
    assert.equal(row.path, action.file);
    assert.equal(row.input_hash, proof.digest);
    assert.equal(row.verified_written, 1);
    assert.equal(row.before_sha256, proof.before);
    assert.equal(row.after_sha256, proof.after);
    assert.equal(row.observed_sha256, proof.after);
  }
  const copyRoot = workspaceCopyRoot(workspace);
  const approvedWrite = approved.some(({ tool }) => tool === "Write");
  assert.deepEqual(readdirSync(copyRoot).sort(), [...(approvedWrite ? [writeFile] : []), editFile, "keep.txt"]);
  assert.equal(readFileSync(join(copyRoot, "keep.txt"), "utf8"), keep);
  for (const [index, action] of actions.entries()) {
    const { toolCallId } = checked[index];
    const callbackPhases = events.filter(({ type, payload }) =>
      type === "run.tool_policy" && payload.tool_call_id === toolCallId).map(({ payload }) => payload.phase);
    assert.ok(callbackPhases.includes("pre_tool"), "Missing pre-tool callback");
    assert.equal(callbackPhases.includes("post_tool"), action.effect === "allow_once", "Unexpected successful post-tool callback status");
    checked[index].callbackPhases = callbackPhases;
    assert.deepEqual(bytesAt(action.target), bytesOf(action.effect === "allow_once" ? action.after : action.before));
  }
  let artifacts;
  if (snapshot.resultReady) {
    ({ artifacts } = await mcp("agent_result", { runId }));
  } else {
    assert.ok(cancelled || denied);
    await mcp("agent_result", { runId }, "RESULT_NOT_READY");
    artifacts = selectRows("SELECT label FROM artifacts WHERE run_id = ?", runId);
  }
  assert.equal(artifacts.some(({ label }) => label === "workspace-patch"), approved.length > 0);
  const patch = approved.length === 0 ? null : await readPatch(artifacts, runId);
  assert.deepEqual(readdirSync(source).sort(), [editFile, "keep.txt"]);
  assert.deepEqual(bytesAt(join(source, editFile)), bytesOf(before));
  assert.deepEqual(bytesAt(join(source, "keep.txt")), bytesOf(keep));
  assert.equal(report.catalogs[scenario].length, actions.length + (cancelled ? 0 : 1));
  const { receipts } = scenarios.get(marker);
  assert.deepEqual(receipts, actions.slice(0, cancelled ? -1 : actions.length).map(({ tool }) => tool));
  report.runs.push({
    scenario, runId, state: snapshot.state, approvals: checked, confirmed, patch, modelReceipts: receipts,
    reconnected: reconnect, sourceUnchangedBeforeHandoff: true,
  });
  return { runId, patch };
}

async function applyNativeHandoff(workspace, accepted, actions) {
  assert.ok(accepted.patch);
  await assert.rejects(localClient("artifact.handoffTarget", accepted.patch), { code: "UNAUTHORIZED" });
  await assert.rejects(operator("artifact.handoffTarget", accepted.patch), { code: "APPROVAL_REQUIRED" });
  const handoff = await operator("artifact.handoffTarget", { ...accepted.patch, pathHandoff: { intent: "check" } });
  assert.equal(handoff.runId, accepted.runId);
  assert.equal(handoff.workspaceGeneration, workspace.generation);
  assert.deepEqual(handoff.files, actions.map(({ file, before: opening, after }) => ({
    path: file, before: hashOf(opening), after: hashOf(after),
  })));
  assert.equal(handoff.workspaceId, workspace.workspaceId);
  if (pathGrants) {
    assert.equal(handoff.requiresSourceWriteConfirmation, true);
    assert.equal(handoff.pathAuthorizationId, workspace.authorizationId);
    assert.match(handoff.pathSourceIdentity, /^\d+:\d+:-?\d+$/);
  }
  const applyArgs = [cli, "run", "apply", "--data-dir", paths.dataRoot, "--artifact-id", accepted.patch.artifactId,
    "--sha256", accepted.patch.sha256, "--json"];
  const options = { cwd: workspace.source, timeout: 8_000 };
  const assertSource = (written) => {
    for (const action of actions) {
      assert.deepEqual(bytesAt(join(workspace.source, action.file)), bytesOf(written ? action.after : action.before));
    }
    assert.deepEqual(bytesAt(join(workspace.source, "keep.txt")), bytesOf(keep));
  };
  assertSource(false);
  const check = await execFileAsync(process.execPath, [...applyArgs, "--check"], options);
  assert.equal(JSON.parse(check.stdout).state, "ready");
  assertSource(false);
  let unconfirmedExit;
  if (pathGrants) {
    await assert.rejects(execFileAsync(process.execPath, applyArgs, options), (error) => {
      assert.ok(Number.isInteger(error.code) && error.code !== 0);
      assert.match(error.stderr, /--confirm-source-write/);
      unconfirmedExit = error.code;
      return true;
    });
    assertSource(false);
    applyArgs.push("--confirm-source-write");
  }
  const applied = await execFileAsync(process.execPath, applyArgs, options);
  assert.equal(JSON.parse(applied.stdout).state, "applied");
  assertSource(true);
  return { files: handoff.files, checkExit: 0, applyExit: 0, exactBytes: true,
    ...(pathGrants ? { unconfirmedExit, explicitSourceWrite: true } : {}) };
}

async function closeAndRestart(daemonOptions) {
  for (const { sessionId, revision } of (await mcp("agent_sessions")).sessions) {
    const input = { sessionId, expectedRevision: revision, serviceEpoch, clientRequestId: "close-" + sessionId };
    const closed = await mcp("agent_close", input);
    assert.equal(closed.state, "closed");
    assert.deepEqual(await mcp("agent_close", input), closed);
  }
  await gateway.close();
  gateway = undefined;
  await daemon.shutdown("stage2_fixture_restart");
  resetBackendRuntimes();
  daemon = new Daemon(daemonOptions);
  await daemon.start();
  await connectGateway();
}

async function exercisePathGrants(sources, daemonOptions) {
  phase = "path-grant-registration";
  assert.deepEqual((await mcp("workspace_list")).workspaces, []);
  await assert.rejects(localClient("workspace.path.authorize", { workspacePath: sources.get("both"), editBackend: "codebuddy" }),
    { code: "UNAUTHORIZED" });
  const workspaces = new Map();
  for (const [name, source] of sources) {
    const grant = await operator("workspace.path.authorize", {
      workspacePath: source, ...(name === "review" ? {} : { editBackend: "codebuddy" }),
    });
    assert.match(grant.authorizationId, /^wa_/);
    assert.match(grant.workspaceId, /^ws_/);
    assert.equal(grant.generation, 1);
    assert.equal(grant.copied, false);
    assert.equal(grant.editBackend, name === "review" ? null : "codebuddy");
    assert.deepEqual(grant.profiles, name === "review" ? ["review"] : ["review", "edit"]);
    assert.ok(!JSON.stringify(grant).includes(source));
    workspaces.set(name, { ...grant, source });
  }
  const copyCount = () => selectRows("SELECT COUNT(*) AS count FROM workspaces WHERE copy_root IS NOT NULL")[0].count;
  assert.equal(copyCount(), 0);
  const both = workspaces.get("both");
  const edit = workspaces.get("edit");
  const review = workspaces.get("review");
  const startup = (workspace, label) => ({
    ...workspaceSelector(workspace), prompt: "must not dispatch fixture", clientRequestId: label,
    serviceEpoch, backend: "codebuddy", profile: "edit",
  });
  serviceEpoch = await qualificationView(new Set(), workspaces);
  await mcp("agent_start", startup(both, "path-edit-before-qualification"), "PROFILE_NOT_ALLOWED");
  assert.equal(copyCount(), 0);

  phase = "path-native-qualification";
  const qualification = await qualify("both");
  report.qualification.both = qualification;
  assert.equal(qualification.qualified, true);
  await qualificationView(new Set(["both", "edit"]), workspaces);
  await mcp("agent_start", startup(review, "path-default-read-only"), "PROFILE_NOT_ALLOWED");
  assert.equal(copyCount(), 0);
  report.pathRegistration = { registered: workspaces.size, copyCountBeforeAllowedRun: 0, defaultReviewDeniedEdit: true };

  await exerciseNative(both, "path-write-deny", [planned(both, "Write", "deny")]);
  await exerciseNative(both, "path-edit-cancel", [planned(both, "Edit", "cancel")]);
  const writeActions = [planned(both, "Write")];
  const acceptedWrite = await exerciseNative(both, "path-write-approve", writeActions, { reconnect: true });
  const editActions = [planned(edit, "Edit")];
  const acceptedEdit = await exerciseNative(edit, "path-edit-approve", editActions);
  const status = await operator("daemon.status");
  assert.equal(status.controlChannelIsolation, "enforced");
  report.seatbelt = status.controlChannelIsolation;
  report.observedVersion = status.backends.find(({ id }) => id === "codebuddy")?.observedVersion;

  phase = "path-native-handoff";
  report.explicitSyntheticSourceHandoff = {
    write: await applyNativeHandoff(both, acceptedWrite, writeActions),
    edit: await applyNativeHandoff(edit, acceptedEdit, editActions),
  };
  const deliveries = [];
  for (const { workspaceId, generation } of [both, edit]) {
    const delivery = await operator("workspace.path.disposition", { workspaceId, generation, disposition: "delivered" });
    assert.ok(delivery.artifactCount >= 1);
    assert.equal(delivery.disposition, "delivered");
    deliveries.push(delivery);
  }
  report.deliveries = deliveries;

  phase = "path-restart-and-review-fallback";
  const beforeRestart = serviceEpoch;
  const firstCopy = workspaceCopyRoot(both);
  await closeAndRestart(daemonOptions);
  serviceEpoch = await qualificationView(new Set(), workspaces);
  assert.notEqual(serviceEpoch, beforeRestart);
  await mcp("agent_start", startup(both, "path-restart-unqualified"), "PROFILE_NOT_ALLOWED");
  assert.equal((await mcp("agent_result", { runId: acceptedWrite.runId })).runId, acceptedWrite.runId);
  const marker = "Stage2Fixture:path-review-fallback";
  scenarios.set(marker, {
    catalog(catalog) {
      assert.ok(catalog.includes("Read"), "Review must provide Read");
      for (const name of ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"]) assert.ok(!catalog.includes(name));
    },
    actions: [], requests: 0, receipts: [],
  });
  report.catalogs["path-review-fallback"] = [];
  const reviewRun = await start(both, marker, "review", { byId: true });
  assert.equal((await terminal(reviewRun)).state, "completed");
  assert.equal(ledger(reviewRun).length, 0);
  assert.equal((await operator("operation.list", { runId: reviewRun })).operations.length, 0);
  assert.equal(report.catalogs["path-review-fallback"].length, 1);
  const refreshed = workspaceCopyRoot({ ...both, generation: both.generation + 1 });
  assert.notEqual(refreshed, firstCopy);
  assert.deepEqual(bytesAt(join(refreshed, writeFile)), bytesOf(written));
  assert.deepEqual(bytesAt(join(firstCopy, writeFile)), bytesOf(written));
  report.restart = { currentEpoch: serviceEpoch, nativeQualificationCleared: true, retainedRunHistory: true };
  report.reviewFallback = { runId: reviewRun, byId: true, refreshedGeneration: both.generation + 1, priorCopyRetained: true };
}

function sendStream(response, delta, finishReason) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: finishReason }]) {
    response.write("data: " + JSON.stringify({
      id: "chatcmpl-stage2", object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, ...choice }],
    }) + "\n\n");
  }
  response.end("data: [DONE]\n\n");
}

try {
  const dataRoot = scratch("/private/tmp/zbst2-");
  const sourceRoot = scratch("/private/tmp/zbst2-source-");
  paths = resolveDaemonPaths(dataRoot);
  dbPath = resolveDataPaths(dataRoot).dbFile;
  const sources = new Map();
  const sourceNames = pathGrants ? ["both", "edit", "review"] : [...Object.keys(writeModes), "review"];
  for (const name of sourceNames) {
    const source = join(sourceRoot, name);
    mkdirSync(source, { mode: 0o700 });
    writeFileSync(join(source, editFile), before, { mode: 0o600 });
    writeFileSync(join(source, "keep.txt"), keep, { mode: 0o600 });
    sources.set(name, source);
  }

  server = createServer({ requestTimeout: 10_000 }, async (request, response) => {
    try {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      const chunks = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.byteLength;
        assert.ok(length <= 512 * 1024, "Oversize fixture model request");
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(body.model, model);
      assert.equal(body.stream, true);
      const conversation = JSON.stringify(body.messages);
      const markers = [...scenarios.keys()].filter((marker) => conversation.includes(marker));
      assert.equal(markers.length, 1, "Unknown or ambiguous fixture prompt");
      const [marker] = markers;
      const scenario = scenarios.get(marker);
      const catalog = (body.tools ?? []).map(({ function: tool }) => tool?.name).sort();
      report.catalogs[marker.slice("Stage2Fixture:".length)].push(catalog);
      if (typeof scenario.catalog === "function") scenario.catalog(catalog);
      else assert.deepEqual(catalog, scenario.catalog);
      const index = scenario.requests++;
      assert.ok(index <= scenario.actions.length, "Additional model requests");
      const previous = scenario.actions[index - 1];
      if (previous !== undefined) {
        assert.ok(body.messages.some(({ role, tool_call_id }) => role === "tool" && tool_call_id === "call_stage2_" + previous.tool));
        scenario.receipts.push(previous.tool);
        assert.deepEqual(bytesAt(previous.target), bytesOf(previous.effect === "allow_once" ? previous.after : previous.before));
      }
      const action = scenario.actions[index];
      if (action === undefined) {
        sendStream(response, { role: "assistant", content: scenario.resultText ?? "Stage 2 synthetic turn complete." }, "stop");
      } else {
        assert.deepEqual(bytesAt(action.target), bytesOf(action.before));
        sendStream(response, { role: "assistant", tool_calls: [{
          index: 0, id: "call_stage2_" + action.tool, type: "function",
          function: { name: action.tool, arguments: JSON.stringify(action.input) },
        }] }, "tool_calls");
      }
    } catch (error) {
      fixtureFailure ??= new Error("Local model contract failed (" + (error.code ?? "fixture") + "): " + error.message);
      if (response.headersSent) response.destroy();
      else response.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const testCodebuddyNativeFixturePort = server.address().port;
  const validation = validateConfigObject({
    schemaVersion: 3, mode: "personal", defaultBackend: "codebuddy", isolation: { mode: "auto" },
    backends: { codebuddy: {
      adapter: "codebuddy-sdk", enabled: true, executable, auth: { mode: "cli-login" },
      models: { default: model, allowed: [model] }, approvals: { mode: "operator" }, controlledPatch: true,
      ...(values["sdk-file"] === undefined ? {} : { sdkFile: values["sdk-file"] }),
    } },
    workspaces: pathGrants ? [] : [...sources].map(([name, root]) => ({
      id: name, root, profiles: name === "review" ? ["review"] : ["review", "edit"],
      ...(name === "review" ? {} : { codebuddyWritePreview: true, codebuddyNativeWriteMode: name }),
    })),
    limits: { runTimeoutMs: 90_000, approvalTimeoutMs: 25_000 },
  });
  assert.ok(validation.ok, "Synthetic daemon config rejected");
  const diagnostics = [];
  const daemonOptions = {
    dataRoot, config: validation.config, testCodebuddyNativeFixturePort,
    onEvent(message) {
      if (message.startsWith("run dispatch failed:")) diagnostics.push(redact(message).slice(0, 512));
    },
  };
  report.dispatchFailures = diagnostics;
  daemon = new Daemon(daemonOptions);
  await daemon.start();
  await connectGateway();
  const tools = (await gateway.listTools()).tools.map(({ name }) => name);
  for (const expected of ["agent_capabilities", "agent_start", "agent_cancel", "agent_close", "agent_result", "artifact_read"]) {
    assert.ok(tools.includes(expected));
  }
  assert.ok(tools.every((name) => !name.includes("qualify") && !name.includes("approve")));
  if (pathGrants) {
    await exercisePathGrants(sources, daemonOptions);
  } else {
    await exerciseStatic(sources, daemonOptions);
  }
  report.pass = true;
} catch (error) {
  const location = error.stack?.match(/stage2-codebuddy-daemon\.mjs:(\d+:\d+)/)?.[1];
  report.failure = { phase, code: error.code ?? "FIXTURE_ASSERTION", location, message: redact(error.message).slice(0, 512) };
  process.exitCode = 1;
} finally {
  try {
    try {
      await gateway?.close();
    } finally {
      try {
        await daemon?.shutdown("stage2_fixture_complete");
      } finally {
        if (server?.listening) {
          const closed = once(server, "close");
          server.close();
          server.closeAllConnections();
          await closed;
        }
      }
    }
    assert.ok(!daemon?.isRunning, "Daemon exit unconfirmed");
    if (dbPath !== undefined && existsSync(dbPath)) {
      const table = selectRows("SELECT 1 FROM sqlite_schema WHERE name = 'worker_processes'");
      const states = table.length === 0 ? [] : selectRows("SELECT status FROM worker_processes ORDER BY server_epoch").map(({ status }) => status);
      assert.ok(states.every((state) => state === "stopped"), "Worker exit unconfirmed");
      report.workerStates = states;
    }
    for (const [root, identity] of roots) {
      assert.equal(checkedDirectoryIdentity(root), identity, "Temporary directory identity changed");
      rmSync(root, { recursive: true, force: true });
    }
    report.temporaryDirectoriesRemoved = true;
  } catch (error) {
    report.cleanupFailure = error.code ?? error.name;
    report.retainedScratchCount = [...roots.keys()].filter(existsSync).length;
    report.pass = false;
    process.exitCode = 1;
  } finally {
    console.log(JSON.stringify(report, null, 2));
  }
}

async function exerciseStatic(sources, daemonOptions) {
  const workspaces = new Map((await mcp("workspace_list")).workspaces.map((row) => [row.name, { ...row, source: sources.get(row.name) }]));
  assert.equal(workspaces.size, sources.size);
  const startup = (workspace, label) => ({
    workspaceId: workspace.workspaceId, prompt: "must not dispatch fixture", clientRequestId: label,
    serviceEpoch, backend: "codebuddy", profile: "edit",
  });
  serviceEpoch = await qualificationView(new Set(), workspaces);
  await mcp("agent_start", startup(workspaces.get("both"), "before-qualification"), "PROFILE_NOT_ALLOWED");
  await assert.rejects(localClient("codebuddy.native.qualify", { mode: "write" }), { code: "UNAUTHORIZED" });

  phase = "qualification";
  const qualified = new Set();
  for (const mode of Object.keys(writeModes)) {
    const result = await qualify(mode);
    report.qualification[mode] = result;
    if (result.qualified) qualified.add(mode);
    else await mcp("agent_start", startup(workspaces.get(mode), "unqualified-" + mode), "PROFILE_NOT_ALLOWED");
    await qualificationView(qualified, workspaces);
  }

  const write = workspaces.get("write");
  const edit = workspaces.get("edit");
  const both = workspaces.get("both");
  const review = workspaces.get("review");
  await mcp("agent_start", startup(review, "unregistered-edit"), "PROFILE_NOT_ALLOWED");
  if (qualified.has("write")) await exerciseNative(write, "write-approve", [planned(write, "Write")]);
  if (qualified.has("edit")) await exerciseNative(edit, "edit-approve", [planned(edit, "Edit")]);
  let accepted;
  if (qualified.has("both")) {
    await exerciseNative(both, "both-deny", [planned(both, "Write", "deny")]);
    await exerciseNative(both, "both-cancel", [planned(both, "Edit", "cancel")]);
    accepted = await exerciseNative(both, "both-approve", [planned(both, "Write"), planned(both, "Edit")], { reconnect: true });
    const status = await operator("daemon.status");
    assert.equal(status.controlChannelIsolation, "enforced");
    report.seatbelt = status.controlChannelIsolation;
    report.observedVersion = status.backends.find(({ id }) => id === "codebuddy")?.observedVersion;

    phase = "native-handoff";
    report.nativeHandoff = await applyNativeHandoff(both, accepted, [planned(both, "Write"), planned(both, "Edit")]);
  }

  phase = "controlled-review-fallback";
  const marker = "Stage2Fixture:review";
  scenarios.set(marker, { catalog: ["Read"], requests: 0, receipts: [], actions: [],
    resultText: [PATCH_MARKER_OPEN, PATCH_BEGIN, "*** Update File: " + editFile, "+" + fallback.trimEnd(), PATCH_END, PATCH_MARKER_CLOSE].join("\n"),
  });
  report.catalogs.review = [];
  const reviewRun = await start(review, marker, "review");
  assert.equal((await terminal(reviewRun)).state, "completed");
  assert.equal(report.catalogs.review.length, 1);
  assert.equal(ledger(reviewRun).length, 0);
  const { operations } = await operator("operation.list", { runId: reviewRun });
  assert.equal(operations.length, 1);
  const [operation] = operations;
  assert.equal(operation.kind, "patch_apply");
  assert.equal(operation.state, "proposed");
  const reviewCopy = join(workspaceCopyRoot(review), editFile);
  assert.deepEqual(bytesAt(reviewCopy), bytesOf(before));
  const result = await operator("operation.approve", {
    operationId: operation.operationId, expectedRevision: operation.revision, payloadHash: operation.payloadHash, apply: true,
  });
  assert.equal(result.applied?.state, "applied");
  assert.deepEqual(bytesAt(reviewCopy), bytesOf(fallback));
  assert.deepEqual(bytesAt(join(review.source, editFile)), bytesOf(before));
  report.reviewFallback = {
    runId: reviewRun, controlledPatch: true, applied: true, sourceUnchanged: true,
    sourceSha256: hashOf(before), copySha256: hashOf(fallback),
  };

  phase = "close-and-restart";
  await closeAndRestart(daemonOptions);
  const nextEpoch = await qualificationView(new Set(), workspaces);
  assert.ok(nextEpoch !== serviceEpoch);
  serviceEpoch = nextEpoch;
  await mcp("agent_start", startup(both, "after-restart-without-evidence"), "PROFILE_NOT_ALLOWED");
  const historicalRun = accepted?.runId ?? reviewRun;
  assert.equal((await mcp("agent_result", { runId: historicalRun })).runId, historicalRun);
  report.restart = { currentEpoch: nextEpoch, nativeQualificationCleared: true, retainedRunHistory: true };
  phase = "qualification-summary";
  assert.equal(qualified.size, Object.keys(writeModes).length, "One or more synthetic native modes could not be qualified");
}
