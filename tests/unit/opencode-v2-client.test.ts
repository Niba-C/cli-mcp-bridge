import assert from "node:assert/strict";
import test from "node:test";
import { OpencodeHttpClient } from "../../src/backend/opencode/http.ts";
import { attributeRun, collectTools } from "../../src/backend/opencode/protocol.ts";
import { OpenCodeV2Api } from "../../src/backend/opencode/v2-client.ts";

const sessionId = "ses_fixture";
const sessionPath = `/api/session/${sessionId}`;
const model = { providerID: "fixture", id: "fixture-chat" };
const prompt = { messageID: "msg_user", providerID: model.providerID, modelID: model.id, text: "Fixture input" };

interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

function setup(handler: (request: RecordedRequest) => Response, version = "2.4.3", allowNativeWrite = false) {
  const requests: RecordedRequest[] = [];
  const api = new OpenCodeV2Api(new OpencodeHttpClient({
    baseUrl: "http://127.0.0.1:12345",
    authorization: "Basic fixture",
    async fetchImpl(url, init) {
      const target = new URL(String(url));
      const request = {
        method: init?.method ?? "GET", path: target.pathname + target.search,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null as unknown,
      };
      requests.push(request);
      return handler(request);
    },
  }), version, allowNativeWrite);
  return { api, requests };
}

function json(data: unknown): Response {
  return Response.json(data);
}

function noContent(): Response {
  return new Response(null, { status: 204 });
}

test("V2 uses the model selection endpoint and confirms the durable prompt receipt once", async () => {
  const { api, requests } = setup(({ path, body }) => {
    if (path.endsWith("/model")) return noContent();
    const item = body as { id: string; text: string; delivery: string };
    return json({ data: {
      id: item.id, sessionID: sessionId, type: "user", delivery: item.delivery, payload: { text: item.text },
    } });
  });
  assert.deepEqual(await api.promptAsync(sessionId, prompt), { ok: true, status: 200 });
  assert.deepEqual(await api.appendPrompt(sessionId, { ...prompt, messageID: "msg_steer" }, 1000), { ok: true });
  assert.deepEqual(requests, [
    { method: "POST", path: `${sessionPath}/model`, body: { model } },
    { method: "POST", path: `${sessionPath}/prompt`, body: {
      id: "msg_user", text: prompt.text, delivery: "steer", resume: true,
    } },
    { method: "POST", path: `${sessionPath}/prompt`, body: {
      id: "msg_steer", text: prompt.text, delivery: "steer", resume: false,
    } },
  ]);
});

test("V2 rejects a receipt for changed content and never retries an uncertain prompt", async () => {
  const { api, requests } = setup(({ path }) => path.endsWith("/model") ? noContent() : json({
    data: {
      id: prompt.messageID, sessionID: sessionId, type: "user", delivery: "steer", payload: { text: "Different content" },
    },
  }));
  const result = await api.promptAsync(sessionId, prompt);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.kind, "unknown");
  assert.equal(requests.filter(({ path }) => path.endsWith("/prompt")).length, 1);
});

test("V2 does not submit a prompt if the model switch lacks a valid response", async () => {
  const { api, requests } = setup(() => new Response("<html></html>"));
  const result = await api.promptAsync(sessionId, prompt);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.kind, "rejected");
  assert.deepEqual(requests.map(({ path }) => path), [`${sessionPath}/model`]);
});

test("V2 attributes newest-first snapshots by transcript order and preserves tool and idle evidence", async () => {
  const time = { created: 10, completed: 11 };
  const assistant = { type: "assistant", time, model, finish: "stop", content: [{ type: "text", text: "Fixture reply" }] };
  const user = { type: "user", time, text: "Fixture input" };
  const { api } = setup(({ path }) => {
    assert.equal(path, `${sessionPath}/message?order=desc&limit=200`);
    return json({ cursor: {}, data: [
      { id: "msg_idle", type: "idle", time, outcome: "succeeded" },
      { ...assistant, id: "msg_reply" },
      { ...user, id: "msg_steer" },
      {
        ...assistant, id: "msg_interim", finish: "tool-calls",
        content: [{ type: "tool", id: "call_fixture", name: "question", state: { status: "completed", input: {} } }],
      },
      { ...user, id: "msg_user" },
      { id: "msg_previous_idle", type: "idle", time, outcome: "succeeded" },
      { ...assistant, id: "msg_old_reply" },
      { ...user, id: "msg_old_user" },
    ] });
  });
  const result = await api.messages(sessionId);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const turn = attributeRun(result.value.messages, { sessionId, userMessageId: "msg_user", steeringIds: new Set(["msg_steer"]) });
  assert.equal(turn.confirmed, true);
  assert.deepEqual(turn.assistants.map(({ id, parentId }) => [id, parentId]), [
    ["msg_interim", "msg_user"], ["msg_reply", "msg_steer"],
  ]);
  assert.equal(turn.user?.providerId, null);
  assert.equal(turn.steering?.[0]?.v2IdleOutcome, "succeeded");
  assert.equal(turn.assistants.at(-1)?.providerId, model.providerID);
  assert.equal(turn.assistants.at(-1)?.v2IdleOutcome, "succeeded");
  assert.deepEqual(collectTools(turn.assistants).observations, [
    { callId: "call_fixture", messageId: "msg_interim", toolName: "question", state: "completed" },
  ]);
});

test("V2 stop cancels only known inbox IDs and does not mark foreign parked work idle", async () => {
  const { api, requests } = setup(({ method, path }) => {
    if (method === "DELETE") return noContent();
    if (path.endsWith("/interrupt")) return json({ interrupted: true });
    if (path.endsWith("/active")) return json({ data: {} });
    return json({ data: [{ id: "msg_user", sessionID: sessionId }, { id: "msg_other", sessionID: sessionId }] });
  });
  assert.deepEqual(await api.abort(sessionId, new Set(["msg_user"])), { ok: true, acknowledged: true });
  assert.deepEqual(await api.sessionStatus(sessionId), { ok: true, value: "absent" });
  assert.deepEqual(requests.map(({ method, path }) => [method, path]), [
    ["GET", `${sessionPath}/inbox`],
    ["DELETE", `${sessionPath}/inbox/msg_user`],
    ["POST", `${sessionPath}/interrupt`],
    ["GET", `${sessionPath}/inbox`],
    ["GET", "/api/session/active"],
  ]);
});

test("V2 reply converts native form selections to field values for a correlated question", async () => {
  const options = [{ value: "a", label: "Option A" }, { value: "b", label: "Option B" }];
  const { api, requests } = setup(({ method }) => method === "POST" ? noContent() : json({ data: [
    {
      id: "frm_fixture", sessionID: sessionId,
      metadata: { kind: "question", tool: { messageID: "msg_reply", id: "call_question" } },
      fields: [
        { key: "q0", type: "string", description: "Choose one", options },
        { key: "q1", type: "multiselect", description: "Choose one or more", options },
      ],
    },
  ] }));
  const listed = await api.questions(sessionId);
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  assert.equal(listed.value[0]?.toolMessageId, "msg_reply");
  assert.equal(listed.value[0]?.toolCallId, "call_question");
  assert.equal((await api.replyQuestion("frm_fixture", [["a"], ["b"]], 1000, "ses_other")).ok, false);
  assert.deepEqual(await api.replyQuestion("frm_fixture", [["a"], ["a", "b"]], 1000, sessionId), { ok: true });
  assert.deepEqual(requests[1], {
    method: "POST", path: `${sessionPath}/form/frm_fixture/reply`, body: { answer: { q0: "a", q1: ["a", "b"] } },
  });
});

test("V2.0 early protocol falls back to health and omits unsupported forms", async () => {
  const { api, requests } = setup(({ path }) => path === "/api/info"
    ? new Response("<html></html>")
    : path === "/api/health" ? json({ version: "2.0.3", pid: 123, healthy: true }) : new Response(null, { status: 404 }), "2.0.3");
  assert.deepEqual(await api.health(), { ok: true, healthy: true, version: "2.0.3", route: "/api/health" });
  assert.deepEqual(await api.questions(sessionId), { ok: true, value: [] });
  assert.deepEqual(requests.map(({ path }) => path), ["/api/info", "/api/health", `${sessionPath}/form`]);
});

test("V2 permission refusal uses the live OpenAPI component, never a speculative POST", async () => {
  const path = "/api/session/{sessionID}/permission/{requestID}/reply";
  for (const field of ["reply", "decision", "missing", "html", "remote"] as const) {
    const { api, requests } = setup(req => {
      if (req.path !== "/openapi.json") return noContent();
      if (field === "missing") return new Response(null, { status: 404 });
      if (field === "html") return new Response("<html></html>", { headers: { "content-type": "text/html" } });
      const property = field === "remote" ? "decision" : field;
      const schema = { type: "object", required: [property], properties: {
        [property]: { "$ref": field === "remote" ? "https://example.test/schema" : "#/components/schemas/Permission.Reply" },
        message: { type: "string" },
      } };
      return json({ openapi: "3.1.0", paths: { [path]: { post: {
        operationId: "session.permission.reply", responses: { "204": { description: "No Content" } },
        requestBody: { content: { "application/json": { schema } } },
      } } }, components: { schemas: { "Permission.Reply": { type: "string", enum: ["once", "always", "reject"] } } } });
    }, "2.88.19");
    const known = field === "decision" || field === "reply";
    assert.equal((await api.replyPermission("per_fixture", "reject", sessionId)).ok, known);
    assert.deepEqual(requests.filter(request => request.method === "POST").map(request => request.body),
      known ? [{ [field]: "reject" }] : []);
  }
});

test("HTTP 200 HTML does not start a native-write session", async () => {
  const { api, requests } = setup(() => new Response("<html>documentation</html>",
    { headers: { "content-type": "text/html" } }), "fixture", true);
  const result = await api.createSession({ title: "fixture", permission: [], providerID: "fixture", modelID: "local-write" });
  assert.equal(result.ok, false);
  assert.ok(requests.some(({ method, path }) => method === "GET" && path === "/openapi.json"));
  assert.ok(requests.every(({ method }) => method === "GET"));
});

const nativeContextRoute = "/api/experimental/session/ses_fixture/context/raw?includePrompt=true";
const permittedToolNames = ["edit", "glob", "grep", "question", "read", "write"];
const nativeCall = { messageId: "msg_current", toolCallId: "call_current", tool: "write" } as const;

function catalog(names: readonly string[] = permittedToolNames): object {
  return {
    slot: "tools", role: "tools", wire: "tools.definitions[]",
    text: JSON.stringify(names.map((name) => ({ name, description: "fixture", inputSchema: {} }))),
  };
}

test("V2 native prompt requires a disabled tool plugin and an exact live catalog for the selected model", async () => {
  const currentContext = { sessionID: sessionId, source: "live", throughSeq: 0, model, parts: [catalog()] };
  const variants = [
    {},
    { context: { ...currentContext, source: "estimated" } },
    { context: { ...currentContext, sessionID: "ses_other" } },
    { context: { ...currentContext, model: { ...model, id: "different-model" } } },
    { context: { ...currentContext, model: { ...model, variant: "different-variant" } } },
    { context: { ...currentContext, parts: [catalog(), null] } },
    { context: { ...currentContext, parts: [catalog(["edit", "glob", "grep", "question", "read", "patch"])] } },
    { context: { ...currentContext, parts: [catalog([...permittedToolNames, "opencode_worktree_remove"])] } },
    { context: { ...currentContext, parts: [catalog([...permittedToolNames.slice(0, -1), "read"])] } },
    { plugin: "opencode.tools" },
    { context: null },
  ];
  for (const [index, variant] of variants.entries()) {
    const { api, requests } = setup(({ path }) => {
      if (path.endsWith("/model")) return noContent();
      if (path === "/api/plugin") return json({ data: [{ id: variant.plugin ?? "fixture.provider", state: { status: "active" } }] });
      if (path === nativeContextRoute) return variant.context === null ? new Response(null, { status: 404 }) :
        json({ data: variant.context ?? currentContext });
      return json({ data: {
        id: prompt.messageID, sessionID: sessionId, type: "user", delivery: "steer", payload: { text: prompt.text },
      } });
    }, "2.4.6", true);
    const result = await api.promptAsync(sessionId, prompt);
    assert.equal(result.ok, index === 0);
    if (!result.ok) assert.equal(result.kind, "not_sent");
    const promptPosts = requests.filter(({ method, path }) => method === "POST" && path.endsWith("/prompt"));
    assert.equal(promptPosts.length, index === 0 ? 1 : 0);
    if (index === 0) assert.deepEqual(requests.map(({ path }) => path), [
      sessionPath + "/model", "/api/plugin", nativeContextRoute, sessionPath + "/prompt",
    ]);
  }
});

test("V2 catalog proof for permission once includes the exact live assistant tool call", async () => {
  const part = { slot: "messages", role: "assistant",
    ref: { kind: "part", messageID: nativeCall.messageId, partID: nativeCall.toolCallId, toolName: nativeCall.tool } };
  const data = { sessionID: sessionId, source: "live", throughSeq: 5, model: { ...model, variant: "default" }, parts: [catalog(), part] };
  const { api } = setup(({ path }) => {
    assert.equal(path, nativeContextRoute);
    return json({ data });
  }, "2.4.6", true);
  assert.equal(await api.hasNativeToolCatalog(sessionId, prompt, nativeCall), true);
  assert.equal(await api.hasNativeToolCatalog(sessionId, prompt, { ...nativeCall, messageId: "msg_old" }), false);
  assert.equal(await api.hasNativeToolCatalog(sessionId, prompt, { ...nativeCall, toolCallId: "call_old" }), false);
  assert.equal(await api.hasNativeToolCatalog(sessionId, prompt, { ...nativeCall, tool: "edit" }), false);
});
