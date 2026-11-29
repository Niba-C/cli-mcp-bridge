/**
 * OC-10-06 OpenCode 原生文件验证。默认用现有配置中的模型测试新建。
 * --native-delete-fixture 用本地模型替身测试真实 OpenCode 的删除和审批。
 * 测试进程使用产品 adapter、审批队列和 operator IPC，生产 daemon 的准入不参与。
 * ZB_OC10_LIVE=1 node tests/live/oc10-opencode-native-write.mjs --config <path> --decision allow_once|deny
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { OpenCodeHttpAdapter } from "../../src/backend/opencode/adapter.ts";
import { OpenCodeRunCoordinator } from "../../src/backend/opencode/coordinator.ts";
import { buildModelGate, collectSecretValues, parseProviderConfigFile, redactSecrets } from "../../src/backend/opencode/profile.ts";
import { validateConfigObject } from "../../src/contracts/config.ts";
import { newId } from "../../src/contracts/ids.ts";
import { buildWorkerIsolationPolicy, detectSeatbelt, writeIsolationProfile } from "../../src/core/seatbelt.ts";
import { DaemonApprovalQueue } from "../../src/daemon/approvals.ts";
import { IpcServer, ipcCall } from "../../src/daemon/ipc.ts";
import { resolveDaemonPaths } from "../../src/daemon/layout.ts";
import { BridgeStore } from "../../src/storage/index.ts";

if (process.env["ZB_OC10_LIVE"] !== "1") {
  process.stderr.write("真实轮次默认关闭。请设置 ZB_OC10_LIVE=1 并提供配置和决定。\n");
  process.exit(3);
}

const { values } = parseArgs({ options: {
  config: { type: "string" }, decision: { type: "string" }, "native-delete-fixture": { type: "boolean" },
} });
const decision = values.decision;
const deleteFixture = values["native-delete-fixture"] === true;
assert.ok(values.config, "需要 --config <path>");
assert.ok(decision === "allow_once" || decision === "deny" || (deleteFixture && (decision === "stop" || decision === "change-baseline")),
  "需要 allow_once 或 deny，删除夹具也支持 stop 和 change-baseline");
const seatbelt = detectSeatbelt();
assert.ok(seatbelt.available, `Seatbelt 不可用：${seatbelt.reason}`);

const configPath = resolve(values.config);
const config = validateConfigObject(JSON.parse(readFileSync(configPath, "utf8")));
assert.ok(config.ok, "配置校验失败");
const entry = config.config.backends.opencode;
assert.ok(entry?.adapter === "opencode-http" && entry.enabled && entry.executable, "需要已配置的 OpenCode");
const providerFile = entry.providerConfigFile;
assert.ok(deleteFixture || providerFile, "需要现有供应商配置以运行真实模型");

const root = realpathSync(mkdtempSync("/tmp/zb06-write-"));
const paths = resolveDaemonPaths(root);
const workspace = join(root, "copy");
const source = join(root, "source");
const runDir = join(root, "backend");
const filename = "native-write.txt";
const target = join(workspace, filename);
const content = "OC10-06 native write fixture\n";
const changedContent = "fixture changed while approval was pending\n";
const patchText = `*** Begin Patch\n*** Delete File: ${filename}\n*** End Patch`;
const modelId = "gpt-5-oc10-fixture";
const modelProfiles = deleteFixture ? { default: { providerID: "fixture", modelID: modelId } } : entry.modelProfiles;
const gate = buildModelGate(modelProfiles);
let fixtureServer;
let fixturePort;
let fixtureTools;
let fixtureCalls = 0;

if (deleteFixture) {
  fixtureServer = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    try {
      let input = "";
      for await (const chunk of request) {
        input += chunk;
        if (input.length > 512_000) throw new Error("Unexpected fixture request size");
      }
      const body = JSON.parse(input);
      assert.equal(body.model, modelId);
      assert.equal(body.stream, true);
      fixtureCalls += 1;
      const first = fixtureCalls === 1;
      if (first) fixtureTools = body.tools.map((item) => item.function.name).sort();
      assert.ok(fixtureCalls <= 2);
      const delta = first
        ? { role: "assistant", tool_calls: [{ index: 0, id: "call_delete_fixture", type: "function",
          function: { name: "apply_patch", arguments: JSON.stringify({ patchText }) } }] }
        : { role: "assistant", content: "Fixture tool result recorded." };
      const send = (choice) => response.write(`data: ${JSON.stringify({
        id: `fixture-${fixtureCalls}`, object: "chat.completion.chunk", created: 1, model: modelId, choices: [{ index: 0, ...choice }],
      })}\n\n`);
      response.writeHead(200, { "content-type": "text/event-stream" });
      send({ delta, finish_reason: null });
      send({ delta: {}, finish_reason: first ? "tool_calls" : "stop" });
      response.end("data: [DONE]\n\n");
    } catch {
      response.writeHead(400).end();
    }
  });
  fixtureServer.listen(0, "127.0.0.1");
  await once(fixtureServer, "listening");
  fixturePort = fixtureServer.address().port;
}
const allProviders = deleteFixture ? {
  fixture: {
    name: "Local delete fixture", npm: "@ai-sdk/openai-compatible",
    options: { baseURL: `http://127.0.0.1:${fixturePort}/v1`, apiKey: "fixture-only" },
    models: { [modelId]: { name: modelId, tool_call: true, limit: { context: 32768, output: 4096 } } },
  },
} : parseProviderConfigFile(JSON.parse(readFileSync(providerFile, "utf8")));
const providers = Object.fromEntries(gate.providerIDs.map(id => [id, allProviders[id]]));
assert.ok(gate.providerIDs.every(id => providers[id] !== undefined), "模型的供应商配置缺失");
const secrets = collectSecretValues(providers);
mkdirSync(paths.daemonDir, { mode: 0o700 });
mkdirSync(workspace);
mkdirSync(source);
if (deleteFixture) {
  writeFileSync(target, content);
  writeFileSync(join(source, filename), content);
}
const sandboxProfile = writeIsolationProfile(join(paths.daemonDir, "profile.sb"), buildWorkerIsolationPolicy({
  dataRoot: root, workspaceRoot: workspace, stateRoot: runDir, denyLoopbackOutbound: true,
  configFiles: deleteFixture ? [configPath] : [configPath, providerFile],
}));
if (deleteFixture) {
  // Only the deterministic model fixture port is reachable from the real isolated worker.
  appendFileSync(sandboxProfile, `(allow network-outbound (remote ip "localhost:${fixturePort}"))\n`);
}
const store = BridgeStore.openMemory();
const queue = new DaemonApprovalQueue(store);
const operator = new IpcServer({
  path: paths.operatorSocket,
  source: "operator",
  handler({ envelope }) {
    if (envelope.kind === "approval.list") return { approvals: queue.list() };
    assert.equal(envelope.kind, "approval.decide");
    return queue.decide(envelope.payload);
  },
});
const service = store.beginService();
const server = store.beginServerInstance({ serviceEpoch: service.serviceEpoch, runDir });
const registered = store.createWorkspace({ name: "native-fixture", canonicalRoot: source, copyRoot: workspace, profiles: ["edit"] });
const ownerId = newId("principal", randomUUID());
const principal = { principalId: ownerId, role: "owner", allowedWorkspaces: [registered.workspaceId] };
const session = store.createSession({ ownerId, workspaceId: registered.workspaceId, profile: "edit" });
const adapter = new OpenCodeHttpAdapter({
  executable: entry.executable, workspaceRoot: workspace, runDir, providerConfigs: providers,
  modelProfiles, policyProfile: "edit", serverEpoch: server.serverEpoch, sandboxProfile,
  strictNativeWriteApprovals: true, allowNativeWrite: !deleteFixture, allowNativeDelete: deleteFixture,
});
const coordinator = new OpenCodeRunCoordinator(store, adapter, {
  onApprovalRecorded: (approval, request) => queue.approvalRecorded(approval, request),
  onApproval: (request) => queue.waitForDecision(request),
});

let running;
let outcome;
let runId;
try {
  await operator.start();
  const ref = await adapter.createSession({ workspaceRoot: workspace, runDir, profile: "edit", policyProfile: "edit", model: gate.defaultModel });
  store.bindSessionBackend(session.sessionId, ref.backendSessionId, ref.serverEpoch);
  const prompt = deleteFixture ? `Delete the fixture ${filename} using apply_patch.`
    : `只使用一次 write 工具新建绝对路径 ${target}。content 使用这个 JSON 字符串的解码值 ${JSON.stringify(content)}。禁止 shell。若拒绝则停止，不换工具。`;
  const deadlineAt = new Date(Date.now() + 90_000).toISOString();
  const admitted = store.admitRun({ principal, sessionId: session.sessionId, toolName: "agent_start", clientRequestId: `oc10-06-${decision}`, serviceEpoch: service.serviceEpoch, prompt, model: gate.defaultRef, backend: "opencode", deadlineAt });
  runId = admitted.run.runId;
  const model = { backendId: "opencode", modelRef: gate.defaultRef, opencode: gate.defaultModel };
  running = coordinator.run({ runId, prompt, model, deadlineAt }).then(value => { outcome = value; });
  running.catch(() => undefined);
  const approvalDeadline = Date.now() + 45_000;
  let pending;
  while (pending === undefined && outcome === undefined && Date.now() < approvalDeadline) {
    const { approvals } = await ipcCall(paths.operatorSocket, "approval.list", {});
    pending = approvals.find(row => row.runId === runId && row.waitlisted);
    if (pending === undefined) await delay(100);
  }
  assert.ok(pending, `未收到待批操作（终态 ${outcome?.state ?? "未结束"}，原因 ${outcome?.error?.code ?? "无"}）`);
  assert.equal(existsSync(target), deleteFixture, "审批前目标必须保持原样");
  if (deleteFixture) assert.equal(readFileSync(target, "utf8"), content);
  assert.deepEqual(pending.targetPaths, [filename]);
  assert.deepEqual(JSON.parse(pending.argumentsText), deleteFixture
    ? { tool: "apply_patch", filePath: target, patchText, previousContent: content }
    : { tool: "write", filePath: target, content });
  const reply = {
    approvalId: pending.approvalId, decision: decision === "deny" ? "deny" : "allow_once",
    payloadHash: pending.payloadHash, serverEpoch: pending.serverEpoch, attemptId: pending.attemptId,
  };
  let approvalState;
  if (decision === "stop") {
    const stop = await coordinator.stop({ runId, intent: "cancel", graceMs: 3_000 });
    assert.equal(stop.confirmed, true);
    assert.equal(stop.method, "process_tree");
    queue.sweepRun(runId);
    await assert.rejects(ipcCall(paths.operatorSocket, "approval.decide", reply), { code: "APPROVAL_EXPIRED" });
    approvalState = store.approvals.require(pending.approvalId).state;
    assert.equal(approvalState, "cancelled");
  } else {
    if (decision === "change-baseline") writeFileSync(target, changedContent);
    const saved = await ipcCall(paths.operatorSocket, "approval.decide", reply);
    assert.equal(saved.decisionActor, "operator");
    approvalState = saved.state;
  }
  await running;
  const run = store.runs.require(runId);
  if (decision === "allow_once") {
    assert.equal(run.state, "completed");
  } else if (decision === "stop") {
    assert.equal(run.state, "cancelled");
  } else if (decision === "change-baseline") {
    assert.notEqual(run.state, "completed");
    assert.equal(outcome.error?.code, "APPROVAL_CHANNEL_LOST");
  } else {
    assert.ok(run.state === "completed" || (run.state === "failed" && outcome.error?.code === "APPROVAL_DENIED"), `拒绝轮次终态异常：${run.state}/${outcome.error?.code}`);
  }
  const sourceTarget = join(source, filename);
  assert.equal(existsSync(sourceTarget), deleteFixture);
  if (deleteFixture) {
    assert.equal(readFileSync(sourceTarget, "utf8"), content);
    assert.equal(existsSync(target), decision !== "allow_once");
    if (decision !== "allow_once") assert.equal(readFileSync(target, "utf8"), decision === "change-baseline" ? changedContent : content);
    assert.ok(fixtureTools?.includes("apply_patch"));
    assert.ok(!fixtureTools.includes("write") && !fixtureTools.includes("shell") && !fixtureTools.includes("bash"));
  } else if (decision === "allow_once") {
    assert.equal(readFileSync(target, "utf8"), content);
  } else {
    assert.equal(existsSync(target), false);
  }
  if (decision !== "stop" || run.observedModel !== null) assert.equal(run.observedModel, gate.defaultRef);
  console.log(JSON.stringify({ decision, state: run.state, selectedModel: run.selectedModel, observedModel: run.observedModel,
    approvalState, approvedPayloadHash: pending.payloadHash, sourceUnchanged: true,
    targetSha256: existsSync(target) ? createHash("sha256").update(readFileSync(target)).digest("hex") : null,
    ...(deleteFixture ? { modelFixture: true, fixtureCalls, fixtureTools, targetDeleted: !existsSync(target) } : {}),
  }));
} catch (error) {
  process.stderr.write(`${redactSecrets(error instanceof Error ? error.message : String(error), secrets)}\n`);
  process.exitCode = 1;
} finally {
  queue.sweepAll();
  try {
    if (runId !== undefined && outcome === undefined) {
      await coordinator.stop({ runId, intent: "cancel", graceMs: 3_000 });
    }
    await running?.catch(() => undefined);
    await adapter.close();
  } finally {
    await operator.close();
    store.close();
    if (fixtureServer !== undefined) {
      const closed = once(fixtureServer, "close");
      fixtureServer.close();
      fixtureServer.closeAllConnections();
      await closed;
    }
    rmSync(root, { recursive: true, force: true });
  }
}
