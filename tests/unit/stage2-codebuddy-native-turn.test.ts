import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodebuddyNativeTurn } from "../../src/backend/codebuddy/native-turn.ts";
import { codebuddyNativeWritePolicy } from "../../src/backend/codebuddy/native-write.ts";
import type { WorkerCommand, WorkerReport } from "../../src/backend/codebuddy/protocol.ts";
import { payloadHash } from "../../src/contracts/json.ts";

type ApprovalRequest = Extract<WorkerReport, { kind: "approval_requested" }>;
type ApprovalDecision = Extract<WorkerCommand, { kind: "approval_decision" }>;

const attemptId = "attempt-fixture";
const sessionId = "session-fixture";
const useId = "call-fixture";
const model = "synthetic-sdk";
const before = "first line\nold 🟨\nlast line\n";
const oldText = "old 🟨";
const newText = "new 🟩" + "b".repeat(2200);
const expected = before.replace(oldText, newText);

function fixture(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zb-stage2-cb-turn.")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "editable.txt");
  writeFileSync(target, before);
  const input = { file_path: target, old_string: oldText, new_string: newText };
  const expiresAt = new Date(Date.now() + 15_000).toISOString();
  const reports: WorkerReport[] = [];
  const approvals: ApprovalRequest[] = [];
  let decide: ((entry: ApprovalRequest) => ApprovalDecision) | undefined;
  const stop = new AbortController();
  const turn = new CodebuddyNativeTurn({
    root, tools: codebuddyNativeWritePolicy("edit").tools, session: () => sessionId, initMessage: () => "sdk-init-fixture",
    command: { kind: "run", runId: "run-fixture", attemptId, serverEpoch: 2,
      model, prompt: "synthetic fixture", deadlineAt: expiresAt, resume: null, sessionId },
    stopped: () => stop.signal.aborted,
    requestDecision: async (request) => {
      approvals.push(request);
      const allow = (entry: ApprovalRequest): ApprovalDecision => ({
        kind: "approval_decision", approvalId: entry.approvalId, decision: "allow_once", expiresAt,
        nativeWriteDigest: entry.nativeWrite!.digest,
      });
      return (decide ?? allow)(request);
    },
    send(report) { reports.push(report); },
  });
  const hook = (hookEvent: "PreToolUse" | "PostToolUse" | "PostToolUseFailure") => ({
    cwd: root, session_id: sessionId, tool_name: "Edit", tool_input: input, tool_use_id: useId,
    hook_event_name: hookEvent,
  });
  const observe = () => turn.observeAssistant({
    session_id: sessionId, uuid: "assistant-fixture", parent_tool_use_id: null,
    message: { model, content: [{ type: "tool_use", id: useId, name: "Edit", input }] },
  });
  return { input, target, turn, approvals, reports, hook, observe, stop,
    setDecision(callback: NonNullable<typeof decide>) { decide = callback; } };
}

function permissionDecision(result: Record<string, unknown>) {
  return (result.hookSpecificOutput as Record<string, unknown>).permissionDecision;
}

test("CodeBuddy SDK binds one operator grant and confirms the matched post hook and exact file bytes", async (t) => {
  const { target, input, turn, approvals, reports, hook, observe } = fixture(t);
  observe();
  assert.equal(permissionDecision(turn.beforeTool(hook("PreToolUse"), useId)), "ask");
  const permission = await turn.permission("Edit", input, useId);
  assert.deepEqual(permission, { behavior: "allow", updatedInput: input });
  assert.equal((await turn.permission("Edit", input, useId)).behavior, "deny");
  assert.equal(approvals.length, 1);
  const request = approvals[0]!;
  assert.equal(request.requestKind, "sandbox_write");
  assert.equal(request.nativeWrite?.attemptId, attemptId);
  assert.equal(request.nativeWrite?.toolCallId, useId);
  assert.equal(request.nativeWrite?.messageId, "sdk-init-fixture");
  assert.equal(request.nativeWrite?.inputSha256, payloadHash(input));
  assert.equal(request.nativeWrite?.afterBytes, Buffer.byteLength(expected));
  assert.equal(request.argumentsText.includes(newText), false);
  assert.equal(request.argumentsText.includes(target), false);
  writeFileSync(target, expected);
  turn.afterTool(hook("PostToolUse"), useId, true);
  assert.equal(turn.finishTurn(), null);
  assert.deepEqual(reports, [{
    kind: "native_write_result", runId: "run-fixture", attemptId, toolCallId: useId,
    digest: request.nativeWrite?.digest, outcome: "completed",
  }]);
});

test("CodeBuddy SDK requires the exact registered tool and corroborates observed assistant input", async (t) => {
  const { input, turn, approvals, reports, hook, observe } = fixture(t);
  assert.equal((await turn.permission("Edit", input, useId)).behavior, "deny");
  observe();
  assert.equal(permissionDecision(turn.beforeTool({ ...hook("PreToolUse"), tool_name: "edit" }, useId)), "deny");
  assert.equal(permissionDecision(turn.beforeTool(hook("PreToolUse"), "different-call")), "deny");
  assert.equal(permissionDecision(turn.beforeTool({ ...hook("PreToolUse"), session_id: "other-session" }, useId)), "deny");
  assert.equal(permissionDecision(turn.beforeTool(hook("PreToolUse"), useId)), "ask");
  assert.equal((await turn.permission("Edit", { ...input, new_string: "different" }, useId)).behavior, "deny");
  assert.equal(approvals.length, 0);
  assert.equal(reports.length, 0);
});

for (const scenario of ["missing-receipt", "different-input", "different-bytes", "stale-baseline", "expired", "different-digest", "work-stopped"] as const) {
  test("CodeBuddy SDK fails closed for " + scenario, async (t) => {
    const { target, input, turn, reports, hook, observe, stop, setDecision } = fixture(t);
    observe();
    assert.equal(permissionDecision(turn.beforeTool(hook("PreToolUse"), useId)), "ask");
    if (scenario === "stale-baseline" || scenario === "expired" || scenario === "different-digest" || scenario === "work-stopped") {
      setDecision((request) => {
        if (scenario === "stale-baseline") writeFileSync(target, "changed while approval is pending");
        if (scenario === "work-stopped") stop.abort();
        return {
          kind: "approval_decision", approvalId: request.approvalId, decision: "allow_once",
          expiresAt: new Date(scenario === "expired" ? 0 : Date.now() + 15_000).toISOString(),
          nativeWriteDigest: scenario === "different-digest" ? payloadHash(null) : request.nativeWrite!.digest,
        };
      });
      assert.equal((await turn.permission("Edit", input, useId)).behavior, "deny");
    } else {
      assert.equal((await turn.permission("Edit", input, useId)).behavior, "allow");
      writeFileSync(target, scenario === "different-bytes" ? expected + "x" : expected);
      if (scenario === "different-bytes") turn.afterTool(hook("PostToolUse"), useId, true);
      if (scenario === "different-input") {
        turn.afterTool({ ...hook("PostToolUse"), tool_input: { ...input, new_string: "different" } }, useId, true);
      }
    }
    assert.equal(turn.finishTurn()?.failureCode, "NATIVE_WRITE_UNCONFIRMED");
    assert.equal(reports.length, 1);
    assert.ok(reports[0]?.kind === "native_write_result" && reports[0].outcome === "unknown");
  });
}
