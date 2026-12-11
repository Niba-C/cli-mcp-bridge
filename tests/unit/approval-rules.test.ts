import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareOpenCodeV2FileChange } from "../../src/backend/opencode/v2-native-edit.ts";
import { nativeAwareApprovalPayloadHash } from "../../src/contracts/native-write.ts";
import { approvalRuleInput, type ApprovalRuleInput } from "../../src/contracts/approval-rule.ts";
import { productConfigSchema } from "../../src/contracts/config.ts";
import { ApprovalRules } from "../../src/daemon/approval-rules.ts";
import { BridgeStore } from "../../src/storage/store.ts";
import { DEADLINE, PRINCIPAL_ID, T0 } from "../helpers/storage-fixture.ts";

const fileRule: ApprovalRuleInput = {
  backendId: "opencode", profile: "edit", tool: "write", selector: "exact", path: "docs/status.txt", effect: "allow",
};

function fixture(modelReview = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bridge-rules-")));
  mkdirSync(join(root, "docs"));
  const config = productConfigSchema.parse({
    schemaVersion: 3, mode: "personal", defaultBackend: "opencode",
    backends: { opencode: {
      adapter: "opencode-http", enabled: true, pinnedVersion: "2.4.3", executable: null, providerConfigFile: null,
      modelProfiles: { default: { providerID: "minimax", modelID: "fake" } },
    } },
    workspaces: [{ id: "workspace", root, profiles: ["edit"], nativeWritePreview: true,
      ...(modelReview ? { modelApprovalBackends: ["opencode"] } : { opencodeAutoApproval: { paths: ["docs/legacy.txt"] } }) }],
    limits: {}, transport: { stdio: true, http: { enabled: false, bind: "127.0.0.1" } },
  });
  const store = BridgeStore.openMemory({ now: () => T0 });
  const { serviceEpoch } = store.beginService({});
  const { serverEpoch } = store.beginServerInstance({ serviceEpoch });
  const workspace = store.createWorkspace({ name: "workspace", canonicalRoot: root, copyRoot: root, profiles: ["edit"] });
  const session = store.createSession({ ownerId: PRINCIPAL_ID, workspaceId: workspace.workspaceId, profile: "edit" });
  store.bindSessionBackend(session.sessionId, "rules-test-session", serverEpoch);
  const principal = { principalId: PRINCIPAL_ID, role: "owner" as const, allowedWorkspaces: [workspace.workspaceId] };
  const { run } = store.admitRun({
    principal, sessionId: session.sessionId, toolName: "agent_start", clientRequestId: "approval-rule-test", serviceEpoch,
    prompt: "test", deadlineAt: DEADLINE, model: "minimax/fake", backend: "opencode",
  });
  const attempt = store.prepareDispatch({ runId: run.runId, backendSessionId: "rules-test-session", serverEpoch });
  store.transitionRun(run.runId, "running");
  let calls = 0;
  function recordChange(
    tool: "write" | "edit", path: string, before: string | null, after: string, editInput: Record<string, unknown> = {},
  ) {
    const filePath = join(root, path);
    if (before !== null) writeFileSync(filePath, before);
    const oldLines = before?.trimEnd().split("\n") ?? [];
    const newLines = after.trimEnd().split("\n");
    const patch = [
      `Index: ${path}`, "=".repeat(67), `--- ${path}`, `+++ ${path}`,
      `@@ -${oldLines.length === 0 ? 0 : 1},${oldLines.length} +1,${newLines.length} @@`,
      ...oldLines.map((line) => "-" + line), ...newLines.map((line) => "+" + line), "",
    ].join("\n");
    const binding = { attemptId: attempt.intent.attemptId, serverEpoch };
    calls += 1;
    const backendRequestId = "permission-" + calls;
    const toolCallId = "rules-test-" + calls;
    const input = tool === "write" ? { path, content: after } : { path, ...editInput };
    const prepared = prepareOpenCodeV2FileChange(tool, input, {
      id: backendRequestId, sessionId: "rules-test-session", permission: "edit", patterns: [path],
      patternsWellFormed: true, command: null, diff: null, filePath: null,
      filePreview: { file: path, patch, status: before === null ? "added" : "modified" },
      toolMessageId: "rules-test-message", toolCallId,
    }, root, binding);
    assert.ok(prepared);
    const request = {
      ...binding, requestKind: "tool_permission" as const, toolName: tool, toolCallId,
      argumentsText: prepared.argumentsText, targetPaths: [path], nativeWrite: prepared.nativeWrite,
    };
    const approval = store.createApproval({
      ...request, runId: run.runId, payloadHash: nativeAwareApprovalPayloadHash(request, binding.attemptId, serverEpoch),
      policyVersion: "fixture", expiresAt: DEADLINE,
    });
    return { approval, validation: prepared.nativeWrite };
  }
  const initial = recordChange("write", fileRule.path, null, "ready\n");
  return {
    store, config, workspace, ...initial, root, recordChange,
    rules: new ApprovalRules(store, config, true),
    close: () => { store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("工作区规则优先，隔离和预览前提仍生效，旧配置的未命中可以显式回退审批", (t) => {
  const { rules, approval, validation, workspace, store, config, close } = fixture();
  t.after(close);
  const { workspaceId, generation } = workspace;
  assert.equal(rules.decide(approval.summary, validation), "deny");
  rules.setPolicy(workspaceId, generation, { inheritGlobal: true, legacyMiss: "ask" });
  assert.deepEqual(rules.decide(approval.summary, validation), { kind: "ask" });

  const { rule: global } = rules.put({ ...fileRule, selector: "glob", path: "docs/**" });
  assert.deepEqual(rules.decide(approval.summary, validation), { decision: "allow_once", match: { rule: global, target: fileRule.path } });
  const { rule: globDeny } = rules.put({ ...fileRule, effect: "deny", selector: "glob", path: "**" }, workspaceId, generation);
  assert.deepEqual(rules.decide(approval.summary, validation), { decision: "deny", match: { rule: globDeny, target: fileRule.path } });
  const { rule: exactAsk } = rules.put({ ...fileRule, effect: "ask" }, workspaceId, generation);
  assert.deepEqual(rules.decide(approval.summary, validation), { kind: "ask" });
  assert.equal(rules.preview(approval.summary, validation)?.rule.tool, "write");
  assert.equal(rules.preview({ ...approval.summary, requestKind: "scope_expansion" }), null);
  assert.equal(new ApprovalRules(store, config, false).decide(approval.summary, validation), null);

  rules.setPolicy(workspaceId, generation, { inheritGlobal: false, legacyMiss: "ask" });
  rules.remove(globDeny.ruleId);
  rules.remove(exactAsk.ruleId);
  assert.deepEqual(rules.decide(approval.summary, validation), { kind: "ask" });
  store.workspaces.updateGeneration(workspaceId, generation + 1, T0);
  assert.throws(() => rules.put(fileRule, workspaceId, generation), { code: "POLICY_REVOKED" });
  assert.equal(rules.preview(approval.summary, validation), null);
});

test("保存规则与单次批准原子提交，并与同一工作区代际绑定", (t) => {
  const { rules, approval, workspace, store, close } = fixture();
  t.after(close);
  assert.throws(() => store.recordLocalApprovalDecision(approval.approvalId, "allow_once", T0, "operator", {
    remember: { ...fileRule, path: "nested/.git/config" },
  }), { code: "INVALID_ARGUMENT" });
  assert.equal(store.approvals.require(approval.approvalId).state, "pending");
  assert.deepEqual(rules.list(workspace.workspaceId).rules, []);

  const updated = store.recordLocalApprovalDecision(approval.approvalId, "allow_once", T0, "operator", { remember: fileRule });
  assert.equal(updated.state, "approved");
  assert.equal(updated.decisionActor, "operator");
  assert.deepEqual(rules.list(workspace.workspaceId).rules, [updated.rememberedRule]);
  assert.deepEqual(rules.list().rules, []);
  store.workspaces.updateGeneration(workspace.workspaceId, workspace.generation + 1, T0);
  assert.deepEqual(rules.list(workspace.workspaceId).rules, []);
});

test("文件目标只接受受控相对路径，写入规则不会顺带授权其他工具", (t) => {
  const { rules, approval, workspace, root, close } = fixture();
  t.after(close);
  for (const path of ["../status.txt", "/tmp/status.txt", "src/.env.local", "docs/*.txt"]) {
    assert.equal(approvalRuleInput.safeParse({ ...fileRule, path }).success, false);
  }
  rules.put(fileRule, workspace.workspaceId, workspace.generation);
  writeFileSync(join(root, fileRule.path), "available\n");
  assert.equal(rules.preview({ ...approval.summary, toolName: "bash", argumentsText: '{"tool":"bash","command":"echo no"}' }), null);
  assert.equal(rules.decide({ ...approval.summary, toolName: "edit", argumentsText: JSON.stringify({
    tool: "edit", filePath: join(root, fileRule.path), oldString: "available", newString: "edited",
  }) }), "deny");
});

test("OpenCode 独立复核使用超过展示上限的 UTF-8 编辑字节数", (t) => {
  const { rules, approval, validation, workspace, root, close, recordChange } = fixture(true);
  t.after(close);
  const { workspaceId, generation } = workspace;
  assert.deepEqual(rules.decide(approval.summary, validation), { kind: "review", baseline: validation.digest, descriptor: {
    operation: "create", area: "docs", beforeBytes: 0, addedBytes: 6, removedBytes: 0, replacements: 1,
  } });

  const oldString = "甲".repeat(2200);
  const newString = "乙".repeat(2300);
  const before = `开头\n${oldString}\n结尾\n`;
  const after = before.replace(oldString, newString);
  const edit = recordChange("edit", fileRule.path, before, after, { oldString, newString });
  const change = () => rules.decide(edit.approval.summary, edit.validation);
  assert.ok(edit.approval.summary.argumentsText.length <= 2000);
  assert.ok(!edit.approval.summary.argumentsText.includes(oldString));
  assert.deepEqual(change(), { kind: "review", baseline: edit.validation.digest, descriptor: {
    operation: "edit", area: "docs", beforeBytes: Buffer.byteLength(before), addedBytes: 6900, removedBytes: 6600, replacements: 1,
  } });
  assert.equal(rules.decide(edit.approval.summary, { ...edit.validation, replacements: 2 }), null);
  assert.equal(rules.decide(approval.summary, validation), null);

  const { rule } = rules.put({ ...fileRule, tool: "edit", effect: "deny" }, workspaceId, generation);
  assert.deepEqual(change(), { decision: "deny", match: { rule, target: fileRule.path } });
  rules.put({ ...fileRule, tool: "edit", effect: "ask" }, workspaceId, generation);
  assert.deepEqual(change(), { kind: "ask" });
  writeFileSync(join(root, fileRule.path), "已修改\n");
  assert.equal(change(), null);
});

test("OpenCode 自动审批校验 2000 字符以上的多字节 Write 及现有文件基线", (t) => {
  const { rules, root, close, recordChange } = fixture();
  t.after(close);
  const path = "docs/legacy.txt";
  const before = "普通文本\n";
  const after = "写".repeat(2200) + "\n";
  const { approval, validation } = recordChange("write", path, before, after);
  assert.equal(validation.afterBytes, 6601);
  assert.equal(validation.beforeBytes, Buffer.byteLength(before));
  assert.ok(approval.summary.argumentsText.length <= 2000);
  assert.equal(rules.decide(approval.summary, validation), "allow_once");
  assert.equal(rules.decide(approval.summary), "deny");
  writeFileSync(join(root, path), "较新的普通文本\n");
  assert.equal(rules.decide(approval.summary, validation), "deny");
});
