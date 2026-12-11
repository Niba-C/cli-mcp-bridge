import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ArtifactMeta } from "../../src/contracts/artifacts.ts";
import type { TextPage } from "../../src/contracts/paging.ts";
import { InstanceLock } from "../../src/daemon/lock.ts";
import { CLI_MAIN, cleanupHarness, startDaemon } from "../helpers/oc04-harness.ts";

test("CodeBuddy 自动应用补丁后可在 MCP 审核并从登记源根核对和应用", { skip: process.platform !== "darwin" }, async (t) => {
  const harness = await startDaemon({
    scenario: "codebuddy-handoff",
    defaultBackend: "codebuddy",
    isolationMode: "auto",
    workspaceFiles: { "seed.txt": "baseline\n", "keep.txt": "existing user edit\n" },
    sdkBackends: {
      codebuddy: {
        executable: "/usr/bin/true",
        model: "fake-codebuddy",
        fakeModule: fileURLToPath(new URL("../fixtures/codebuddy-fake-sdk.mjs", import.meta.url)),
      },
    },
    codebuddyAutoApproval: { paths: ["seed.txt"], commandIds: [] },
  });
  const client = new Client({ name: "workspace-patch-test", version: "0.0.0" }, { capabilities: {} });
  t.after(async () => {
    await client.close().catch(() => undefined);
    try {
      await harness.shutdown();
    } finally {
      cleanupHarness(harness);
    }
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [CLI_MAIN, "mcp", "serve", "--data-dir", harness.dataRoot],
    stderr: "pipe",
  }));

  async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    assert.ok(result.structuredContent !== undefined);
    return result.structuredContent as T;
  }

  const caps = await call<{ serviceEpoch: number }>("agent_capabilities", {});
  const { workspaces } = await call<{ workspaces: Array<{ name: string; workspaceId: string }> }>("workspace_list", {});
  const workspace = workspaces.find(({ name }) => name === "main");
  assert.ok(workspace);
  const { runId } = await call<{ runId: string }>("agent_start", {
    serviceEpoch: caps.serviceEpoch,
    workspaceId: workspace.workspaceId,
    clientRequestId: "codebuddy-handoff",
    backend: "codebuddy",
    prompt: "SCENARIO:oc10-auto-operation-examples",
    automaticOperations: { patch: true },
  });
  await harness.waitFor("CodeBuddy 执行及自动操作收尾", async () => {
    const snapshot = await harness.client<{ state: string }>("run.get", { runId });
    return snapshot.state === "completed" && (await harness.status())["activeRunId"] === null ? true : null;
  });
  const result = await call<{ artifacts: ArtifactMeta[] }>("agent_result", { runId });
  const diff = result.artifacts.find(({ label }) => label === "workspace-diff");
  assert.ok(diff);
  const patch = result.artifacts.find(({ label }) => label === "workspace-patch");
  const diagnosis = patch === undefined ? await call<{ page: TextPage }>("artifact_read", { artifactId: diff.artifactId }) : undefined;
  assert.ok(patch, diagnosis?.page.text);
  const { artifactId, sha256 } = patch;
  assert.notEqual(patch.truncated, true);
  let offset = 0;
  let reviewed = "";
  for (;;) {
    const artifact: { sha256: string; page: TextPage } = await call("artifact_read", {
      artifactId, limitChars: 19, offset,
    });
    assert.equal(artifact.sha256, sha256);
    reviewed += artifact.page.text;
    if (!artifact.page.hasMore) break;
    offset = artifact.page.nextOffset;
  }
  assert.match(reviewed, /^-baseline$/m);
  assert.match(reviewed, /^\+changed$/m);
  assert.equal(createHash("sha256").update(reviewed, "utf8").digest("hex"), sha256);
  assert.doesNotMatch(reviewed, /keep\.txt/);
  const localCli = (args: string[]) => spawnSync(process.execPath, [
    CLI_MAIN, "run", ...args, "--data-dir", harness.dataRoot, "--json",
  ], { cwd: harness.workspaceDir, encoding: "utf8", timeout: 8_000 });
  const visible = localCli(["workspaces"]);
  assert.equal(visible.status, 0, visible.stderr);
  assert.deepEqual(JSON.parse(visible.stdout).workspaces, workspaces);
  const excerpt = localCli(["artifact", "--artifact-id", artifactId, "--offset", "1", "--limit-chars", "19"]);
  assert.equal(excerpt.status, 0, excerpt.stderr);
  const cliArtifact = JSON.parse(excerpt.stdout) as { sha256: string; page: TextPage };
  assert.equal(cliArtifact.sha256, sha256);
  assert.equal(cliArtifact.page.text, [...reviewed].slice(1, 20).join(""));
  const source = join(harness.workspaceDir, "seed.txt");
  assert.equal(readFileSync(source, "utf8"), "baseline\n");
  await assert.rejects(harness.client("artifact.handoffTarget", {
    artifactId, sha256,
  }), { code: "UNAUTHORIZED" });

  function applyArgs(options: { sha256?: string; check?: true } = {}): string[] {
    return [
      CLI_MAIN, "run", "apply", "--data-dir", harness.dataRoot,
      "--artifact-id", artifactId, "--sha256", options.sha256 ?? sha256,
      "--json", ...(options.check === true ? ["--check"] : []),
    ];
  }
  function apply(options: { cwd?: string; sha256?: string; check?: true } = {}) {
    return spawnSync(process.execPath, applyArgs(options), {
      cwd: options.cwd ?? harness.workspaceDir, encoding: "utf8", timeout: 8_000,
    });
  }
  assert.match(apply({ cwd: harness.altWorkspaceDir }).stderr, /WORKSPACE_NOT_ALLOWED/);
  assert.match(apply({ sha256: "0".repeat(64) }).stderr, /POLICY_REVOKED/);
  const check = apply({ check: true });
  assert.equal(check.status, 0, check.stderr);
  const ready = JSON.parse(check.stdout);
  assert.equal(ready.state, "ready");
  assert.equal(ready.workspaceId, workspace.workspaceId);
  assert.equal(ready.workspaceGeneration, 1);
  assert.equal(ready.sha256, sha256);
  assert.equal(readFileSync(source, "utf8"), "baseline\n");
  writeFileSync(source, "user edit after dispatch\n");
  assert.match(apply().stderr, /POLICY_REVOKED/);
  assert.equal(readFileSync(source, "utf8"), "user edit after dispatch\n");
  writeFileSync(source, "baseline\n");

  const sourceHash = createHash("sha256").update(realpathSync(harness.workspaceDir)).digest("hex");
  const lock = new InstanceLock(join(harness.paths.daemonDir, "source-apply-" + sourceHash + ".lock"));
  lock.acquire();
  try {
    assert.match(apply().stderr, /SESSION_BUSY/);
    assert.equal(JSON.parse(apply({ check: true }).stdout).state, "ready");
    assert.equal(readFileSync(source, "utf8"), "baseline\n");
  } finally {
    lock.release();
  }

  function compete() {
    return new Promise<{ status: number | string | undefined; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, applyArgs(), {
        cwd: harness.workspaceDir, encoding: "utf8", timeout: 8_000,
      }, (error, stdout, stderr) => resolve({ status: error?.code ?? (error === null ? 0 : undefined), stdout, stderr }));
    });
  }
  const results = await Promise.all([compete(), compete()]);
  assert.equal(results.filter(({ status }) => status === 0).length, 1, JSON.stringify(results));
  const receipt = results.find(({ status }) => status === 0)!;
  assert.match(results.find(({ status }) => status !== 0)!.stderr, /SESSION_BUSY|POLICY_REVOKED/);
  const applied = JSON.parse(receipt.stdout);
  assert.equal(applied.workspaceId, workspace.workspaceId);
  assert.equal(applied.workspaceGeneration, ready.workspaceGeneration);
  assert.equal(applied.sha256, sha256);
  assert.deepEqual(applied.written, ["seed.txt"]);
  assert.equal(readFileSync(source, "utf8"), "changed\n");
  assert.equal(readFileSync(join(harness.workspaceDir, "keep.txt"), "utf8"), "existing user edit\n");
  assert.match(apply().stderr, /POLICY_REVOKED/);
});
