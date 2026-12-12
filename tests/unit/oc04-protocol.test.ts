import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeResponse, isClientKind, isOperatorKind, parseRequestFrame, validatePayload } from "../../src/daemon/protocol.ts";
import { ZBridgeError } from "../../src/contracts/errors.ts";

const RUN = "run_00000000-0000-4000-8000-000000000002";

test("合法请求帧解析；空 payload 视为 {}", () => {
  const frame = parseRequestFrame(JSON.stringify({ v: 1, id: "req1", kind: "ping", payload: {} }));
  assert.equal(frame.id, "req1");
  assert.equal(frame.kind, "ping");
  const noPayload = parseRequestFrame(JSON.stringify({ v: 1, id: "req2", kind: "ping" }));
  assert.deepEqual(noPayload.payload, {});
});

test("外层信封 strict：principal/env 等多余字段直接拒绝", () => {
  for (const extra of ["principal", "principalId", "env", "backendUrl", "apiKey", "path"]) {
    assert.throws(
      () => parseRequestFrame(JSON.stringify({ v: 1, id: "x", kind: "ping", payload: {}, [extra]: "inject" })),
      (error: unknown) => error instanceof ZBridgeError && error.code === "INVALID_ARGUMENT",
      `字段 ${extra} 应被拒绝`,
    );
  }
});

test("payload strict：run.start 不接受任意路径/env/凭据/主体字段", () => {
  const base = { prompt: "hi", clientRequestId: "req-1", workspaceSlug: "main" };
  for (const [key, value] of Object.entries({
    principalId: "prn_fake",
    env: { FOO: "bar" },
    cwd: "/etc",
    backendUrl: "http://127.0.0.1:9",
    apiKey: "sk-inject",
    executablePath: "/bin/sh",
    modelID: "deepseek-chat",
  })) {
    assert.throws(
      () => validatePayload("run.start", { ...base, [key]: value }),
      (error: unknown) => error instanceof ZBridgeError && error.code === "INVALID_ARGUMENT",
      `run.start 字段 ${key} 应被拒绝`,
    );
  }
});

test("run.start 需要有界 prompt 与合法 ID 形状", () => {
  assert.throws(() => validatePayload("run.start", { prompt: "x".repeat(64 * 1024 + 1), clientRequestId: "r", workspaceSlug: "main" }), ZBridgeError);
  assert.throws(() => validatePayload("run.start", { prompt: "hi", clientRequestId: "bad id!", workspaceSlug: "main" }), ZBridgeError);
  assert.throws(
    () => validatePayload("run.start", { prompt: "hi", clientRequestId: "r", sessionId: "ses_wrong-shape" }),
    ZBridgeError,
  );
  // 合法输入通过并填充默认。
  const ok = validatePayload("run.start", { prompt: "hi", clientRequestId: "r-1", workspaceSlug: "main" });
  assert.equal(ok["workspaceSlug"], "main");
});

test("run.startByWorkspaceId 复用 MCP 参数校验并要求显式版本和代际", () => {
  const kind = "run.startByWorkspaceId";
  const start = {
    workspaceId: "ws_11111111-1111-4111-8111-111111111111",
    clientRequestId: "run-start-by-id",
    prompt: "hi",
    serviceEpoch: 4,
    contractVersion: "10",
    timeoutMs: 900_000,
    model: "fake/provider-model",
    backend: "opencode",
    profile: "review",
    contextArtifactIds: ["art_00000000-0000-4000-8000-000000000003"],
    automaticOperations: { patch: true },
  };
  assert.equal(isClientKind(kind), true);
  assert.equal(isOperatorKind(kind), false);
  assert.deepEqual(validatePayload(kind, start), start);
  // 版本差异在 daemon 受理前返回协议错误，帧校验仅要求版本字段有值。
  assert.equal(validatePayload(kind, { ...start, contractVersion: "9" })["contractVersion"], "9");
  for (const change of [
    { workspaceId: undefined }, { workspaceId: "main" }, { workspaceSlug: "main" }, { workspacePath: "/tmp/stage3-synthetic" },
    { contractVersion: undefined }, { contractVersion: 10 }, { serviceEpoch: undefined },
    { timeoutMs: 0 }, { waitMs: 0 }, { principalId: "prn_fake" },
    { automaticOperations: { patch: true, cwd: "/tmp" } },
  ]) {
    assert.throws(() => validatePayload(kind, { ...start, ...change }), { code: "INVALID_ARGUMENT" });
  }
  assert.throws(() => validatePayload("run.start", start), { code: "INVALID_ARGUMENT" });
});

test("IPC 路径受理与本机 operator 的授权分属不同通道", () => {
  const workspacePath = "/tmp/stage3-synthetic/project-a";
  const start = { workspacePath, prompt: "hi", clientRequestId: "run-start-by-path", serviceEpoch: 4, contractVersion: "11" };
  const kind = "run.startByWorkspacePath";
  assert.equal(isClientKind(kind), true);
  assert.equal(isOperatorKind(kind), false);
  assert.deepEqual(validatePayload(kind, start), start);
  for (const change of [{ workspacePath: undefined }, { workspacePath: "relative" },
    { workspaceId: "ws_11111111-1111-4111-8111-111111111111" }, { contractVersion: undefined }, { cwd: workspacePath }]) {
    assert.throws(() => validatePayload(kind, { ...start, ...change }), { code: "INVALID_ARGUMENT" });
  }
  const operator = {
    "workspace.path.authorize": { workspacePath },
    "workspace.path.list": {},
    "workspace.path.revoke": { authorizationId: "wa_11111111-1111-4111-8111-111111111111" },
    "workspace.path.disposition": {
      workspaceId: "ws_11111111-1111-4111-8111-111111111111", generation: 1, disposition: "abandoned",
    },
  };
  for (const [operation, payload] of Object.entries(operator)) {
    assert.equal(isClientKind(operation), false);
    assert.equal(isOperatorKind(operation), true);
    assert.deepEqual(validatePayload(operation, payload), payload);
    assert.throws(() => validatePayload(operation, { ...payload, root: workspacePath }), { code: "INVALID_ARGUMENT" });
  }
});

test("IPC 保留显式 profile，run.start 省略 profile 时交由会话继承", () => {
  const workspaceSlug = "main";
  const start = { workspaceSlug, prompt: "hi", clientRequestId: "r-1" };
  assert.equal(validatePayload("session.create", { workspaceSlug })["profile"], "review");
  assert.equal(validatePayload("session.create", { workspaceSlug, profile: "edit" })["profile"], "edit");
  assert.equal("profile" in validatePayload("run.start", start), false);
  assert.equal(validatePayload("run.start", { ...start, profile: "edit" })["profile"], "edit");
  assert.throws(() => validatePayload("run.start", { ...start, profile: "shell" }), ZBridgeError);
});

test("IPC run.start 按 MCP 相同的形状校验单次自动执行意图", () => {
  const start = { workspaceSlug: "main", prompt: "hi", clientRequestId: "r-1" };
  assert.equal(Object.hasOwn(validatePayload("run.start", start), "automaticOperations"), false);
  const automaticOperations = { patch: true, commandId: "smoke" };
  assert.deepEqual(validatePayload("run.start", { ...start, automaticOperations })["automaticOperations"], automaticOperations);
  for (const invalid of [{}, { patch: false }, { commandId: "smoke;echo" }, { commandId: "smoke", command: "echo" }]) {
    assert.throws(
      () => validatePayload("run.start", { ...start, automaticOperations: invalid }),
      (error: unknown) => error instanceof ZBridgeError && error.code === "INVALID_ARGUMENT",
    );
  }
});

test("未知 kind 校验直接拒绝", () => {
  assert.throws(() => validatePayload("exec.arbitrary", {}), (error: unknown) => error instanceof ZBridgeError);
});

test("run.get 需要 runId 或 clientRequestId 之一", () => {
  assert.throws(() => validatePayload("run.get", {}), ZBridgeError);
  assert.ok(validatePayload("run.get", { runId: RUN }) !== null);
});

test("approval.decide 需要完整上下文（payloadHash/epoch/attempt）", () => {
  const base = { approvalId: "apr_00000000-0000-4000-8000-000000000003", decision: "allow_once" };
  assert.throws(() => validatePayload("approval.decide", base), ZBridgeError, "缺少上下文应拒绝");
  const ok = validatePayload("approval.decide", {
    ...base,
    payloadHash: "sha256:abcdef0123456789",
    serverEpoch: 3,
    attemptId: "att_1",
  });
  assert.equal(ok["serverEpoch"], 3);
});

test("响应编码是单行 NDJSON", () => {
  const line = encodeResponse({ v: 1, id: "x", ok: true, result: { prompt: "含\n换行" } });
  assert.equal(line.endsWith("\n"), true);
  assert.equal(line.indexOf("\n"), line.length - 1, "除结尾外不得有换行（JSON 字符串内转义）");
});
