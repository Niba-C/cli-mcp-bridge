import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseArgs, UsageError } from "../../src/cli/args.ts";
import { runCommand } from "../../src/cli/commands.ts";
import { newId } from "../../src/contracts/ids.ts";
import { IpcServer } from "../../src/daemon/ipc.ts";
import { resolveDaemonPaths } from "../../src/daemon/layout.ts";

test("workspace path CLI sends the four operator requests with explicit selectors", async (t) => {
  const root = mkdtempSync("/tmp/bridge-path-cli-");
  const { operatorSocket, daemonDir } = resolveDaemonPaths(root);
  const workspacePath = join(root, "synthetic project");
  const authorizationId = "wa_00000000-0000-4000-8000-000000000001";
  const workspaceId = newId("workspace");
  const grant = { authorizationId, workspaceId, generation: 1, profile: "review" };
  const requests: unknown[] = [];
  const server = new IpcServer({
    path: operatorSocket,
    source: "operator",
    handler({ source, envelope }) {
      assert.equal(source, "operator");
      requests.push([envelope.kind, envelope.payload]);
      return envelope.kind === "workspace.path.list" ? { authorizations: [grant] } : grant;
    },
  });
  t.after(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(daemonDir);
  await server.start();

  function command(args: readonly string[]) {
    const { positional, flags } = parseArgs(["workspace", "path", ...args, "--data-dir", root, "--json"]);
    return runCommand(positional, flags);
  }

  const created = await command(["authorize", "--path", workspacePath]);
  assert.equal(created.exitCode, 0);
  assert.deepEqual(JSON.parse(created.output), grant);
  assert.equal((await command(["authorize", "--path", workspacePath, "--edit-backend", "codebuddy"])).exitCode, 0);
  await assert.rejects(command(["authorize", "--path", workspacePath, "--edit-backend", "qoder"]), UsageError);
  assert.deepEqual(JSON.parse((await command(["list"])).output), { authorizations: [grant] });
  assert.equal((await command(["disposition", workspaceId, "--generation", "1", "--disposition", "abandoned"])).exitCode, 0);
  assert.equal((await command(["revoke", authorizationId])).exitCode, 0);

  await assert.rejects(command(["authorize", "--path", "relative-project"]), UsageError);
  await assert.rejects(command(["list", workspacePath]), UsageError);
  await assert.rejects(command(["revoke", workspacePath]), UsageError);
  await assert.rejects(
    command(["disposition", workspaceId, "--generation", "0", "--disposition", "delivered"]),
    UsageError,
  );
  assert.deepEqual(requests, [
    ["workspace.path.authorize", { workspacePath }],
    ["workspace.path.authorize", { workspacePath, editBackend: "codebuddy" }],
    ["workspace.path.list", {}],
    ["workspace.path.disposition", { workspaceId, generation: 1, disposition: "abandoned" }],
    ["workspace.path.revoke", { authorizationId }],
  ]);
});
