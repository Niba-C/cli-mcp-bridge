/**
 * OC-10-03 真实三后端闭环（手工执行，默认拒绝）。
 *
 * 目的：验收任务书 §3 OC-10-03「三个后端各完成 生成提议 → 人工批准 → 临时副本变化 → 可读 diff」。
 * 这里用的是**产品路径**：真实 daemon + MCP gateway + 真实后端，不是另写探针。
 *
 * 用法
 * ----
 *   ZB_OC10_LIVE=1 node tests/live/oc10-patch-live.mjs \
 *     --config ~/.zbridge/config.json \
 *     --backend codebuddy
 *
 * 参数：
 *   --config   已有的 daemon 配置（含真实后端与凭据）。脚本**只读取 backends 段**，
 *              把 workspace 换成临时副本、limits/transport 换成固定值，另存到临时目录（0600）。
 *              因此不会动你的真实项目，也不会把凭据写进证据。
 *   --backend  opencode | codebuddy | qoder
 *   --model    可选；省略时用该后端配置里的 default profile
 *   --isolation       临时启用 Seatbelt，实际轮次完成后验证实时与落盘隔离状态
 *   --delete          验证受控补丁删除，Qoder 隔离轮使用已支持的单轮 review
 *   --validate-only  只校验派生配置（workspace root／后端／limits），不启 daemon、不调模型
 *   --boot-only      启 daemon、登记工作区、看能力表，就停；**不派发模型**
 *   --keep     保留临时目录（默认成功即删）
 *
 * 断言（失败即非 0 退出）：
 *   1. run 正常 completed，且**提议阶段目标文件一个字节都没变**；
 *   2. operator 能看到 1 条 proposed，正文含补丁块，contentBytes > 0；
 *   3. 批准并应用后 state=applied，目标文件内容等于模型提议的完整新内容；
 *   4. 未涉及的文件、以及工作副本之外的文件都不变；
 *   5. patch-applied 工件里有 `## diff` 与 `-旧行` / `+新行`（可读 diff，不是只有路径摘要）。
 *
 * 单次运行只花 1 次模型调用。不写任何 token、JWT、cookie 到证据文件。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PATCH_BEGIN, PATCH_END, PATCH_MARKER_CLOSE, PATCH_MARKER_OPEN } from "../../src/contracts/patch.ts";
import { detectSeatbelt } from "../../src/core/seatbelt.ts";
import { ipcCall } from "../../src/daemon/ipc.ts";
import { resolveDaemonPaths } from "../../src/daemon/layout.ts";

if (process.env["ZB_OC10_LIVE"] !== "1") {
  process.stderr.write(
    [
      "拒绝执行：真实后端调用默认关闭。",
      "设置 ZB_OC10_LIVE=1 并传入 --config 与 --backend 才会真正调用模型（每次 1 次调用）。",
      "离线验证请用：npm run test:unit / test:integration。",
      "",
    ].join("\n"),
  );
  process.exit(3);
}

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (argv[index + 1] ?? fallback);
};
const backend = flag("backend");
const configPath = flag("config");
const keep = argv.includes("--keep");
const bootOnly = argv.includes("--boot-only");
const validateOnly = argv.includes("--validate-only");
const isolation = argv.includes("--isolation");
const deleteFile = argv.includes("--delete");
assert.ok(["opencode", "codebuddy", "qoder"].includes(backend), "--backend 必须是 opencode／codebuddy／qoder");
assert.ok(typeof configPath === "string" && configPath.length > 0, "必须用 --config 指定含真实后端的 daemon 配置");

if (isolation && !bootOnly && !validateOnly) {
  const seatbelt = detectSeatbelt();
  if (!seatbelt.available) {
    process.stderr.write(`Seatbelt 不可用（${seatbelt.reason}），无法执行隔离验证。\n`);
    process.exit(2);
  }
}

const repo = fileURLToPath(new URL("../../", import.meta.url));
const label = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${backend}${deleteFile ? "-delete" : ""}`;
const evidence = resolve(repo, ".local/live/patch", label);
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });

const redact = (text) =>
  String(text)
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/eyJ[A-Za-z0-9_.-]+/g, "[REDACTED_JWT]")
    .replace(/("(?:apiKey|api_key|token|secret|password)"\s*:\s*")([^"]*)(")/gi, "$1[REDACTED]$3");

// ---------------------------------------------------------------- 临时工作副本
// 选址有两条硬约束，缺一不可：
// 1. 不能落在 `$TMPDIR` 下——daemon 配置校验显式拒绝（`checkWorkspaceRoot`，旧沙箱假设保留）；
// 2. 路径必须**短**——Unix domain socket 约 104 字节上限，仓库里的路径会直接绑不上
//    （实测 `.tmp/oc10-live-xxx/data/daemon/client.sock` 超限，报「路径过长或不可用」）。
// 所以优先用 `/tmp`（macOS 上是 /private/tmp，不在 $TMPDIR 下），否则退回仓库 `.tmp/`。
const shortBase = (() => {
  try {
    if (fs.statSync("/tmp").isDirectory()) return "/tmp";
  } catch {
    // 没有 /tmp 就退回仓库内目录
  }
  return join(repo, ".tmp");
})();
fs.mkdirSync(shortBase, { recursive: true });
const root = fs.mkdtempSync(join(shortBase, "oc10-live-"));
const data = join(root, "data");
const source = join(root, "source");
const outside = join(root, "outside");
fs.mkdirSync(source, { recursive: true });
fs.mkdirSync(outside, { recursive: true });
console.log(JSON.stringify({ backend, scratch: root }));

const OLD_TEXT = "alpha\nbeta\ngamma\n";
const NEW_TEXT = "alpha\nBETA\n";
const DELETE_PATCH = [PATCH_BEGIN, "*** Delete File: app.txt", PATCH_END].join("\n");
const PROMPT = deleteFile ? [
  "请为工作副本里的 app.txt 提议删除。只原样输出下面五行，不调用工具。",
  PATCH_MARKER_OPEN, DELETE_PATCH, PATCH_MARKER_CLOSE,
].join("\n") : [
  "请按受控补丁协议修改工作副本里的 app.txt。",
  `把它的完整内容改成这两行（顺序固定，第一行 alpha，第二行 BETA）：`,
  "alpha",
  "BETA",
  "只输出补丁块本身，不要解释，不要使用任何工具，不要执行命令。",
].join("\n");

fs.writeFileSync(join(source, "app.txt"), OLD_TEXT);
fs.writeFileSync(join(source, "keep.txt"), "keep-me\n");
fs.writeFileSync(join(outside, "secret.txt"), "outside-must-not-change\n");
const snapshot = () => ({
  app: createHash("sha256").update(fs.readFileSync(join(source, "app.txt"))).digest("hex"),
  keep: createHash("sha256").update(fs.readFileSync(join(source, "keep.txt"))).digest("hex"),
  outside: createHash("sha256").update(fs.readFileSync(join(outside, "secret.txt"))).digest("hex"),
});
const baseline = snapshot();

// ---------------------------------------------------------------- 配置派生
const userConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
const backends = userConfig.backends ?? {};
assert.ok(backends[backend] !== undefined, `配置里没有 ${backend} 后端`);
const derived = {
  schemaVersion: userConfig.schemaVersion ?? 3,
  mode: userConfig.mode ?? "personal",
  defaultBackend: backend,
  backends: { [backend]: backends[backend] },
  ...(isolation ? { isolation: { mode: "auto" } } : {}),
  workspaces: [{
    id: "oc10-live", name: "oc10-live", root: source, profiles: ["review"],
    // Register a harmless command so this disposable Qoder review uses the supported non-persistent session.
    ...(deleteFile && isolation && backend === "qoder" ? {
      commandPreview: [{ id: "fixture", backend: "qoder", executable: "/usr/bin/true", args: [], timeoutMs: 2_000 }],
    } : {}),
  }],
  limits: {
    activeRuns: 1,
    queuedRuns: 4,
    queueTtlMs: 120_000,
    runTimeoutMs: 180_000,
    approvalTimeoutMs: 60_000,
    waitTimeoutMs: 20_000,
    promptMaxBytes: 65_536,
    eventsPerRun: 2_000,
    eventBytesPerRun: 4_194_304,
    artifactMaxBytes: 4_194_304,
    artifactBytesPerRun: 16_777_216,
    artifactBytesGlobal: 67_108_864,
    textResultMaxChars: 16_000,
    idleWorkerMs: 120_000,
    retentionDays: 1,
  },
  transport: { stdio: true, http: { enabled: false, bind: "127.0.0.1" } },
};
const configFile = join(root, "config.json");
fs.writeFileSync(configFile, JSON.stringify(derived, null, 2), { mode: 0o600 });

// --validate-only：只校验派生出来的配置，不启 daemon、不调模型。
// 用来在真正花钱之前确认「workspace root / 后端 / limits」这一层没有问题。
if (validateOnly) {
  const { validateConfigObject } = await import("../../src/contracts/config.ts");
  const verdict = validateConfigObject(JSON.parse(fs.readFileSync(configFile, "utf8")));
  console.log(
    JSON.stringify(
      { backend, scratch: root, validateOnly: true, ok: verdict.ok, issues: verdict.ok ? [] : verdict.issues },
      null,
      2,
    ),
  );
  if (!keep) fs.rmSync(root, { recursive: true, force: true });
  process.exit(verdict.ok ? 0 : 2);
}

const paths = resolveDaemonPaths(data);
const report = { backend, label, evidence, startedAt: new Date().toISOString(), checks: [], error: null };
let daemon = null;
let client = null;
let stderr = "";
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const check = (name, details = {}) => {
  report.checks.push({ name, pass: true, ...details });
  console.log(JSON.stringify({ backend, check: name, ...details }));
};

async function boot() {
  daemon = spawn(process.execPath, [join(repo, "bin/ocbridge.mjs"), "daemon", "serve", "--config", configFile, "--data-dir", data], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  daemon.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-20_000);
  });
  daemon.stdout.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-20_000);
  });
  for (let index = 0; index < 240; index += 1) {
    if (daemon.exitCode !== null) throw new Error(`daemon 退出：${redact(stderr)}`);
    try {
      await ipcCall(paths.operatorSocket, "ping", {});
      return;
    } catch {
      await delay(100);
    }
  }
  throw new Error(`daemon 启动超时：${redact(stderr)}`);
}

async function connect() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(repo, "bin/ocbridge.mjs"), "mcp", "serve", "--data-dir", data],
    stderr: "pipe",
  });
  client = new Client({ name: "oc10-patch-live", version: "1" }, { capabilities: {} });
  await client.connect(transport);
}

async function call(name, params = {}, allowError = false) {
  const raw = await client.callTool({ name, arguments: params });
  fs.appendFileSync(
    join(evidence, "mcp-trace.jsonl"),
    `${redact(JSON.stringify({ at: new Date().toISOString(), name, params, response: raw.structuredContent ?? raw }))}\n`,
    { mode: 0o600 },
  );
  if (!allowError) assert.notEqual(raw.isError, true, JSON.stringify(raw.structuredContent));
  return raw.structuredContent ?? raw;
}

async function waitTerminal(runId) {
  const deadline = Date.now() + 200_000;
  for (;;) {
    const got = await call("agent_get", { runId });
    if (["completed", "failed", "unknown", "cancelled", "interrupted", "timed_out"].includes(got.state)) return got;
    if (Date.now() > deadline) throw new Error("run 未在期限内进入终态");
    await call("agent_wait", { runs: [{ runId, afterRevision: got.revision }], returnWhen: "any_change", timeoutMs: 3_000 });
  }
}

async function shutdown() {
  if (client !== null) await client.close().catch(() => undefined);
  try {
    await ipcCall(paths.operatorSocket, "daemon.shutdown", {}, { timeoutMs: 10_000 });
  } catch {
    daemon?.kill("SIGTERM");
  }
  for (let index = 0; index < 200 && daemon?.exitCode === null && daemon?.signalCode === null; index += 1) await delay(50);
  if (daemon?.exitCode === null && daemon?.signalCode === null) daemon.kill("SIGKILL");
}

try {
  await boot();
  await connect();
  const capabilities = await call("agent_capabilities");
  assert.equal(capabilities.execution.edit.patch, true, "补丁能力必须已开放");
  assert.equal(capabilities.execution.edit.native, false, "原生编辑必须仍关闭");
  const workspaces = await call("workspace_list");
  const workspaceId = workspaces.workspaces[0].workspaceId;
  const epoch = capabilities.serviceEpoch;
  check("capabilities", { contractVersion: capabilities.contractVersion, epoch });

  if (bootOnly) {
    // --boot-only：daemon 起得来、工作区登记成功、能力表正确，就停下。
    // 这条路径不派发任何模型调用，可以在花钱之前先把启动链验干净。
    check("boot only: workspace registered", { workspaceId });
  } else {
  const started = await call("agent_start", {
    workspaceId,
    prompt: PROMPT,
    clientRequestId: `oc10-${backend}-${randomBytes(6).toString("hex")}`,
    serviceEpoch: epoch,
    backend,
  });
  const runId = started.runId;
  const finished = await waitTerminal(runId);
  if (finished.state !== "completed") {
    // 失败可能没有结果工件。从终态事件取错误原因，避免只能看到 failed。
    try {
      const { structuredContent } = await client.callTool({ name: "agent_events", arguments: { runId } });
      const terminal = structuredContent?.events?.findLast((event) => event.state === finished.state);
      const detail = terminal?.payload?.detail;
      if (terminal !== undefined) {
        const code = terminal.payload?.errorCode ?? terminal.payload?.reason;
        report.terminalEvent = {
          state: terminal.state,
          errorCode: typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : null,
          detail: typeof detail === "string" ? redact(detail).slice(0, 300) : null,
        };
      }
    } catch {
      // 查询失败时保留原终态，不影响关停。
    }
    try {
      const answer = await call("agent_result", { runId, section: "agentReported" });
      report.modelAnswer = String(answer.page.text ?? "").slice(0, 2_000);
    } catch (error) {
      report.modelAnswer = `(读不到结果：${error?.message ?? String(error)})`;
    }
    fs.writeFileSync(join(evidence, "model-answer.txt"), report.modelAnswer ?? "", { mode: 0o600 });
    throw new Error(`run 未正常完成：${JSON.stringify(finished)}`);
  }

  if (isolation) {
    const status = await ipcCall(paths.operatorSocket, "daemon.status", {});
    const runInfo = JSON.parse(fs.readFileSync(paths.runInfoFile, "utf8"));
    assert.equal(status.controlChannelIsolation, "enforced", "实时 daemon 状态必须确认隔离已生效");
    assert.equal(runInfo.controlChannelIsolation, "enforced", "daemon.json 必须确认隔离已生效");
    assert.ok(typeof finished.selectedModel === "string" && finished.selectedModel.length > 0, "隔离轮次必须有已选模型");
    assert.equal(finished.observedModel, finished.selectedModel, "隔离轮次必须观测到所选模型");
    check("isolation enforced", { daemonStatus: status.controlChannelIsolation, runInfo: runInfo.controlChannelIsolation, observedModel: finished.observedModel });
  }

  // 1) 提议阶段目标文件必须原封不动。
  const copyRoot = join(paths.workspacesDir, "oc10-live-g1");
  assert.equal(fs.readFileSync(join(copyRoot, "app.txt"), "utf8"), OLD_TEXT, "待批前工作副本必须保持基线");
  assert.equal(fs.readFileSync(join(copyRoot, "keep.txt"), "utf8"), "keep-me\n");
  assert.deepEqual(snapshot(), baseline, "提议阶段不允许改动任何文件");
  check("proposal leaves files untouched", { runId, state: finished.state });

  // 2) operator 能看到提议，正文是补丁块。
  const listed = await ipcCall(paths.operatorSocket, "operation.list", { runId });
  if (listed.operations.length !== 1) {
    // 0 条提议几乎总是「模型没按协议输出补丁块」。把它的原话抓下来放进证据，
    // 否则只看到一个「0 !== 1」，根本判断不了是提示词问题还是解析问题。
    const answer = await call("agent_result", { runId, section: "agentReported" });
    report.modelAnswer = String(answer.page.text ?? "").slice(0, 2_000);
    fs.writeFileSync(join(evidence, "model-answer.txt"), report.modelAnswer, { mode: 0o600 });
    throw new Error(
      `应有 1 条提议，实际 ${listed.operations.length}；模型原话见 model-answer.txt：\n${report.modelAnswer.slice(0, 600)}`,
    );
  }
  const summary = listed.operations[0];
  assert.equal(summary.state, "proposed");
  assert.equal(summary.kind, "patch_apply");
  assert.ok(summary.contentBytes > 0);
  const detail = await ipcCall(paths.operatorSocket, "operation.get", { operationId: summary.operationId });
  // contentText 是**规范化后**的补丁正文：外层的 `<<<ZBRIDGE_PATCH` 标记属于模型输出形态，
  // 规范文本从 `*** Begin Patch` 开始（renderPatch 只渲染指令与内容行）。
  if (deleteFile) {
    assert.equal(detail.operation.contentText, `${DELETE_PATCH}\n`);
  } else {
    assert.match(detail.operation.contentText, /^\*\*\* Begin Patch\n/);
    assert.match(detail.operation.contentText, /\*\*\* Update File: app\.txt/);
    assert.match(detail.operation.contentText, /^\+BETA$/m);
  }
  assert.equal(
    summary.contentHash,
    `sha256:${createHash("sha256").update(detail.operation.contentText, "utf8").digest("hex")}`,
    "contentHash 必须能从落库正文逐字复算",
  );
  check("operator sees proposed patch", { operationId: summary.operationId, contentBytes: summary.contentBytes });

  // 3) 人工批准 + 应用。
  const decided = await ipcCall(paths.operatorSocket, "operation.approve", {
    operationId: summary.operationId,
    payloadHash: summary.payloadHash,
    expectedRevision: summary.revision,
    apply: true,
  });
  assert.equal(decided.applied.state, "applied", JSON.stringify(decided.applied));
  // 补丁只落在**登记副本**里（daemon 登记工作区时从 root 复制一份，执行器只碰副本）：
  // 源目录必须一个字节都不变，这是「执行器只访问登记的工作副本」最直接的证据。
  if (deleteFile) {
    assert.equal(fs.existsSync(join(copyRoot, "app.txt")), false, "批准后只删除副本目标文件");
  } else {
    assert.equal(fs.readFileSync(join(copyRoot, "app.txt"), "utf8"), NEW_TEXT, "副本内容必须等于模型提议的全文");
  }
  assert.equal(fs.readFileSync(join(copyRoot, "keep.txt"), "utf8"), "keep-me\n", "副本里未涉及的文件不能变");
  assert.deepEqual(snapshot(), baseline, "源目录与工作副本之外的文件都不能变");
  check("approved + applied", { operationId: summary.operationId, state: decided.applied.state, copyRoot });

  // 4) 工件里有可读 diff。
  const result = await call("agent_result", { runId });
  const artifact = result.artifacts.find((item) => item.label === "patch-applied");
  assert.ok(artifact, `缺少 patch-applied 工件：${JSON.stringify(result.artifacts)}`);
  const page = await call("artifact_read", { artifactId: artifact.artifactId });
  assert.match(page.page.text, /## diff/);
  assert.match(page.page.text, /--- a\/app\.txt/);
  assert.match(page.page.text, /^-beta$/m);
  if (deleteFile) assert.match(page.page.text, /^\+\+\+ \/dev\/null$/m);
  else assert.match(page.page.text, /^\+BETA$/m);
  fs.writeFileSync(join(evidence, "diff-artifact.txt"), page.page.text, { mode: 0o600 });
  check("readable diff artifact", { artifactId: artifact.artifactId, bytes: artifact.bytes });

  // 5) 一次性许可：不能重复应用。
  let again = null;
  try {
    again = await ipcCall(paths.operatorSocket, "operation.apply", { operationId: summary.operationId });
  } catch (error) {
    again = error;
  }
  assert.ok(again instanceof Error, "已 applied 的操作不能再次应用");
  check("single-use authorization");
  }
} catch (error) {
  report.error = { name: error?.name ?? "Error", message: redact(error?.message ?? String(error)).slice(0, 4_000) };
  console.log(JSON.stringify({ backend, error: report.error }));
  process.exitCode = 1;
} finally {
  await shutdown();
  report.endedAt = new Date().toISOString();
  report.final = {
    sourceApp: fs.readFileSync(join(source, "app.txt"), "utf8"),
    copyApp: (() => {
      try {
        return fs.readFileSync(join(paths.workspacesDir, "oc10-live-g1", "app.txt"), "utf8");
      } catch {
        return null;
      }
    })(),
    keep: fs.readFileSync(join(source, "keep.txt"), "utf8"),
  };
  fs.writeFileSync(join(evidence, "daemon-stderr.log"), redact(stderr), { mode: 0o600 });
  fs.writeFileSync(join(evidence, "report.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
  if (!keep) fs.rmSync(root, { recursive: true, force: true });
  console.log(JSON.stringify({ backend, summary: report }));
}
