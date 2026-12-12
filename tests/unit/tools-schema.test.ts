import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  agentStartInput,
  agentWaitInput,
  artifactReadInput,
  automaticOperationsInput,
  findForbiddenKey,
  registrableTools,
  TOOL_MANIFEST,
  unimplementedTools,
} from "../../src/contracts/tools.ts";
import type { WorkspaceId } from "../../src/contracts/ids.ts";
import { CONTRACT_VERSION } from "../../src/contracts/version.ts";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import { handleAgentStart, type DaemonClient } from "../../src/transport/handlers.ts";

const WS = "ws_123e4567-e89b-42d3-a456-426614174000" as WorkspaceId;

const validStart = {
  workspaceId: WS,
  prompt: "看一下这个仓库的构建脚本",
  clientRequestId: "req-20261021-0001",
  serviceEpoch: 0,
};

test("合法输入通过校验", () => {
  const parsed = agentStartInput.safeParse(validStart);
  assert.equal(parsed.success, true);
});

test("agent_start 要求授权绝对路径或已有 ID，并在工具 schema 发布二选一", () => {
  const { workspaceId, ...fields } = validStart;
  const workspacePath = "/tmp/stage3-synthetic/project-a";
  assert.deepEqual(agentStartInput.parse({ ...fields, workspacePath }), { ...fields, workspacePath });
  assert.match(agentStartInput.safeParse(fields).error?.message ?? "", /workspace_list.*本机操作员选择/);
  assert.match(agentStartInput.safeParse({ ...fields, workspaceId, workspacePath }).error?.message ?? "", /二选一/);
  for (const invalidPath of ["synthetic/project-a", "synthetic://project-a", "/tmp/project-a\n", "/tmp/project-a\0"]) {
    const issue = agentStartInput.safeParse({ ...fields, workspacePath: invalidPath }).error;
    assert.ok(issue);
    assert.doesNotMatch(issue.message, /project-a/);
  }
  assert.deepEqual(z.toJSONSchema(agentStartInput).oneOf, [
    { required: ["workspaceId"] }, { required: ["workspacePath"] },
  ]);
});

test("MCP 路径受理使用独立 IPC kind，旧 daemon 只查询版本", async () => {
  const { workspaceId: _workspaceId, ...fields } = validStart;
  const args = agentStartInput.parse({ ...fields, workspacePath: "/tmp/stage3-synthetic/project-b" });
  const requests: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  let legacyDaemon = false;
  const client: DaemonClient = {
    async call<T>(kind: string, payload: Record<string, unknown>): Promise<T> {
      requests.push({ kind, payload });
      if (kind === "ping") return { contractVersion: "10" } as T;
      if (legacyDaemon) throw new ZBridgeError("UNAUTHORIZED", "此 IPC 通道不接受该请求类型");
      return {
        contractVersion: CONTRACT_VERSION,
        clientRequestId: args.clientRequestId,
        runId: "run_11111111-1111-4111-8111-111111111111",
        deadlineAt: "2026-12-11T02:00:00.000Z",
      } as T;
    },
  };
  const success = await handleAgentStart(args, client);
  assert.equal(success.isError, undefined);
  assert.equal(Object.hasOwn(success.structuredContent, "workspacePath"), false);
  const start = { kind: "run.startByWorkspacePath", payload: { ...args, contractVersion: CONTRACT_VERSION } };
  assert.deepEqual(requests.splice(0), [start]);

  legacyDaemon = true;
  await assert.rejects(handleAgentStart(args, client), (error: unknown) =>
    error instanceof ZBridgeError && error.code === "BACKEND_PROTOCOL_MISMATCH" &&
    error.details?.["daemonContractVersion"] === "10" && error.details["requiredContractVersion"] === CONTRACT_VERSION);
  assert.deepEqual(requests, [start, { kind: "ping", payload: {} }]);
});

test("agent_start 的单次自动执行意图只接受确切的补丁许可或登记命令 ID", () => {
  assert.deepEqual(agentStartInput.parse(validStart), validStart);
  assert.equal(z.toJSONSchema(automaticOperationsInput).minProperties, 1);
  for (const automaticOperations of [{ patch: true }, { commandId: "smoke" }, { patch: true, commandId: "smoke" }]) {
    const parsed = agentStartInput.parse({ ...validStart, automaticOperations });
    assert.deepEqual(parsed.automaticOperations, automaticOperations);
  }
  for (const automaticOperations of [{}, { patch: false }, { patch: "true" }, { commandId: "../smoke" },
    { commandId: "SMOKE" }, { commandId: "a".repeat(33) }, { commandId: "smoke", argv: [] }, null]) {
    assert.equal(agentStartInput.safeParse({ ...validStart, automaticOperations }).success, false);
  }
});

test("MCP agent_start 原样转发单次自动执行意图，省略时不增加该字段", async () => {
  const requests: Record<string, unknown>[] = [];
  const client: DaemonClient = {
    async call<T>(kind: string, payload: Record<string, unknown>): Promise<T> {
      assert.equal(kind, "run.startByWorkspaceId");
      requests.push(payload);
      return {
        contractVersion: CONTRACT_VERSION,
        clientRequestId: payload["clientRequestId"],
        runId: "run_11111111-1111-4111-8111-111111111111",
        deadlineAt: "2026-12-11T02:00:00.000Z",
      } as T;
    },
  };
  await handleAgentStart(agentStartInput.parse(validStart), client);
  const automaticOperations = { patch: true, commandId: "smoke" };
  await handleAgentStart(agentStartInput.parse({ ...validStart, automaticOperations }), client);
  assert.equal(requests.length, 2);
  assert.equal(Object.hasOwn(requests[0]!, "automaticOperations"), false);
  assert.deepEqual(requests[1]?.["automaticOperations"], automaticOperations);
});

test("未知字段一律拒绝", () => {
  const parsed = agentStartInput.safeParse({ ...validStart, extraOption: true });
  assert.equal(parsed.success, false);
});

test("危险字段在顶层与嵌套层都被拒绝", () => {
  for (const key of ["cwd", "env", "command", "providerKey", "apiKey", "argv", "path", "workspaceRoot"]) {
    const top = agentStartInput.safeParse({ ...validStart, [key]: "/tmp/x" });
    assert.equal(top.success, false, `顶层 ${key} 应被拒绝`);
  }

  const nested = agentStartInput.safeParse({ ...validStart, prompt: "x", metadata: { env: { TOKEN: "1" } } });
  assert.equal(nested.success, false, "嵌套 env 应被拒绝");
});

test("findForbiddenKey 能定位嵌套数组里的危险键", () => {
  const hit = findForbiddenKey({ a: [{ b: { cwd: "/" } }] });
  assert.equal(hit?.normalized, "cwd");
  assert.equal(hit?.path, "$.a[0].b.cwd");
});

test("深度过大的结构直接视为可疑", () => {
  let value: Record<string, unknown> = { ok: 1 };
  for (let i = 0; i < 8; i += 1) value = { nested: value };
  assert.ok(findForbiddenKey(value));
});

test("artifact_read 只接受 artifactId，不接受 path/url", () => {
  const art = "art_123e4567-e89b-42d3-a456-426614174000";
  assert.equal(artifactReadInput.safeParse({ artifactId: art }).success, true);
  assert.equal(artifactReadInput.safeParse({ artifactId: art, path: "/etc/passwd" }).success, false);
  assert.equal(artifactReadInput.safeParse({ artifactId: art, url: "http://x" }).success, false);
});

test("agent_wait 的边界：最多 8 个 run、timeout ≤25000", () => {
  const run = (n: number) => ({ runId: `run_00000000-0000-4000-8000-00000000000${n}` });
  const eight = Array.from({ length: 8 }, (_, i) => run(i));
  assert.equal(agentWaitInput.safeParse({ runs: eight }).success, true);
  assert.equal(agentWaitInput.safeParse({ runs: [...eight, run(9)] }).success, false);
  assert.equal(agentWaitInput.safeParse({ runs: [run(1)], timeoutMs: 25_000 }).success, true);
  assert.equal(agentWaitInput.safeParse({ runs: [run(1)], timeoutMs: 25_001 }).success, false);
});

test("未实现的工具不注册（OC-01 阶段注册表为空）", () => {
  const none = registrableTools(new Set());
  assert.deepEqual(none, []);
  assert.equal(unimplementedTools(new Set()).length, TOOL_MANIFEST.length);

  const one = registrableTools(new Set(["agent_get"]));
  assert.deepEqual(
    one.map((tool) => tool.name),
    ["agent_get"],
  );
});

test("每个 v0.1 工具都声明了 annotations 与实现任务", () => {
  for (const tool of TOOL_MANIFEST) {
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean", tool.name);
    assert.ok(tool.implementedIn.length > 0, tool.name);
    // OC-01 迁移了任务标签：不再指向已归档的 T07。
    assert.match(tool.implementedIn, /^OC-\d{2}$/, tool.name);
    assert.ok(tool.summary.length > 0, tool.name);
  }
  // 只读工具不得标成破坏性；变更工具不得标成只读。
  for (const tool of TOOL_MANIFEST) {
    if (tool.annotations.readOnlyHint) assert.equal(tool.annotations.destructiveHint, false, tool.name);
  }
});
