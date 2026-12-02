import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { OpenCodeHttpAdapter } from "../../src/backend/opencode/adapter.ts";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import { makeDirs } from "../helpers/oc03-harness.ts";

const version = "2.4.3";
const model = { providerID: "deepseek", modelID: "deepseek-flash" };

// Readiness travels through a real worker. The injected catalog snapshots let
// the test exercise the startup race without consulting a model provider.
const workerProgram = String.raw`
  import { createServer } from "node:http";
  const auth = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
  const server = createServer((request, response) => {
    if (request.headers.authorization !== auth || request.url !== "/api/info") {
      response.writeHead(404).end();
      return;
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ version: "2.4.3", pid: process.pid }));
  });
  server.listen(0, "127.0.0.1", () => {
    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\n");
  });
`;

function setup(t: TestContext, catalogs: readonly (readonly string[])[]) {
  const dirs = makeDirs("v2-catalog");
  const routes: string[] = [];
  let reads = 0;
  const adapter = new OpenCodeHttpAdapter({
    executable: process.execPath,
    testCommand: { executable: process.execPath, args: ["--input-type=module", "--eval", workerProgram] },
    workspaceRoot: dirs.workspace,
    runDir: dirs.runDir,
    pinnedVersion: version,
    policyProfile: "review",
    serverEpoch: 1,
    modelProfiles: { default: model },
    providerConfigs: { [model.providerID]: { models: { [model.modelID]: {} } } },
    startupTimeoutMs: 1500,
    async fetchImpl(url, init) {
      const path = new URL(String(url)).pathname;
      routes.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/provider") {
        const ids = catalogs[Math.min(reads++, catalogs.length - 1)] ?? [];
        return Response.json({ data: ids.map(id => ({ id })) });
      }
      if (path === "/api/model") {
        return Response.json({ data: [{ providerID: model.providerID, id: model.modelID, enabled: true }] });
      }
      assert.equal(path, "/api/session");
      return Response.json({ data: { id: "ses_fixture" } });
    },
  });
  t.after(async () => {
    try {
      await adapter.close();
    } finally {
      dirs.cleanup();
    }
  });
  return {
    adapter,
    routes,
    createSession: () => adapter.createSession({ workspaceRoot: dirs.workspace, runDir: dirs.runDir, profile: "review", policyProfile: "review", model }),
  };
}

test("V2 waits for the provider policy before creating a session", async (t) => {
  const fixture = setup(t, [[], ["opencode"], ["opencode", "deepseek"], ["deepseek"]]);
  assert.equal((await fixture.createSession()).backendSessionId, "ses_fixture");
  assert.equal(fixture.routes.filter(route => route === "GET /api/provider").length, 4);
  assert.deepEqual(fixture.routes.filter(route => route.startsWith("POST")), ["POST /api/session"]);
  assert.equal(fixture.routes.at(-1), "POST /api/session");
});

test("V2 refuses to start when an unregistered provider persists", async (t) => {
  const fixture = setup(t, [["opencode", "deepseek"]]);
  await assert.rejects(fixture.createSession, (error: unknown) =>
    error instanceof ZBridgeError && error.code === "BACKEND_PROTOCOL_MISMATCH" &&
      Array.isArray(error.details?.["foreignConnected"]) && error.details["foreignConnected"].includes("opencode"));
  assert.equal(fixture.adapter.isWorkerAlive, false);
  assert.equal(fixture.routes.some(route => route.startsWith("POST")), false);
});
