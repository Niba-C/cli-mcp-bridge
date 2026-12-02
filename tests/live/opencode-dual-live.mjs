/**
 * Opt-in OpenCode integration through MCP stdio, daemon and the real CLI.
 * ZB_OPENCODE_DUAL_LIVE=1 node tests/live/opencode-dual-live.mjs \
 *   --executable /absolute/opencode --version 2.4.3 \
 *   --provider-config /absolute/provider.json --model provider/model
 *
 * Optional --other-executable and --other-version test the other protocol with
 * the same bridge database, then switch back and resume.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseModelRef } from "../../src/backend/opencode/profile.ts";
import { isTerminalRunState } from "../../src/contracts/run.ts";
import { CONFIG_SCHEMA_VERSION, CONTRACT_VERSION, OPENCODE_ADAPTER_ID, opencodeProtocol } from "../../src/contracts/version.ts";
import { resolveDataPaths } from "../../src/core/paths.ts";
import { readProcessTable } from "../../src/core/proc.ts";
import { detectSeatbelt } from "../../src/core/seatbelt.ts";
import { ipcCall } from "../../src/daemon/ipc.ts";
import { resolveDaemonPaths } from "../../src/daemon/layout.ts";

if (process.env.ZB_OPENCODE_DUAL_LIVE !== "1") {
  process.stderr.write("真实模型验收需要显式设置 ZB_OPENCODE_DUAL_LIVE=1。\n");
  process.exit(3);
}

const { values } = parseArgs({
  options: {
    executable: { type: "string" },
    version: { type: "string" },
    "provider-config": { type: "string" },
    model: { type: "string" },
    "other-executable": { type: "string" },
    "other-version": { type: "string" },
  },
});

function absolutePath(value, flag) {
  assert.ok(typeof value === "string" && isAbsolute(value), `需要提供 --${flag} 的绝对路径`);
  return realpathSync(value);
}

const version = values.version;
const otherVersion = values["other-version"];
const model = values.model;
assert.ok(version && opencodeProtocol(version), "需要 --version 指定受支持的确切版本");
assert.ok(model, "需要 --model 指定 provider/model");
assert.equal(otherVersion === undefined, values["other-executable"] === undefined, "切换测试需要同时指定另一个版本和可执行文件");
if (otherVersion !== undefined) {
  assert.ok(opencodeProtocol(otherVersion) && opencodeProtocol(otherVersion) !== opencodeProtocol(version), "切换测试需要提供另一代 OpenCode");
}
const selection = parseModelRef(model);
const executable = absolutePath(values.executable, "executable");
const otherExecutable = otherVersion === undefined ? null : absolutePath(values["other-executable"], "other-executable");
const providerConfigFile = absolutePath(values["provider-config"], "provider-config");
assert.ok(detectSeatbelt().available, "验收需要 macOS Seatbelt 隔离");

const root = realpathSync(mkdtempSync("/tmp/zb-dual-"));
const dataRoot = join(root, "data");
const config = join(root, "config.json");
const temp = join(root, "tmp");
const source = join(root, "source");
const filename = "marker.txt";
const sourceFile = join(source, filename);
const marker = `OC_LIVE_${randomUUID()}`;
const sourceContent = `${marker}\n`;
const cli = fileURLToPath(new URL("../../bin/ocbridge.mjs", import.meta.url));
const { operatorSocket } = resolveDaemonPaths(dataRoot);
const { dbFile } = resolveDataPaths(dataRoot);
const timeoutMs = 120_000;
const recall = "只根据本会话的历史内容逐字输出最初读到的标记。不要读取文件、调用工具、执行命令或写入文件。";
const report = { version, otherVersion: otherVersion ?? null, model, checks: [], failure: null };
let daemon;
let client;
let phase = "setup";

function safeCode(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,59}$/.test(value) ? value : "UNEXPECTED";
}

function dbQuery(sql, params = []) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

async function mcp(name, args = {}) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 35_000 });
  if (response.isError) {
    const error = response.structuredContent?.error;
    throw Object.assign(new Error(name), { code: safeCode(error?.code), details: error?.details });
  }
  const out = response.structuredContent;
  assert.equal(out?.contractVersion, CONTRACT_VERSION);
  return out;
}

async function boot(pinnedVersion, binary) {
  writeFileSync(config, JSON.stringify({
    schemaVersion: CONFIG_SCHEMA_VERSION, mode: "personal", defaultBackend: "opencode",
    backends: {
      opencode: {
        adapter: OPENCODE_ADAPTER_ID, enabled: true, pinnedVersion, executable: binary,
        providerConfigFile, modelProfiles: { default: selection },
      },
    },
    workspaces: [{ id: "oc-dual-live", root: source, profiles: ["review"] }],
    isolation: { mode: "auto" },
    limits: { activeRuns: 1, runTimeoutMs: timeoutMs },
  }), { mode: 0o600 });
  daemon = spawn(process.execPath, [cli, "daemon", "serve", "--config", config, "--data-dir", dataRoot], {
    cwd: root, env: { ...process.env, TMPDIR: temp }, stdio: "ignore",
  });
  let spawnError;
  daemon.once("error", (error) => { spawnError = error; });
  for (let deadline = Date.now() + 20_000; Date.now() < deadline; await delay(100)) {
    if (spawnError) throw spawnError;
    assert.ok(daemon.exitCode === null && daemon.signalCode === null, "daemon 过早退出");
    const status = await ipcCall(operatorSocket, "ping", {}, { timeoutMs: 1_000 }).catch(() => null);
    if (status?.running !== true) continue;
    client = new Client({ name: "opencode-dual-live", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "mcp", "serve", "--data-dir", dataRoot], stderr: "ignore",
    }));
    const { serviceEpoch } = await mcp("agent_capabilities");
    const { workspaces } = await mcp("workspace_list");
    const workspaceId = workspaces.find((workspace) => workspace.name === "oc-dual-live")?.workspaceId;
    assert.ok(workspaceId, "临时工作区未登记");
    return { serviceEpoch, workspaceId };
  }
  assert.fail("daemon 未就绪");
}

async function shutdown() {
  await client?.close().catch(() => undefined);
  client = undefined;
  const child = daemon;
  daemon = undefined;
  if (child?.pid === undefined) return;
  const alive = () => child.exitCode === null && child.signalCode === null;
  if (alive()) {
    await ipcCall(operatorSocket, "daemon.shutdown", {}, { timeoutMs: 3_000 }).catch(() => child.kill("SIGTERM"));
    for (let deadline = Date.now() + 20_000; alive() && Date.now() < deadline;) await delay(100);
    if (alive()) {
      child.kill("SIGKILL");
      for (let deadline = Date.now() + 2_000; alive() && Date.now() < deadline;) await delay(50);
      assert.fail("daemon 未正常退出");
    }
  }
  assert.equal(child.exitCode, 0, "daemon 退出异常");
  const workers = dbQuery("SELECT pid, pgid, descendants, status FROM worker_processes");
  const table = readProcessTable();
  assert.ok(table.ok, "无法确认 worker 已退出");
  for (const worker of workers) {
    const descendants = JSON.parse(worker.descendants).map((row) => row.pid);
    assert.equal(worker.status, "stopped");
    assert.ok(!table.rows.some(({ pid, pgid }) => pid === worker.pid || pgid === worker.pgid || descendants.includes(pid)),
      "仍有临时 worker 或其后代存活");
  }
}

function start(connection, prompt, sessionId) {
  return mcp("agent_start", {
    ...connection, clientRequestId: randomUUID(), backend: "opencode", profile: "review", prompt,
    ...(sessionId === undefined ? { model } : { sessionId }),
  });
}

async function completed(connection, prompt, sessionId) {
  const { runId } = await start(connection, prompt, sessionId);
  let snapshot;
  for (let deadline = Date.now() + timeoutMs + 15_000; Date.now() < deadline;) {
    snapshot = await mcp("agent_get", { runId });
    if (isTerminalRunState(snapshot.state) && !snapshot.finalizing) break;
    assert.ok(snapshot.state !== "waiting_input" && snapshot.state !== "waiting_approval", "只读验收出现交互请求");
    await mcp("agent_wait", { runs: [{ runId, afterRevision: snapshot.revision }], timeoutMs: 2_000 });
  }
  report.lastRunState = snapshot?.state ?? null;
  const tools = [];
  for (let afterSeq = 0;;) {
    const page = await mcp("agent_events", { runId, limit: 100, afterSeq });
    tools.push(...page.events.filter((event) => event.type === "run.tool"));
    const failed = page.events.find((event) => event.type === "run.terminal" && event.payload.errorCode !== undefined);
    if (failed !== undefined) {
      throw Object.assign(new Error("轮次失败"), { code: safeCode(failed.payload.errorCode) });
    }
    if (!page.hasMore) break;
    assert.ok(page.nextSeq > afterSeq);
    afterSeq = page.nextSeq;
  }
  assert.equal(snapshot?.state, "completed");
  assert.equal(snapshot.resultReady, true);
  assert.equal(snapshot.selectedModel, model);
  assert.equal(snapshot.observedModel, model);
  if (sessionId !== undefined) assert.equal(snapshot.sessionId, sessionId);
  const result = await mcp("agent_result", { runId, section: "agentReported" });
  assert.ok(result.page.text.includes(marker), "最终回复缺少测试标记");
  assert.equal(result.selectedModel, model);
  assert.equal(result.observedModel, model);
  if (sessionId === undefined) {
    assert.ok(tools.some((event) => event.payload.tool.toLowerCase() === "read" && event.payload.phase === "completed"),
      "没有读取工具完成记录");
  } else assert.equal(tools.length, 0, "续接轮次使用了工具");
  const [attempt] = dbQuery(
    "SELECT backend_session_id, server_epoch, phase FROM dispatch_intents WHERE run_id = ?", [runId],
  );
  assert.equal(attempt?.phase, "confirmed");
  assert.ok(attempt.backend_session_id);
  const status = await ipcCall(operatorSocket, "management.status", {}, { timeoutMs: 2_000 });
  assert.equal(status.backends.find((backend) => backend.id === "opencode")?.observedVersion, version);
  assert.equal(status.controlChannelIsolation, "enforced");
  return { sessionId: snapshot.sessionId, backendSessionId: attempt.backend_session_id, serverEpoch: attempt.server_epoch };
}

function assertSameSession(before, after) {
  assert.equal(after.sessionId, before.sessionId);
  assert.equal(after.backendSessionId, before.backendSessionId);
  assert.notEqual(after.serverEpoch, before.serverEpoch);
}

try {
  mkdirSync(source, { mode: 0o700 });
  mkdirSync(temp, { mode: 0o700 });
  writeFileSync(sourceFile, sourceContent, { mode: 0o600 });
  phase = "first-boot";
  const original = await boot(version, executable);
  phase = "read";
  const first = await completed(original, "使用 read 工具读取 marker.txt，逐字输出第一行。不要执行命令或写入文件。");
  report.checks.push("real-read", "selected-and-observed-model", "verified-version", "isolation-enforced");
  await shutdown();

  phase = "restart";
  const restarted = await boot(version, executable);
  assert.notEqual(restarted.serviceEpoch, original.serviceEpoch);
  assert.equal(restarted.workspaceId, original.workspaceId);
  phase = "resume";
  const resumed = await completed(restarted, recall, first.sessionId);
  assertSameSession(first, resumed);
  report.checks.push("restart-resumed-native-session-without-tools");

  if (otherExecutable !== null) {
    phase = "switch-protocol";
    await shutdown();
    const other = await boot(otherVersion, otherExecutable);
    const count = () => dbQuery("SELECT COUNT(*) AS count FROM dispatch_intents")[0].count;
    const before = count();
    await assert.rejects(() => start(other, recall, first.sessionId), (error) =>
      error.code === "BACKEND_PROTOCOL_MISMATCH" &&
      error.details?.sessionVersion === version && error.details?.configuredVersion === otherVersion);
    assert.equal(count(), before);
    report.checks.push("cross-protocol-rejected-before-dispatch");
    await shutdown();

    phase = "switch-back";
    const restored = await boot(version, executable);
    assertSameSession(resumed, await completed(restored, recall, first.sessionId));
    report.checks.push("switch-back-resumed-native-session");
  }
} catch (error) {
  report.failure = { phase, code: safeCode(error.code) };
  process.exitCode = 1;
} finally {
  try {
    await shutdown();
    report.checks.push("temporary-processes-exited");
    assert.deepEqual(readdirSync(source), [filename]);
    assert.equal(readFileSync(sourceFile, "utf8"), sourceContent);
    report.checks.push("source-unchanged");
  } catch (error) {
    report.cleanupFailure = safeCode(error.code);
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}
