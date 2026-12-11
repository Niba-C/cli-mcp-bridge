import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readRequests } from "../helpers/oc03-harness.ts";
import { CLI_MAIN, cleanupHarness, startDaemon } from "../helpers/oc04-harness.ts";

test("上轮未归因字节阻断派发，操作员保留旧副本并开启新代际", { timeout: 60_000 }, async (t) => {
  const harness = await startDaemon({ scenario: "text-happy", runTimeoutMs: 15_000, workspaceFiles: { "seed.txt": "基线\n" } });
  t.after(async () => {
    try {
      await harness.shutdown();
    } finally {
      cleanupHarness(harness);
    }
  });
  const result = await harness.client<{ workspaces: { name: string; workspaceId: string; generation: number }[] }>("workspace.list");
  const workspace = result.workspaces.find(({ name }) => name === "main");
  assert.ok(workspace);
  const { workspaceId, generation } = workspace;
  assert.equal(generation, 1);
  const start = (clientRequestId: string) => harness.client<{ state: string }>("run.start", {
    workspaceSlug: "main", clientRequestId, prompt: "只回复 READY", waitMs: 15_000,
  }, 20_000);
  const prompts = () => readRequests(harness.paths.backendLog)
    .filter(({ route }) => typeof route === "string" && route.includes("prompt_async")).length;
  assert.equal((await start("stage1-generation-clean")).state, "completed");
  await harness.waitFor("第一轮收尾", async () => (await harness.status())["activeRunId"] === null ? true : null);
  assert.equal(prompts(), 1);

  const source = join(harness.workspaceDir, "seed.txt");
  const original = readFileSync(source);
  const retained = Buffer.from("上轮残留\n");
  const oldCopy = join(harness.paths.workspacesDir, "main-g1", "seed.txt");
  await harness.shutdown();
  writeFileSync(oldCopy, retained);
  await harness.respawn();

  assert.equal((await start("stage1-generation-with-residue")).state, "cancelled");
  assert.equal(prompts(), 0);
  await assert.rejects(start("stage1-generation-still-blocked"), { code: "PROFILE_NOT_ALLOWED" });
  assert.deepEqual(readFileSync(oldCopy), retained);
  assert.deepEqual(readFileSync(source), original);

  const command = spawnSync(process.execPath, [
    CLI_MAIN, "operator", "reconcile-workspace", "--data-dir", harness.dataRoot,
    "--workspace-id", workspaceId, "--generation", String(generation), "--strategy", "replace_copy", "--json",
  ], { encoding: "utf8", timeout: 12_000 });
  assert.equal(command.status, 0, command.stderr);
  assert.deepEqual(JSON.parse(command.stdout), { workspaceId, generation: 2, previousGeneration: 1, strategy: "replace_copy" });
  assert.deepEqual(readFileSync(oldCopy), retained);
  assert.deepEqual(readFileSync(join(harness.paths.workspacesDir, "main-g2", "seed.txt")), original);
  assert.equal((await start("stage1-generation-refreshed")).state, "completed");
  assert.equal(prompts(), 1);
  assert.deepEqual(readFileSync(source), original);
  t.diagnostic(JSON.stringify({ generation, nextGeneration: 2, firstGenerationPromptCalls: 1, blockedPromptCalls: 0, nextGenerationPromptCalls: prompts(), reconciliationExit: command.status,
    sourceBytes: original.length, retainedBytes: retained.length }));
});
