import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isProcessAlive, processIdentity } from "../../src/core/proc.ts";
import { detectSeatbelt } from "../../src/core/seatbelt.ts";
import type { ApprovalListItem } from "../../src/daemon/approvals.ts";
import { readRequests } from "../helpers/oc03-harness.ts";
import { cleanupHarness, startDaemon } from "../helpers/oc04-harness.ts";

function activeWorker(dataRoot: string, serverEpoch: number) {
  const db = new DatabaseSync(join(dataRoot, "data", "opencode-bridge.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT pid, process_identity, run_dir FROM worker_processes WHERE server_epoch = ? AND status = 'active'")
      .get(serverEpoch);
    assert.ok(row && typeof row["pid"] === "number" && typeof row["process_identity"] === "string" && typeof row["run_dir"] === "string");
    return { pid: row["pid"], identity: row["process_identity"], runDir: row["run_dir"] };
  } finally {
    db.close();
  }
}

test("待批时 daemon 强退：重启回收 worker、关闭旧审批、保留 unknown 且不重派发", async (t) => {
  const harness = await startDaemon({ scenario: "permission-deny", runTimeoutMs: 120_000, approvalTimeoutMs: 90_000 });
  let worker: { readonly pid: number; readonly identity: string } | undefined;
  t.after(async () => {
    await harness.shutdown();
    if (worker !== undefined && isProcessAlive(worker.pid) && processIdentity(worker.pid) === worker.identity) {
      try {
        process.kill(worker.pid, "SIGKILL");
      } catch {
        // 恢复或关停可能刚刚收掉了本用例的 worker。
      }
    }
    cleanupHarness(harness);
  });

  const startArgs = {
    workspaceSlug: "main",
    prompt: "等待本地操作者决定",
    clientRequestId: "oc10-approval-crash",
    serviceEpoch: (await harness.status())["serviceEpoch"],
  };
  const { runId } = await harness.client<{ readonly runId: string }>("run.start", startArgs);
  const pending = await harness.waitFor("run 的审批已落库且进入等待队列", async () => {
    const { approvals } = await harness.operator<{ readonly approvals: readonly ApprovalListItem[] }>("approval.list");
    return approvals.find((item) => item.runId === runId && item.state === "pending" && item.waitlisted) ?? null;
  });
  const before = await harness.client<{ readonly state: string; readonly sessionId: string }>("run.get", { runId });
  assert.equal(before.state, "waiting_approval");

  worker = activeWorker(harness.dataRoot, pending.serverEpoch);
  assert.equal(processIdentity(worker.pid), worker.identity);

  const requestsBefore = readRequests(harness.paths.backendLog);
  assert.equal(requestsBefore.filter((entry) => String(entry["route"]).endsWith("/prompt_async")).length, 1);
  assert.ok(requestsBefore.every((entry) => !String(entry["route"]).endsWith("/reply")));

  assert.equal(harness.daemon.kill("SIGKILL"), true);
  await harness.waitExit();
  await harness.respawn();

  const status = await harness.status();
  assert.notEqual(status["serviceEpoch"], startArgs.serviceEpoch);
  assert.equal(status["pendingApprovals"], 0);
  const recovery = status["lastRecovery"] as {
    readonly workers: ReadonlyArray<{ readonly serverEpoch: number; readonly confirmedStopped: boolean }>;
  };
  assert.equal(recovery.workers.find((entry) => entry.serverEpoch === pending.serverEpoch)?.confirmedStopped, true);
  assert.equal(isProcessAlive(worker.pid), false);

  const snapshot = await harness.client<{ readonly state: string; readonly resultReady: boolean }>("run.get", { runId });
  assert.equal(snapshot.state, "unknown");
  assert.equal(snapshot.resultReady, false);
  const recovered = await harness.operator<{ readonly approvals: readonly ApprovalListItem[] }>("approval.list");
  assert.deepEqual(recovered.approvals, [], "重启后旧审批窗口应即时关闭");
  await assert.rejects(harness.operator("approval.decide", {
    approvalId: pending.approvalId,
    attemptId: pending.attemptId,
    serverEpoch: pending.serverEpoch,
    payloadHash: pending.payloadHash,
    decision: "allow_once",
  }), { code: "APPROVAL_EXPIRED" });

  const replay = await harness.client<Record<string, unknown>>("run.start", startArgs);
  assert.equal(replay["runId"], runId);
  assert.equal(replay["state"], "unknown");
  assert.equal(replay["reused"], true);
  await assert.rejects(harness.client("run.start", {
    sessionId: before.sessionId,
    prompt: "核对前禁止继续",
    clientRequestId: "oc10-approval-restart-new",
    serviceEpoch: status["serviceEpoch"],
  }), { code: "SESSION_BUSY" });
  const requestsAfter = readRequests(harness.paths.backendLog);
  assert.equal(requestsAfter.filter((entry) => String(entry["route"]).endsWith("/prompt_async")).length, 1);
  assert.ok(requestsAfter.every((entry) => !String(entry["route"]).endsWith("/reply")));
});

const seatbelt = detectSeatbelt();
test("原生 Write 仅落部分内容时 daemon 强退：保留现场并禁止重发", {
  skip: seatbelt.available ? false : `Seatbelt unavailable: ${seatbelt.reason}`,
}, async (t) => {
  const harness = await startDaemon({
    scenario: "oc10-native-write-partial", isolationMode: "auto", nativeWritePreview: true,
    opencodeFixture: {
      executable: fileURLToPath(new URL("../fixtures/opencode-v2-partial-write.mjs", import.meta.url)),
      protocol: "v2", pinnedVersion: "2.4.6",
    },
    modelProfiles: { default: { providerID: "fault", modelID: "partial" } },
    providerConfig: { providers: { fault: {
      name: "Partial write fixture", npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "http://127.0.0.1:1/v1", apiKey: "fixture-only" },
      models: { partial: { name: "Partial write" } },
    } } },
  });
  t.after(async () => {
    try {
      if (harness.daemon.signalCode === "SIGKILL") await harness.respawn();
      await harness.shutdown();
    } finally {
      cleanupHarness(harness);
    }
  });
  const copy = realpathSync(join(harness.paths.workspacesDir, "main-g1", "seed.txt"));
  const source = join(harness.workspaceDir, "seed.txt");
  const prefix = "new first line\n";
  const startArgs = {
    workspaceSlug: "main", profile: "edit", prompt: "替换 seed.txt 全文", clientRequestId: "oc10-native-write-partial",
    serviceEpoch: (await harness.status())["serviceEpoch"],
  };
  await assert.rejects(harness.client("run.start", startArgs), {
    code: "PROFILE_NOT_ALLOWED", details: { reason: "opencode_native_qualification_missing" },
  });
  const qualification = await harness.operator<{ qualified: boolean }>("opencode.native.qualify", {}, 120_000);
  assert.equal(qualification.qualified, true, JSON.stringify(qualification));
  const { runId } = await harness.client<{ runId: string }>("run.start", startArgs);
  const pending = await harness.waitFor("原生 Write 等待批准", async () => {
    const { approvals } = await harness.operator<{ approvals: ApprovalListItem[] }>("approval.list");
    return approvals.find((approval) => approval.runId === runId && approval.waitlisted) ?? null;
  });
  assert.equal(pending.state, "pending");
  assert.equal(pending.toolName, "write");
  assert.deepEqual(pending.targetPaths, ["seed.txt"]);
  assert.deepEqual(JSON.parse(pending.argumentsText), {
    tool: "write", filePath: copy, content: `${prefix}new second line\n`, previousContent: "seed\n",
  });
  assert.equal(readFileSync(copy, "utf8"), "seed\n");
  const worker = activeWorker(harness.dataRoot, pending.serverEpoch);
  const decision = {
    approvalId: pending.approvalId, attemptId: pending.attemptId, serverEpoch: pending.serverEpoch,
    payloadHash: pending.payloadHash, decision: "allow_once",
  };
  await harness.operator("approval.decide", decision);
  await harness.waitFor("后端夹具写入第一行", async () => readFileSync(copy, "utf8") === prefix ? true : null);
  const before = await harness.client<{ state: string; resultReady: boolean }>("run.get", { runId });
  assert.equal(before.state, "running");
  assert.equal(before.resultReady, false);

  assert.equal(harness.daemon.kill("SIGKILL"), true);
  await harness.waitExit();
  await harness.respawn();
  const status = await harness.status();
  assert.notEqual(status["serviceEpoch"], startArgs.serviceEpoch);
  assert.equal(isProcessAlive(worker.pid), false);
  const recovered = await harness.client<{ state: string; resultReady: boolean }>("run.get", { runId });
  assert.equal(recovered.state, "unknown");
  assert.equal(recovered.resultReady, false);
  await assert.rejects(harness.client("run.result", { runId }), { code: "RESULT_NOT_READY" });
  await assert.rejects(harness.operator("approval.decide", decision), { code: "APPROVAL_DENIED" });
  const replay = await harness.client<{ runId: string; state: string; reused: boolean }>("run.start", startArgs);
  assert.equal(replay.runId, runId);
  assert.equal(replay.state, "unknown");
  assert.equal(replay.reused, true);
  await assert.rejects(harness.client("run.start", {
    sessionId: pending.sessionId, prompt: "核对后才能继续", clientRequestId: "oc10-native-write-after-partial",
    serviceEpoch: status["serviceEpoch"],
  }), { code: "SESSION_BUSY" });
  const requests = readRequests(join(worker.runDir, "backend-requests.jsonl"));
  const posts = requests.filter((entry) => entry["method"] === "POST");
  assert.equal(posts.filter((entry) => String(entry["route"]).endsWith("/prompt")).length, 1);
  const replies = posts.filter((entry) => /\/permission\/[^/]+\/reply$/.test(String(entry["route"])));
  assert.deepEqual(replies.map((entry) => entry["reply"]), ["once"]);
  assert.equal(readFileSync(copy, "utf8"), prefix);
  assert.equal(readFileSync(source, "utf8"), "seed\n");
});

test("补丁已批准尚未应用时 daemon 强退：重启后旧许可失效、副本维持基线", async (t) => {
  const harness = await startDaemon({ scenario: "oc10-patch-happy" });
  t.after(async () => {
    try { await harness.shutdown(); } finally { cleanupHarness(harness); }
  });
  const source = join(harness.workspaceDir, "seed.txt");
  const copy = join(harness.paths.workspacesDir, "main-g1", "seed.txt");
  const { runId } = await harness.client<{ readonly runId: string }>("run.start", {
    workspaceSlug: "main", prompt: "生成固定补丁", clientRequestId: "oc10-approved-patch-crash", waitMs: 5_000,
  });
  const operations = await harness.operator<{
    readonly operations: ReadonlyArray<{ operationId: string; payloadHash: string; revision: number; state: string }>;
  }>("operation.list", { runId });
  assert.equal(operations.operations.length, 1);
  const proposed = operations.operations[0]!;
  assert.equal(proposed.state, "proposed");
  const { operation } = await harness.operator<{ operation: { state: string } }>("operation.approve", {
    operationId: proposed.operationId, payloadHash: proposed.payloadHash, expectedRevision: proposed.revision,
  });
  assert.equal(operation.state, "approved");
  assert.equal(readFileSync(copy, "utf8"), "seed\n");

  assert.equal(harness.daemon.kill("SIGKILL"), true);
  await harness.waitExit();
  await harness.respawn();
  await assert.rejects(harness.operator("operation.apply", { operationId: proposed.operationId }), { code: "EPOCH_MISMATCH" });
  const recovered = await harness.operator<{ operation: { state: string } }>("operation.get", { operationId: proposed.operationId });
  assert.equal(recovered.operation.state, "cancelled");
  assert.equal(readFileSync(copy, "utf8"), "seed\n");
  assert.equal(readFileSync(source, "utf8"), "seed\n");
});

for (const writes of [1, 2] as const) {
  test(writes === 1 ? "补丁写入一半时强退，重启核对保持 unknown" : "补丁写完未落账时强退，重启核对确认已应用", async (t) => {
    const files = { "first.txt": "old first\n", "second.txt": "old second\n" };
    const harness = await startDaemon({
      scenario: "oc10-patch-two-files", workspaceFiles: files, crashAfterPatchRenames: writes,
    });
    t.after(async () => {
      try { await harness.shutdown(); } finally { cleanupHarness(harness); }
    });
    const copy = join(harness.paths.workspacesDir, "main-g1");
    const observed = () => ({
      "first.txt": readFileSync(join(copy, "first.txt"), "utf8"),
      "second.txt": readFileSync(join(copy, "second.txt"), "utf8"),
    });
    const { runId, state } = await harness.client<{ runId: string; state: string }>("run.start", {
      workspaceSlug: "main", prompt: "生成两个文件的固定补丁", clientRequestId: "oc10-patch-mid-write", waitMs: 5_000,
    });
    assert.equal(state, "completed");
    await harness.waitFor("模型释放工作副本", async () => (await harness.status())["activeRunId"] === null ? true : null);
    const { operations } = await harness.operator<{
      operations: ReadonlyArray<{ operationId: string; payloadHash: string; revision: number }>;
    }>("operation.list", { runId });
    assert.equal(operations.length, 1);
    const [proposal] = operations;
    assert.ok(proposal);
    assert.deepEqual(observed(), files);
    await assert.rejects(harness.operator("operation.approve", {
      operationId: proposal.operationId, payloadHash: proposal.payloadHash, expectedRevision: proposal.revision, apply: true,
    }));
    await harness.waitExit();
    assert.equal(harness.daemon.signalCode, "SIGKILL");
    const written = { "first.txt": "new first\n", "second.txt": writes === 1 ? "old second\n" : "new second\n" };
    assert.deepEqual(observed(), written);

    await harness.respawn();
    const operationId = proposal.operationId;
    const recovered = await harness.operator<{ operation: { state: string } }>("operation.get", { operationId });
    assert.equal(recovered.operation.state, "unknown");
    await assert.rejects(harness.operator("operation.apply", { operationId }), { code: "REVISION_CONFLICT" });
    const verified = await harness.operator<{ operation: { state: string }; conclusion: string }>("operation.verify", { operationId });
    assert.equal(verified.operation.state, writes === 1 ? "unknown" : "applied");
    assert.match(verified.conclusion, writes === 1 ? /目标状态混合/ : /全部目标已是新内容/);
    assert.deepEqual(observed(), written);
    for (const [filename, contents] of Object.entries(files)) {
      assert.equal(readFileSync(join(harness.workspaceDir, filename), "utf8"), contents);
    }
  });
}
