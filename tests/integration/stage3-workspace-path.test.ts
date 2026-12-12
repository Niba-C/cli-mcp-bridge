import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CONTRACT_VERSION } from "../../src/contracts/version.ts";
import { detectSeatbelt } from "../../src/core/seatbelt.ts";
import { connectCodexGateway, type HostToolClient } from "../helpers/stage3-codex-host.ts";
import { CLI_MAIN, cleanupHarness, startDaemon, type DaemonHarness } from "../helpers/oc04-harness.ts";

interface Receipt {
  readonly runId: string;
  readonly reused: boolean;
  readonly deadlineAt: string;
  readonly contractVersion: string;
}

interface Authorization {
  readonly workspaceId: string;
  readonly authorizationId: string;
  readonly generation: number;
  readonly profile: string;
  readonly copied: boolean;
}

const availability = detectSeatbelt();
const useCodexHost = process.env["ZB_STAGE3_CODEX_HOST"] === "1";
const FAKE_SDK = new URL("../fixtures/codebuddy-fake-sdk.mjs", import.meta.url).href;

async function connectGateway(dataRoot: string): Promise<HostToolClient> {
  const client = new Client({ name: "stage3-path-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [CLI_MAIN, "mcp", "serve", "--data-dir", dataRoot],
    stderr: "ignore",
  }));
  return {
    close: () => client.close(),
    async callTool(request) {
      const result = await client.callTool(request);
      return { content: result.content, structuredContent: result.structuredContent, isError: result.isError === true };
    },
  };
}

async function success<T>(client: HostToolClient, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.ok(result.structuredContent);
  return result.structuredContent as T;
}

async function waitForMarkers(client: HostToolClient, expected: ReadonlyArray<{ runId: string; marker: string }>): Promise<void> {
  const waited = await success<{ runs: { state: string; resultReady: boolean; runId: string }[] }>(client, "agent_wait", {
    runs: expected.map(({ runId }) => ({ runId })),
    returnWhen: "all_terminal",
    timeoutMs: 20_000,
  });
  assert.deepEqual(waited.runs.map(({ state, resultReady }) => [state, resultReady]), expected.map(() => ["completed", true]));
  for (const { runId, marker } of expected) {
    const result = await success<{ page: { text: string } }>(client, "agent_result", { runId, section: "agentReported" });
    assert.equal(result.page.text.trim(), marker);
  }
}

function dispatchedRuns(harness: DaemonHarness): number {
  const db = new DatabaseSync(join(harness.paths.dataRoot, "data", "opencode-bridge.sqlite"), { readOnly: true });
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM dispatch_intents").get()?.["n"]);
  } finally {
    db.close();
  }
}

test("路径授权首次受理、切换、并发和重载通过实际 MCP 与 daemon", {
  skip: availability.available ? false : "需要可用的 Seatbelt：" + availability.reason,
  timeout: 90_000,
}, async (t) => {
  const root = realpathSync.native(mkdtempSync("/tmp/zb3-path-"));
  let harness: DaemonHarness | undefined;
  let client: HostToolClient | undefined;
  t.after(async () => {
    try {
      await client?.close();
    } finally {
      try {
        await harness?.shutdown();
      } finally {
        if (harness !== undefined) cleanupHarness(harness);
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
  const a = join(root, "project-a");
  const b = join(root, "project-b");
  const unapproved = join(root, "unapproved-project");
  for (const [path, marker] of [[a, "STAGE3_A"], [b, "STAGE3_B"], [unapproved, "STAGE3_UNAPPROVED"]] as const) {
    mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(path, "marker.txt"), marker);
  }
  const fixture = join(root, "marker-sdk.mjs");
  // Use the ordinary simulated SDK turn, with result bytes read from the selected worker cwd.
  writeFileSync(fixture, [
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
    sdkBackends: { codebuddy: { executable: process.execPath, model: "glm-5.3", fakeModule: fixture } },
    isolationMode: "auto",
    activeRuns: 2,
    runTimeoutMs: 30_000,
  });
  harness = running;
  const before = readdirSync(running.paths.workspacesDir).sort();
  const authorizationA = await running.operator<Authorization>("workspace.path.authorize", { workspacePath: a });
  const authorizationB = await running.operator<Authorization>("workspace.path.authorize", { workspacePath: b });
  assert.deepEqual(await running.operator("workspace.path.authorize", { workspacePath: a }), authorizationA);
  assert.notEqual(authorizationA.workspaceId, authorizationB.workspaceId);
  for (const authorization of [authorizationA, authorizationB]) {
    assert.equal(authorization.generation, 1);
    assert.equal(authorization.profile, "review");
    assert.equal(authorization.copied, false);
  }
  assert.deepEqual(readdirSync(running.paths.workspacesDir).sort(), before);

  const connect = () => useCodexHost
    ? connectCodexGateway(root, [a, b, unapproved], running.dataRoot)
    : connectGateway(running.dataRoot);
  const gateway: HostToolClient = await connect();
  client = gateway;
  const { serviceEpoch } = await success<{ serviceEpoch: number }>(gateway, "agent_capabilities");
  const common = { serviceEpoch, prompt: "Read the synthetic marker." };
  const rejected = await gateway.callTool({ name: "agent_start", arguments: {
    ...common, workspacePath: unapproved, clientRequestId: "stage3-unapproved",
  } });
  assert.equal(rejected.isError, true);
  assert.equal((rejected.structuredContent as { error: { code: string } }).error.code, "WORKSPACE_NOT_ALLOWED");
  assert.equal(JSON.stringify(rejected).includes(unapproved), false);
  const missingPath = await gateway.callTool({ name: "agent_start", arguments: {
    ...common, clientRequestId: "stage3-missing-path",
  } });
  assert.equal(missingPath.isError, true);
  assert.match(JSON.stringify(missingPath.content), /workspaceId/);
  const ambiguous = await gateway.callTool({ name: "agent_start", arguments: {
    ...common, workspacePath: a, workspaceId: authorizationA.workspaceId, clientRequestId: "stage3-ambiguous",
  } });
  assert.equal(ambiguous.isError, true);
  assert.match(JSON.stringify(ambiguous.content), /二选一/);
  assert.deepEqual(readdirSync(running.paths.workspacesDir).sort(), before);
  assert.equal(dispatchedRuns(running), 0);

  const start = (workspacePath: string, clientRequestId: string, sessionId?: string) =>
    success<Receipt>(gateway, "agent_start", {
      ...common, workspacePath, clientRequestId, ...(sessionId === undefined ? {} : { sessionId }),
    });
  const [firstA, duplicateA, firstB, secondB] = await Promise.all([
    start(a, "stage3-first-a"), start(a, "stage3-first-a"), start(b, "stage3-first-b"), start(b, "stage3-second-b"),
  ]);
  assert.equal(firstA.runId, duplicateA.runId);
  assert.equal(firstA.deadlineAt, duplicateA.deadlineAt);
  assert.deepEqual([firstA.reused, duplicateA.reused].sort(), [false, true]);
  assert.equal(new Set([firstA.runId, firstB.runId, secondB.runId]).size, 3);
  assert.equal(readdirSync(running.paths.workspacesDir).length, before.length + 2);
  await waitForMarkers(gateway, [
    { runId: firstA.runId, marker: "STAGE3_A" }, { runId: firstB.runId, marker: "STAGE3_B" },
    { runId: secondB.runId, marker: "STAGE3_B" },
  ]);
  assert.equal(dispatchedRuns(running), 3);
  assert.equal((await running.status())["controlChannelIsolation"], "enforced");

  const turnA = await start(a, "stage3-switch-a");
  await waitForMarkers(gateway, [{ runId: turnA.runId, marker: "STAGE3_A" }]);
  const { sessionId } = await success<{ sessionId: string }>(gateway, "agent_get", { runId: turnA.runId });
  const turnB = await start(b, "stage3-switch-b");
  await waitForMarkers(gateway, [{ runId: turnB.runId, marker: "STAGE3_B" }]);
  const backToA = await start(a, "stage3-switch-back-to-a", sessionId);
  await waitForMarkers(gateway, [{ runId: backToA.runId, marker: "STAGE3_A" }]);
  assert.equal((await success<{ sessionId: string }>(gateway, "agent_get", { runId: backToA.runId })).sessionId, sessionId);

  const copies = readdirSync(running.paths.workspacesDir).sort();
  await gateway.close();
  client = undefined;
  await running.shutdown();
  await running.respawn();
  const reloaded: HostToolClient = await connect();
  client = reloaded;
  const newEpoch = (await success<{ serviceEpoch: number }>(reloaded, "agent_capabilities")).serviceEpoch;
  assert.notEqual(newEpoch, serviceEpoch);
  const replay = await running.client<Receipt>("run.startByWorkspaceId", {
    ...common, workspaceId: authorizationA.workspaceId, clientRequestId: "stage3-first-a", contractVersion: "10",
  });
  assert.equal(replay.contractVersion, "10");
  assert.equal(replay.runId, firstA.runId);
  assert.equal(replay.deadlineAt, firstA.deadlineAt);
  assert.equal(replay.reused, true);
  const currentId = await success<Receipt>(reloaded, "agent_start", {
    ...common, serviceEpoch: newEpoch, workspaceId: authorizationB.workspaceId, clientRequestId: "stage3-reloaded-id",
  });
  const oldId = await running.client<Receipt>("run.startByWorkspaceId", {
    ...common, serviceEpoch: newEpoch, workspaceId: authorizationA.workspaceId, clientRequestId: "stage3-legacy-id", contractVersion: "10",
  });
  assert.equal(currentId.contractVersion, CONTRACT_VERSION);
  assert.equal(oldId.contractVersion, "10");
  await waitForMarkers(reloaded, [
    { runId: currentId.runId, marker: "STAGE3_B" }, { runId: oldId.runId, marker: "STAGE3_A" },
  ]);
  assert.deepEqual(readdirSync(running.paths.workspacesDir).sort(), copies);
  assert.equal(dispatchedRuns(running), 8);
  t.diagnostic(JSON.stringify({ host: gateway.host ?? "standalone MCP client", reloadedHost: reloaded.host ?? "standalone MCP client",
    missingPathFallback: true, contractVersion: CONTRACT_VERSION, node: process.version, initialCopies: 0, addedCopies: 2,
    concurrentDispatches: 3, switchMarkers: ["A", "B", "A"], legacyContract: oldId.contractVersion, dispatches: 8 }));
});
