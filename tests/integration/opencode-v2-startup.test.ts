import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { OpenCodeWorker, serveCommandForVersion } from "../../src/backend/opencode/worker.ts";
import { OpenCodeHttpAdapter } from "../../src/backend/opencode/adapter.ts";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import { makeDirs } from "../helpers/oc03-harness.ts";

const version = "2.4.3";
const model = { providerID: "deepseek", modelID: "deepseek-flash" };

// Readiness travels through a real worker. The injected catalog snapshots let
// the test exercise the startup race without consulting a model provider.
const workerProgram = String.raw`
  if (process.argv[2] === "--version") {
    console.log("2.88.19");
    process.exit(0);
  }
  if (process.argv.slice(2).join(" ") !== "serve --stdio --hostname 127.0.0.1 --port 0 --log-level warn") process.exit(2);
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:32123" }) + "\n");
  process.stdin.resume();
`;

function setup(t: TestContext, catalogs: readonly (readonly string[])[], badSession = false, explicitProtocol = false) {
  const dirs = makeDirs("v2-catalog");
  const routes: string[] = [];
  let reads = 0;
  let pid = 0;
  mkdirSync(dirs.runDir);
  const executable = join(dirs.runDir, "opencode-fixture.mjs");
  const observed = explicitProtocol ? "9.3.7" : "2.88.19";
  writeFileSync(executable, "#!/usr/bin/env node\n" + workerProgram.replaceAll("2.88.19", observed), { mode: 0o700 });
  const adapter = new OpenCodeHttpAdapter({
    executable,
    workspaceRoot: dirs.workspace,
    runDir: dirs.runDir,
    pinnedVersion: version,
    ...(explicitProtocol ? { protocol: "v2" as const } : {}),
    policyProfile: "review",
    serverEpoch: 1,
    modelProfiles: { default: model },
    providerConfigs: { [model.providerID]: { models: { [model.modelID]: {} } } },
    startupTimeoutMs: 1500,
    onSpawned: (worker) => { pid = worker.pid; },
    // The fixture only reads stdin and has no subprocesses.
    testProcessTable: () => ({ ok: true, rows: [] }),
    async fetchImpl(url, init) {
      const path = new URL(String(url)).pathname;
      routes.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/openapi.json") return new Response(null, { status: 404 });
      if (path === "/api/info") return Response.json({ version: observed, pid });
      if (path === "/api/provider") {
        const ids = catalogs[Math.min(reads++, catalogs.length - 1)] ?? [];
        return Response.json({ data: ids.map(id => ({ id })) });
      }
      if (path === "/api/model") {
        return Response.json({ data: [{ providerID: model.providerID, id: model.modelID, enabled: true }] });
      }
      assert.equal(path, "/api/session");
      return Response.json({ data: { id: badSession ? null : "ses_fixture" } });
    },
  });
  t.after(async () => {
    try {
      await adapter.close();
      if (pid !== 0) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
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
  const session = await fixture.createSession();
  assert.equal(session.backendSessionId, "ses_fixture");
  assert.equal(session.backendVersion, "2.88.19");
  assert.equal(fixture.adapter.observedCliVersion, "2.88.19");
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


test("V2 readiness does not prove session response compatibility", async (t) => {
  const fixture = setup(t, [["deepseek"]], true);
  const probe = await fixture.adapter.probe();
  assert.equal(probe.versions.backendServer.version, "2.88.19");
  assert.ok(probe.methods.health?.verifiedAt);
  for (const method of ["resolvePermission", "stop", "events", "loadSession"] as const) {
    assert.equal(probe.methods[method]?.verifiedAt, null);
  }
  await assert.rejects(fixture.createSession, (error: unknown) =>
    error instanceof ZBridgeError && error.code === "BACKEND_PROTOCOL_MISMATCH" &&
      error.details?.["reason"] === "OpenCode 2.x 会话回执无法确认 ID");
});


test("an unknown V2 never starts serve with native write enabled", async (t) => {
  const dirs = makeDirs("v2-native-version");
  t.after(dirs.cleanup);
  mkdirSync(dirs.runDir);
  const executable = join(dirs.runDir, "opencode-fixture.mjs");
  writeFileSync(executable, "#!/usr/bin/env node\n" + workerProgram, { mode: 0o700 });
  const worker = new OpenCodeWorker({
    command: serveCommandForVersion(executable, version), workspaceRoot: dirs.workspace, runDir: dirs.runDir,
    pinnedVersion: version, policyProfile: "edit",
    strictNativeWriteApprovals: true, allowNativeWrite: true,
    providerConfigs: { deepseek: {} }, registeredProviderIDs: ["deepseek"], defaultModelRef: "deepseek/deepseek-flash",
    onSpawned: () => assert.fail("unverified native write started serve"),
  });
  await assert.rejects(worker.start(), (error: unknown) =>
    error instanceof ZBridgeError && error.code === "PROFILE_NOT_ALLOWED" &&
      error.details?.["reason"] === "opencode_native_qualification_missing");
});

test("explicit OpenCode protocol follows observed readiness regardless of version notation", async (t) => {
  const fixture = setup(t, [["deepseek"]], false, true);
  const session = await fixture.createSession();
  assert.equal(session.backendVersion, "9.3.7");
  await assert.rejects(fixture.adapter.loadSession({ ...session, backendProtocol: "v1" }),
    (error: unknown) => error instanceof ZBridgeError && error.code === "BACKEND_PROTOCOL_MISMATCH");
});
