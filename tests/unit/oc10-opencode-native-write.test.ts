import assert from "node:assert/strict";
import { linkSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { OpenCodeHttpAdapter, type OpenCodeAdapterOptions } from "../../src/backend/opencode/adapter.ts";
import { ApprovalCoordinator, prepareNativeWriteApproval, type ApprovalContext } from "../../src/backend/opencode/approvals.ts";
import { OpenCodeApi } from "../../src/backend/opencode/client.ts";
import { OpencodeHttpClient } from "../../src/backend/opencode/http.ts";
import { buildControlledConfig, permissionRules } from "../../src/backend/opencode/profile.ts";
import { parseMessageList, parsePermissionList } from "../../src/backend/opencode/protocol.ts";
import { OpenCodeV2Api } from "../../src/backend/opencode/v2-client.ts";
import { buildWorkerEnv } from "../../src/backend/opencode/worker.ts";
import type { BackendApprovalRequest, BackendEventSink } from "../../src/contracts/backend.ts";
import { newId } from "../../src/contracts/ids.ts";

const SESSION = "ses_native";
const USER = "msg_user";
const ASSISTANT = "msg_assistant";
const CALL = "call_write";
const PERMISSION = "per_write";
const CONTENT = "阶段 06\n";

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oc10-write-")));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const root = join(dir, "copy");
  mkdirSync(root);
  return { dir, root, file: join(root, "approved.txt") };
}

function permission(filePath: string) {
  return {
    id: PERMISSION,
    sessionID: SESSION,
    permission: "edit",
    patterns: [filePath.slice(1)],
    metadata: { filepath: filePath, diff: "示例摘要" },
    tool: { messageID: ASSISTANT, callID: CALL },
  };
}

function messages(filePath: string, input: Record<string, unknown> = { filePath, content: CONTENT }, state = "running", tool = "write") {
  return [
    { info: { id: USER, sessionID: SESSION, role: "user" }, parts: [] },
    {
      info: { id: ASSISTANT, sessionID: SESSION, role: "assistant", parentID: USER },
      parts: [{ id: "tool_part", type: "tool", messageID: ASSISTANT, callID: CALL, tool, state: { status: state, input } }],
    },
  ];
}

function request(raw: Record<string, unknown>) {
  const [parsed] = parsePermissionList([raw]).requests;
  assert.ok(parsed);
  return parsed;
}

test("OpenCode 的删除命令必须与 bash 权限请求和工具输入完全一致", (t) => {
  const { root, file } = fixture(t);
  writeFileSync(file, CONTENT);
  const command = `/bin/rm -- '${file}'`;
  const raw = { ...permission(file), permission: "bash", patterns: [command], metadata: { command } };
  const assistants = parseMessageList(messages(file, { command, workdir: root }, "running", "bash")).messages.slice(1);
  assert.equal(prepareNativeWriteApproval(request(raw), assistants, root).kind, "denied");
  const opts = { allowNativeWrite: false, allowNativeCommandDelete: true };
  const ready = prepareNativeWriteApproval(request(raw), assistants, root, opts);
  assert.ok(ready.kind === "ready");
  assert.equal(ready.toolName, "bash");
  assert.deepEqual(JSON.parse(ready.argumentsText), { tool: "bash", command, workdir: root, filePath: file, previousContent: CONTENT });
  for (const mismatch of [{ metadata: { command: "/bin/true" } }, { patterns: [command, "/bin/true"] }]) {
    assert.equal(prepareNativeWriteApproval(request({ ...raw, ...mismatch }), assistants, root, opts).kind, "denied");
  }
});

test("strict native write requires the edit profile and a sandbox profile", () => {
  const options = {
    executable: "/not-run", workspaceRoot: "/not-run", runDir: "/not-run",
    providerConfigs: { minimax: {} },
    modelProfiles: { default: { providerID: "minimax", modelID: "test" } },
    policyProfile: "edit", strictNativeWriteApprovals: true,
  } as const satisfies OpenCodeAdapterOptions;
  assert.throws(() => new OpenCodeHttpAdapter(options), { code: "PROFILE_NOT_ALLOWED" });
  assert.throws(
    () => new OpenCodeHttpAdapter({ ...options, policyProfile: "review", sandboxProfile: "/sandbox.sb" }),
    { code: "PROFILE_NOT_ALLOWED" },
  );
  assert.doesNotThrow(() => new OpenCodeHttpAdapter({ ...options, sandboxProfile: "/sandbox.sb" }));
  assert.doesNotThrow(() => new OpenCodeHttpAdapter({ ...options, strictNativeWriteApprovals: false }));
});

test("strict native configuration allows read, factual questions and single-file edit approval", () => {
  const policy = { "*": "deny", read: "allow", question: "allow", edit: "ask", bash: "deny", shell: "deny" };
  assert.deepEqual(Object.fromEntries(permissionRules("edit", true).map((row) => [row.permission, row.action])), policy);
  const config = buildControlledConfig({
    providers: { minimax: {} }, defaultModelRef: "minimax/test", policyProfile: "edit", strictNativeWriteApprovals: true,
  });
  assert.deepEqual(config["permission"], policy);
  assert.equal(config["formatter"], false);
  assert.equal(config["lsp"], false);
  const fixture = { providerConfigs: {}, registeredProviderIDs: [], runDir: "/isolated", configPath: "/isolated/config.json", password: "fixture", baseEnv: {} };
  const strict = buildWorkerEnv({ ...fixture, strictNativeWriteApprovals: true });
  assert.equal(strict.env["OPENCODE_DISABLE_PROJECT_CONFIG"], "1");
  assert.equal(strict.env["OPENCODE_DISABLE_DEFAULT_PLUGINS"], "1");
  const review = buildWorkerEnv(fixture);
  assert.equal(review.env["OPENCODE_DISABLE_PROJECT_CONFIG"], undefined);
  assert.equal(review.env["OPENCODE_DISABLE_DEFAULT_PLUGINS"], undefined);
});

test("native approval waits for the running tool input and freezes the exact creation payload", (t) => {
  const { root, file } = fixture(t);
  const pending = parseMessageList(messages(file, {}, "pending")).messages;
  assert.deepEqual(prepareNativeWriteApproval(request(permission(file)), pending, root), { kind: "waiting" });
  const running = parseMessageList(messages(file)).messages;
  const prepared = prepareNativeWriteApproval(request(permission(file)), running, root);
  assert.deepEqual(prepared, {
    kind: "ready",
    toolName: "write",
    argumentsText: JSON.stringify({ tool: "write", filePath: file, content: CONTENT }),
    targetPath: "approved.txt",
    baselineIdentity: null,
  });
  assert.equal(prepareNativeWriteApproval(request(permission(file)), [...running, ...running], root).kind, "denied");
  assert.equal(prepareNativeWriteApproval(request(permission(file)), parseMessageList(messages(file, undefined, "running", "edit")).messages, root).kind, "denied");
});

test("native approval freezes both complete texts and the target identity for an existing text file", (t) => {
  const { root, file } = fixture(t);
  const previousContent = "\ufeff阶段 05\r\n";
  writeFileSync(file, previousContent);
  const result = prepareNativeWriteApproval(request(permission(file)), parseMessageList(messages(file)).messages, root);
  assert.equal(result.kind, "ready");
  assert.equal(result.argumentsText, JSON.stringify({ tool: "write", filePath: file, content: CONTENT, previousContent }));
  assert.equal(result.targetPath, "approved.txt");
  assert.ok(result.baselineIdentity);
});

test("native apply_patch requires opt-in and exactly one existing text deletion", (t) => {
  const { dir, root, file } = fixture(t);
  const previousContent = "remove only this file\n";
  const pathWithoutRoot = file.slice(1);
  const deleteRequest = { ...permission(file), metadata: { filepath: pathWithoutRoot, diff: "示例摘要" } };
  const deletePatch = (path: string) => `*** Begin Patch\n*** Delete File: ${path}\n*** End Patch`;
  const patchText = deletePatch("approved.txt");
  const deleteMessages = parseMessageList(messages(file, { patchText }, "running", "apply_patch")).messages;
  const parsedRequest = request(deleteRequest);
  const deleteOnly = { allowNativeDelete: true, allowNativeWrite: false };
  assert.equal(prepareNativeWriteApproval(parsedRequest, deleteMessages, root).kind, "denied");
  assert.equal(prepareNativeWriteApproval(parsedRequest, deleteMessages, root, deleteOnly).kind, "denied");
  writeFileSync(file, previousContent);
  const prepared = prepareNativeWriteApproval(parsedRequest, deleteMessages, root, deleteOnly);
  assert.equal(prepared.kind, "ready");
  assert.equal(prepared.toolName, "apply_patch");
  assert.equal(prepared.targetPath, "approved.txt");
  assert.equal(prepared.argumentsText, JSON.stringify({ tool: "apply_patch", filePath: file, patchText, previousContent }));
  assert.ok(prepared.baselineIdentity);
  writeFileSync(join(dir, "outside.txt"), previousContent);
  writeFileSync(join(root, ".env"), previousContent);
  assert.equal(prepareNativeWriteApproval(request(permission(file)), parseMessageList(messages(file)).messages, root, deleteOnly).kind, "denied");
  for (const input of [
    { patchText: deletePatch(join(dir, "outside.txt")) },
    { patchText: deletePatch(".env") },
    { patchText: patchText.replace("*** End Patch", "*** Delete File: other.txt\n*** End Patch") },
    { patchText: patchText.replace("Delete File", "Add File") },
    { patchText, unrelated: true },
  ]) {
    const actual = parseMessageList(messages(file, input, "running", "apply_patch")).messages;
    assert.equal(prepareNativeWriteApproval(parsedRequest, actual, root, deleteOnly).kind, "denied");
  }
  const mismatched = request({ ...deleteRequest, patterns: ["another.txt"] });
  assert.equal(prepareNativeWriteApproval(mismatched, deleteMessages, root, deleteOnly).kind, "denied");
});

test("native approval rejects protected, out-of-copy, indirect, non-text, mismatched and oversized targets or input", (t) => {
  const { dir, root, file } = fixture(t);
  const nested = join(root, "nested");
  const linked = join(root, "linked");
  const hardlink = join(root, "hardlink.txt");
  const binary = join(root, "binary.txt");
  const symlink = join(root, "dangling.txt");
  const oversized = join(root, "oversized.txt");
  mkdirSync(nested);
  symlinkSync(nested, linked);
  const outside = join(dir, "outside.txt");
  writeFileSync(outside, "keep\n");
  linkSync(outside, hardlink);
  symlinkSync(join(dir, "missing.txt"), symlink);
  writeFileSync(binary, Buffer.from([0xff, 0xfe]));
  writeFileSync(oversized, "a".repeat(5_000));
  const cases = [
    { path: hardlink },
    { path: symlink },
    { path: nested },
    { path: binary },
    { path: oversized },
    { path: join(nested, "opencode.json") },
    { path: outside },
    { path: join(linked, "indirect.txt") },
    { path: join(root, "*.txt") },
    { path: file, raw: { ...permission(file), patterns: [file.slice(1), "other"] } },
    { path: file, raw: { ...permission(file), patterns: [file.slice(1), null] } },
    { path: file, raw: permission(join(root, "other.txt")) },
    { path: file, input: { filePath: file, content: "\n".repeat(1_000) } },
    { path: file, input: { filePath: file, content: "\ud800" } },
    { path: file, input: { filePath: file, content: CONTENT, append: true } },
  ];
  for (const scenario of cases) {
    const parsed = parseMessageList(messages(scenario.path, scenario.input)).messages;
    assert.equal(prepareNativeWriteApproval(request(scenario.raw ?? permission(scenario.path)), parsed, root).kind, "denied", scenario.path);
  }
});

test("strict coordinator leaves non-write tools out of the operator queue and does not send a stale allow", async (t) => {
  const { root, file } = fixture(t);
  const approval = new ApprovalCoordinator();
  const replies: string[] = [];
  const asks: BackendApprovalRequest[] = [];
  let latestMessages = messages(file);
  let beforeDecision = () => {};
  const api = new OpenCodeApi(new OpencodeHttpClient({
    baseUrl: "http://fake-opencode.invalid", authorization: "offline-test",
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/permission") return Response.json([permission(file)]);
      if (path.endsWith("/message")) return Response.json(latestMessages);
      replies.push(String(init?.body));
      return Response.json(true);
    },
  }));
  const sink: BackendEventSink = {
    emit() {},
    requestInput: async () => "unsupported",
    requestApproval: async (request) => {
      asks.push(request);
      beforeDecision();
      return { decision: "allow_once", actor: "operator" };
    },
  };
  const strictNativeWrite = { workspaceRoot: root, assistants: parseMessageList(messages(file)).messages, userMessageId: USER, isStopping: () => false };
  const context: ApprovalContext = {
    runId: newId("run", "00000000-0000-4000-8000-0000000000a1"),
    attemptId: "att_test", serverEpoch: 1, sessionId: SESSION,
    deadlineMs: Date.now() + 30_000, approvalTimeoutMs: 5_000,
    ownsMessage: (id) => id === ASSISTANT,
    strictNativeWrite,
  };

  const unready = { ...context, strictNativeWrite: { ...strictNativeWrite, assistants: parseMessageList(messages(file, {}, "pending")).messages } };
  assert.equal((await approval.process([request(permission(file))], unready, api, sink, Date.now)).kind, "none");
  assert.equal(asks.length, 0);
  assert.deepEqual(replies, []);

  const unsupported = request({ ...permission(file), id: "per_bash", permission: "bash", tool: { messageID: ASSISTANT, callID: "call_bash" } });
  assert.equal((await approval.process([unsupported], context, api, sink, Date.now)).kind, "denied");
  assert.equal(asks.length, 0);
  assert.deepEqual(replies, ['{"reply":"reject"}']);

  assert.equal((await approval.process([request(permission(file))], context, api, sink, Date.now)).kind, "allowed");
  assert.equal(asks[0]?.argumentsText, JSON.stringify({ tool: "write", filePath: file, content: CONTENT }));
  assert.deepEqual(replies, ['{"reply":"reject"}', '{"reply":"once"}']);

  latestMessages = messages(file, { filePath: file, content: "changed\n" });
  const changed = await new ApprovalCoordinator().process([request(permission(file))], context, api, sink, Date.now);
  assert.equal(changed.kind, "channel_lost");
  assert.equal(asks.length, 2);
  assert.deepEqual(replies, ['{"reply":"reject"}', '{"reply":"once"}']);

  latestMessages = messages(file);
  writeFileSync(file, "previous\n");
  assert.equal((await new ApprovalCoordinator().process([request(permission(file))], context, api, sink, Date.now)).kind, "allowed");
  assert.equal(asks.at(-1)?.argumentsText, JSON.stringify({ tool: "write", filePath: file, content: CONTENT, previousContent: "previous\n" }));
  assert.deepEqual(replies, ['{"reply":"reject"}', '{"reply":"once"}', '{"reply":"once"}']);

  beforeDecision = () => writeFileSync(file, "externally changed\n");
  const staleBaseline = await new ApprovalCoordinator().process([request(permission(file))], context, api, sink, Date.now);
  assert.equal(staleBaseline.kind, "channel_lost");
  assert.deepEqual(replies, ['{"reply":"reject"}', '{"reply":"once"}', '{"reply":"once"}']);
});

test("OpenCode 2.x once is bound to the exact file diff, call and current baseline", async (t) => {
  const { root, file } = fixture(t);
  const path = "approved.txt";
  const input = { path, oldString: "draft", newString: "ready", replaceAll: true };
  const before = "status=draft\nnote=keep\nstatus=draft\n";
  const after = before.replaceAll("draft", "ready");
  writeFileSync(file, before);
  const headers = `Index: ${path}\n${"=".repeat(67)}\n--- ${path}\n+++ ${path}\n`;
  const patch = headers + "@@ -1,3 +1,3 @@\n-status=draft\n+status=ready\n note=keep\n-status=draft\n+status=ready\n";
  const preview = { file: path, patch, status: "modified" };
  const permission = {
    id: PERMISSION, sessionID: SESSION, action: "edit", resources: [path],
    source: { type: "tool", messageID: ASSISTANT, id: CALL }, metadata: { files: [preview] },
  };
  let current = permission;
  const replies: { path: string; body: unknown }[] = [];
  const api = new OpenCodeV2Api(new OpencodeHttpClient({
    baseUrl: "http://fake-opencode.invalid", authorization: "offline-test",
    fetchImpl: async (url, init) => {
      const endpoint = new URL(String(url)).pathname;
      if (endpoint === "/openapi.json") {
        const path = "/api/session/{sessionID}/permission/{requestID}/reply";
        return Response.json({ openapi: "3.1.0", paths: { [path]: { post: {
          operationId: "session.permission.reply",
          responses: { "204": { description: "No Content" } },
          requestBody: { content: { "application/json": { schema: {
            type: "object", required: ["decision"],
            properties: { decision: { type: "string", enum: ["once", "reject"] } },
          } } } },
        } } } });
      }
      if (endpoint === "/api/permission/request") return Response.json({ data: [current] });
      if (endpoint.endsWith("/message")) return Response.json({ data: [
        { id: ASSISTANT, type: "assistant", time: { created: 2 },
          content: [{ id: CALL, name: "edit", type: "tool", state: { status: "running", input } }] },
        { id: USER, type: "user", time: { created: 1 }, text: "example" },
      ] });
      replies.push({ path: endpoint, body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 204 });
    },
  }), "2.4.3", true);
  const transcript = await api.messages(SESSION);
  const listed = await api.permissions();
  assert.ok(transcript.ok && listed.ok);
  const item = listed.value.requests[0]!;
  const strict = {
    protocol: "v2" as const, allowNativeWrite: true, workspaceRoot: root,
    assistants: transcript.value.messages, userMessageId: USER, isStopping: () => false,
  };
  const context: ApprovalContext = {
    runId: newId("run", "00000000-0000-4000-8000-0000000000a1"),
    attemptId: "att_test", serverEpoch: 1, sessionId: SESSION,
    deadlineMs: Date.now() + 30_000, approvalTimeoutMs: 5_000,
    ownsMessage: (id) => id === ASSISTANT, strictNativeWrite: strict,
  };
  const ready = prepareNativeWriteApproval(item, strict.assistants, root, strict);
  assert.ok(ready.kind === "ready");
  assert.deepEqual(JSON.parse(ready.argumentsText), {
    tool: "edit", filePath: file, oldString: input.oldString, newString: input.newString, replaceAll: true, matchCount: 2,
  });
  assert.equal(prepareNativeWriteApproval(item, strict.assistants, root, { ...strict, allowNativeWrite: false }).kind, "denied");
  assert.equal(prepareNativeWriteApproval(item, strict.assistants, root, { ...strict, nativeWriteOnly: true }).kind, "denied");
  for (const mismatch of [
    { patterns: [path, "other.txt"] },
    { filePreview: undefined },
    { filePreview: { ...item.filePreview!, file: "other.txt" } },
    { filePreview: { ...item.filePreview!, patch: patch.replace("+status=ready", "+status=other") } },
    { filePreview: { ...item.filePreview!, patch: patch + patch } },
  ]) {
    assert.equal(prepareNativeWriteApproval({ ...item, ...mismatch }, strict.assistants, root, strict).kind, "denied");
  }
  let beforeDecision = () => {};
  const sink: BackendEventSink = {
    emit() {}, requestInput: async () => "unsupported",
    requestApproval: async () => { beforeDecision(); return { decision: "allow_once", actor: "operator" }; },
  };
  const process = () => new ApprovalCoordinator().process([item], context, api, sink, Date.now);
  assert.equal((await process()).kind, "allowed");
  assert.deepEqual(replies, [{ path: `/api/session/${SESSION}/permission/${PERMISSION}/reply`, body: { decision: "once" } }]);

  beforeDecision = () => { writeFileSync(file, after); };
  assert.equal((await process()).kind, "channel_lost");
  writeFileSync(file, before);
  beforeDecision = () => { current = { ...permission, metadata: { files: [{ ...preview, patch: patch + patch }] } }; };
  assert.equal((await process()).kind, "channel_lost");
  assert.equal(replies.length, 1);
});
