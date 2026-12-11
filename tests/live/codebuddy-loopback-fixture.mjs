import assert from "node:assert/strict";
import { once } from "node:events";
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

export function stagePackages(systemNpmRoot, destination) {
  const scope = join(destination, "node_modules", "@tencent-ai");
  mkdirSync(scope, { recursive: true });
  const result = {};
  for (const [key, name] of [["cli", "codebuddy-code"], ["sdk", "agent-sdk"]]) {
    const source = realpathSync(join(systemNpmRoot, "@tencent-ai", name));
    const { version, name: packageName } = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    assert.equal(packageName, "@tencent-ai/" + name);
    assert.match(version, /^\d+\.\d+\.\d+$/);
    result[key + "Version"] = version;
    result[key] = join(scope, name);
    cpSync(source, result[key], { recursive: true, verbatimSymlinks: true });
  }
  return { ...result, executable: realpathSync(join(result.cli, "bin/codebuddy")),
    sdkEntry: realpathSync(join(result.sdk, "lib/index.js")) };
}

export async function reserveIpcPort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

export function loopbackRules(mockPort, ipcPort) {
  for (const port of [mockPort, ipcPort]) assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  assert.notEqual(mockPort, ipcPort);
  return `(allow network-bind network-inbound (local ip "localhost:${ipcPort}"))
(allow network-outbound (remote ip "localhost:${ipcPort}") (remote ip "localhost:${mockPort}"))`;
}

export function writeModels(configDir, model, port) {
  writeFileSync(join(configDir, "models.json"), JSON.stringify({
    models: [{ id: model, name: model, vendor: "OpenAI", url: `http://127.0.0.1:${port}/v1/chat/completions`,
      apiKey: "fixture-only", supportsToolCall: true, maxInputTokens: 32768, maxOutputTokens: 1024 }],
    availableModels: [model],
  }), { mode: 0o600 });
}

export async function startWriteMock({ target, replacement, model, promptMarker, baseline, catalogOnly = false }) {
  const stats = { messages: 0, unexpected_route: 0, writeOnly: false, toolReceipts: 0, errors: 0 };
  const id = "call_fixture_write";
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        stats.unexpected_route++;
        return res.writeHead(404).end();
      }
      stats.messages++;
      let text = "";
      for await (const chunk of req) { text += chunk; assert.ok(text.length < 512000); }
      const body = JSON.parse(text);
      stats.modelMatches = body.model === model;
      stats.stream = body.stream === true;
      stats.markerMatches = Array.isArray(body.messages) && JSON.stringify(body.messages).includes(promptMarker);
      stats.modelTools = body.tools?.map(tool => /^[A-Za-z_]{1,50}$/.test(tool.function?.name) ? tool.function.name : "other");
      if (baseline !== undefined && stats.messages === 1) {
        stats.baselineInRequest = body.messages?.some(message => {
          const parts = Array.isArray(message.content) ? message.content.map(part => part?.text) : [message.content];
          return parts.some(part => typeof part === "string" && part.includes(baseline));
        }) ?? false;
        assert.ok(stats.baselineInRequest);
      }
      assert.equal(body.model, model);
      assert.equal(body.stream, true);
      assert.ok(Array.isArray(body.messages) && JSON.stringify(body.messages).includes(promptMarker));
      assert.deepEqual(body.tools?.map(tool => [tool.type, tool.function?.name]), [["function", "Write"]]);
      stats.writeOnly = true;
      const receipt = body.messages.find(message => message.role === "tool" && message.tool_call_id === id);
      assert.equal(Boolean(receipt), stats.messages === 2);
      assert.ok(stats.messages <= 2);
      if (receipt) {
        stats.toolReceipts++;
        const result = JSON.stringify(receipt.content);
        stats.toolResult = /read.{0,100}first|has not been read|must read|read it first/i.test(result) ? "requires_read"
          : /permission denied|operation not permitted|EACCES|EPERM/i.test(result) ? "file_access"
          : /approved|writ(?:ten|e)|created|updated/i.test(result) ? "write_related" : "other";
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const emit = (delta, finish_reason = null) => res.write("data: " + JSON.stringify({
        id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model,
        choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n");
      emit({ role: "assistant" });
      if (catalogOnly) {
        assert.equal(stats.messages, 1);
        emit({ content: "Catalog observed." });
      } else if (receipt) emit({ content: "Fixture complete." });
      else {
        emit({ tool_calls: [{ index: 0, id, type: "function", function: { name: "Write", arguments: "" } }] });
        emit({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ file_path: target, content: replacement }) } }] });
      }
      emit({}, catalogOnly || receipt ? "stop" : "tool_calls");
      res.end("data: [DONE]\n\n");
    } catch {
      stats.errors++;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { stats, port: server.address().port, close() {
    return new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  } };
}
