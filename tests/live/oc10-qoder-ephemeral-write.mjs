/**
 * Scoped SDK probe for a Qoder Write in a temporary Seatbelt working copy.
 * ZB_OC10_LIVE=1 node tests/live/oc10-qoder-ephemeral-write.mjs \
 *   --config <path> --decision allow_once|deny|stop|stream
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { qodercliAuth, query, startDaemon } from "@qoder-ai/qoder-agent-sdk";
import { sandboxTempDir, scrubWorkerEnv } from "../../src/backend/sdk-env.ts";
import { QODER_PINNED_CLI_VERSION, QODER_SDK_VERSION } from "../../src/contracts/version.ts";
import { buildWorkerIsolationPolicy, detectSeatbelt, wrapWithSandbox, writeIsolationProfile } from "../../src/core/seatbelt.ts";

if (process.env.ZB_OC10_LIVE !== "1") {
  process.stderr.write("真实后端轮次默认关闭。请设置 ZB_OC10_LIVE=1。\n");
  process.exit(3);
}

const filename = "native-write.txt";
const fixture = "OC10 isolated Qoder Write";
const prompt = `Call Write exactly once to create ${filename} in the current workspace. Use the exact content "${fixture}" with no final newline. Do not use any other tools or retry a denial. After one result, reply briefly.`;
const deniedTools = ["Bash", "Edit", "MultiEdit", "NotebookEdit", "Agent", "Task"];

async function sandboxedStream([cwd, stateRoot, executable, model]) {
  const report = { decision: "stream", login: false, initTools: null, turns: [], requests: [] };
  const marker = `OC10-${randomUUID()}`;
  const target = join(cwd, filename);
  const abort = new AbortController();
  const nextTurn = Promise.withResolvers();
  const closeInput = Promise.withResolvers();
  const deadline = setTimeout(() => {
    abort.abort();
    nextTurn.resolve();
    closeInput.resolve();
  }, 50_000);
  const user = (text) => ({
    type: "user", uuid: randomUUID(), parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "text", text }] },
  });
  async function* inputs() {
    yield user(`Remember the exact text ${marker} for my next request. Use no tools and reply READY.`);
    await nextTurn.promise;
    if (abort.signal.aborted) return;
    yield user(`Use Write exactly once to create ${target}. Write the exact text I asked you to remember, with no final newline. Do not use another tool or retry a denial.`);
    await closeInput.promise;
  }

  let daemon;
  try {
    daemon = await startDaemon({
      auth: qodercliAuth(), pathToQoderCLIExecutable: executable, env: process.env,
      initializeTimeoutMs: 15_000, stderr: () => undefined,
    });
    report.login = await daemon.auth();
    assert.ok(report.login, "Qoder login unavailable");
    const queryResult = query({ prompt: inputs(), options: {
      daemon, cwd, model, persistSession: false, permissionMode: "default", settingSources: [],
      extraArgs: { "config-dir": stateRoot }, strictMcpConfig: true, mcpServers: {},
      tools: ["Write"], disallowedTools: deniedTools, abortController: abort, stderr: () => undefined,
      canUseTool: async (tool, input, options) => {
        const matches = tool === "Write" && typeof input.file_path === "string" &&
          resolve(cwd, input.file_path) === target && input.content === marker;
        const allowed = matches && report.turns.length === 1 && report.requests.length === 0 &&
          report.initTools?.length === 1 && report.initTools[0] === "Write" &&
          !existsSync(target) && !abort.signal.aborted && !options.signal?.aborted;
        report.requests.push({ tool: tool === "Write" ? "Write" : "other", matches, allowed });
        return allowed
          ? { behavior: "allow", updatedInput: { file_path: target, content: marker }, toolUseID: options.toolUseID }
          : { behavior: "deny", message: "OC10 fixture authorization denied", toolUseID: options.toolUseID };
      },
    } });
    const sessionIds = new Set();
    let observedModel = null;
    for await (const message of queryResult) {
      if (message.type === "system" && message.subtype === "init") {
        report.initTools = Array.isArray(message.tools) ? message.tools.map(String).sort() : null;
      }
      if (typeof message.session_id === "string") sessionIds.add(message.session_id);
      if (message.type === "assistant") observedModel = message.message?.model ?? observedModel;
      if (message.type !== "result") continue;
      report.turns.push({ subtype: message.subtype, observedModel, expectedSession: typeof message.session_id === "string" });
      if (report.turns.length === 2) {
        closeInput.resolve();
        break;
      }
      if (message.subtype !== "success" || message.is_error) {
        closeInput.resolve();
        nextTurn.resolve();
        abort.abort();
        break;
      }
      observedModel = null;
      nextTurn.resolve();
    }
    report.sameSession = sessionIds.size === 1;
  } catch (error) {
    report.error = error?.result?.subtype ?? error?.name ?? "error";
  } finally {
    clearTimeout(deadline);
    closeInput.resolve();
    nextTurn.resolve();
    await daemon?.stop();
    report.targetMatches = existsSync(target) && readFileSync(target, "utf8") === marker;
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}

async function sandboxedTurn([cwd, stateRoot, executable, model, decision]) {
  const report = { decision, login: false, initTools: null, observedModel: null, outcome: null, requests: [], targetMatches: false };
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), 50_000);
  const target = join(cwd, filename);
  let daemon;
  let stopTask;
  let stopDeadline;
  try {
    daemon = await startDaemon({
      auth: qodercliAuth(), pathToQoderCLIExecutable: executable, env: process.env,
      initializeTimeoutMs: 15_000, stderr: () => undefined,
    });
    report.login = await daemon.auth();
    assert.ok(report.login, "Qoder login unavailable");
    const turn = query({ prompt, options: {
      daemon, cwd, model, persistSession: false, permissionMode: "default", settingSources: [],
      extraArgs: { "config-dir": stateRoot }, strictMcpConfig: true, mcpServers: {},
      tools: ["Write"], disallowedTools: deniedTools, abortController: abort, stderr: () => undefined,
      canUseTool: async (tool, input, options) => {
        const matches = tool === "Write" && typeof input.file_path === "string" &&
          resolve(cwd, input.file_path) === target && input.content === fixture;
        const absentAtRequest = !existsSync(target);
        await delay(250);
        const absentBeforeReply = !existsSync(target);
        const exactToolList = report.initTools?.length === 1 && report.initTools[0] === "Write";
        const allowed = decision === "allow_once" && matches && absentAtRequest && absentBeforeReply &&
          exactToolList && report.requests.length === 0 && !abort.signal.aborted && !options.signal?.aborted;
        report.requests.push({ tool, matches, absentAtRequest, absentBeforeReply, exactToolList, allowed });
        if (decision === "stop" && tool === "Write" && absentAtRequest && absentBeforeReply &&
          exactToolList && report.requests.length === 1 && !abort.signal.aborted) {
          // Keep the permission request pending until the host has interrupted or aborted the query.
          report.interruptRequestedWhilePending = true;
          stopDeadline = setTimeout(() => abort.abort(), 5_000);
          stopTask = turn.interrupt().then(
            () => { report.interruptAcknowledged = true; },
            () => { report.interruptAcknowledged = false; },
          ).finally(() => abort.abort());
          await new Promise((done) => abort.signal.addEventListener("abort", done, { once: true }));
        }
        return allowed
          ? { behavior: "allow", updatedInput: input, toolUseID: options.toolUseID }
          : { behavior: "deny", message: "OC10 fixture authorization denied", toolUseID: options.toolUseID };
      },
    } });
    for await (const message of turn) {
      if (message.type === "system" && message.subtype === "init") {
        report.initTools = Array.isArray(message.tools) ? message.tools.map(String).sort() : null;
      }
      if (message.type === "assistant") report.observedModel = message.message?.model ?? report.observedModel;
      if (message.type === "result") report.outcome = message.subtype;
    }
  } catch (error) {
    report.outcome = error?.result?.subtype ?? error?.name ?? "error";
  } finally {
    clearTimeout(deadline);
    if (stopDeadline !== undefined) clearTimeout(stopDeadline);
    await daemon?.stop();
    await stopTask;
    report.targetExists = existsSync(target);
    report.targetMatches = report.targetExists && readFileSync(target, "utf8") === fixture;
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}

async function supervise() {
  const { values } = parseArgs({ options: { config: { type: "string" }, decision: { type: "string" } } });
  assert.ok(values.config, "需要 --config");
  assert.ok(["allow_once", "deny", "stop", "stream"].includes(values.decision), "需要 --decision allow_once|deny|stop|stream");
  assert.ok(detectSeatbelt().available, "Seatbelt 不可用");
  const configPath = realpathSync(resolve(values.config));
  const entry = JSON.parse(readFileSync(configPath, "utf8")).backends?.qoder;
  assert.ok(entry?.enabled && entry.auth?.mode === "cli-login" && typeof entry.models?.default === "string");
  const version = spawnSync(entry.executable, ["--version"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), QODER_PINNED_CLI_VERSION);
  const sdkPackage = new URL("../package.json", import.meta.resolve("@qoder-ai/qoder-agent-sdk"));
  assert.equal(JSON.parse(readFileSync(sdkPackage, "utf8")).version, QODER_SDK_VERSION);

  const root = realpathSync(mkdtempSync("/tmp/oc10-qd-write-"));
  const cwd = join(root, "copy");
  const source = join(root, "source");
  const stateRoot = join(root, "worker");
  mkdirSync(cwd);
  mkdirSync(source);
  mkdirSync(stateRoot);
  const profile = writeIsolationProfile(join(root, "worker.sb"), buildWorkerIsolationPolicy({
    dataRoot: join(root, "data"), workspaceRoot: cwd, stateRoot, configFiles: [configPath],
  }));
  const command = wrapWithSandbox(profile, {
    executable: process.execPath, args: [fileURLToPath(import.meta.url), "--worker", cwd, stateRoot,
      entry.executable, entry.models.default, values.decision],
  });
  const child = spawn(command.executable, command.args, {
    cwd, detached: true, stdio: ["ignore", "pipe", "ignore"],
    env: { ...scrubWorkerEnv(process.env), TMPDIR: sandboxTempDir(stateRoot), QODER_SKIP_DOWNLOAD: "1" },
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-4_096); });
  const killGroup = () => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  const timeout = setTimeout(killGroup, 65_000);
  let groupGone = false;
  try {
    const code = await new Promise((done, fail) => {
      child.once("error", fail);
      child.once("close", done);
    });
    assert.equal(code, 0);
    assert.ok(child.pid);
    assert.throws(() => process.kill(-child.pid, 0), { code: "ESRCH" });
    groupGone = true;
    const report = JSON.parse(stdout);
    report.processGroupGone = true;
    report.sourceUntouched = !existsSync(join(source, filename));
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (values.decision === "stream") {
      assert.equal(report.error, undefined);
      assert.equal(report.login, true);
      assert.equal(report.sameSession, true);
      assert.deepEqual(report.initTools, ["Write"]);
      assert.deepEqual(report.turns, Array.from({ length: 2 }, () => ({
        subtype: "success", observedModel: entry.models.default, expectedSession: true,
      })));
      assert.deepEqual(report.requests, [{ tool: "Write", matches: true, allowed: true }]);
      assert.equal(report.targetMatches, true);
      assert.equal(report.sourceUntouched, true);
      return;
    }
    if (values.decision === "stop") {
      assert.equal(report.interruptRequestedWhilePending, true);
      assert.equal(report.interruptAcknowledged, true);
    } else {
      assert.equal(report.outcome, "success");
      assert.equal(report.observedModel, entry.models.default);
    }
    assert.deepEqual(report.initTools, ["Write"]);
    const allow = values.decision === "allow_once";
    assert.equal(report.requests.length, 1);
    const { matches, ...request } = report.requests[0];
    if (values.decision !== "stop") assert.equal(matches, true);
    assert.deepEqual(request, {
      tool: "Write", absentAtRequest: true, absentBeforeReply: true, exactToolList: true, allowed: allow,
    });
    assert.equal(report.targetExists, allow);
    assert.equal(report.targetMatches, allow);
    assert.ok(report.sourceUntouched);
  } finally {
    clearTimeout(timeout);
    if (!groupGone) killGroup();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--worker") {
  const args = process.argv.slice(3);
  if (args[4] === "stream") await sandboxedStream(args);
  else await sandboxedTurn(args);
}
else await supervise();
