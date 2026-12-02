import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
  const approval = store.createApproval({
    runId: run.runId, attemptId: attempt.intent.attemptId, serverEpoch, requestKind: "tool_permission", toolName: "write",
    toolCallId: "rules-test-write", argumentsText: JSON.stringify({ tool: "write", filePath: join(root, fileRule.path), content: "ready" }),
    targetPaths: [fileRule.path], payloadHash: "sha256:" + "a".repeat(64), policyVersion: "fixture", expiresAt: DEADLINE,
  });
  return {
    store, config, workspace, approval, root,
    rules: new ApprovalRules(store, config, true),
    close: () => { store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("工作区规则优先，隔离和预览前提仍生效，旧配置的未命中可以显式回退审批", (t) => {
  const { rules, approval, workspace, store, config, close } = fixture();
  t.after(close);
  const { workspaceId, generation } = workspace;
  assert.equal(rules.decide(approval.summary), "deny");
  rules.setPolicy(workspaceId, generation, { inheritGlobal: true, legacyMiss: "ask" });
  assert.deepEqual(rules.decide(approval.summary), { kind: "ask" });

  const { rule: global } = rules.put({ ...fileRule, selector: "glob", path: "docs/**" });
  assert.deepEqual(rules.decide(approval.summary), { decision: "allow_once", match: { rule: global, target: fileRule.path } });
  const { rule: globDeny } = rules.put({ ...fileRule, effect: "deny", selector: "glob", path: "**" }, workspaceId, generation);
  assert.deepEqual(rules.decide(approval.summary), { decision: "deny", match: { rule: globDeny, target: fileRule.path } });
  const { rule: exactAsk } = rules.put({ ...fileRule, effect: "ask" }, workspaceId, generation);
  assert.deepEqual(rules.decide(approval.summary), { kind: "ask" });
  assert.equal(rules.preview(approval.summary)?.rule.tool, "write");
  assert.equal(rules.preview({ ...approval.summary, requestKind: "scope_expansion" }), null);
  assert.equal(new ApprovalRules(store, config, false).decide(approval.summary), null);

  rules.setPolicy(workspaceId, generation, { inheritGlobal: false, legacyMiss: "ask" });
  rules.remove(globDeny.ruleId);
  rules.remove(exactAsk.ruleId);
  assert.deepEqual(rules.decide(approval.summary), { kind: "ask" });
  store.workspaces.updateGeneration(workspaceId, generation + 1, T0);
  assert.throws(() => rules.put(fileRule, workspaceId, generation), { code: "POLICY_REVOKED" });
  assert.equal(rules.preview(approval.summary), null);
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

test("OpenCode 独立审批只接受真实未命中的完整单文件变更", (t) => {
  const { rules, approval, workspace, root, close } = fixture(true);
  t.after(close);
  const { workspaceId, generation } = workspace;
  assert.deepEqual(rules.decide(approval.summary), { kind: "review", baseline: null, descriptor: {
    operation: "create", area: "docs", beforeBytes: 0, addedBytes: 5, removedBytes: 0, replacements: 1,
  } });

  const filePath = join(root, fileRule.path);
  writeFileSync(filePath, "ready\nready\n");
  const edit = { tool: "edit", filePath, oldString: "ready", newString: "done", replaceAll: true, matchCount: 2 };
  const change = (args: typeof edit) => rules.decide({ ...approval.summary, toolName: "edit", argumentsText: JSON.stringify(args) });
  const decision = change(edit);
  assert.ok(decision !== null && typeof decision === "object" && "kind" in decision && decision.kind === "review");
  assert.deepEqual(decision.descriptor, { operation: "edit", area: "docs", beforeBytes: 12, addedBytes: 8, removedBytes: 10, replacements: 2 });
  assert.equal(change({ ...edit, matchCount: 1 }), null);
  assert.equal(rules.decide(approval.summary), null);

  const { rule } = rules.put({ ...fileRule, tool: "edit", effect: "deny" }, workspaceId, generation);
  assert.deepEqual(change(edit), { decision: "deny", match: { rule, target: fileRule.path } });
  rules.put({ ...fileRule, tool: "edit", effect: "ask" }, workspaceId, generation);
  assert.deepEqual(change(edit), { kind: "ask" });
});
