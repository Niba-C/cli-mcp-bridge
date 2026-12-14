#!/usr/bin/env node
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";

const version = "2.4.6";
if (process.argv[2] === "--version") console.log(version);
else await serve();

async function serve() {
  assert.equal(process.argv.slice(2).join(" "), "serve --stdio --hostname 127.0.0.1 --port 0 --log-level warn");
  const configPath = process.env.OPENCODE_CONFIG;
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const [providerID, id] = config.model.split("/");
  const model = { providerID, id };
  const partial = config.model === "fault/partial";
  assert.ok(partial || config.model === "fixture/local-write");
  const filename = partial ? "seed.txt" : "sentinel.txt";
  const workspace = realpathSync(".");
  const target = join(workspace, filename);
  const sessionID = "ses_fault_fixture";
  const sessionPath = "/api/session/" + sessionID;
  const contextPath = "/api/experimental/session/" + sessionID + "/context/raw";
  const replyPath = sessionPath + "/permission/per_fixture/reply";
  const toolMessageID = "msg_change";
  const log = join(dirname(configPath), "backend-requests.jsonl");
  const auth = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
  let running = false;
  let pending = null;
  let tool;
  let nextContent;
  let messages = [];
  const transcript = [];

  const schema = { openapi: "3.1.0", paths: { "/api/session/{sessionID}/permission/{requestID}/reply": { post: {
    operationId: "session.permission.reply", responses: { "204": {} },
    requestBody: { content: { "application/json": { schema: {
      type: "object", required: ["decision"], properties: { decision: { type: "string", enum: ["once", "reject"] } },
    } } } },
  } }, "/api/session/{sessionID}/form": { get: { responses: { "200": {} } } } } };
  const catalog = [
    { name: "write", parameters: { type: "object", required: ["path", "content"],
      properties: { path: { type: "string" }, content: { type: "string" } } } },
    { name: "edit", parameters: { type: "object", required: ["path", "oldString", "newString"],
      properties: { path: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" },
        replaceAll: { type: "boolean" } } } },
    ...["read", "glob", "grep", "question"].map(name => ({ name, parameters: { type: "object" } })),
  ];

  function currentContext() {
    const parts = [{
      slot: "tools", role: "tools", wire: "tools.definitions[]",
      text: JSON.stringify(catalog.map(({ name, parameters }) => ({ name, inputSchema: parameters }))),
    }];
    if (tool !== undefined) {
      parts.push({ slot: "messages", role: "assistant",
        ref: { kind: "part", messageID: toolMessageID, partID: tool.id, toolName: tool.name } });
    }
    return { sessionID, source: "live", throughSeq: transcript.length, model, parts };
  }

  async function completion() {
    const base = config.provider.fixture.options.baseURL;
    assert.match(base, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/);
    const response = await fetch(base + "/chat/completions", { method: "POST", redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: id, stream: true, messages,
        tools: catalog.map(definition => ({ type: "function", function: definition })) }),
    });
    assert.equal(response.status, 200);
    const events = (await response.text()).split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => line.slice(6));
    assert.equal(events.pop(), "[DONE]");
    return events.map(event => JSON.parse(event).choices[0]);
  }

  function record(type, messageId, detail) {
    transcript.unshift({ type, id: messageId, sessionID, time: { created: Date.now() }, ...detail });
  }

  async function begin(prompt) {
    assert.equal(prompt.delivery, "steer");
    assert.equal(prompt.resume, true);
    assert.equal(running, false);
    assert.equal(transcript.length, 0);
    running = true;
    messages = [{ role: "user", content: prompt.text }];
    record("user", prompt.id, { text: prompt.text });
    let call;
    if (partial) {
      assert.equal(prompt.text, "替换 seed.txt 全文");
      call = { id: "call_partial", type: "function", function: { name: "write",
        arguments: JSON.stringify({ path: target, content: "new first line\nnew second line\n" }) } };
    } else {
      const chunks = await completion();
      assert.equal(chunks.at(-1).finish_reason, "tool_calls");
      const deltas = chunks.flatMap(chunk => chunk.delta.tool_calls ?? []);
      assert.ok(deltas.length && deltas.every(delta => delta.index === 0));
      call = { id: deltas[0].id, type: "function", function: {
        name: deltas.map(delta => delta.function?.name ?? "").join(""),
        arguments: deltas.map(delta => delta.function?.arguments ?? "").join(""),
      } };
    }
    const name = call.function.name;
    assert.ok(name === "write" || (!partial && name === "edit"));
    const input = JSON.parse(call.function.arguments);
    assert.equal(input.path, target);
    assert.equal(realpathSync(target), target);
    const baseline = readFileSync(target, "utf8");
    if (name === "write") {
      assert.equal(typeof input.content, "string");
      nextContent = input.content;
    } else {
      assert.equal(input.replaceAll, false);
      assert.ok(typeof input.oldString === "string" && input.oldString.length > 0);
      assert.equal(typeof input.newString, "string");
      const segments = baseline.split(input.oldString);
      assert.equal(segments.length, 2);
      nextContent = segments.join(input.newString);
    }
    messages.push({ role: "assistant", tool_calls: [call] });
    tool = { type: "tool", name, id: call.id, state: { status: "running", input } };
    record("assistant", toolMessageID, { model, content: [tool] });
    const lines = value => {
      assert.ok(value.endsWith("\n"));
      return value.slice(0, -1).split("\n");
    };
    const before = lines(baseline);
    const after = lines(nextContent);
    const patch = ["Index: " + filename, "=".repeat(67), "--- " + filename, "+++ " + filename,
      "@@ -1," + before.length + " +1," + after.length + " @@",
      ...before.map(line => "-" + line), ...after.map(line => "+" + line), ""].join("\n");
    pending = { id: "per_fixture", sessionID, action: "edit", resources: [filename],
      source: { type: "tool", messageID: toolMessageID, id: call.id }, metadata: { files: [{ file: filename, status: "modified", patch }] } };
  }

  async function decide(decision) {
    assert.ok(pending);
    pending = null;
    assert.ok(decision === "once" || decision === "reject");
    if (decision === "once") {
      writeFileSync(target, partial ? nextContent.slice(0, nextContent.indexOf("\n") + 1) : nextContent);
      if (partial) return; // Hold the turn at the first durable line until the daemon crashes.
      tool.state.status = "completed";
    } else tool.state.status = "error";
    messages.push({ role: "tool", tool_call_id: tool.id, content: decision === "once" ? "Written" : "Denied" });
    const chunks = await completion();
    assert.equal(chunks.at(-1).finish_reason, "stop");
    record("assistant", "msg_final", { model, finish: "stop", time: { created: Date.now(), completed: Date.now() },
      content: [{ type: "text", text: chunks.map(chunk => chunk.delta.content ?? "").join("") }] });
    record("idle", "msg_idle", { outcome: decision === "once" ? "succeeded" : "failed" });
    running = false;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const route = url.pathname;
    const json = body => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    const data = value => json({ data: value });
    try {
      assert.equal(req.headers.authorization, auth);
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      if (partial) appendFileSync(log, JSON.stringify({ method: req.method, route, ...(route === replyPath ? { reply: body.decision } : {}) }) + "\n");
      if (route === "/openapi.json") return json(schema);
      if (route === "/api/info") return json({ pid: process.pid, version });
      if (route === "/api/provider") return data([{ id: providerID }]);
      if (route === "/api/model") return data([{ ...model, enabled: true }]);
      if (route === "/api/plugin" && req.method === "GET") {
        assert.equal(url.searchParams.get("location[directory]"), workspace);
        assert.deepEqual(config.plugins, ["-opencode.tools"]);
        return data([{ id: "opencode.tools", state: { status: "disabled" } }]);
      }
      if (route === contextPath && req.method === "GET") {
        assert.equal(url.searchParams.get("includePrompt"), "true");
        return data(currentContext());
      }
      if (route === "/api/session" && req.method === "POST") {
        assert.deepEqual(body.model, model);
        for (const policy of [body.permissions, config.permissions]) {
          assert.ok(policy.some(rule => rule.action === "*" && rule.resource === "*" && rule.effect === "deny"));
          assert.ok(policy.some(rule => rule.action === "edit" && rule.resource === "*" && rule.effect === "ask"));
          for (const action of ["apply_patch", "patch", "delete", "bash", "shell", "execute", "worktree_remove", "opencode_worktree_remove"]) {
            assert.ok(policy.some(rule => rule.action === action && rule.resource === "*" && rule.effect === "deny"));
          }
        }
        return data({ id: sessionID });
      }
      if (route === sessionPath) return data({ id: sessionID });
      if (route === "/api/event") return res.writeHead(200, { "content-type": "text/event-stream" }).write(": connected\n\n");
      if (route === sessionPath + "/model" && req.method === "POST") {
        assert.deepEqual(body, { model });
        return res.writeHead(204).end();
      }
      if (route === sessionPath + "/prompt" && req.method === "POST") {
        await begin(body);
        return data({ id: body.id, sessionID, type: "user", delivery: "steer", payload: { text: body.text } });
      }
      if (route === sessionPath + "/message") return data(transcript);
      if (route === "/api/permission/request") return data(pending ? [pending] : []);
      if (route === replyPath && req.method === "POST") {
        await decide(body.decision);
        return res.writeHead(204).end();
      }
      if (route === sessionPath + "/form" || route === sessionPath + "/inbox") return data([]);
      if (route === "/api/session/active") return data(running ? { [sessionID]: { type: "running" } } : {});
      if (route === sessionPath + "/interrupt" && req.method === "POST") {
        pending = null;
        running = false;
        return json({ interrupted: true });
      }
      return res.writeHead(404).end();
    } catch (error) {
      console.error("Synthetic V2 request failed", req.method, route, error.message);
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port })));
}
