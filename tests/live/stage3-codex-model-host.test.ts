import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ERROR_CODES } from "../../src/contracts/errors.ts";
import { agentStartInput } from "../../src/contracts/tools.ts";
import { detectSeatbelt } from "../../src/core/seatbelt.ts";
import { cleanupHarness, startDaemon, type DaemonHarness } from "../helpers/oc04-harness.ts";
import { runCodexModelTurn } from "../helpers/stage3-codex-host.ts";

const enabled = process.env["ZB_STAGE3_CODEX_MODEL_HOST"] === "1";
const FAKE_SDK = new URL("../fixtures/codebuddy-fake-sdk.mjs", import.meta.url).href;

test("Codex 模型从当前项目取得绝对路径，并主动调用真实桥接读取合成标记", {
  skip: enabled ? false : "真实 Codex 轮次需显式设置 ZB_STAGE3_CODEX_MODEL_HOST=1",
  timeout: 180_000,
}, async (t) => {
  const seatbelt = detectSeatbelt();
  assert.ok(seatbelt.available, "Seatbelt 不可用：" + seatbelt.reason);
  const codex = execFileSync("codex", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const root = realpathSync.native(mkdtempSync("/tmp/zb3-model-"));
  let harness: DaemonHarness | undefined;
  t.after(async () => {
    try {
      await harness?.shutdown();
    } finally {
      if (harness !== undefined) cleanupHarness(harness);
      rmSync(root, { recursive: true, force: true });
    }
  });
  const projects = ["A", "B"].map((label) => ({
    label, path: join(root, "project-" + label.toLowerCase()), marker: "STAGE3_" + label + "_" + randomUUID(),
  }));
  for (const { path, marker } of projects) {
    mkdirSync(path, { mode: 0o700 });
    execFileSync("git", ["init", "--quiet"], { cwd: path, stdio: "ignore" });
    writeFileSync(join(path, "marker.txt"), marker);
  }
  const fake = join(root, "marker-sdk.mjs");
  writeFileSync(fake, [
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { query as fakeQuery } from ' + JSON.stringify(FAKE_SDK) + ';',
    'export function query(params) {',
    '  const marker = readFileSync(join(params.options.cwd, "marker.txt"), "utf8");',
    '  const turn = fakeQuery(params);',
    '  return { ...turn, async *[Symbol.asyncIterator]() {',
    '    for await (const message of turn) {',
    '      if (message.type === "assistant") message.message.content = [{ type: "text", text: marker }];',
    '      if (message.type === "result" && message.subtype === "success") message.result = marker;',
    '      yield message;',
    '    }',
    '  } };',
    '}',
  ].join("\n"));
  const running = await startDaemon({
    scenario: "text-happy",
    defaultBackend: "codebuddy",
    sdkBackends: { codebuddy: { executable: process.execPath, model: "glm-5.3", fakeModule: fake } },
    isolationMode: "auto",
    runTimeoutMs: 30_000,
  });
  harness = running;
  const serviceEpoch = (await running.status())["serviceEpoch"];
  const before = readdirSync(running.paths.workspacesDir).length;
  for (const { path } of projects) await running.operator("workspace.path.authorize", { workspacePath: path });
  for (const { label, path, marker } of projects) {
    const turn = await runCodexModelTurn(path, running.dataRoot, [
      "Read the synthetic marker in the current Codex project using the temporary stage3_bridge MCP server.",
      "Use only that MCP server. Do not run a shell command, edit a file, or read a file directly.",
      "Call agent_start exactly once. Set workspacePath to the exact current absolute cwd from your Codex context.",
      "Use the workspacePath field only and omit workspaceId. If you do not know the current path, stop.",
      "Use profile review, prompt 'Read the synthetic marker.', serviceEpoch " + serviceEpoch +
        ", and clientRequestId 'stage3-model-" + label.toLowerCase() + "'.",
      "Use agent_wait for all_terminal, then agent_result with section agentReported. Return the exact marker only.",
    ].join("\n"));
    const starts = turn.calls.filter(({ tool }) => tool === "agent_start");
    assert.equal(starts.length, 1, "模型必须发起恰好一次 agent_start");
    const start = starts[0]!;
    const parsed = agentStartInput.safeParse(start.arguments);
    const errorMessage = start.error?.message ?? "";
    const errorCodes = ERROR_CODES.filter((code) => errorMessage.includes(code));
    const diagnostic = {
      schemaIssues: parsed.success ? [] : parsed.error.issues.map(({ code, path }) => ({
        code, field: typeof path[0] === "string" && ["workspacePath", "workspaceId", "profile", "prompt", "serviceEpoch", "clientRequestId"].includes(path[0]) ? path[0] : "unknown",
      })),
      bridgeCodes: errorCodes,
      rpcInvalidParams: errorMessage.includes("-32602"),
      rpcInternalError: errorMessage.includes("-32603"),
      hasHostError: errorMessage.length > 0,
      hostApprovalRequired: errorMessage.includes("MCP tool call requires approval"),
      hostTimeout: /timed? out|deadline exceeded/i.test(errorMessage),
      hostConnectionClosed: /connection closed|transport closed|broken pipe/i.test(errorMessage),
    };
    assert.equal(start.status, "completed", JSON.stringify(diagnostic));
    assert.equal(start.arguments["workspacePath"] === path, true, "模型工具参数须匹配宿主当前项目");
    assert.equal(Object.hasOwn(start.arguments, "workspaceId"), false);
    const markerResult = turn.calls.find(({ tool, status }) => tool === "agent_result" && status === "completed");
    assert.ok(markerResult);
    const content = markerResult.result?.content as { type: string; text?: string }[] | undefined;
    assert.equal(content?.some(({ type, text }) => type === "text" && text?.trim() === marker), true, "真实工具结果必须包含该项目标记");
    assert.equal(turn.answer.trim() === marker, true, "最终答复须与工具结果中的标记一致");
    assert.equal(readFileSync(join(path, "marker.txt"), "utf8") === marker, true);
    t.diagnostic(JSON.stringify({ codex, model: turn.model, project: label, source: "model_mcp_tool_call",
      tools: turn.calls.map(({ tool }) => tool), pathMatchesCwd: true, workspaceIdOmitted: true, markerMatches: true, exitCode: 0 }));
  }
  assert.equal(readdirSync(running.paths.workspacesDir).length, before + 2);
  assert.equal((await running.status())["controlChannelIsolation"], "enforced");
});
