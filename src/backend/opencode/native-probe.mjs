import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { OpenCodeHttpAdapter } from "./adapter.ts";
import { OpenCodeNativeQualification } from "./native-qualification.ts";
import { hasExactOpencodeNativeCatalog, OPENCODE_V2_NATIVE_FILE_TOOLS } from "./profile.ts";
import { payloadHash, sha256Hex } from "../../contracts/json.ts";
import { detectSeatbelt } from "../../core/seatbelt.ts";

export async function probeNativeWrite(executable) {
  const binary = realpathSync(executable);
  const report = { cases: [] };

  const oldText = "文档 " + "a".repeat(2200) + "📘";
  const newText = "记录 " + "b".repeat(2350) + "📗";
  const before = ["synthetic header", oldText, "keep this line", ""].join("\n");
  const hash = (text) => "sha256:" + sha256Hex(Buffer.from(text, "utf8"));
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
      if (first) {
        const names = Array.isArray(body.tools) ? body.tools.map(tool => tool.function?.name) : [];
        active.row.offeredTools = names.filter(name => typeof name === "string").sort();
        active.row.catalogVerified = hasExactOpencodeNativeCatalog(names) &&
          active.row.catalogReads >= 1 && active.row.catalogStatus === 200;
        assert.equal(active.row.catalogVerified, true);
      }
      const delta = first ? { role: "assistant", tool_calls: [{
        index: 0, id: "call_fixture_native", type: "function",
        function: { name: active.row.tool, arguments: JSON.stringify(active.input) },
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

  async function runCase(tool, decision) {
    const qualifier = OpenCodeNativeQualification.create(server.address().port);
    const source = join(qualifier.source, "sentinel.txt");
    writeFileSync(qualifier.target, before);
    writeFileSync(source, before);
    const after = tool === "write" ? newText + "\n" : before.replace(oldText, newText);
    const input = tool === "write" ? { path: qualifier.target, content: after }
      : { path: qualifier.target, oldString: oldText, newString: newText, replaceAll: false };
    const row = {
      tool, decision, protocol: "v2", approvals: 0, authorizations: 0, confirmations: 0,
      replies: [], pluginListReads: 0, catalogReads: 0, beforeBytes: Buffer.byteLength(before), afterBytes: Buffer.byteLength(after),
      beforeSha256: hash(before), afterSha256: hash(after), pass: false,
    };
    report.cases.push(row);
    active = { calls: 0, row, input };
    const options = {
      executable: binary, protocol: "v2", pinnedVersion: "fixture", workspaceRoot: qualifier.workspace, runDir: qualifier.state,
      sandboxProfile: qualifier.profile, nativeQualification: qualifier, policyProfile: "edit",
      strictNativeWriteApprovals: true, allowNativeWrite: true, serverEpoch: 1,
      modelProfiles: { default: model }, providerConfigs: qualifier.providerConfigs(),
      approvalTimeoutMs: decision === "expire" ? 750 : 10_000,
      async fetchImpl(url, init) {
        const path = new URL(String(url)).pathname;
        const result = await fetch(url, init);
        if (path === "/api/plugin") {
          row.pluginListReads++;
          row.pluginListStatus = result.status;
        }
        if (path.endsWith("/context/raw")) {
          row.catalogReads++;
          row.catalogStatus = result.status;
        }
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
    let requestedDigest;
    try {
      const session = await adapter.createSession({
        workspaceRoot: qualifier.workspace, runDir: qualifier.state, profile: "edit", policyProfile: "edit", model,
      });
      row.pluginVerified = row.pluginListReads >= 2 && row.pluginListStatus === 200;
      row.version = /^\d+\.\d+\.\d+$/.test(session.backendVersion ?? "") ? session.backendVersion : "nonstandard";
      const runId = "run_" + randomUUID();
      const outcome = await adapter.execute({
        runId, session, prompt: "Use one " + tool + " on the synthetic fixture.",
        model: { backendId: "opencode", modelRef: "fixture/local-write", opencode: model },
        deadlineAt: new Date(Date.now() + 25000).toISOString(),
      }, {
        emit(event) { if (event.type === "tool" && event.tool.toolName === tool && event.tool.phase === "completed") completedWrites++; },
        authorizeNativeWrite(request) {
          row.authorizations++;
          return decision === "approve" && row.authorizations === 1 && requestedDigest === request.nativeWrite.digest &&
            readFileSync(qualifier.target, "utf8") === before;
        },
        confirmNativeWrite(validation, outcome) {
          row.confirmations++;
          return decision === "approve" && row.confirmations === 1 && requestedDigest === validation.digest &&
            outcome === "completed" && readFileSync(qualifier.target, "utf8") === after;
        },
        async requestInput() { return "unsupported"; },
        async requestApproval(request) {
          row.approvals++;
          row.beforeUnchanged = readFileSync(qualifier.target, "utf8") === before;
          const payload = JSON.parse(request.argumentsText);
          requestedDigest = request.nativeWrite?.digest;
          row.previewChars = request.argumentsText.length;
          row.exactRequest = request.toolName === tool && request.targetPaths.length === 1 &&
            request.targetPaths[0] === "sentinel.txt" && payload.targetPath === "sentinel.txt" && payload.truncated === true &&
            row.previewChars <= 2000 && payload.digest === requestedDigest &&
            request.nativeWrite?.inputSha256 === payloadHash(input) &&
            request.nativeWrite?.beforeSha256 === row.beforeSha256 && request.nativeWrite?.afterSha256 === row.afterSha256 &&
            payload.beforeBytes === row.beforeBytes && payload.afterBytes === row.afterBytes;
          if (!row.beforeUnchanged || !row.exactRequest || row.approvals !== 1 || active.invalidModelRequest) {
            row.invalidApproval = true;
            return { decision: "deny", actor: "operator" };
          }
          if (decision === "cancel") {
            stop = adapter.stop({ runId, session, intent: "cancel", graceMs: 2000 });
            return { decision: "channel_lost", actor: "channel_lost" };
          }
          if (decision === "expire") return new Promise(() => {});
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
      row.workerClosed && row.finalExact && row.sourceUnchanged && row.onlyTarget && row.catalogVerified && row.pluginVerified && !active.invalidModelRequest &&
      (decision === "approve" ? onceCount === 1 && row.replies.length === 1 && completedWrites === 1 &&
        row.authorizations === 1 && row.confirmations === 1 && row.catalogReads >= 2 && row.catalogStatus === 200 &&
        row.replies.some(reply => reply.decision === "once" && reply.status === 204) && row.outcome === "completed"
        : onceCount === 0 && completedWrites === 0 && row.authorizations === 0 && row.confirmations === 0 &&
          (decision === "cancel" ? row.cancelConfirmed === true && row.replies.length === 0
            : decision === "expire" ? row.outcome === "timed_out" && row.replies.length === 0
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
      for (const tool of OPENCODE_V2_NATIVE_FILE_TOOLS) {
        for (const decision of ["deny", "cancel", "expire", "approve"]) {
          if (!(await runCase(tool, decision))) {
            report.blocker = "NATIVE_" + tool.toUpperCase() + "_" + decision.toUpperCase() + "_UNCONFIRMED";
            return report;
          }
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
