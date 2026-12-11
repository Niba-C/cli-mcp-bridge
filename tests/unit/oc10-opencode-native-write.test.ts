import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { OpenCodeHttpAdapter, type OpenCodeAdapterOptions } from "../../src/backend/opencode/adapter.ts";
import { ApprovalCoordinator, prepareNativeWriteApproval, type ApprovalContext } from "../../src/backend/opencode/approvals.ts";
import { OpencodeHttpClient } from "../../src/backend/opencode/http.ts";
import { buildControlledConfig, permissionRules } from "../../src/backend/opencode/profile.ts";
import { parseMessageList, parsePermissionList } from "../../src/backend/opencode/protocol.ts";
import { OpenCodeV2Api } from "../../src/backend/opencode/v2-client.ts";
import { buildWorkerEnv } from "../../src/backend/opencode/worker.ts";
import type { BackendEventSink } from "../../src/contracts/backend.ts";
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

test("V1 and unsupported V2 tool names cannot request native file approval", (t) => {
  const { root, file } = fixture(t);
  const item = request(permission(file));
  const options = { protocol: "v2", allowNativeWrite: true, attemptId: "att_test", serverEpoch: 1 } as const;
  assert.equal(prepareNativeWriteApproval(item, parseMessageList(messages(file)).messages, root,
    { ...options, protocol: "v1" }).kind, "denied");
  for (const tool of ["apply_patch", "delete", "bash", "execute", "opencode_worktree_remove"]) {
    const parts = parseMessageList(messages(file, { path: file, content: CONTENT }, "running", tool)).messages;
    assert.equal(prepareNativeWriteApproval(item, parts, root, options).kind, "denied");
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
  let toolState = "running";
  let latestInput = input;
  const sequence: string[] = [];
  const replies: { path: string; body: unknown }[] = [];
  const api = new OpenCodeV2Api(new OpencodeHttpClient({
    baseUrl: "http://fake-opencode.invalid", authorization: "offline-test",
    fetchImpl: async (url, init) => {
      const endpoint = new URL(String(url)).pathname;
      if (endpoint === "/api/plugin") {
        return Response.json({ data: [{ id: "fixture.provider", state: { status: "active" } }] });
      }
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
          content: [{ id: CALL, name: "edit", type: "tool", state: { status: toolState, input: latestInput } }] },
        { id: USER, type: "user", time: { created: 1 }, text: "example" },
      ] });
      const body = JSON.parse(String(init?.body)) as { decision: string };
      sequence.push(body.decision);
      replies.push({ path: endpoint, body });
      return new Response(null, { status: 204 });
    },
  }), "2.4.3", true);
  const transcript = await api.messages(SESSION);
  const listed = await api.permissions();
  assert.ok(transcript.ok && listed.ok);
  const item = listed.value.requests[0]!;
  const strict = {
    protocol: "v2" as const, allowNativeWrite: true, attemptId: "att_test", serverEpoch: 1, workspaceRoot: root,
    assistants: transcript.value.messages, userMessageId: USER, isStopping: () => false,
    verifyNativeToolCatalog: async () => true,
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
    tool: "edit", targetPath: path, beforeBytes: Buffer.byteLength(before), afterBytes: Buffer.byteLength(after),
    addedBytes: 10, removedBytes: 10, replacements: 2, digest: ready.nativeWrite.digest, truncated: true,
  });
  assert.equal(prepareNativeWriteApproval(item, strict.assistants, root, { ...strict, allowNativeWrite: false }).kind, "denied");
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
  let requestedDigest: string | undefined;
  let persist = true;
  const sink: BackendEventSink = {
    emit(event) {
      if (event.type === "approval_requested") assert.equal(event.request.nativeWrite, undefined);
    },
    requestInput: async () => "unsupported",
    authorizeNativeWrite(approval) {
      assert.equal(approval.nativeWrite.digest, requestedDigest);
      sequence.push("pending");
      return persist;
    },
    confirmNativeWrite(_validation, outcome) {
      sequence.push(outcome);
      return outcome === "completed";
    },
    requestApproval: async (approval) => {
      requestedDigest = approval.nativeWrite?.digest;
      sequence.push("approval");
      beforeDecision();
      return { decision: "allow_once", actor: "operator" };
    },
  };
  const process = (coordinator = new ApprovalCoordinator()) => coordinator.process([item], context, api, sink, Date.now);
  const coordinator = new ApprovalCoordinator();
  assert.equal((await process(coordinator)).kind, "allowed");
  assert.equal((await process(coordinator)).kind, "none");
  assert.deepEqual(sequence, ["approval", "pending", "once"]);
  writeFileSync(file, after);
  toolState = "completed";
  const completed = await api.messages(SESSION);
  assert.ok(completed.ok);
  assert.equal(coordinator.reconcileNative(completed.value.messages, root, sink), true);
  assert.equal(coordinator.reconcileNative(completed.value.messages, root, sink), true);
  assert.deepEqual(sequence, ["approval", "pending", "once", "completed"]);
  toolState = "running";
  writeFileSync(file, before);
  persist = false;
  assert.equal((await process()).kind, "channel_lost");
  persist = true;
  assert.deepEqual(replies, [{ path: `/api/session/${SESSION}/permission/${PERMISSION}/reply`, body: { decision: "once" } }]);

  beforeDecision = () => { writeFileSync(file, after); };
  assert.equal((await process()).kind, "channel_lost");
  writeFileSync(file, before);
  beforeDecision = () => {
    const replacement = file + ".replacement";
    writeFileSync(replacement, before);
    renameSync(replacement, file);
  };
  assert.equal((await process()).kind, "channel_lost");
  beforeDecision = () => { latestInput = { ...input, newString: "different" }; };
  assert.equal((await process()).kind, "channel_lost");
  latestInput = input;
  beforeDecision = () => { current = { ...permission, metadata: { files: [{ ...preview, patch: patch + patch }] } }; };
  assert.equal((await process()).kind, "channel_lost");
  assert.equal(replies.length, 1);

  current = permission;
  const worktreeParts = strict.assistants.map((message) => ({
    ...message,
    parts: message.parts.map((part) => part.type === "tool" ? { ...part, toolName: "opencode_worktree_remove" } : part),
  }));
  const worktreeContext = { ...context, strictNativeWrite: { ...strict, assistants: worktreeParts } };
  const approvalCount = sequence.filter((entry) => entry === "approval").length;
  assert.equal((await new ApprovalCoordinator().process([item], worktreeContext, api, sink, Date.now)).kind, "denied");
  assert.equal(sequence.at(-1), "reject");
  assert.equal(sequence.filter((entry) => entry === "approval").length, approvalCount);

  beforeDecision = () => {};
  const mismatched = new ApprovalCoordinator();
  assert.equal((await process(mismatched)).kind, "allowed");
  writeFileSync(file, "unexpected synthetic bytes\n");
  toolState = "completed";
  const unknown = await api.messages(SESSION);
  assert.ok(unknown.ok);
  assert.equal(mismatched.reconcileNative(unknown.value.messages, root, sink), false);
  assert.equal(sequence.at(-1), "unknown");
});

test("native Write is limited to 256 KiB of valid LF UTF-8 independently of preview size", (t) => {
  const { file, root } = fixture(t);
  const target = "approved.txt";
  const maxContent = "文".repeat(87_381) + "\n";
  assert.equal(Buffer.byteLength(maxContent), 256 * 1024);
  const options = { protocol: "v2", allowNativeWrite: true, attemptId: "att_test", serverEpoch: 1 } as const;
  const prepare = (content: string, patch: string) => {
    const raw = { ...permission(file), patterns: [target], metadata: { files: [{ file: target, patch, status: "added" }] } };
    const parts = parseMessageList(messages(file, { path: target, content })).messages;
    return prepareNativeWriteApproval(request(raw), parts, root, options);
  };
  const headers = ["Index: " + target, "=".repeat(67), "--- " + target, "+++ " + target, "@@ -0,0 +1,1 @@"].join("\n") + "\n";
  const accepted = prepare(maxContent, headers + "+" + maxContent);
  assert.ok(accepted.kind === "ready");
  assert.equal(accepted.nativeWrite.beforeSha256, null);
  assert.equal(accepted.nativeWrite.afterBytes, 256 * 1024);
  assert.ok(accepted.argumentsText.length <= 2_000);
  for (const invalid of ["x" + maxContent, "\uFEFFtext\n", "bad\x00text\n", "bad\r\n", "\uD800\n"]) {
    assert.equal(prepare(invalid, headers + "+" + invalid).kind, "denied");
  }
  assert.equal(prepare(CONTENT, "文".repeat(175_000)).kind, "denied");
  writeFileSync(file, Buffer.from([0xff, 0xfe]));
  assert.equal(prepare(CONTENT, headers + "+" + CONTENT).kind, "denied");
});

test("a malformed UTF-8 backend response cannot become a valid JSON permission frame", async () => {
  const http = new OpencodeHttpClient({
    baseUrl: "http://fake-opencode.invalid", authorization: "offline-test",
    fetchImpl: async () => new Response(new Uint8Array([0x22, 0xff, 0x22])),
  });
  assert.equal((await http.requestJson("/api/permission/request")).ok, false);
});
