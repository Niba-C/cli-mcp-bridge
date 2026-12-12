/** Opt-in daemon acceptance using the installed OpenCode v2 CLI and a loopback-only synthetic model. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { OPENCODE_V2_NATIVE_FILE_TOOLS, OPENCODE_V2_READ_TOOLS } from "../../src/backend/opencode/profile.ts";
import { validateConfigObject } from "../../src/contracts/config.ts";
import { sha256Hex } from "../../src/contracts/json.ts";
import { CONTRACT_VERSION } from "../../src/contracts/version.ts";
import { checkedDirectoryIdentity } from "../../src/core/checked-file.ts";
import { resolveDataPaths } from "../../src/core/paths.ts";
import { Daemon } from "../../src/daemon/daemon.ts";
import { ipcCall } from "../../src/daemon/ipc.ts";
import { resolveDaemonPaths } from "../../src/daemon/layout.ts";

if (process.platform !== "darwin" || process.env.ZB_STAGE1_DAEMON_LIVE !== "1") {
  process.stderr.write("Set ZB_STAGE1_DAEMON_LIVE=1 on macOS and pass --opencode with the installed 2.4.6 executable.\n");
  process.exit(3);
}

const { values } = parseArgs({ options: { opencode: { type: "string" }, "path-grant": { type: "boolean" }, "identity-change": { type: "boolean" } } });
const pathGrant = values["path-grant"] === true;
const identityChange = values["identity-change"] === true;
assert.ok(!identityChange || pathGrant, "--identity-change requires --path-grant");
assert.ok(values.opencode && isAbsolute(values.opencode), "Pass the absolute path to the installed OpenCode executable.");
const executable = realpathSync(values.opencode);
const version = "2.4.6";
const model = "local-stage1";
const slug = "stage1";
const filename = "fixture.txt";
const oldSection = "草稿 " + "a".repeat(2300) + "📘";
const newSection = "定稿 " + "b".repeat(2450) + "📙";
const before = "原始合成文本\n保留尾行\n";
const written = ["Synthetic workspace", oldSection, "保留尾行", ""].join("\n");
const edited = written.replace(oldSection, newSection);
const unrelated = "无关文件保持原样\n";
const allowedTools = new Set([...OPENCODE_V2_NATIVE_FILE_TOOLS, ...OPENCODE_V2_READ_TOOLS]);

function textReceipt(text) {
  const bytes = Buffer.from(text, "utf8");
  return { bytes: bytes.byteLength, sha256: "sha256:" + sha256Hex(bytes) };
}

const cli = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const runCli = promisify(execFile);
const report = {
  pathGrant, identityChange, node: process.version, protocol: "v2", contractVersion: CONTRACT_VERSION,
  modelCatalogs: [], approvals: [], initial: textReceipt(before), written: textReceipt(written), edited: textReceipt(edited),
  modelCalls: 0, pass: false,
};
let fixtureFailure;
let daemon;
let server;
let dbPath;
let runId;
let activePhase = "setup";
const roots = new Map();

function temporaryDirectory(prefix) {
  const root = realpathSync(mkdtempSync(prefix));
  roots.set(root, checkedDirectoryIdentity(root));
  return root;
}

async function until(label, check, timeoutMs = 35_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (fixtureFailure !== undefined) throw fixtureFailure;
    const value = await check();
    if (value !== undefined) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}

function readLedger(dbPath, runId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(
      "SELECT e.sequence, e.workspace_id, e.generation, e.backend_id, e.attempt_id, e.tool_call_id, " +
      "e.approval_id, e.input_hash, e.state, f.path, f.before_sha256, f.after_sha256, f.observed_sha256, f.verified_written " +
      "FROM workspace_write_evidence e JOIN workspace_write_files f ON f.sequence = e.sequence " +
      "WHERE e.run_id = ? ORDER BY e.sequence",
    ).all(runId);
  } finally {
    db.close();
  }
}

function recordedCopy(dbPath, workspaceId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT copy_root FROM workspaces WHERE workspace_id = ?").get(workspaceId)?.copy_root ?? null;
  } finally {
    db.close();
  }
}

function readWorkerStates(dbPath) {
  if (dbPath === undefined || !existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'worker_processes' AND type = 'table'").get()) return [];
    return db.prepare("SELECT status FROM worker_processes ORDER BY server_epoch").all().map(({ status }) => status);
  } finally {
    db.close();
  }
}

try {
  const root = temporaryDirectory("/private/tmp/zbst1-");
  const source = temporaryDirectory(pathGrant ? "/private/tmp/zb3-open-source-" : join(homedir(), ".zb-stage1-fixture-"));
  const paths = resolveDaemonPaths(root);
  dbPath = resolveDataPaths(root).dbFile;
  const sourceFile = join(source, filename);
  let copyRoot = pathGrant ? null : join(paths.workspacesDir, slug + "-g1");
  let copyFile = copyRoot === null ? null : join(copyRoot, filename);
  writeFileSync(sourceFile, before, { mode: 0o600 });
  writeFileSync(join(source, "keep.txt"), unrelated, { mode: 0o600 });

  const calls = [
    { tool: "write", input: { content: written }, before, after: written },
    { tool: "edit", input: { oldString: oldSection, newString: newSection, replaceAll: false }, before: written, after: edited },
  ];
  server = createServer({ requestTimeout: 10_000 }, async (request, response) => {
    try {
      assert.equal(request.method, "POST", "Fixture only accepts the chat request");
      assert.equal(request.url, "/v1/chat/completions", "Fixture only implements the local model route");
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.byteLength;
        assert.ok(bytes <= 512 * 1024, "Fixture model request too large");
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.ok(body.model === model && body.stream === true, "Unexpected model or streaming contract");
      const requestNumber = ++report.modelCalls;
      assert.ok(requestNumber <= 3, "Unexpected additional model call");
      const catalog = body.tools.map((item) => item.function?.name).sort();
      report.modelCatalogs.push(catalog);
      assert.ok(catalog.includes("write") && catalog.includes("edit") &&
        catalog.every((tool) => allowedTools.has(tool)) && new Set(catalog).size === catalog.length,
      "The edit model received an unapproved catalog");
      const call = calls[requestNumber - 1];
      if (copyFile === null) {
        copyRoot = recordedCopy(dbPath, report.workspaceId);
        assert.ok(copyRoot, "The path run has no recorded copy");
        copyFile = join(copyRoot, filename);
      }
      assert.equal(readFileSync(copyFile, "utf8"), call?.before ?? edited);
      assert.equal(readFileSync(sourceFile, "utf8"), before);
      const delta = call === undefined ? { role: "assistant", content: "Synthetic turn complete." } : {
        role: "assistant", tool_calls: [{
          index: 0, id: "call_stage1_" + call.tool, type: "function",
          function: { name: call.tool, arguments: JSON.stringify({ path: copyFile, ...call.input }) },
        }],
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: call === undefined ? "stop" : "tool_calls" }]) {
        response.write("data: " + JSON.stringify({
          id: "fixture-" + requestNumber, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, ...choice }],
        }) + "\n\n");
      }
      response.end("data: [DONE]\n\n");
    } catch (error) {
      fixtureFailure ??= new Error("Local model contract failed at call " + report.modelCalls + " (" + (error.code ?? "fixture") + ")");
      if (response.headersSent) response.destroy();
      else response.writeHead(400).end();
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const listenPort = server.address().port;
  const config = validateConfigObject({
    schemaVersion: 3, mode: "personal", defaultBackend: "opencode", isolation: { mode: "auto" },
    backends: { opencode: {
      adapter: "opencode-http", enabled: true, pinnedVersion: version, protocol: "v2", executable, providerConfigFile: null,
      modelProfiles: { default: { providerID: "fixture", modelID: model } },
    } },
    workspaces: pathGrant ? [] : [{ id: slug, root: source, profiles: ["review", "edit"], nativeWritePreview: true }],
    limits: { runTimeoutMs: 90_000, approvalTimeoutMs: 20_000 },
  });
  assert.ok(config.ok, "Synthetic daemon config is not valid");
  daemon = new Daemon({
    dataRoot: root, config: config.config, testOpenCodeModelPort: listenPort,
    providerConfig: { providers: { fixture: {
      name: "Stage 1 synthetic model", npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "http://127.0.0.1:" + listenPort + "/v1", apiKey: "fixture-only" },
      models: { [model]: { name: "Stage 1 synthetic model", tool_call: true, limit: { context: 32768, output: 4096 } } },
    } } },
  });

  activePhase = "qualification";
  await daemon.start();
  const operator = (kind, payload = {}, timeoutMs = 5000) => ipcCall(paths.operatorSocket, kind, payload, { timeoutMs });
  const client = (kind, payload = {}) => ipcCall(paths.clientSocket, kind, payload, { timeoutMs: 5000 });
  const startStatus = await client("ping");
  assert.equal(startStatus.contractVersion, CONTRACT_VERSION);
  assert.equal(startStatus.execution.edit.native, false);
  const grant = pathGrant
    ? await operator("workspace.path.authorize", { workspacePath: source, editBackend: "opencode" }) : null;
  const [workspace] = (await client("workspace.list")).workspaces;
  assert.ok(workspace && workspace.generation === 1);
  if (grant === null) {
    assert.equal(workspace.name, slug);
  } else {
    assert.equal(workspace.workspaceId, grant.workspaceId);
    assert.equal(grant.copied, false);
    assert.equal(grant.profile, "review");
  }
  report.workspaceId = workspace.workspaceId;
  report.generation = workspace.generation;
  const startPayload = {
    contractVersion: CONTRACT_VERSION, serviceEpoch: startStatus.serviceEpoch,
    ...(pathGrant ? { workspacePath: source } : { workspaceId: workspace.workspaceId }),
    clientRequestId: "stage1-native-write-edit", backend: "opencode", profile: "edit",
    prompt: "Use the supplied Write then Edit steps on the synthetic text fixture, then finish.",
  };
  const startKind = pathGrant ? "run.startByWorkspacePath" : "run.startByWorkspaceId";
  await assert.rejects(client(startKind, startPayload), { code: "PROFILE_NOT_ALLOWED" });
  if (pathGrant) {
    assert.equal(recordedCopy(dbPath, workspace.workspaceId), null);
    report.copyBeforeQualification = false;
  }
  report.admissionBeforeQualification = "PROFILE_NOT_ALLOWED";
  const qualification = await operator("opencode.native.qualify", {}, 150_000);
  report.qualification = qualification;
  assert.equal(qualification.qualified, true, "Runtime qualification failed");
  assert.ok(qualification.cases.every((entry) => entry.version === version && entry.protocol === "v2"));

  activePhase = "native-run";
  ({ runId } = await client(startKind, startPayload));
  if (pathGrant) {
    copyRoot = recordedCopy(dbPath, workspace.workspaceId);
    assert.ok(copyRoot);
    copyFile = join(copyRoot, filename);
  }
  report.runId = runId;
  const seen = new Set();
  for (const call of calls) {
    const pending = await until(call.tool + " approval", async () => {
      const { approvals } = await operator("approval.list");
      const current = approvals.filter((row) => row.runId === runId && row.waitlisted);
      assert.ok(current.length <= 1);
      if (current.length === 1) return current[0];
      const snapshot = await client("run.get", { runId });
      assert.ok(!["completed", "failed", "cancelled", "unknown", "timed_out"].includes(snapshot.state),
        "Run ended before " + call.tool + " approval (" + snapshot.state + ")");
    });
    assert.ok(!seen.has(pending.approvalId));
    seen.add(pending.approvalId);
    assert.equal(pending.toolName, call.tool);
    assert.deepEqual(pending.targetPaths, [filename]);
    assert.ok(pending.argumentsText.length <= 2000);
    const preview = JSON.parse(pending.argumentsText);
    assert.equal(preview.targetPath, filename);
    assert.equal(preview.beforeBytes, textReceipt(call.before).bytes);
    assert.equal(preview.afterBytes, textReceipt(call.after).bytes);
    assert.equal(preview.truncated, true);
    assert.ok(/^sha256:[a-f0-9]{64}$/.test(preview.digest));
    assert.equal(readFileSync(copyFile, "utf8"), call.before);
    assert.equal(readFileSync(sourceFile, "utf8"), before);
    const inputs = { approvalId: pending.approvalId, payloadHash: pending.payloadHash,
      serverEpoch: pending.serverEpoch, attemptId: pending.attemptId };
    if (identityChange) {
      assert.ok(grant);
      activePhase = "source-identity-change";
      const moved = source + "-moved";
      renameSync(source, moved);
      roots.set(moved, roots.get(source));
      roots.delete(source);
      mkdirSync(source, { mode: 0o700 });
      roots.set(source, checkedDirectoryIdentity(source));
      writeFileSync(sourceFile, before, { mode: 0o600 });
      await assert.rejects(operator("approval.decide", { ...inputs, decision: "allow_once" }), { code: "WORKSPACE_NOT_ALLOWED" });
      const stopped = await operator("workspace.path.revoke", { authorizationId: grant.authorizationId }, 15_000);
      assert.equal(stopped.stopConfirmed, true);
      assert.equal(readLedger(dbPath, runId).length, 0);
      assert.equal(readFileSync(copyFile, "utf8"), before);
      assert.equal(readFileSync(sourceFile, "utf8"), before);
      assert.equal(readFileSync(join(moved, filename), "utf8"), before);
      report.identityCheck = { approvalRejected: true, writes: 0, exactBytesUnchanged: true, stopConfirmed: true };
      break;
    }
    if (pathGrant) await assert.rejects(operator("approval.decide", { ...inputs, decision: "allow_always" }), { code: "PROFILE_NOT_ALLOWED" });
    const saved = await operator("approval.decide", { ...inputs, decision: "allow_once" });
    assert.equal(saved.state, "approved");
    assert.equal(saved.decisionActor, "operator");
    report.approvals.push({
      tool: call.tool, approvalId: pending.approvalId, toolCallId: pending.toolCallId, attemptId: pending.attemptId,
      previewChars: pending.argumentsText.length, digest: preview.digest,
      beforeBytes: preview.beforeBytes, afterBytes: preview.afterBytes,
    });
  }

  if (!identityChange) {
    const status = await until("run terminal and artifact capture", async () => {
      const snapshot = await client("run.get", { runId });
      assert.ok(!["failed", "cancelled", "unknown", "timed_out"].includes(snapshot.state), "Run ended with " + snapshot.state);
      const status = await operator("daemon.status");
      if (snapshot.state === "completed" && !status.activeRunIds.includes(runId)) return status;
    });
    const backend = status.backends.find((row) => row.id === "opencode");
    assert.equal(backend.observedVersion, version);
    assert.equal(status.controlChannelIsolation, "enforced");
    report.seatbelt = status.controlChannelIsolation;
    report.observedVersion = backend.observedVersion;
    assert.equal(report.modelCalls, 3);
    assert.deepEqual(readdirSync(copyRoot).sort(), [filename, "keep.txt"]);
    assert.equal(readFileSync(copyFile, "utf8"), edited);
    assert.equal(readFileSync(join(copyRoot, "keep.txt"), "utf8"), unrelated);

    const events = await client("run.events", { runId, limit: 500 });
    report.approvalRequests = events.events.filter(({ type }) => type === "run.approval_required").length;
    report.approvalDecisions = events.events.filter(({ type }) => type === "run.approval_decided").length;
    report.completedTools = events.events.filter(({ type, payload }) => type === "run.tool" && payload.phase === "completed")
      .map(({ payload }) => payload.tool);
    const publicEvents = JSON.stringify(events.events);
    for (const raw of [oldSection, newSection, copyRoot, source, "previousContent", "nativeWrite"]) {
      assert.ok(!publicEvents.includes(raw), "Public events exposed internal approval data");
    }
    report.publicEventsRedacted = true;
    assert.equal(report.approvalRequests, 2);
    assert.equal(report.approvalDecisions, 2);
    assert.deepEqual(report.completedTools, ["write", "edit"]);

    activePhase = "reconciliation";
    const ledger = readLedger(dbPath, runId);
    assert.equal(ledger.length, 2);
    for (const [index, row] of ledger.entries()) {
      const call = calls[index];
      const approval = report.approvals[index];
      assert.ok(row.workspace_id === workspace.workspaceId && row.generation === 1 && row.backend_id === "opencode");
      assert.ok(row.attempt_id === approval.attemptId && row.tool_call_id === approval.toolCallId && row.approval_id === approval.approvalId);
      assert.ok(row.path === filename && row.state === "confirmed" && row.verified_written === 1);
      assert.equal(row.input_hash, approval.digest);
      assert.equal(row.before_sha256, textReceipt(call.before).sha256);
      assert.equal(row.after_sha256, textReceipt(call.after).sha256);
      assert.equal(row.observed_sha256, row.after_sha256);
    }
    report.ledger = ledger;

    activePhase = "source-handoff";
    const { artifacts } = await client("run.result", { runId });
    const patch = artifacts.find(({ label }) => label === "workspace-patch");
    assert.ok(patch && !patch.truncated, "Expected complete workspace-patch");
    const payload = { artifactId: patch.artifactId, sha256: patch.sha256 };
    let offset = 0;
    let patchText = "";
    for (;;) {
      const { page, sha256 } = await client("artifact.read", { artifactId: patch.artifactId, offset, limitChars: 1024 });
      assert.equal(sha256, patch.sha256);
      patchText += page.text;
      assert.ok(patchText.length <= 20_000);
      if (!page.hasMore) break;
      assert.ok(page.nextOffset > offset);
      offset = page.nextOffset;
    }
    assert.equal(sha256Hex(Buffer.from(patchText, "utf8")), patch.sha256);
    assert.equal(Buffer.byteLength(patchText, "utf8"), patch.bytes);
    assert.equal(readFileSync(sourceFile, "utf8"), before);
    report.sourceUnchangedAfterArtifactVerification = true;
    await assert.rejects(client("artifact.handoffTarget", payload), { code: "UNAUTHORIZED" });
    if (pathGrant) {
      await assert.rejects(operator("artifact.handoffTarget", payload), { code: "APPROVAL_REQUIRED" });
    }
    const handoff = await operator("artifact.handoffTarget", {
      ...payload, ...(pathGrant ? { pathHandoff: { intent: "check" } } : {}),
    });
    assert.equal(handoff.runId, runId);
    assert.equal(handoff.workspaceGeneration, 1);
    if (pathGrant) assert.equal(handoff.requiresSourceWriteConfirmation, true);
    assert.deepEqual(handoff.files, [{
      path: filename, before: report.initial.sha256, after: report.edited.sha256,
    }]);
    assert.equal(readFileSync(sourceFile, "utf8"), before);
    const cliArgs = [cli, "run", "apply", "--data-dir", root, "--artifact-id", patch.artifactId, "--sha256", patch.sha256, "--json"];
    const check = await runCli(process.execPath, [...cliArgs, "--check"], { cwd: source, timeout: 8000, maxBuffer: 32 * 1024 });
    assert.equal(JSON.parse(check.stdout).state, "ready");
    assert.equal(readFileSync(sourceFile, "utf8"), before);
    if (pathGrant) {
      await assert.rejects(runCli(process.execPath, cliArgs, { cwd: source, timeout: 8000, maxBuffer: 32 * 1024 }),
        (error) => Number.isInteger(error.code) && error.stderr.includes("--confirm-source-write"));
      cliArgs.push("--confirm-source-write");
      report.sourceConfirmationRequired = true;
    }
    const localConflict = "本机合成的一处改动\n";
    writeFileSync(sourceFile, localConflict);
    let conflictExit;
    await assert.rejects(runCli(process.execPath, cliArgs, { cwd: source, timeout: 8000, maxBuffer: 32 * 1024 }),
      (error) => {
        conflictExit = error.code;
        return Number.isInteger(conflictExit) && error.stderr.includes("POLICY_REVOKED");
      });
    assert.equal(readFileSync(sourceFile, "utf8"), localConflict);
    writeFileSync(sourceFile, before);
    const applied = await runCli(process.execPath, cliArgs, { cwd: source, timeout: 8000, maxBuffer: 32 * 1024 });
    const receipt = JSON.parse(applied.stdout);
    assert.equal(receipt.workspaceGeneration, 1);
    assert.deepEqual(receipt.written, [filename]);
    assert.equal(receipt.state, "applied");
    assert.deepEqual(readFileSync(sourceFile), readFileSync(copyFile));
    assert.equal(readFileSync(join(source, "keep.txt"), "utf8"), unrelated);
    let nextGeneration;
    if (grant !== null) {
      const disposition = await operator("workspace.path.disposition", { workspaceId: workspace.workspaceId, generation: 1, disposition: "delivered" });
      assert.ok(disposition.artifactCount > 0);
      const revocation = await operator("workspace.path.revoke", { authorizationId: grant.authorizationId }, 15_000);
      assert.equal(revocation.stopConfirmed, true);
      await assert.rejects(operator("artifact.handoffTarget", payload), { code: "NOT_FOUND" });
      report.revokedHandoffRefused = true;
    } else {
      const next = await operator("workspace.reconcile", { workspaceId: workspace.workspaceId, generation: 1, strategy: "replace_copy" }, 20_000);
      nextGeneration = next.generation;
      assert.equal(nextGeneration, 2);
      await assert.rejects(operator("artifact.handoffTarget", payload), { code: "POLICY_REVOKED" });
    }
    assert.deepEqual(readFileSync(sourceFile), readFileSync(copyFile));
    report.artifact = { artifactId: patch.artifactId, sha256: patch.sha256, bytes: patch.bytes, files: handoff.files };
    report.sourceApply = {
      checkExit: 0, conflictExit, applyExit: 0, changed: receipt.written, exact: true, unrelatedUnchanged: true,
      ...(nextGeneration === undefined ? {} : { staleGenerationRefused: true, nextGeneration }),
    };
  }
  report.pass = true;
} catch (error) {
  report.failure = { phase: activePhase, error: error.code ?? "FIXTURE_ASSERTION", message: String(error.message).split("\n")[0].slice(0, 300) };
  process.exitCode = 1;
} finally {
  try {
    try {
      await daemon?.shutdown("stage1_fixture_complete");
    } finally {
      if (server?.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }
    }
    const workerStates = readWorkerStates(dbPath);
    assert.ok(!daemon?.isRunning && workerStates.every((state) => state === "stopped"), "Worker exit unconfirmed");
    for (const [root, identity] of roots) {
      assert.equal(checkedDirectoryIdentity(root), identity, "Temporary directory identity changed");
      rmSync(root, { recursive: true, force: true });
    }
    report.cleanup = { workerStates, temporaryDirectoriesRemoved: true };
  } catch {
    report.cleanup = { temporaryDirectoriesRemoved: false, status: "unconfirmed" };
    report.pass = false;
    process.exitCode = 1;
  }
  console.log(JSON.stringify(report, null, 2));
}
