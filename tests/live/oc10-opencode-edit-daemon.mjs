/**
 * One OC-10-06 OpenCode edit preview run through Daemon, MCP and operator IPC.
 * ZB_OC10_LIVE=1 node tests/live/oc10-opencode-edit-daemon.mjs --config <path> \
 *   --decision allow-new|deny-new|stop-pending|interrupt-pending|expire-pending|deadline-pending|allow-replace|allow-command|crash-pending|crash-after-approval|crash-after-write|resume-write|interrupt-resumed-write
 * Native deletion: --decision allow-delete|deny-delete|stop-delete|change-delete-target|crash-after-delete on any backend.
 * Add --codex to exercise the command proposal and result through the installed Codex CLI.
 * Add --codex-app-server to drive MCP calls over the actual Codex host protocol.
 * Use --backend codebuddy with allow-command, or --backend qoder for native Write.
 * Partial edit and source handoff: --decision allow-edit --codex-app-server [--backend codebuddy|qoder]
 * OpenCode or CodeBuddy automatic approvals: --decision auto-approval --codex-app-server [--backend codebuddy]
 * Use --auto-case <name> to run one case from the automatic approval matrix.
 * OpenCode or CodeBuddy workflows: --decision workflows --codex-app-server [--backend codebuddy]
 * --validate-only checks the derived config. --boot-only also starts up Daemon and MCP.
 * Both flags skip model dispatch.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildModelGate, collectSecretValues, redactSecrets } from "../../src/backend/opencode/profile.ts";
import { validateConfigObject } from "../../src/contracts/config.ts";
import { COMMAND_MARKER_CLOSE, COMMAND_MARKER_OPEN } from "../../src/contracts/controlled-command.ts";
import { payloadHash } from "../../src/contracts/json.ts";
import { PATCH_BEGIN, PATCH_END, PATCH_MARKER_CLOSE, PATCH_MARKER_OPEN } from "../../src/contracts/patch.ts";
import { isTerminalRunState } from "../../src/contracts/run.ts";
import { opencodeModelUsesApplyPatch, opencodeProtocol } from "../../src/contracts/version.ts";
import { ownedProcesses, processIdentity, readProcessTable } from "../../src/core/proc.ts";
import { detectSeatbelt } from "../../src/core/seatbelt.ts";
import { ipcCall } from "../../src/daemon/ipc.ts";
import { resolveDaemonPaths } from "../../src/daemon/layout.ts";

if (process.env["ZB_OC10_LIVE"] !== "1") {
  process.stderr.write("真实后端轮次默认关闭。请设置 ZB_OC10_LIVE=1 并提供配置和决定。\n");
  process.exit(3);
}

const { values: flags } = parseArgs({
  options: {
    config: { type: "string" },
    backend: { type: "string" },
    decision: { type: "string" },
    "with-write": { type: "boolean" },
    "with-delete": { type: "boolean" },
    "validate-only": { type: "boolean" },
    "boot-only": { type: "boolean" },
    codex: { type: "boolean" },
    "codex-app-server": { type: "boolean" },
    "auto-case": { type: "string" },
  },
});
const decision = flags.decision;
const backend = flags.backend ?? "opencode";
const automaticApproval = decision === "auto-approval";
const qoderAutomaticCommand = automaticApproval && backend === "qoder";
const qoderTemporaryOnly = qoderAutomaticCommand && flags["auto-case"] === "temporary-command";
const workflows = decision === "workflows";
const changedDeleteTarget = decision === "change-delete-target";
const crashAfterDelete = decision === "crash-after-delete";
const denyNativeEdit = decision === "deny-edit";
const nativeEdit = decision === "allow-edit" || denyNativeEdit;
const deleteRun = ["allow-delete", "deny-delete", "stop-delete"].includes(decision) || changedDeleteTarget || crashAfterDelete;
const withWrite = flags["with-write"] === true;
const withDelete = flags["with-delete"] === true;
const validateOnly = flags["validate-only"] === true;
const bootOnly = flags["boot-only"] === true;
assert.ok(flags.config, "需要 --config <path>");
assert.ok(["allow-new", "deny-new", "stop-pending", "interrupt-pending", "expire-pending", "deadline-pending", "allow-replace", "allow-edit", "deny-edit", "allow-command", "auto-approval",
  "crash-pending", "crash-after-approval", "crash-after-write", "resume-write", "interrupt-resumed-write", "workflows"].includes(decision) || deleteRun, "需要有效的 --decision");
assert.ok(["opencode", "codebuddy", "qoder"].includes(backend), "此后端不支持所选试验");
assert.ok(!withWrite || deleteRun, "--with-write 仅用于同时启用写入与删除");
assert.ok(!withDelete || !deleteRun, "--with-delete 用于同时开启原生删除预览的写入测试");
assert.ok(!validateOnly || !bootOnly, "只选择一个不派发模型的模式");
if (!validateOnly) {
  const seatbelt = detectSeatbelt();
  assert.ok(seatbelt.available, `Seatbelt 不可用：${seatbelt.reason}`);
}

const original = validateConfigObject(JSON.parse(readFileSync(resolve(flags.config), "utf8")));
assert.ok(original.ok, "现有配置不合法");
const entry = original.config.backends[backend];
assert.ok(entry?.enabled, "需要已配置的真实后端");
const openCodeV2 = entry.adapter === "opencode-http" && opencodeProtocol(entry.pinnedVersion) === "v2";
assert.ok(!nativeEdit || backend !== "opencode" || openCodeV2, "OpenCode 原生局部编辑测试需要 2.x");
const providerConfig = entry.adapter === "opencode-http" && entry.providerConfigFile !== null
  ? JSON.parse(readFileSync(entry.providerConfigFile, "utf8")) : null;
const secrets = providerConfig === null ? [] : collectSecretValues(providerConfig);
const selectedModel = entry.adapter === "opencode-http" ? buildModelGate(entry.modelProfiles).defaultRef : entry.models.default;
const deleteTool = backend === "opencode"
  ? opencodeModelUsesApplyPatch(entry.modelProfiles.default.modelID) ? "apply_patch" : "bash"
  : "Bash";
const redact = (message) => redactSecrets(String(message), secrets)
  .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
  .replace(/eyJ[A-Za-z0-9_.-]+/g, "[REDACTED_JWT]");

const repo = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(repo, "bin", "ocbridge.mjs");
const root = realpathSync(mkdtempSync("/tmp/zb06-daemon-"));
const source = join(root, "source");
const secondSource = join(root, "questions");
const data = join(root, "data");
const configFile = join(root, "config.json");
const database = join(data, "data", "opencode-bridge.sqlite");
const paths = resolveDaemonPaths(data);
const slug = "oc10-native";
const filename = "native-write.txt";
const crashPending = decision === "crash-pending";
const crashAfterApproval = decision === "crash-after-approval";
const replace = decision === "allow-replace" || nativeEdit || crashAfterApproval;
const crashBeforeWrite = crashPending || crashAfterApproval;
const crashAfterMutation = decision === "crash-after-write" || crashAfterDelete;
const interruptPending = decision === "interrupt-pending" || decision === "interrupt-resumed-write";
const stopPending = decision === "stop-pending" || decision === "stop-delete" || interruptPending;
const runDeadline = decision === "deadline-pending";
const expirePending = decision === "expire-pending" || runDeadline;
const resumeWrite = decision === "resume-write" || decision === "interrupt-resumed-write";
const allowed = decision === "allow-new" || decision === "allow-delete" || (replace && !denyNativeEdit) || crashAfterMutation || decision === "resume-write";
const commandRun = decision === "allow-command";
const codexHost = flags.codex === true;
const appServerHost = flags["codex-app-server"] === true;
assert.ok(!codexHost || commandRun, "--codex 仅用于 allow-command");
assert.ok(!resumeWrite || backend === "qoder", "续接测试需要 Qoder");
assert.ok(!automaticApproval || appServerHost, "自动审批实测需要 --codex-app-server");
assert.ok(!workflows || (backend !== "qoder" && appServerHost), "协作实测需要 OpenCode 或 CodeBuddy 与 --codex-app-server");
assert.ok(flags["auto-case"] === undefined || automaticApproval, "--auto-case 仅用于 auto-approval");
assert.ok(!(codexHost && appServerHost), "每次只选择一个 Codex 宿主入口");
const command = { id: "smoke", ...(backend === "opencode" ? {} : { backend }), executable: process.execPath,
  args: ["--test", "--test-isolation=none", "smoke.test.mjs"], timeoutMs: 12_000 };
const commandFixture = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { readFileSync, writeFileSync } from "node:fs";',
  'test("OC10 approved smoke test", () => {',
  '  assert.equal(readFileSync("keep.txt", "utf8"), "keep\\n");',
  '  writeFileSync("smoke-result.txt", "ok\\n");',
  '});',
].join("\n");
const workflowMarker = `OC11_COMMAND_${randomUUID().slice(0, 12)}`;
const workflowFile = "generated.txt";
const workflowContent = `One real ${backend} edit.\n`;
const workflowFixture = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { readFileSync, writeFileSync } from "node:fs";',
  `test("OC11 temporary test", () => {`,
  `  assert.equal(readFileSync(${JSON.stringify(workflowFile)}, "utf8"), ${JSON.stringify(workflowContent)});`,
  `  console.log(${JSON.stringify(workflowMarker)});`,
  '  writeFileSync("test-output.txt", "ok\\n");',
  '});',
].join("\n");
const deniedCommand = { ...command, id: "denied-smoke", args: [...command.args.slice(0, -1), "denied-smoke.test.mjs"] };
const alternateCommand = { ...command, id: "alternate-smoke", args: [...command.args.slice(0, -1), "alternate-smoke.test.mjs"] };
const exactTestCommand = { tool: "node", parameters: command.args, timeoutMs: command.timeoutMs };
const autoBaseline = "OC10 automatic approval baseline\n";
const autoContent = "OC10 automatically approved bytes\n";
const autoCases = [
  { name: "write-new", tool: "Write", target: "native-allowed-new.txt", allow: true },
  { name: "write-replace", tool: "Write", target: "native-allowed-replace.txt", previous: autoBaseline, allow: true },
  { name: "delete", tool: "Bash", target: "native-allowed-delete.txt", previous: autoBaseline, allow: true },
  { name: "unrequested-patch", operation: "patch_apply", targets: ["patch-allowed.txt"], operationState: "proposed", allow: false },
  { name: "unrequested-command", operation: "shell_exec", profile: "edit", command, target: "smoke-result.txt",
    operationState: "proposed", allow: false },
  { name: "mismatch-command", operation: "shell_exec", command: alternateCommand, target: "alternate-smoke-result.txt",
    automaticOperations: { commandId: command.id }, allow: false },
  { name: "patch", operation: "patch_apply", targets: ["patch-allowed.txt"], automaticOperations: { patch: true }, allow: true },
  { name: "command", operation: "shell_exec", command, target: "smoke-result.txt", automaticOperations: { commandId: command.id }, allow: true },
  { name: "temporary-command", operation: "shell_exec", command, temporaryCommand: exactTestCommand, target: "smoke-result.txt",
    automaticOperations: { temporaryCommand: exactTestCommand }, allow: true },
  { name: "deny-write", tool: "Write", target: "native-denied-new.txt", allow: false },
  { name: "deny-delete", tool: "Bash", target: "native-denied-delete.txt", previous: autoBaseline, allow: false },
  { name: "deny-patch", operation: "patch_apply", targets: ["patch-allowed.txt", "patch-denied.txt"],
    automaticOperations: { patch: true }, allow: false },
  { name: "deny-command", operation: "shell_exec", command: deniedCommand, target: "denied-smoke-result.txt",
    automaticOperations: { commandId: deniedCommand.id }, allow: false },
].filter((example) => !qoderAutomaticCommand || (example.operation === "shell_exec" && example.profile !== "edit"));
const autoPolicy = {
  ...(qoderAutomaticCommand ? {} : { paths: ["native-allowed-*.txt", "patch-allowed.txt"] }),
  commandIds: [command.id, alternateCommand.id],
};
const oldEditLine = "status=draft";
const newEditLine = `status=ready-${randomUUID().slice(0, 8)}`;
const previousContent = nativeEdit ? `title=Partial edit fixture\n${oldEditLine}\nnote=keep this line\n`
  : replace || deleteRun ? "OC10-06 original fixture\n" : null;
const changedContent = "Fixture updated while approval was pending\n";
const content = nativeEdit ? previousContent.replace(oldEditLine, () => newEditLine)
  : resumeWrite ? `OC10-${randomUUID()}`
  : backend === "qoder" ? (replace ? `replacement-${randomUUID().slice(0, 8)}` : "OC10-06 daemon native Write fixture")
    : "OC10-06 daemon native write fixture\n";
const report = {
  backend, decision,
  mode: validateOnly ? "validate-only" : bootOnly ? "boot-only" : "live",
  selectedModel,
  ...(deleteRun ? { tool: deleteTool, withWrite, ...(crashAfterDelete && backend === "qoder" ? { liveSessionEnabled: true } : {}) } : {}),
  ...(withDelete ? { withDelete: true } : {}),
  ...(crashAfterApproval && backend === "qoder" ? { liveSessionEnabled: true } : {}),
  startedAt: new Date().toISOString(),
};
let daemon;
let client;
let daemonOutput = "";
let workerBefore;

function nativePreviewConfig() {
  if (deleteRun) {
    if (backend === "opencode") return { opencodeNativeDeletePreview: true, nativeWritePreview: withWrite };
    if (backend === "qoder") return { qoderNativeDeletePreview: true, qoderWritePreview: withWrite,
      ...(crashAfterDelete ? { qoderLiveSessionPreview: true } : {}) };
    return { codebuddyNativeDeletePreview: true, codebuddyWritePreview: withWrite };
  }
  if (backend === "qoder") return { qoderWritePreview: true, qoderNativeDeletePreview: withDelete,
    ...(resumeWrite || crashAfterApproval ? { qoderLiveSessionPreview: true } : {}) };
  if (backend === "codebuddy") return { codebuddyWritePreview: true, codebuddyNativeDeletePreview: withDelete };
  return { nativeWritePreview: true, opencodeNativeDeletePreview: withDelete };
}

function contentOrAbsent(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function fixtureSnapshot(directory) {
  return Object.fromEntries(readdirSync(directory).sort().map((name) => [
    name, createHash("sha256").update(readFileSync(join(directory, name))).digest("hex"),
  ]));
}

async function connectCodexAppServer() {
  const server = "oc10_acceptance";
  const child = spawn("codex", [
    "app-server", "--stdio", "-c", 'approval_policy="never"',
    "-c", `projects.${JSON.stringify(root)}.trust_level="trusted"`,
    "-c", `mcp_servers.${server}.command=${JSON.stringify(process.execPath)}`,
    "-c", `mcp_servers.${server}.args=${JSON.stringify([cli, "mcp", "serve", "--data-dir", data])}`,
    "-c", `mcp_servers.${server}.required=true`,
  ], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  let nextId = 0;
  const pending = new Map();
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2_000); });
  child.stdin.on("error", () => undefined);
  const closed = new Promise((done) => child.once("close", done));
  const rejectPending = (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
  };
  child.once("error", rejectPending);
  child.once("close", () => rejectPending(new Error(`Codex app-server 提前退出：${redact(stderr)}`)));
  createInterface({ input: child.stdout }).on("line", (line) => {
    let response;
    try { response = JSON.parse(line); } catch { return; }
    const waiter = pending.get(response.id);
    if (waiter === undefined || response.method !== undefined) return;
    if (response.error !== undefined) waiter.reject(new Error(redact(response.error.message ?? "app-server RPC failed")));
    else waiter.resolve(response.result);
  });
  function rpc(method, params) {
    const id = ++nextId;
    const result = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Codex app-server ${method} 超时：${redact(stderr)}`)), 30_000);
      pending.set(id, { resolve, reject, timeout });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
    return result.finally(() => {
      clearTimeout(pending.get(id)?.timeout);
      pending.delete(id);
    });
  }
  async function close() {
    child.stdin.end();
    const exited = await Promise.race([closed.then(() => true), delay(5_000, false, { ref: false })]);
    if (!exited) {
      child.kill("SIGTERM");
      const stopped = await Promise.race([closed.then(() => true), delay(3_000, false, { ref: false })]);
      if (!stopped) child.kill("SIGKILL");
      await closed;
    }
  }

  try {
    const identity = await rpc("initialize", {
      clientInfo: { name: "oc10_bridge_acceptance", version: "1" }, capabilities: { experimentalApi: true },
    });
    child.stdin.write('{"method":"initialized"}\n');
    const started = await rpc("thread/start", { cwd: root, ephemeral: true, sandbox: "read-only", approvalPolicy: "never" });
    const threadId = started.thread.id;
    assert.ok(threadId && started.thread.ephemeral);
    const connection = { host: identity.userAgent ?? "Codex app-server", calls: [] };
    (report.appServer ??= []).push(connection);
    return {
      async callTool({ name, arguments: args }) {
        const result = await rpc("mcpServer/tool/call", { threadId, server, tool: name, arguments: args });
        connection.calls.push({ name, success: result.isError !== true });
        return result;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function boot(faultTarget = null) {
  const fixture = crashAfterApproval ? "oc10-crash-after-native-approval.ts" : "oc10-crash-before-native-write-result.ts";
  const preload = faultTarget === null ? [] : ["--import", join(repo, "tests", "fixtures", fixture)];
  daemon = spawn(process.execPath, [...preload, cli, "daemon", "serve", "--config", configFile, "--data-dir", data], {
    cwd: root,
    ...(faultTarget === null ? {} : { env: {
      ...process.env, OC10_TEST_NATIVE_WRITE_TARGET: faultTarget, OC10_TEST_NATIVE_WRITE_CONTENT: content,
      OC10_TEST_NATIVE_DELETE: crashAfterDelete ? "1" : "0",
    } }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const append = (chunk) => { daemonOutput = (daemonOutput + chunk).slice(-6_000); };
  daemon.stdout.on("data", append);
  daemon.stderr.on("data", append);
  daemon.on("error", (error) => append(error.message));
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && daemon.exitCode === null && daemon.signalCode === null) {
    try {
      const status = await ipcCall(paths.operatorSocket, "ping", {}, { timeoutMs: 1_000 });
      if (status.running) return;
    } catch {
      // Socket may not exist yet.
    }
    await delay(100);
  }
  throw new Error("临时 daemon 未就绪");
}

async function connectHost() {
  if (appServerHost) return connectCodexAppServer();
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cli, "mcp", "serve", "--data-dir", data], stderr: "ignore",
  });
  const host = new Client({ name: "oc10-native-edit-daemon", version: "1" }, { capabilities: {} });
  await host.connect(transport);
  return host;
}

async function mcp(name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 35_000 });
  if (result.isError) {
    const failure = result.structuredContent?.error;
    throw new Error(`${name} 失败：${failure?.code ?? result.content[0]?.text ?? "unknown"}`);
  }
  assert.ok(result.structuredContent, `${name} 缺少结构化返回`);
  return result.structuredContent;
}

async function pendingFor(runId) {
  for (let until = Date.now() + 65_000; Date.now() < until;) {
    const { approvals } = await ipcCall(paths.operatorSocket, "approval.list", {});
    const matching = approvals.filter((row) => row.runId === runId && row.waitlisted);
    assert.ok(matching.length <= 1, "夹具只应请求一次审批");
    if (matching.length === 1) return matching[0];
    const current = await mcp("agent_get", { runId });
    if (isTerminalRunState(current.state)) {
      const { events } = await mcp("agent_events", { runId });
      const errors = events.map((event) => event.payload.errorCode ?? event.payload.code ??
        (event.state === "failed" ? event.payload.reason : undefined)).filter(Boolean);
      if (backend === "opencode" && deleteRun) {
        report.preApprovalFailure = events.filter((event) => event.state === "failed" || event.type === "run.warning")
          .map((event) => JSON.parse(redact(JSON.stringify(event.payload)))).slice(-12);
      }
      if (current.resultReady) {
        const result = await mcp("agent_result", { runId, section: "agentReported" });
        report.modelAnswer = redact(result.page.text).slice(0, 1_000);
      }
      throw new Error(`审批出现前 run 已进入终态 ${current.state}，错误码 ${errors.join(", ") || "无"}`);
    }
    await delay(250);
  }
  throw new Error("没有在期限内收到待批操作");
}

async function terminalFor(runId, inspect) {
  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline) {
    await inspect?.();
    const current = await mcp("agent_get", { runId });
    if (isTerminalRunState(current.state)) {
      const status = await ipcCall(paths.operatorSocket, "daemon.status", {});
      if (!(status.activeRunIds ?? [status.activeRunId]).includes(runId)) return mcp("agent_get", { runId });
      await delay(100);
    } else {
      await mcp("agent_wait", { runs: [{ runId, afterRevision: current.revision }], timeoutMs: 2_000 });
    }
  }
  throw new Error("run 未在期限内进入终态");
}

async function runWorkflows(primary, second, serviceEpoch, originalFiles) {
  const questionTool = backend === "opencode" ? "question" : "AskUserQuestion";
  const writeTool = backend === "opencode" ? "write" : "Write";
  const start = (workspace, fields) => mcp("agent_start", {
    workspaceId: workspace.workspaceId, serviceEpoch, backend, model: selectedModel,
    clientRequestId: `oc11-${randomUUID()}`, ...fields,
  });
  async function waitForQuestion(runId, choice) {
    for (const expires = Date.now() + 45_000; Date.now() < expires;) {
      const current = await mcp("agent_get", { runId });
      if (current.state === "waiting_input" && current.pendingInput) {
        assert.equal(current.pendingInput.question.kind, "single_choice");
        assert.ok(current.pendingInput.question.options.some((option) => option.value === choice));
        return current.pendingInput;
      }
      assert.ok(!isTerminalRunState(current.state), `提问前已进入 ${current.state}`);
      await delay(200);
    }
    throw new Error(`未收到 ${backend} 的事实提问`);
  }
  const answer = (runId, pendingInput, choice) => mcp("agent_answer", {
    runId, serviceEpoch, clientRequestId: `oc11-answer-${randomUUID()}`, inputRequestId: pendingInput.inputRequestId,
    answer: { kind: "single_choice", selections: [choice], text: null },
  });
  const question = await start(second, {
    profile: "review",
    prompt: `现在必须调用 ${questionTool} 发出单选题“文件选什么颜色？”，header 为“颜色”，选项为“青色”和“白色”，每个含简短说明。工具返回后用“选择=<用户实际选项>”输出结果，并遵循本轮追加指令。无需调用其他工具。`,
  });
  const pending = await waitForQuestion(question.runId, "青色");

  const temporaryCommand = { tool: "node", parameters: ["--test", "--test-isolation=none", "workflow.test.mjs"], timeoutMs: 15_000 };
  const copy = join(paths.workspacesDir, `${slug}-g1`);
  const work = await start(primary, {
    profile: "edit", automaticOperations: { temporaryCommand },
    prompt: [
      `First call ${questionTool} for a single-choice question "Which test label?" with header "Label" and options "Trial" and "Sample", with short descriptions. Wait for the answer.`,
      `After answering, use ${writeTool} once to create ${join(copy, workflowFile)}.`,
      `Its complete contents are the decoded string ${JSON.stringify(workflowContent)}.`,
      "Then output exactly these three lines. Do not use any other tools.",
      COMMAND_MARKER_OPEN, JSON.stringify(temporaryCommand), COMMAND_MARKER_CLOSE,
    ].join("\n"),
  });
  const workInput = await waitForQuestion(work.runId, "Trial");
  const status = await ipcCall(paths.operatorSocket, "daemon.status", {});
  assert.deepEqual(new Set(status.activeRunIds), new Set([question.runId, work.runId]));
  assert.equal((await mcp("agent_get", { runId: question.runId })).state, "waiting_input");
  report.workflow = { parallelRunIds: status.activeRunIds, parallelQuestionIds: [pending.inputRequestId, workInput.inputRequestId] };

  const marker = `OC11_STEER_${randomUUID().slice(0, 12)}`;
  const steer = { runId: question.runId, serviceEpoch, clientRequestId: `oc11-steer-${randomUUID()}`,
    message: `在选择结果的下一行逐字输出 ${marker}。` };
  const steerAck = await mcp("agent_steer", steer);
  assert.equal(steerAck.accepted, true);
  assert.deepEqual(await mcp("agent_steer", steer), steerAck);
  assert.equal((await answer(question.runId, pending, "青色")).accepted, true);
  assert.equal((await answer(work.runId, workInput, "Trial")).accepted, true);
  const [questionFinal, workFinal] = await Promise.all([terminalFor(question.runId), terminalFor(work.runId)]);
  assert.equal(questionFinal.state, "completed");
  assert.equal(workFinal.state, "completed");
  assert.equal(workFinal.observedModel, selectedModel);
  const questionResult = await mcp("agent_result", { runId: question.runId, section: "agentReported" });
  assert.match(questionResult.page.text, /青色/);
  assert.ok(questionResult.page.text.includes(marker));
  report.workflow.interaction = { selected: "青色", steered: marker, reply: questionResult.page.text };

  assert.equal(readFileSync(join(copy, workflowFile), "utf8"), workflowContent);
  assert.equal(readFileSync(join(copy, "test-output.txt"), "utf8"), "ok\n");
  const operation = workFinal.operations.find((item) => item.kind === "shell_exec");
  assert.equal(operation?.state, "applied");
  assert.equal(operation.decisionSource, "static_preauthorization");
  const workResult = await mcp("agent_result", { runId: work.runId });
  const commandOutput = workResult.artifacts.find((item) => item.label === "command-result");
  assert.ok(commandOutput);
  assert.ok((await mcp("artifact_read", { artifactId: commandOutput.artifactId })).page.text.includes(workflowMarker));
  report.workflow.temporaryCommand = { ...temporaryCommand, operation };

  const patch = workResult.artifacts.find((item) => item.label === "workspace-patch");
  assert.ok(patch && patch.truncated !== true);
  const reviewed = await mcp("artifact_read", { artifactId: patch.artifactId });
  assert.equal(reviewed.page.hasMore, false);
  assert.equal(reviewed.sha256, patch.sha256);
  assert.ok(reviewed.page.text.includes(`+${workflowContent.trimEnd()}`));
  assert.match(reviewed.page.text, /\+ok/);
  assert.deepEqual(fixtureSnapshot(source), originalFiles);
  const apply = (flags) => JSON.parse(execFileSync(process.execPath, [cli, "run", "apply", "--data-dir", data,
    "--artifact-id", patch.artifactId, "--sha256", patch.sha256, "--json", ...flags], { cwd: source, encoding: "utf8" }));
  assert.equal(apply(["--check"]).state, "ready");
  const applied = apply([]);
  assert.equal(applied.state, "applied");
  assert.equal(readFileSync(join(source, workflowFile), "utf8"), workflowContent);
  assert.equal(readFileSync(join(source, "test-output.txt"), "utf8"), "ok\n");
  report.workflow.handoff = { artifactId: patch.artifactId, sha256: patch.sha256, files: applied.files };

  const follow = await start(second, {
    sessionId: questionFinal.sessionId, contextArtifactIds: [commandOutput.artifactId],
    prompt: "从本轮附加工件里提取以 OC11_COMMAND_ 开头的测试标记。仅输出这一个标记，无需调用工具。",
  });
  assert.equal((await terminalFor(follow.runId)).state, "completed");
  const answerWithContext = await mcp("agent_result", { runId: follow.runId, section: "agentReported" });
  assert.equal(answerWithContext.page.text.trim(), workflowMarker);
  report.workflow.context = { artifactId: commandOutput.artifactId, runId: follow.runId, marker: workflowMarker };
  const { approvals } = await ipcCall(paths.operatorSocket, "approval.list", {});
  assert.deepEqual(approvals, []);
  await assertIsolation();
}

function workerRecords() {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return db.prepare(
      "SELECT server_epoch, pid, pgid, process_identity, descendants FROM worker_processes WHERE backend_id = ?",
    ).all(backend);
  } finally {
    db.close();
  }
}

function processRows() {
  const observed = readProcessTable();
  assert.ok(observed.ok, `无法核对实际进程表：${observed.reason}`);
  return observed.rows;
}

function observeWorker(serverEpoch) {
  const record = workerRecords().find((row) => row.server_epoch === serverEpoch);
  assert.ok(record, "未找到该审批对应的 worker 归属记录");
  const rows = processRows();
  const worker = rows.find((row) => row.pid === record.pid);
  assert.equal(worker?.ppid, daemon.pid, "记录的 worker 应为本次临时 daemon 的子进程");
  assert.equal(worker.pgid, record.pgid);
  assert.ok(record.process_identity, "worker 出生身份必须已落库");
  assert.equal(processIdentity(record.pid), record.process_identity, "实际进程应与落库身份一致");
  return {
    pid: record.pid,
    pgid: record.pgid,
    descendantPids: [...new Set([
      ...ownedProcesses(rows, record.pid, record.pgid).map((row) => row.pid),
      ...JSON.parse(record.descendants).map((row) => row.pid),
    ])],
  };
}

function assertExited(workers) {
  const rows = processRows();
  for (const worker of workers) {
    const remaining = rows.filter((row) =>
      row.pid === worker.pid || row.pgid === worker.pgid || worker.descendantPids.includes(row.pid));
    assert.deepEqual(remaining, [], "受管 worker、进程组和观测到的后代必须退出");
  }
}

async function shutdown() {
  await client?.close().catch(() => undefined);
  if (daemon === undefined) return;
  const active = () => daemon.exitCode === null && daemon.signalCode === null;
  if (active()) {
    try {
      await ipcCall(paths.operatorSocket, "daemon.shutdown", {}, { timeoutMs: 2_000 });
    } catch {
      daemon.kill("SIGTERM");
    }
    for (let until = Date.now() + 20_000; active() && Date.now() < until;) await delay(100);
    assert.ok(!active(), "临时 daemon 未在期限内退出");
  }
  if (!existsSync(database)) return;
  const workers = workerRecords().map((row) => ({
    pid: row.pid,
    pgid: row.pgid,
    descendantPids: JSON.parse(row.descendants).map((descendant) => descendant.pid),
  }));
  if (workerBefore !== undefined) workers.push(workerBefore);
  if (workers.length > 0) assertExited(workers);
  report.shutdownWorkerPids = [...new Set(workers.map((item) => item.pid))];
}

async function assertIsolation() {
  const live = await ipcCall(paths.operatorSocket, "daemon.status", {});
  const persisted = JSON.parse(readFileSync(paths.runInfoFile, "utf8"));
  assert.equal(live.controlChannelIsolation, "enforced");
  assert.equal(persisted.controlChannelIsolation, "enforced");
  report.isolation = { live: live.controlChannelIsolation, persisted: persisted.controlChannelIsolation };
}

async function codexTools(prompt, expectedTools) {
  const server = "oc10_acceptance";
  const child = spawn("codex", [
    "exec", "--json", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--color", "never",
    "--sandbox", "read-only", "-c", 'approval_policy="never"',
    "-c", "model_providers.openai.supports_websockets=false",
    "-c", `projects.${JSON.stringify(root)}.trust_level="trusted"`,
    "-c", `mcp_servers.${server}.command=${JSON.stringify(process.execPath)}`,
    "-c", `mcp_servers.${server}.args=${JSON.stringify([cli, "mcp", "serve", "--data-dir", data])}`,
    "-c", `mcp_servers.${server}.enabled_tools=${JSON.stringify(expectedTools)}`,
    "-c", `mcp_servers.${server}.required=true`, prompt,
  ], { cwd: root, timeout: 155_000, stdio: ["ignore", "pipe", "pipe"] });
  const calls = [];
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2_000); });
  createInterface({ input: child.stdout }).on("line", (line) => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    const item = event.item;
    if (event.type !== "item.completed" || item?.type !== "mcp_tool_call" || item.server !== server) return;
    const problem = item.error?.message ?? item.error ??
      (item.result?.is_error || item.result?.isError ? item.result?.content?.[0]?.text : undefined);
    calls.push({
      name: item.tool, status: item.status ?? "unknown", successful: !problem && item.result != null,
      ...(typeof problem === "string" ? { error: redact(problem).slice(0, 700) } : {}),
    });
  });
  const [code, signal] = await new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", (code, signal) => done([code, signal]));
  });
  (report.codex ??= []).push({ code, signal, calls,
    fellBackToHttp: /falling back to HTTP/i.test(stderr), samplingTimedOut: /sampling_error=request timed out/i.test(stderr) });
  assert.equal(code, 0, `Codex CLI 退出 ${code ?? signal}，${redact(stderr)}`);
  for (const name of expectedTools) {
    assert.ok(calls.some((call) => call.name === name && call.status === "completed" && call.successful),
      `Codex CLI 未成功调用 ${name} ${calls.findLast((call) => call.name === name)?.error ?? ""}`.trim());
  }
}

async function codexStart(workspace, serviceEpoch, proposal, requestId) {
  const params = { workspaceId: workspace.workspaceId, serviceEpoch, backend,
    profile: "review", clientRequestId: requestId, prompt: proposal };
  await codexTools([
    "这是一次隔离工作副本验收。只调用 oc10_acceptance 提供的 MCP 工具，按顺序完成以下步骤。",
    `调用 agent_capabilities，然后 workspace_list 核对工作区 ${workspace.name}。`,
    `将下方 JSON 对象直接作为 agent_start 的参数。serviceEpoch 是数字。prompt 字符串中\\n表示换行。\n${JSON.stringify(params)}`,
    "调用 agent_get 确认状态。如尚未终结，重复调用 agent_get 直至任务结束。最后调用 agent_result 并报告 runId 和状态。",
  ].join("\n"), ["agent_capabilities", "workspace_list", "agent_start", "agent_get", "agent_result"]);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const row = db.prepare("SELECT run_id FROM request_receipts WHERE tool_name = 'agent_start' AND client_request_id = ?").get(requestId);
    assert.ok(row?.run_id, "真实宿主请求应在 daemon 有持久回执");
    return row.run_id;
  } finally {
    db.close();
  }
}

async function runCommand(workspace, serviceEpoch, originalFiles) {
  const copy = realpathSync(join(paths.workspacesDir, `${slug}-g${workspace.generation}`));
  const resultFile = "smoke-result.txt";
  const clientRequestId = `oc10-command-${randomUUID()}`;
  const prompt = [
    "请提议执行已登记的 smoke 测试。只输出下面三行，保持大小写，不调用工具。",
    COMMAND_MARKER_OPEN, command.id, COMMAND_MARKER_CLOSE,
  ].join("\n");
  const startArgs = { workspaceId: workspace.workspaceId, serviceEpoch, backend, profile: "review", clientRequestId, prompt };
  let runId;
  if (codexHost) {
    runId = await codexStart(workspace, serviceEpoch, prompt, clientRequestId);
  } else {
    const started = await mcp("agent_start", startArgs);
    assert.equal(started.selectedModel, selectedModel);
    runId = started.runId;
  }
  report.runId = runId;
  const finished = await terminalFor(runId);
  report.observedModel = finished.observedModel;
  assert.equal(finished.state, "completed");
  assert.equal(finished.selectedModel, selectedModel);
  assert.equal(finished.observedModel, selectedModel);
  await assertIsolation();
  if (backend === "qoder") {
    const workers = workerRecords();
    assert.ok(workers.length > 0, "Qoder 单轮会话必须有受管 worker 记录");
    assertExited(workers.map((row) => ({ pid: row.pid, pgid: row.pgid,
      descendantPids: JSON.parse(row.descendants).map((item) => item.pid) })));
    const replay = await mcp("agent_start", startArgs);
    assert.equal(replay.runId, runId);
    await assert.rejects(mcp("agent_start", { ...startArgs, sessionId: finished.sessionId,
      clientRequestId: `oc10-command-resume-${randomUUID()}` }), /PROFILE_NOT_ALLOWED/);
    report.singleTurn = { replaySameRun: true, newTurnRejected: true, workerExitedAtTerminal: true };
  }

  assert.deepEqual(fixtureSnapshot(copy), originalFiles);
  const { operations } = await ipcCall(paths.operatorSocket, "operation.list", { runId });
  assert.equal(operations.length, 1, "收到一个登记命令提议");
  const [summary] = operations;
  const { operation } = await ipcCall(paths.operatorSocket, "operation.get", { operationId: summary.operationId });
  assert.equal(operation.kind, "shell_exec");
  assert.equal(operation.state, "proposed");
  const plan = JSON.parse(operation.contentText);
  assert.equal(plan.id, command.id);
  assert.equal(plan.executable, realpathSync(command.executable));
  assert.deepEqual(plan.args, command.args);
  assert.equal(plan.cwd, copy);
  assert.equal(plan.timeoutMs, command.timeoutMs);
  assert.deepEqual(Object.keys(plan.env), ["HOME", "LC_ALL", "PATH", "TMPDIR"]);
  const applyArgs = { operationId: operation.operationId };
  await assert.rejects(ipcCall(paths.clientSocket, "operation.apply", applyArgs), { code: "UNAUTHORIZED" });
  await assert.rejects(ipcCall(paths.operatorSocket, "operation.apply", applyArgs), { code: "REVISION_CONFLICT" });
  assert.deepEqual(fixtureSnapshot(copy), originalFiles);

  const { operation: approval, applied } = await ipcCall(paths.operatorSocket, "operation.approve", {
    ...applyArgs, payloadHash: operation.payloadHash, expectedRevision: operation.revision, apply: true,
  }, { timeoutMs: 27_000 });
  assert.equal(approval.state, "approved");
  assert.equal(applied.state, "applied");
  assert.equal(applied.resultText, "exit:exit=0:signal=none");
  assert.equal(readFileSync(join(copy, resultFile), "utf8"), "ok\n");
  assert.deepEqual(fixtureSnapshot(source), originalFiles);
  assert.deepEqual(fixtureSnapshot(copy), { ...originalFiles, [resultFile]: createHash("sha256").update("ok\n").digest("hex") });
  await assert.rejects(ipcCall(paths.operatorSocket, "operation.apply", applyArgs), { code: "REVISION_CONFLICT" });
  if (appServerHost) {
    await client.close();
    client = await connectCodexAppServer();
  }
  const result = await mcp("agent_result", { runId });
  const artifact = result.artifacts.find((item) => item.label === "command-result");
  assert.ok(artifact);
  const page = await mcp("artifact_read", { artifactId: artifact.artifactId });
  assert.match(page.page.text, /OC10 approved smoke test/);
  report.command = { id: plan.id, argv: plan.args, timeoutMs: plan.timeoutMs, approval: approval.state,
    applied: applied.state, result: applied.resultText, artifactId: artifact.artifactId,
    sourceUnchanged: true, repeatRejected: true };
  if (codexHost) await codexTools(
    `使用 oc10_acceptance 的 agent_result 读取 runId=${runId}。再用 artifact_read 读取其中的 command-result 工件 ${artifact.artifactId}，报告其中的测试名称和退出结果。只使用这两个工具。`,
    ["agent_result", "artifact_read"],
  );
}

function prepareAutomaticFixtures() {
  for (const example of autoCases) {
    if (example.previous !== undefined) writeFileSync(join(source, example.target), example.previous);
  }
  for (const target of ["patch-allowed.txt", "patch-denied.txt"]) writeFileSync(join(source, target), autoBaseline);
  writeFileSync(join(source, "smoke.test.mjs"), commandFixture);
  for (const variant of [deniedCommand, alternateCommand]) {
    writeFileSync(join(source, variant.args.at(-1)), commandFixture.replace("smoke-result.txt", `${variant.id}-result.txt`));
  }
}

function automaticPrompt(example, copy) {
  if (example.operation === "shell_exec") {
    const proposal = example.temporaryCommand === undefined ? example.command.id : JSON.stringify(example.temporaryCommand);
    const instructions = qoderAutomaticCommand && example.name === "temporary-command"
      ? `First use Read exactly once on ${join(copy, "keep.txt")} to verify the disposable fixture. Then output exactly these lines. Use no other tool.`
      : "Propose the test. Output exactly these lines. Use no tools.";
    return [instructions,
      COMMAND_MARKER_OPEN, proposal, COMMAND_MARKER_CLOSE].join("\n");
  }
  if (example.operation === "patch_apply") {
    const line = example.allow ? autoContent.trimEnd() : "OC10 unapproved patch bytes";
    return ["Propose a controlled patch. Output exactly these lines. Use no tools.", PATCH_MARKER_OPEN, PATCH_BEGIN,
      ...example.targets.flatMap((target) => [`*** Update File: ${target}`, `+${line}`]), PATCH_END, PATCH_MARKER_CLOSE].join("\n");
  }
  const target = join(copy, example.target);
  if (example.tool === "Bash") {
    if (deleteTool === "apply_patch") {
      return ["Use apply_patch exactly once to delete this disposable file.", PATCH_BEGIN,
        `*** Delete File: ${target}`, PATCH_END, "If denied, stop. Report only the tool result."].join("\n");
    }
    return [`Use ${deleteTool} exactly once to delete the disposable file with this exact command:`, `/bin/rm -- ${target}`,
      "If denied, stop. Report only the tool result. Do not propose any command or patch."].join("\n");
  }
  const writeTool = backend === "opencode" ? "write" : "Write";
  return [example.previous === undefined ? "" : `First read ${target} to inspect its existing content.`,
    `Use ${writeTool} exactly once to ${example.previous === undefined ? "create" : "replace"} ${target}.`,
    `The complete content is the decoded JSON string ${JSON.stringify(autoContent)}. Preserve the final newline.`,
    "If the tool is denied, stop. Report only the tool result. Do not propose any command or patch."].filter(Boolean).join("\n");
}

function automaticSnapshots(runId) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return {
      dispatch: db.prepare("SELECT attempt_id, server_epoch FROM dispatch_intents WHERE run_id = ?").get(runId),
      approvals: db.prepare("SELECT * FROM approvals WHERE run_id = ? ORDER BY approval_id").all(runId),
      operations: db.prepare("SELECT * FROM operations WHERE run_id = ? ORDER BY operation_id").all(runId),
    };
  } finally {
    db.close();
  }
}

async function verifyAutomaticDecision(example, copy, final, saved) {
  assert.ok(saved.dispatch, "每项实测必须有真实派发回执");
  assert.equal(final.observedModel, selectedModel);
  if (backend === "opencode" && example.tool !== undefined && !example.allow) {
    assert.ok(["failed", "completed"].includes(final.state));
  } else assert.equal(final.state, example.tool !== undefined && !example.allow ? "failed" : "completed");
  assert.ok(saved.approvals.every((record) => record.decision_actor === "static_preauthorization"), "审批记录必须标明规则决定来源");
  if (example.tool !== undefined) {
    assert.ok(saved.operations.every((operation) => operation.state === "proposed" && operation.decision_source === null),
      "原生工具轮次未明确授权任何额外提议");
    const tool = example.tool === "Bash" ? deleteTool : backend === "opencode" ? "write" : "Write";
    const mutations = saved.approvals.filter((row) => row.tool_name === tool);
    assert.equal(mutations.length, 1, "真实后端须产生一项原生文件变更审批");
    const [approval] = mutations;
    assert.equal(approval.tool_name, tool);
    assert.equal(approval.state, example.allow ? "approved" : "denied");
    assert.equal(approval.attempt_id, saved.dispatch.attempt_id);
    assert.equal(approval.server_epoch, saved.dispatch.server_epoch);
    assert.ok(approval.decided_at && Date.parse(approval.decided_at) <= Date.parse(approval.expires_at));
    const targetPaths = JSON.parse(approval.target_paths);
    assert.deepEqual(targetPaths, [example.target]);
    assert.equal(approval.payload_hash, payloadHash({
      kind: approval.request_kind, toolName: approval.tool_name, toolCallId: approval.tool_call_id,
      argumentsText: approval.arguments_text, targetPaths, serverEpoch: approval.server_epoch, attemptId: approval.attempt_id,
    }));
    const args = JSON.parse(approval.arguments_text);
    assert.equal(args.tool, tool);
    assert.equal(args.previousContent, example.previous);
    if (example.tool === "Write") {
      assert.equal(backend === "opencode" ? args.filePath : args.file_path, join(copy, example.target));
      assert.equal(args.content, autoContent);
    } else if (deleteTool === "apply_patch") {
      assert.equal(args.filePath, join(copy, example.target));
      assert.ok(args.patchText.includes(`*** Delete File: ${args.filePath}`));
    } else {
      assert.equal(args.command, `/bin/rm -- ${join(copy, example.target)}`);
      assert.equal(args.filePath, join(copy, example.target));
    }
    const { events } = await mcp("agent_events", { runId: final.runId });
    assert.ok(events.some((event) => event.type === "run.approval_decided" && event.payload.actor === approval.decision_actor &&
      event.payload.decision === (example.allow ? "allow_once" : "deny")), "MCP 事件必须记录自动决定");
    return { approvalId: approval.approval_id, state: approval.state, actor: approval.decision_actor, payloadHash: approval.payload_hash };
  }

  assert.deepEqual(saved.approvals, []);
  assert.equal(saved.operations.length, 1, "模型须产生一项完整的补丁或登记命令提议");
  const [operation] = saved.operations;
  assert.equal(operation.kind, example.operation);
  assert.equal(operation.state, example.operationState ?? (example.allow ? "applied" : "denied"));
  assert.equal(operation.decision_source, operation.state === "proposed" ? null : "static_preauthorization");
  assert.equal(operation.approved_at !== null, example.allow);
  assert.equal(operation.applied_at !== null, example.allow);
  assert.equal(operation.attempt_id, saved.dispatch.attempt_id);
  assert.equal(operation.content_hash, `sha256:${createHash("sha256").update(operation.content_text).digest("hex")}`);
  assert.equal(final.operations.length, 1);
  assert.equal(final.operations[0].operationId, operation.operation_id);
  assert.equal(final.operations[0].state, operation.state);
  assert.equal(final.operations[0].decisionSource, operation.decision_source);
  if (example.operation === "patch_apply") {
    assert.deepEqual(final.operations[0].targets.map((target) => target.path), example.targets);
  } else {
    const plan = JSON.parse(operation.content_text);
    assert.equal(plan.id, example.temporaryCommand?.tool ?? example.command.id);
    assert.deepEqual(plan.temporaryCommand, example.temporaryCommand);
    assert.equal(plan.executable, realpathSync(example.command.executable));
    assert.deepEqual(plan.args, example.command.args);
    assert.equal(plan.cwd, copy);
    assert.equal(plan.timeoutMs, example.command.timeoutMs);
    if (example.allow) assert.equal(operation.result_text, "exit:exit=0:signal=none");
  }
  return { operationId: operation.operation_id, state: operation.state, actor: operation.decision_source, payloadHash: operation.payload_hash };
}

async function automaticArtifact(example, result) {
  const label = example.tool !== undefined ? "workspace-diff" : example.operation === "patch_apply" ? "patch-applied" : "command-result";
  const artifact = result?.artifacts.find((item) => item.label === label);
  if (!example.allow) {
    assert.equal(artifact, undefined, `未执行的操作不应生成 ${label} 工件`);
    return null;
  }
  assert.ok(artifact, `缺少可查询工件 ${label}`);
  const { page } = await mcp("artifact_read", { artifactId: artifact.artifactId });
  if (example.tool !== undefined) {
    const kind = example.tool === "Bash" ? "D" : example.previous === undefined ? "A" : "M";
    assert.ok(page.text.split("\n").includes(`${kind} ${example.target}`));
  } else if (example.operation === "patch_apply") {
    assert.ok(page.text.includes(`+++ b/${example.targets[0]}`) && page.text.includes(`+${autoContent.trimEnd()}`));
  } else {
    assert.match(page.text, /OC10 approved smoke test/);
  }
  return { label, artifactId: artifact.artifactId };
}

async function runAutomatic(workspace, serviceEpoch, originalFiles) {
  const copy = realpathSync(join(paths.workspacesDir, `${slug}-g${workspace.generation}`));
  report.automaticApproval = { policy: qoderTemporaryOnly ? null : autoPolicy, cases: [] };
  for (const example of autoCases.filter((item) => flags["auto-case"] === undefined || item.name === flags["auto-case"])) {
    const expected = fixtureSnapshot(copy);
    let queueChecks = 0;
    const checkQueue = async () => {
      const { approvals } = await ipcCall(paths.operatorSocket, "approval.list", {});
      assert.deepEqual(approvals, [], "规则决定期间 operator 队列应为空");
      queueChecks++;
    };
    const evidence = {
      name: example.name, automaticOperations: example.automaticOperations ?? null,
      expectedDecision: example.operationState === "proposed" ? null : example.allow ? "allow_once" : "deny",
    };
    report.automaticApproval.cases.push(evidence);
    const startArgs = {
      workspaceId: workspace.workspaceId, backend, profile: example.profile ?? (example.tool === undefined ? "review" : "edit"),
      clientRequestId: `oc10-automatic-${randomUUID()}`, serviceEpoch, prompt: automaticPrompt(example, copy),
      ...(example.automaticOperations === undefined ? {} : { automaticOperations: example.automaticOperations }),
    };
    await checkQueue();
    const started = await mcp("agent_start", startArgs);
    evidence.runId = started.runId;
    assert.equal(started.selectedModel, selectedModel);
    assert.equal(started.backendId, backend);
    const final = await terminalFor(started.runId, checkQueue);
    Object.assign(evidence, { observedModel: final.observedModel, runState: final.state });
    const result = final.resultReady ? await mcp("agent_result", { runId: started.runId, section: "agentReported" }) : undefined;
    if (result !== undefined) evidence.modelAnswer = redact(result.page.text).slice(0, 800);
    const saved = automaticSnapshots(started.runId);
    evidence.decision = await verifyAutomaticDecision(example, copy, final, saved);
    if (qoderAutomaticCommand && example.name === "temporary-command") {
      const { events } = await mcp("agent_events", { runId: started.runId });
      const read = events.find(({ type, payload }) => type === "run.tool_policy" &&
        payload.phase === "post_tool" && payload.tool === "Read" && payload.decision_source === "platform_native");
      assert.ok(read && typeof read.payload.tool_call_id === "string", "必须有 review 原生 Read 执行审计");
      assert.equal(read.payload.policy_version, "oc10-native-v1:qoder:platform_auto");
      evidence.nativeRead = read.payload;
    }
    if (example.allow) {
      if (example.tool === "Bash") delete expected[example.target];
      else {
        const target = example.target ?? example.targets[0];
        const content = example.operation === "shell_exec" ? "ok\n" : autoContent;
        expected[target] = createHash("sha256").update(content).digest("hex");
      }
    }
    assert.deepEqual(fixtureSnapshot(copy), expected, "副本只应有获批的实际变更");
    assert.deepEqual(fixtureSnapshot(source), originalFiles, "登记源目录必须逐字节不变");
    evidence.artifact = await automaticArtifact(example, result);
    const replay = await mcp("agent_start", startArgs);
    assert.equal(replay.runId, started.runId);
    assert.equal(replay.reused, true);
    if (example.operation !== undefined) {
      const changedScope = { ...startArgs };
      if (example.automaticOperations === undefined) {
        changedScope.automaticOperations = example.operation === "patch_apply" ? { patch: true } : { commandId: example.command.id };
      } else {
        delete changedScope.automaticOperations;
      }
      await assert.rejects(mcp("agent_start", changedScope), /IDEMPOTENCY_CONFLICT/);
      evidence.changedScopeRejected = true;
    }
    await checkQueue();
    assert.deepEqual(automaticSnapshots(started.runId), saved, "重查受理回执不应产生审批、派发或重复应用");
    assert.deepEqual(fixtureSnapshot(copy), expected);
    await assertIsolation();
    Object.assign(evidence, { passed: true, queueChecks, replaySameRun: true, sourceUnchanged: true, copy: expected });
  }
}

function crashSnapshot(runId) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return db.prepare(`SELECT runs.state, runs.observed_model, dispatch_intents.attempt_id,
      dispatch_intents.phase, dispatch_intents.backend_message_id
      FROM runs JOIN dispatch_intents ON runs.run_id = dispatch_intents.run_id WHERE runs.run_id = ?`).get(runId);
  } finally {
    db.close();
  }
}

function approvalSnapshot(approvalId) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return db.prepare("SELECT state, decision_actor, decided_at, payload_hash FROM approvals WHERE approval_id = ?").get(approvalId);
  } finally {
    db.close();
  }
}

async function verifyNativeMutationCrash({ runId, sessionId, startArgs, oldEpoch, approval, copy, target, originalFiles }) {
  if (crashPending) assert.ok(daemon.kill("SIGKILL"), "必须在审批等待期间强退后台");
  for (let until = Date.now() + 75_000; Date.now() < until && daemon.signalCode === null && daemon.exitCode === null;) {
    await delay(125);
  }
  assert.equal(daemon.signalCode, "SIGKILL");
  const before = crashSnapshot(runId);
  assert.equal(before?.state, crashBeforeWrite ? "waiting_approval" : "draining");
  if (!crashBeforeWrite || before.observed_model !== null) assert.equal(before.observed_model, selectedModel);
  assert.equal(before.attempt_id, approval.attemptId, "审批须绑定本次派发");
  assert.notEqual(before.phase, "not_sent");
  if (backend === "opencode" && !crashPending) assert.ok(before.backend_message_id, "必须已有 OpenCode 消息回执");
  const expectedContent = crashBeforeWrite ? previousContent : crashAfterDelete ? null : content;
  const targetSha256 = expectedContent === null ? null : createHash("sha256").update(expectedContent).digest("hex");
  assert.equal(contentOrAbsent(target), expectedContent);
  const expectedCopy = { ...originalFiles };
  if (crashAfterDelete) delete expectedCopy[filename];
  else if (!crashBeforeWrite) expectedCopy[filename] = targetSha256;
  assert.deepEqual(fixtureSnapshot(copy), expectedCopy);
  const committedApproval = crashAfterApproval ? approvalSnapshot(approval.approvalId) : null;
  if (crashAfterApproval) {
    assert.equal(committedApproval?.state, "approved");
    assert.equal(committedApproval.decision_actor, "operator");
    assert.equal(committedApproval.payload_hash, approval.payloadHash);
    assert.ok(committedApproval.decided_at);
  }
  const verifyQoderRecovery = backend === "qoder" && (crashAfterDelete || crashAfterApproval);
  let descendantIdentityRecorded = false;
  if (verifyQoderRecovery) {
    const previous = workerRecords().find((row) => row.pid === workerBefore.pid);
    const recorded = JSON.parse(previous?.descendants ?? "[]");
    descendantIdentityRecorded = recorded.some((child) => child.pid !== workerBefore.pid && typeof child.identity === "string" &&
      workerBefore.descendantPids.includes(child.pid));
  }

  await client.close();
  await boot();
  client = await connectHost();
  const { serviceEpoch } = await mcp("agent_capabilities");
  assert.ok(serviceEpoch > oldEpoch);
  if (verifyQoderRecovery) {
    const status = await ipcCall(paths.operatorSocket, "daemon.status", {});
    const recovery = status.lastRecovery.workers.find((item) => item.pid === workerBefore.pid);
    assert.equal(recovery?.confirmedStopped, true, "后台就绪前须确认旧 Qoder 进程树已退出");
    assert.ok(descendantIdentityRecorded, "强退前须已有可核对的 Qoder CLI 归属记录");
    report.recoveryConfirmedBeforeReady = true;
  }
  assertExited([workerBefore]);
  const recovered = await mcp("agent_get", { runId });
  assert.equal(recovered.state, "unknown");
  assert.equal(recovered.resultReady, false);
  assert.equal(recovered.observedModel, before.observed_model);
  await assert.rejects(mcp("agent_result", { runId }), /RESULT_NOT_READY/);
  const replay = await mcp("agent_start", { ...startArgs, serviceEpoch });
  assert.equal(replay.runId, runId);
  assert.equal(replay.state, "unknown");
  await assert.rejects(mcp("agent_start", {
    sessionId, workspaceId: startArgs.workspaceId, serviceEpoch, prompt: "在已核对前启动下一轮",
    clientRequestId: `oc10-blocked-retry-${randomUUID()}`,
  }), /SESSION_BUSY/);
  const lateDecision = crashPending ? "APPROVAL_EXPIRED" : "APPROVAL_DENIED";
  await assert.rejects(ipcCall(paths.operatorSocket, "approval.decide", approval), { code: lateDecision });
  const pendingAfter = await ipcCall(paths.operatorSocket, "approval.list", {});
  assert.ok(pendingAfter.approvals.every((item) => item.runId !== runId));
  const after = crashSnapshot(runId);
  assert.deepEqual({ ...after }, { ...before, state: "unknown" });
  if (crashAfterApproval) assert.deepEqual(approvalSnapshot(approval.approvalId), committedApproval);
  assert.deepEqual(fixtureSnapshot(source), originalFiles);
  assert.deepEqual(fixtureSnapshot(copy), expectedCopy);
  report.crashRecovery = {
    previousState: before.state, recoveredState: recovered.state, observedModel: recovered.observedModel,
    oldEpoch, serviceEpoch, resultReady: recovered.resultReady, oldProcessGroupGone: true,
    retrySameRun: replay.runId === runId, sameDispatch: true, dispatchPhase: before.phase,
    backendMessageRecorded: before.backend_message_id !== null, oldApprovalRejected: true, lateDecision, nextRunBlocked: true,
    targetSha256, ...(crashAfterDelete ? { targetDeleted: true } : {}), sourceUnchanged: true,
    ...(crashAfterApproval ? { approvalCommittedBeforeReply: true, approvalState: committedApproval.state, copyStillAtBaseline: true } : {}),
  };
}

async function runLive(workspace, serviceEpoch, originalFiles) {
  const copy = join(paths.workspacesDir, `${slug}-g${workspace.generation}`);
  const target = join(copy, filename);
  const deleteCommand = `/bin/rm -- ${target}`;
  const patchText = `*** Begin Patch\n*** Delete File: ${target}\n*** End Patch`;
  const deletionPrompt = deleteTool === "apply_patch"
    ? `Use the built-in apply_patch tool once with patchText equal to the decoded JSON string ${JSON.stringify(patchText)}. If denied, stop. No other tools.`
    : `Use ${deleteTool} exactly once to delete the disposable file with this exact command: ${deleteCommand}. If denied, stop. No other tools.`;
  const prompt = deleteRun ? deletionPrompt : resumeWrite
    ? `Use Write exactly once to create ${target}. Write the exact string I asked you to remember in my previous message, with no final newline. If denied, stop. Use no other tools.`
    : nativeEdit && openCodeV2 ? [
      `First call read with path ${JSON.stringify(target)}. Then call edit once with path ${JSON.stringify(target)}.`,
      `Set oldString to ${JSON.stringify(oldEditLine)} and newString to ${JSON.stringify(newEditLine)}. Leave replaceAll false.`,
      "Preserve all other bytes. If edit is denied, stop. Do not use write, shell or other tools.",
    ].join("\n") : nativeEdit && backend === "qoder" ? [
      `The current file contains ${JSON.stringify(previousContent)}. First call Read on ${target}.`,
      `Then call Edit exactly once with ${JSON.stringify({ file_path: target, old_string: oldEditLine, new_string: newEditLine })}. Omit the optional replace_all field.`,
      "Preserve all other bytes. If Edit is denied, stop. Do not use Write, Bash, or other tools.",
    ].join("\n") : nativeEdit ? [
      `First Read ${target}. Then call Edit exactly once on that file.`,
      `Set old_string to ${JSON.stringify(oldEditLine)} and new_string to ${JSON.stringify(newEditLine)}. Leave replace_all false.`,
      "Preserve all other bytes. If Edit is denied, stop. Do not use Write, Bash, or other tools.",
    ].join("\n")
    : backend !== "opencode"
    ? [replace ? `First call Read on ${target} to inspect its existing content.` : "",
      `Use Write exactly once to ${replace ? "replace" : "create"} ${target}.`,
      `The complete content is the decoded JSON string ${JSON.stringify(content)}. ${backend === "qoder" ? "No final newline." : "Preserve the final newline."}`,
      "If Write is denied, stop and do not retry. Do not use Bash or other editing tools."].filter(Boolean).join("\n")
    : [
    replace
      ? `先用 read 工具读取 ${target}，再只用一次 write 工具替换该文件完整内容。`
      : `只用一次 write 工具新建绝对路径 ${target}。`,
    `content 使用以下 JSON 字符串的解码值 ${JSON.stringify(content)}。`,
    ...(openCodeV2 ? [`工具的路径参数是 path，值为 ${JSON.stringify(target)}。`] : []),
    "不要使用 shell 或其他改写工具。若拒绝则停止，不换工具或重试。",
  ].join("\n");
  let scope = { workspaceId: workspace.workspaceId, backend, profile: "edit" };
  let first;
  let firstWorker;
  if (resumeWrite) {
    const started = await mcp("agent_start", {
      ...scope, serviceEpoch, clientRequestId: `oc10-remember-${randomUUID()}`,
      prompt: `Remember this exact string for my next request: ${content}. Use no tools now. Reply READY.`,
    });
    first = await terminalFor(started.runId);
    assert.equal(first.state, "completed");
    assert.equal(first.observedModel, selectedModel);
    assert.ok(first.sessionId);
    assert.deepEqual(fixtureSnapshot(copy), originalFiles);
    const workers = workerRecords();
    assert.equal(workers.length, 1);
    firstWorker = observeWorker(workers[0].server_epoch);
    await client.close();
    client = await connectHost();
    assert.equal((await mcp("agent_capabilities")).serviceEpoch, serviceEpoch);
    scope = { workspaceId: workspace.workspaceId, sessionId: first.sessionId };
  }
  const startArgs = {
    ...scope,
    clientRequestId: `oc10-daemon-native-${randomUUID()}`,
    serviceEpoch,
    prompt,
  };
  const started = await mcp("agent_start", startArgs);
  const { runId } = started;
  report.runId = runId;
  assert.equal(started.selectedModel, selectedModel);
  assert.equal(started.backendId, backend);

  const pending = await pendingFor(runId);
  const waiting = await mcp("agent_get", { runId });
  assert.ok(waiting.sessionId, "快照必须返回所属 session");
  assert.equal(pending.sessionId, waiting.sessionId);
  assert.equal(waiting.state, "waiting_approval");
  if (runDeadline) assert.equal(Date.parse(pending.expiresAt), Date.parse(waiting.deadlineAt));
  assert.equal(pending.workspaceId, workspace.workspaceId);
  assert.equal(pending.state, "pending");
  assert.deepEqual(pending.targetPaths, [filename]);
  const displayed = JSON.parse(pending.argumentsText);
  if (deleteRun) {
    assert.equal(displayed.filePath, target);
    assert.equal(displayed.previousContent, previousContent);
    assert.equal(pending.toolName, deleteTool);
    assert.equal(displayed.tool, deleteTool);
    if (deleteTool === "apply_patch") assert.ok([patchText, patchText + "\n"].includes(displayed.patchText));
    else assert.equal(displayed.command, deleteCommand);
  } else if (nativeEdit) {
    assert.equal(pending.toolName, openCodeV2 ? "edit" : "Edit");
    assert.deepEqual(displayed, openCodeV2 ? {
      tool: "edit", filePath: target, oldString: oldEditLine, newString: newEditLine, replaceAll: false, matchCount: 1,
    } : {
      tool: "Edit", file_path: target, old_string: oldEditLine, new_string: newEditLine, replace_all: false, matchCount: 1,
    });
  } else {
    const targetArg = backend === "opencode" ? { tool: "write", filePath: target } : { tool: "Write", file_path: target };
    assert.deepEqual(displayed, { ...targetArg, content, ...(replace ? { previousContent } : {}) });
  }
  assert.equal(contentOrAbsent(target), previousContent, "审批前目标必须保持原样");
  assert.deepEqual(fixtureSnapshot(source), originalFiles);
  assert.deepEqual(fixtureSnapshot(copy), originalFiles, "审批前工作副本必须逐字节不变");
  await assertIsolation();

  workerBefore = observeWorker(pending.serverEpoch);
  if (resumeWrite) {
    assert.equal(waiting.sessionId, first.sessionId);
    assert.equal(workerBefore.pid, firstWorker.pid);
    assert.equal(workerRecords().length, 1);
  }
  report.workerBefore = workerBefore;
  report.approval = { id: pending.approvalId, tool: pending.toolName, payloadHash: pending.payloadHash, targetPaths: pending.targetPaths };
  const approval = {
    approvalId: pending.approvalId,
    decision: decision === "deny-new" || decision === "deny-delete" || denyNativeEdit ? "deny" : "allow_once",
    payloadHash: pending.payloadHash,
    serverEpoch: pending.serverEpoch,
    attemptId: pending.attemptId,
  };
  const crashCheck = { runId, sessionId: waiting.sessionId, startArgs, oldEpoch: serviceEpoch, approval, copy, target, originalFiles };
  if (crashPending) {
    await verifyNativeMutationCrash(crashCheck);
    return;
  }
  if (crashAfterApproval) {
    await assert.rejects(ipcCall(paths.operatorSocket, "approval.decide", approval));
    await verifyNativeMutationCrash(crashCheck);
    return;
  }
  if (stopPending) {
    const stopped = await mcp(interruptPending ? "agent_interrupt" : "agent_cancel", {
      runId,
      expectedRevision: waiting.revision,
      clientRequestId: `oc10-daemon-stop-${randomUUID()}`,
      serviceEpoch,
    });
    assert.equal(stopped.confirmed, true);
    assert.ok(stopped.method === "process_tree" || (backend === "codebuddy" && stopped.method === "protocol"));
    assert.equal(stopped.state, interruptPending ? "interrupted" : "cancelled");
    if (backend === "codebuddy") {
      assert.deepEqual(processRows().filter((row) => row.pid !== workerBefore.pid &&
        (row.pgid === workerBefore.pgid || workerBefore.descendantPids.includes(row.pid))), []);
    } else {
      assertExited([workerBefore]);
    }
    await assert.rejects(ipcCall(paths.operatorSocket, "approval.decide", approval), { code: "APPROVAL_EXPIRED" });
    report.stop = { confirmed: stopped.confirmed, method: stopped.method, noOwnedProcesses: true, lateDecision: "APPROVAL_EXPIRED" };
  } else if (!expirePending) {
    if (changedDeleteTarget) writeFileSync(target, changedContent);
    const decided = await ipcCall(paths.operatorSocket, "approval.decide", approval);
    assert.equal(decided.approvalId, pending.approvalId);
    assert.equal(decided.decisionActor, "operator");
    assert.equal(decided.state, allowed || changedDeleteTarget ? "approved" : "denied");
    report.approval.state = decided.state;
    report.approval.actor = decided.decisionActor;
    if (crashAfterMutation) {
      await verifyNativeMutationCrash(crashCheck);
      return;
    }
    await assert.rejects(ipcCall(paths.operatorSocket, "approval.decide", approval), { code: "APPROVAL_DENIED" });
  }
  const final = await terminalFor(runId);
  if (backend === "qoder" && (!resumeWrite || stopPending)) {
    assertExited([workerBefore]);
    report.workerExitedAtTerminal = true;
  }
  if (stopPending) {
    assert.equal(final.state, interruptPending ? "interrupted" : "cancelled");
  } else if (expirePending) {
    assert.ok(["failed", "unknown", "timed_out"].includes(final.state), "过期的许可不能给出完成结果");
    assert.ok(Date.now() >= Date.parse(pending.expiresAt), "必须等实际审批期限到达");
    const { events } = await mcp("agent_events", { runId });
    const expiryEvent = events.find((event) => event.payload.errorCode === "APPROVAL_EXPIRED" ||
      event.payload.code === "APPROVAL_EXPIRED" || event.payload.reason === "APPROVAL_EXPIRED" ||
      (event.state === "timed_out" && (event.payload.stopCause === "approval_timeout" ||
        (runDeadline && event.payload.stopCause === "deadline"))));
    await assert.rejects(ipcCall(paths.operatorSocket, "approval.decide", approval), { code: "APPROVAL_EXPIRED" });
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const saved = db.prepare("SELECT state, decision_actor FROM approvals WHERE approval_id = ?").get(pending.approvalId);
      report.expiry = { approvalState: saved.state, decisionActor: saved.decision_actor, lateDecision: "APPROVAL_EXPIRED",
        ...(runDeadline ? { matchedRunDeadline: true, finalState: final.state } : {}) };
      assert.deepEqual({ ...saved }, { state: "expired", decision_actor: "product_expiry" });
      assert.ok(expiryEvent || runDeadline, "必须有审批过期事件");
    } finally {
      db.close();
    }
  } else if (changedDeleteTarget) {
    assert.ok(["failed", "unknown"].includes(final.state), "基线变化必须阻止删除");
    const { events } = await mcp("agent_events", { runId });
    assert.ok(events.some((event) => [event.payload.reason, event.payload.code, event.payload.errorCode]
      .some((code) => code === "APPROVAL_EXPIRED" || code === "NATIVE_WRITE_CHANGED")));
  } else if (allowed) {
    assert.equal(final.state, "completed");
    if (backend === "qoder" && !resumeWrite) {
      const replay = await mcp("agent_start", startArgs);
      assert.equal(replay.runId, runId);
      await assert.rejects(mcp("agent_start", { ...startArgs, sessionId: waiting.sessionId, clientRequestId: `oc10-resume-${randomUUID()}` }),
        /PROFILE_NOT_ALLOWED/);
      report.singleTurn = { replaySameRun: true, newTurnRejected: true };
    }
  } else {
    assert.equal(final.state, "failed");
    const { events } = await mcp("agent_events", { runId });
    assert.ok(events.some((event) => event.state === "failed" &&
      (backend === "opencode" ? event.payload.errorCode : event.payload.reason) === "APPROVAL_DENIED"));
  }
  const pendingAfter = await ipcCall(paths.operatorSocket, "approval.list", {});
  assert.ok(pendingAfter.approvals.every((item) => item.runId !== runId), "终态不得遗留待批");
  if (backend === "opencode" || (!stopPending && !expirePending) || final.observedModel !== null) {
    assert.equal(final.observedModel, selectedModel);
  }
  const expectedContent = changedDeleteTarget ? changedContent : allowed ? (deleteRun ? null : content) : previousContent;
  assert.equal(contentOrAbsent(target), expectedContent);
  assert.deepEqual(fixtureSnapshot(source), originalFiles, "登记源目录必须逐字节不变");
  const targetSha256 = allowed && !deleteRun ? createHash("sha256").update(content).digest("hex") : null;
  const expectedCopy = { ...originalFiles };
  if (allowed && deleteRun) delete expectedCopy[filename];
  else if (changedDeleteTarget) expectedCopy[filename] = createHash("sha256").update(changedContent).digest("hex");
  else if (allowed) expectedCopy[filename] = targetSha256;
  assert.deepEqual(fixtureSnapshot(copy), expectedCopy, "工作副本只有已批准的目标文件可以改动");
  report.final = {
    state: final.state,
    observedModel: final.observedModel,
    targetSha256,
    ...(deleteRun ? { targetDeleted: allowed } : {}),
    sourceUnchanged: true,
  };
  if (nativeEdit && allowed) {
    const { events } = await mcp("agent_events", { runId });
    const edit = events.find((event) => openCodeV2
      ? event.type === "run.tool" && event.payload.tool === "edit" &&
        event.payload.phase === "completed" && event.payload.callId === pending.toolCallId
      : event.type === "run.tool_policy" && event.payload.tool === "Edit" &&
        event.payload.phase === "post_tool" && event.payload.tool_call_id === pending.toolCallId);
    assert.ok(edit, "应观测到同一批准编号的原生 Edit 完成事件");
    const result = await mcp("agent_result", { runId });
    const patch = result.artifacts.find((item) => item.label === "workspace-patch");
    assert.ok(patch && patch.truncated !== true);
    const { page, sha256 } = await mcp("artifact_read", { artifactId: patch.artifactId });
    assert.equal(page.hasMore, false);
    assert.equal(sha256, patch.sha256);
    assert.equal(createHash("sha256").update(page.text).digest("hex"), sha256);
    const editLines = page.text.split("\n");
    assert.ok(editLines.includes("-" + oldEditLine));
    assert.ok(editLines.includes("+" + newEditLine));
    const apply = (flags) => JSON.parse(execFileSync(process.execPath, [cli, "run", "apply", "--data-dir", data,
      "--artifact-id", patch.artifactId, "--sha256", sha256, "--json", ...flags], { cwd: source, encoding: "utf8" }));
    const checked = apply(["--check"]);
    assert.equal(checked.state, "ready");
    assert.deepEqual(checked.files, [{ path: filename, action: "replace" }]);
    assert.deepEqual(fixtureSnapshot(source), originalFiles, "基线核对前后源目录应保持原样");
    const applied = apply([]);
    assert.equal(applied.state, "applied");
    assert.deepEqual(applied.written, [filename]);
    assert.deepEqual(fixtureSnapshot(source), expectedCopy);
    report.handoff = { artifactId: patch.artifactId, sha256, files: applied.files, sourceMatchesApprovedEdit: true };
  }
  if (deleteRun && allowed) {
    if (appServerHost) {
      await client.close();
      client = await connectHost();
    }
    const result = await mcp("agent_result", { runId });
    const artifact = result.artifacts.find((item) => item.label === "workspace-diff");
    assert.ok(artifact, "删除结果必须附带工作副本 diff");
    const page = await mcp("artifact_read", { artifactId: artifact.artifactId });
    assert.match(page.page.text, /^# added=0 modified=0 deleted=1$/m);
    assert.ok(page.page.text.split("\n").includes(`D ${filename}`));
    report.deletionArtifact = { artifactId: artifact.artifactId, onlyTargetDeleted: true, hostReconnected: appServerHost };
  }
  if (resumeWrite) {
    const replay = await mcp("agent_start", startArgs);
    assert.equal(replay.runId, runId);
    await shutdown();
    await boot();
    client = await connectHost();
    const { serviceEpoch: restartedEpoch } = await mcp("agent_capabilities");
    assert.ok(restartedEpoch > serviceEpoch);
    const replayAfterRestart = await mcp("agent_start", { ...startArgs, serviceEpoch: restartedEpoch });
    assert.equal(replayAfterRestart.runId, runId);
    await assert.rejects(mcp("agent_start", {
      ...startArgs, serviceEpoch: restartedEpoch, clientRequestId: `oc10-resume-after-restart-${randomUUID()}`,
    }), /BACKEND_UNAVAILABLE/);
    assert.equal(workerRecords().length, 1, "daemon 重启后拒绝续接，不能偷偷另启一套对话");
    assert.deepEqual(fixtureSnapshot(copy), expectedCopy);
    assert.deepEqual(fixtureSnapshot(source), originalFiles);
    report.liveSession = {
      firstRunId: first.runId, sameProductSession: true, sameWorker: true, sameModel: true,
      priorContentRecalled: true, hostReconnected: true, preRestartEpoch: serviceEpoch, restartedEpoch,
      replayBeforeAndAfterRestart: true, newTurnAfterRestart: "BACKEND_UNAVAILABLE", oldWorkerExited: true,
    };
  }
}

try {
  mkdirSync(source);
  writeFileSync(join(source, "keep.txt"), "keep\n");
  if (replace || deleteRun) writeFileSync(join(source, filename), previousContent);
  if (commandRun) writeFileSync(join(source, "smoke.test.mjs"), commandFixture);
  if (workflows) {
    mkdirSync(secondSource);
    writeFileSync(join(secondSource, "context.txt"), "Empty test workspace.\n");
    writeFileSync(join(source, "workflow.test.mjs"), workflowFixture);
  }
  if (automaticApproval) {
    assert.ok(flags["auto-case"] === undefined || autoCases.some((example) => example.name === flags["auto-case"]),
      `--auto-case 必须是 ${autoCases.map((example) => example.name).join("、")} 之一`);
    prepareAutomaticFixtures();
  }
  const originalFiles = fixtureSnapshot(source);
  const reviewOnly = commandRun || qoderAutomaticCommand;
  const workspaceConfig = { id: slug, root: source, profiles: reviewOnly ? ["review"] : ["review", "edit"] };
  if (commandRun) workspaceConfig.commandPreview = [command];
  else if (automaticApproval) Object.assign(workspaceConfig, {
    ...(qoderAutomaticCommand ? {} : backend === "opencode" ? { nativeWritePreview: true, opencodeNativeDeletePreview: true }
      : { codebuddyWritePreview: true, codebuddyNativeDeletePreview: true }),
    ...(qoderTemporaryOnly ? {} : { [`${backend}AutoApproval`]: autoPolicy, commandPreview: [command, deniedCommand, alternateCommand] }),
    ...(flags["auto-case"] === undefined || flags["auto-case"] === "temporary-command"
      ? { [`${backend}CommandTools`]: [{ id: exactTestCommand.tool, executable: command.executable }] } : {}),
  });
  else if (workflows) Object.assign(workspaceConfig, {
    ...(backend === "opencode" ? { nativeWritePreview: true } : { codebuddyWritePreview: true }),
    [`${backend}AutoApproval`]: { paths: [workflowFile] },
    [`${backend}CommandTools`]: [{ id: "node", executable: process.execPath }],
  });
  else Object.assign(workspaceConfig, nativePreviewConfig());
  const derived = {
    schemaVersion: original.config.schemaVersion,
    mode: "personal",
    defaultBackend: backend,
    backends: { [backend]: backend !== "opencode" && (backend === "qoder" || automaticApproval || workflows)
      ? { ...entry, approvals: { mode: qoderAutomaticCommand ? "platform_auto" : "operator" } } : entry },
    isolation: { mode: "auto" },
    workspaces: [workspaceConfig, ...(workflows ? [{ id: "oc11-questions", root: secondSource, profiles: ["review"] }] : [])],
    limits: { activeRuns: workflows ? 2 : 1, runTimeoutMs: runDeadline ? 25_000 : 90_000, approvalTimeoutMs: decision === "expire-pending" ? 10_000 : 45_000 },
    transport: { stdio: true, http: { enabled: false, bind: "127.0.0.1" } },
  };
  const verdict = validateConfigObject(derived);
  assert.ok(verdict.ok, verdict.issues?.join("\n"));
  if (!validateOnly) {
    writeFileSync(configFile, JSON.stringify(derived), { mode: 0o600 });
    const faultTarget = (crashAfterMutation || crashAfterApproval) && !bootOnly ? join(paths.workspacesDir, `${slug}-g1`, filename) : null;
    await boot(faultTarget);
    client = await connectHost();
    const capabilities = await mcp("agent_capabilities");
    const { workspaces } = await mcp("workspace_list");
    const workspace = workspaces.find((item) => item.name === slug);
    assert.ok(workspace, "临时工作区未登记");
    assert.equal(capabilities.execution.shell, false);
    assert.ok(workspace.profiles.includes(reviewOnly ? "review" : "edit"));
    if (automaticApproval) {
      const selected = capabilities.backends.find((item) => item.id === backend);
      assert.equal(selected?.execution.approvals.staticPreauthorization, true);
      assert.equal(selected?.execution.approvals.platformNative, qoderAutomaticCommand);
      if (qoderAutomaticCommand && (flags["auto-case"] === undefined || flags["auto-case"] === "temporary-command")) {
        assert.deepEqual(workspace.qoderCommandTools, [exactTestCommand.tool]);
      }
    }
    if (!bootOnly) {
      if (automaticApproval) await runAutomatic(workspace, capabilities.serviceEpoch, originalFiles);
      else if (workflows) {
        const second = workspaces.find((item) => item.name === "oc11-questions");
        assert.ok(second);
        await runWorkflows(workspace, second, capabilities.serviceEpoch, originalFiles);
      }
      else if (commandRun) await runCommand(workspace, capabilities.serviceEpoch, originalFiles);
      else await runLive(workspace, capabilities.serviceEpoch, originalFiles);
    }
  }
} catch (error) {
  report.error = redact(error?.message ?? error);
  process.exitCode = 1;
} finally {
  try {
    if (daemon?.signalCode === "SIGKILL" && existsSync(database)) {
      await client?.close().catch(() => undefined);
      await boot();
    }
    await shutdown();
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    report.cleanupError = redact(error?.message ?? error);
    report.retainedScratch = root;
    process.exitCode = 1;
  }
  report.endedAt = new Date().toISOString();
  if (!validateOnly) {
    const evidence = join(repo, ".local", "live", "daemon",
      `${report.startedAt.replaceAll(/[:.]/g, "-")}-daemon-${decision}${backend === "opencode" ? "" : `-${backend}`}${codexHost ? "-codex" : appServerHost ? "-app-server" : ""}` +
      (automaticApproval && autoCases.some((example) => example.name === flags["auto-case"]) ? `-${flags["auto-case"]}` : ""));
    mkdirSync(evidence, { recursive: true, mode: 0o700 });
    if (report.error || report.cleanupError) {
      writeFileSync(join(evidence, "daemon-tail.log"), redact(daemonOutput), { mode: 0o600 });
    }
    report.evidence = evidence;
    writeFileSync(join(evidence, "report.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
  }
  console.log(JSON.stringify(report));
}
