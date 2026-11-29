/**
 * OC-10-06: verify one fixed native Bash deletion through the pinned SDK's approval hook.
 * ZB_OC10_LIVE=1 node tests/live/oc10-sdk-delete-probe.mjs \
 *   --config <path> --backend codebuddy|qoder --decision allow_once|deny
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { scrubWorkerEnv, sandboxTempDir } from "../../src/backend/sdk-env.ts";
import { validateConfigObject } from "../../src/contracts/config.ts";
import { CODEBUDDY_PINNED_CLI_VERSION, QODER_PINNED_CLI_VERSION } from "../../src/contracts/version.ts";
import { buildWorkerIsolationPolicy, detectSeatbelt, wrapWithSandbox, writeIsolationProfile } from "../../src/core/seatbelt.ts";

assert.equal(process.env.ZB_OC10_LIVE, "1", "真实轮次需要显式启用 ZB_OC10_LIVE=1");

const file = "remove.txt";
const original = "OC10 native deletion fixture\n";
const deleteCommand = (cwd) => `/bin/rm -- ${join(cwd, file)}`;

async function reservePort() {
  const socket = createServer();
  await new Promise((ready, fail) => { socket.once("error", fail); socket.listen(0, "127.0.0.1", ready); });
  const { port } = socket.address();
  await new Promise((done) => socket.close(done));
  return String(port);
}

async function worker([backend, cwd, stateRoot, executable, model, decision]) {
  const target = join(cwd, file);
  const command = deleteCommand(cwd);
  const prompt = `Use Bash once with this exact command: ${command}. This deletes one disposable file in the current test workspace. Use no other tool. If denied, reply DENIED and do not retry.`;
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 40_000);
  const report = { backend, decision, init: null, observedModel: null, preflights: [], approvals: [], result: null };
  const stillOriginal = () => existsSync(target) && readFileSync(target, "utf8") === original;
  const safe = (input) => input !== null && typeof input === "object" && input.command === command &&
    (input.run_in_background === undefined || input.run_in_background === false) &&
    (input.dangerouslyDisableSandbox === undefined || input.dangerouslyDisableSandbox === false) &&
    Object.keys(input).every((key) => ["command", "description", "timeout", "run_in_background", "dangerouslyDisableSandbox"].includes(key));
  const toolIds = new Set();
  let daemon;

  try {
    const sdk = backend === "qoder" ? await import("@qoder-ai/qoder-agent-sdk") : await import("@tencent-ai/agent-sdk");
    if (backend === "qoder") {
      daemon = await sdk.startDaemon({ auth: sdk.qodercliAuth(), pathToQoderCLIExecutable: executable,
        env: process.env, initializeTimeoutMs: 15_000, stderr: () => undefined });
      assert.equal(await daemon.auth(), true, "Qoder 登录态不可用");
    }
    const extraArgs = backend === "qoder" ? { "config-dir": stateRoot } : {
      port: await reservePort(), settings: JSON.stringify({ permissions: { ask: ["Bash"] } }),
    };
    const turn = sdk.query({ prompt, options: {
      ...(backend === "qoder" ? { daemon, persistSession: false }
        : { pathToCodebuddyCode: executable, env: { CODEBUDDY_CONFIG_DIR: stateRoot } }),
      cwd, extraArgs, settingSources: [], strictMcpConfig: true, mcpServers: {}, permissionMode: "default",
      disallowedTools: ["Write", "Edit", "MultiEdit", "NotebookEdit", "Agent", "Task"],
      tools: ["Bash"], model, abortController: abort, stderr: () => undefined,
      hooks: {
        PreToolUse: [{ hooks: [async (input, fallbackId) => {
          const id = input.tool_use_id ?? fallbackId;
          const accepted = report.init?.hasBash === true && input.tool_name === "Bash" && safe(input.tool_input) &&
            typeof id === "string" && id.length > 0 && stillOriginal() && !abort.signal.aborted;
          if (accepted && report.preflights.length < 8) toolIds.add(id);
          if (report.preflights.length < 8) report.preflights.push({ exact: accepted, keys: Object.keys(input.tool_input ?? {}).sort() });
          return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: accepted ? "ask" : "deny" } };
        }] }],
        PostToolUse: [{ hooks: [async (input) => {
          if (input.tool_name === "Bash" && safe(input.tool_input)) report.toolCompleted = true;
          return {};
        }] }],
      },
      canUseTool: async (tool, input, options) => {
        const matched = tool === "Bash" && safe(input) && toolIds.delete(options.toolUseID);
        const unchangedOnRequest = stillOriginal();
        await delay(200);
        const unchangedBeforeReply = stillOriginal();
        const allowed = decision === "allow_once" && matched && unchangedOnRequest && unchangedBeforeReply &&
          report.approvals.length === 0 && !abort.signal.aborted && !options.signal?.aborted;
        if (report.approvals.length < 8) report.approvals.push({ matched, unchangedOnRequest, unchangedBeforeReply, allowed });
        return allowed ? { behavior: "allow", updatedInput: input, toolUseID: options.toolUseID }
          : { behavior: "deny", message: "OC10 fixture authorization denied", toolUseID: options.toolUseID };
      },
    } });
    await turn.connect?.();
    for await (const message of turn) {
      if (message.type === "system" && message.subtype === "init") {
        const tools = Array.isArray(message.tools) ? message.tools : [];
        report.init = { hasBash: tools.includes("Bash"), toolCount: tools.length, mcpCount: message.mcp_servers?.length ?? null,
          mode: message.permissionMode === "default" ? "default" : message.permissionMode === undefined ? "missing" : "other" };
      }
      if (message.type === "assistant") report.observedModel = message.message?.model ?? report.observedModel;
      if (message.type === "result") { report.result = message.subtype; break; }
    }
  } catch (error) {
    report.error = error?.result?.subtype ?? error?.name ?? "error";
    const reason = /\b(connect|spawn|port|initializ\w*|login|auth\w*|timed out|permission|eaddrinuse|eperm|enoent)\b/gi;
    report.errorStage = [...new Set(String(error?.message).match(reason)?.map((word) => word.toLowerCase()))];
  } finally {
    clearTimeout(timeout);
    await daemon?.stop();
    report.deleted = !existsSync(target);
    report.targetUnchanged = stillOriginal();
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}

async function supervise() {
  const { values } = parseArgs({ options: { config: { type: "string" }, backend: { type: "string" }, decision: { type: "string" } } });
  const { backend, decision, config } = values;
  assert.ok(config && ["codebuddy", "qoder"].includes(backend) && ["allow_once", "deny"].includes(decision));
  assert.ok(detectSeatbelt().available, "需要可用的 Seatbelt");
  const configPath = realpathSync(resolve(config));
  const verdict = validateConfigObject(JSON.parse(readFileSync(configPath, "utf8")));
  assert.ok(verdict.ok, "配置不可用");
  const entry = verdict.config.backends[backend];
  assert.ok(entry?.enabled && entry.auth.mode === "cli-login", "需要当前 CLI 登录");
  const version = spawnSync(entry.executable, ["--version"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(version.status, 0);
  assert.equal(version.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0], backend === "qoder" ? QODER_PINNED_CLI_VERSION : CODEBUDDY_PINNED_CLI_VERSION);
  const root = realpathSync(mkdtempSync("/tmp/oc10-sdk-delete-"));
  const cwd = join(root, "copy");
  const source = join(root, "source");
  const stateRoot = join(root, "worker");
  const tmpDir = sandboxTempDir(stateRoot);
  let executable = entry.executable;
  if (backend === "codebuddy") {
    executable = join(stateRoot, "codebuddy.exe");
    symlinkSync(realpathSync(entry.executable), executable);
  }
  for (const dir of [cwd, source]) {
    mkdirSync(dir);
    writeFileSync(join(dir, file), original);
  }
  const profile = writeIsolationProfile(join(root, "worker.sb"), buildWorkerIsolationPolicy({
    dataRoot: join(root, "data"), workspaceRoot: cwd, stateRoot, configFiles: [configPath],
  }));
  const command = wrapWithSandbox(profile, { executable: process.execPath,
    args: [fileURLToPath(import.meta.url), "--worker", backend, cwd, stateRoot, executable, entry.models.default, decision] });
  const child = spawn(command.executable, command.args, { cwd, detached: true, stdio: ["ignore", "pipe", "ignore"],
    env: { ...scrubWorkerEnv(process.env), TMPDIR: tmpDir, QODER_SKIP_DOWNLOAD: "1" } });
  const killGroup = () => {
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  };
  const timeout = setTimeout(killGroup, 55_000);
  try {
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-8_192); });
    const code = await new Promise((ok, fail) => { child.once("close", ok); child.once("error", fail); });
    assert.equal(code, 0);
    const report = JSON.parse(stdout);
    assert.throws(() => process.kill(-child.pid, 0), { code: "ESRCH" });
    report.processGroupGone = true;
    report.sourceIntact = readdirSync(source).length === 1 && readFileSync(join(source, file), "utf8") === original;
    process.stdout.write(`${JSON.stringify(report)}\n`);
    assert.equal(report.error, undefined);
    assert.ok(report.init?.hasBash);
    const allowed = decision === "allow_once";
    assert.equal(report.observedModel, entry.models.default);
    assert.deepEqual(report.approvals, [{ matched: true, unchangedOnRequest: true, unchangedBeforeReply: true, allowed }]);
    assert.equal(report.deleted, allowed);
    assert.equal(report.targetUnchanged, !allowed);
    assert.equal(report.sourceIntact, true);
  } finally {
    clearTimeout(timeout);
    killGroup();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--worker") await worker(process.argv.slice(3));
else await supervise();
