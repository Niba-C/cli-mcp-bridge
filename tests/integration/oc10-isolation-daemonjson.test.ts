/**
 * OC-10-05（审核 P2 修正）：`daemon.json` 的隔离状态必须跟随实际启动结果。
 *
 * 背景：`daemon.json` 在启动时写入一次，当时的结论必然是 `unverified`
 * （还没有任何 worker 起来过）。若不随实际启动结果更新，worker 在沙箱内
 * 就绪后磁盘上的状态会永远停在 `unverified`，与 `daemon.status` 查询给出的
 * 答案不一致——状态披露必须两处一致，且都按同一口径合成。
 *
 * 环境限制：需要 Seatbelt 可用（嵌套沙箱里 `sandbox_apply` 被拒），不可用时
 * 显式跳过并写明原因，不当成通过。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanupHarness, startDaemon, type DaemonHarness } from "../helpers/oc04-harness.ts";
import { detectSeatbelt } from "../../src/core/seatbelt.ts";

const CB_FAKE = fileURLToPath(new URL("../fixtures/codebuddy-fake-sdk.mjs", import.meta.url));
const NODE = process.execPath;

const availability = detectSeatbelt();
const skip = availability.available ? false : `Seatbelt 不可用（${availability.reason}）：需在普通终端运行`;

const harnesses: DaemonHarness[] = [];

after(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness === undefined) continue;
    await harness.shutdown();
    cleanupHarness(harness);
  }
});

function daemonJson(harness: DaemonHarness): Record<string, unknown> {
  return JSON.parse(readFileSync(join(harness.dataRoot, "daemon", "daemon.json"), "utf8")) as Record<string, unknown>;
}

test("daemon.json 的隔离状态随实际启动结果更新：启动时 unverified，沙箱内 worker 就绪后 enforced", { skip }, async () => {
  const harness = await startDaemon({
    scenario: "text",
    sdkBackends: { codebuddy: { executable: NODE, model: "glm-5.3", fakeModule: CB_FAKE } },
    defaultBackend: "codebuddy",
    isolationMode: "auto",
  });
  harnesses.push(harness);

  // 启动时必然是 unverified：还没有任何 worker 在沙箱内就绪。
  assert.equal(daemonJson(harness)["controlChannelIsolation"], "unverified", "启动时不得宣称已隔离");
  const startedAtBefore = daemonJson(harness)["startedAt"] as string;
  assert.match(startedAtBefore, /^\d{4}-\d{2}-\d{2}T/, "daemon.json 必须记录启动时间");

  const started = (await harness.client("run.start", {
    workspaceSlug: "main",
    prompt: "SCENARIO:text",
    clientRequestId: "oc10-daemonjson-1",
    backend: "codebuddy",
    waitMs: 1,
  })) as Record<string, unknown>;
  const runId = started["runId"] as string;
  assert.match(runId, /^run_/);

  await harness.waitFor("run 完成", async () => {
    const got = (await harness.client("run.get", { runId })) as Record<string, unknown>;
    return got["state"] === "completed" ? true : null;
  }, 20_000);

  // worker（fake SDK）确实在沙箱内就绪过：daemon.json 必须跟随更新为 enforced。
  assert.equal(
    daemonJson(harness)["controlChannelIsolation"],
    "enforced",
    `worker 在沙箱内就绪后，daemon.json 应更新为 enforced: ${JSON.stringify(daemonJson(harness))}`,
  );

  // status 查询与磁盘文件必须一致（同一口径、两处披露）。
  const status = (await harness.status()) as Record<string, unknown>;
  assert.equal(status["controlChannelIsolation"], "enforced", "status 查询也应给出 enforced");

  // 状态刷新只更新隔离结论：startedAt 是「何时启动」的事实，必须保持原值。
  assert.equal(
    daemonJson(harness)["startedAt"],
    startedAtBefore,
    "状态同步不得改写 daemon 的启动时间",
  );
});
