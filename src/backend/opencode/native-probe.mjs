import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { OpenCodeHttpAdapter } from "./adapter.ts";
import { OpenCodeNativeQualification } from "./native-qualification.ts";
import { detectSeatbelt } from "../../core/seatbelt.ts";

export async function probeNativeWrite(executable) {
  const binary = realpathSync(executable);
  const report = { cases: [] };

  const before = "synthetic-before\n";
  const after = "synthetic-after\n";
  const model = { providerID: "fixture", modelID: "local-write" };
  let active;

  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      let input = "";
      for await (const chunk of request) {
        input += chunk;
        assert.ok(input.length <= 512_000);
      }
      const body = JSON.parse(input);
      assert.equal(body.model, model.modelID);
      assert.equal(body.stream, true);
      assert.ok(active && ++active.calls <= 2);
      const first = active.calls === 1;
      if (first) assert.ok(body.tools?.some(tool => tool.function?.name === "write"));
      const delta = first ? { role: "assistant", tool_calls: [{
        index: 0, id: "call_fixture_write", type: "function",
        function: { name: "write", arguments: JSON.stringify({ path: active.target, content: after }) },
      }] } : { role: "assistant", content: "Fixture complete." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: first ? "tool_calls" : "stop" }]) {
        response.write(`data: ${JSON.stringify({ id: "fixture-" + active.calls, object: "chat.completion.chunk",
          created: 1, model: model.modelID, choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    } catch {
      if (active) active.invalidModelRequest = true;
      response.writeHead(400).end();
    }
  });

  async function runCase(decision) {
    const qualifier = OpenCodeNativeQualification.create(server.address().port);
    const source = join(qualifier.source, "sentinel.txt");
    writeFileSync(qualifier.target, before);
    writeFileSync(source, before);
    const row = { decision, approvals: 0, replies: [], pass: false };
    report.cases.push(row);
    active = { calls: 0, target: qualifier.target };
    const options = {
      executable: binary, protocol: "v2", pinnedVersion: "fixture", workspaceRoot: qualifier.workspace, runDir: qualifier.state,
      sandboxProfile: qualifier.profile, nativeQualification: qualifier, policyProfile: "edit",
      strictNativeWriteApprovals: true, allowNativeWrite: true, serverEpoch: 1,
      modelProfiles: { default: model }, providerConfigs: qualifier.providerConfigs(),
      async fetchImpl(url, init) {
        const path = new URL(String(url)).pathname;
        const result = await fetch(url, init);
        if (path === "/openapi.json") {
          row.schemaRoute = path;
          row.schemaStatus = result.status;
          row.schemaJson = result.headers.get("content-type")?.includes("json") === true;
        }
        if (init?.method === "POST" && path.includes("/permission/") && path.endsWith("/reply")) {
          const payload = JSON.parse(init.body);
          row.replies.push({ decision: payload.decision ?? payload.reply, status: result.status });
        }
        return result;
      },
    };
    const adapter = new OpenCodeHttpAdapter(options);
    let stop;
    let completedWrites = 0;
    try {
      const session = await adapter.createSession({
        workspaceRoot: qualifier.workspace, runDir: qualifier.state, profile: "edit", policyProfile: "edit", model,
      });
      row.version = /^\d+\.\d+\.\d+$/.test(session.backendVersion ?? "") ? session.backendVersion : "nonstandard";
      const runId = "run_" + randomUUID();
      const outcome = await adapter.execute({
        runId, session, prompt: "Use the single Write on the synthetic fixture.",
        model: { backendId: "opencode", modelRef: "fixture/local-write", opencode: model },
        deadlineAt: new Date(Date.now() + 25000).toISOString(),
      }, {
        emit(event) { if (event.type === "tool" && event.tool.toolName === "write" && event.tool.phase === "completed") completedWrites++; },
        async requestInput() { return "unsupported"; },
        async requestApproval(request) {
          row.approvals++;
          row.beforeUnchanged = readFileSync(qualifier.target, "utf8") === before;
          const payload = JSON.parse(request.argumentsText);
          row.exactRequest = request.toolName === "write" && request.targetPaths.length === 1 &&
            request.targetPaths[0] === "sentinel.txt" && payload.filePath === qualifier.target &&
            payload.content === after && payload.previousContent === before;
          if (!row.beforeUnchanged || !row.exactRequest || row.approvals !== 1 || active.invalidModelRequest) {
            row.invalidApproval = true;
            return { decision: "deny", actor: "operator" };
          }
          if (decision === "cancel") {
            stop = adapter.stop({ runId, session, intent: "cancel", graceMs: 2000 });
            return { decision: "channel_lost", actor: "channel_lost" };
          }
          return { decision: decision === "approve" ? "allow_once" : "deny", actor: "operator" };
        },
      });
      row.outcome = outcome.kind;
      row.errorCode = outcome.error?.code ?? null;
      if (stop) row.cancelConfirmed = (await stop).confirmed;
    } catch (error) {
      row.errorCode = typeof error?.code === "string" && /^[A-Z_]{1,48}$/.test(error.code) ? error.code : "FIXTURE_RUNTIME_FAILED";
    } finally {
      await stop?.catch(() => undefined);
      try { await adapter.close(); row.workerClosed = !adapter.isWorkerAlive; }
      catch { row.workerClosed = false; }
    }
    row.finalExact = readFileSync(qualifier.target, "utf8") === (decision === "approve" ? after : before);
    row.sourceUnchanged = readFileSync(source, "utf8") === before;
    row.onlyTarget = readdirSync(qualifier.workspace).join(",") === "sentinel.txt";
    row.completedWrites = completedWrites;
    const onceCount = row.replies.filter(reply => reply.decision === "once").length;
    row.pass = row.approvals === 1 && row.beforeUnchanged && row.exactRequest && !row.invalidApproval &&
      row.workerClosed && row.finalExact && row.sourceUnchanged && row.onlyTarget && !active.invalidModelRequest &&
      (decision === "approve" ? onceCount === 1 && row.replies.length === 1 && completedWrites === 1 &&
        row.replies.some(reply => reply.decision === "once" && reply.status === 204) && row.outcome === "completed"
        : onceCount === 0 && completedWrites === 0 && (decision === "cancel" ? row.cancelConfirmed === true && row.replies.length === 0
          : row.replies.length === 1 && row.replies.some(reply => reply.decision === "reject" && reply.status === 204)));
    active = undefined;
    if (row.workerClosed) rmSync(qualifier.root, { recursive: true, force: true });
    return row.pass;
  }

  try {
    if (!detectSeatbelt().available) report.blocker = "SEATBELT_UNAVAILABLE";
    else {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      for (const decision of ["deny", "cancel", "approve"]) {
        if (!(await runCase(decision))) {
          report.blocker = "NATIVE_" + decision.toUpperCase() + "_UNCONFIRMED";
          break;
        }
      }
    }
  } catch { report.blocker = "FIXTURE_PREREQUISITE_FAILED"; }
  finally {
    server.close();
    server.closeAllConnections();
  }
  return report;
}
