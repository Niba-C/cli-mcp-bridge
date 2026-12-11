import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CodebuddyAdapter } from "../../src/backend/codebuddy/adapter.ts";
import { CODEBUDDY_CANDIDATE_DISALLOWED_TOOLS, CODEBUDDY_NATIVE_WRITE_POLICY, prepareCodebuddyNativeEdit, prepareCodebuddyNativeWrite } from "../../src/backend/codebuddy/native-write.ts";
import { encodeWorkerCommand, decodeWorkerReport, type WorkerCommand, type WorkerReport } from "../../src/backend/codebuddy/protocol.ts";
import { prepareSdkNativeWrite } from "../../src/backend/native-write.ts";
import type { WorkspaceConfig } from "../../src/contracts/config.ts";
import { decideCodebuddyToolApproval } from "../../src/daemon/automatic-approval.ts";

const WORKER = fileURLToPath(new URL("../../src/backend/codebuddy/worker-main.ts", import.meta.url));
const CLI = fileURLToPath(new URL("../fixtures/oc09-fake-codebuddy-cli.mjs", import.meta.url));
const CONTENT = "approved text\n";
const EDIT_OLD = "old section";
const EDIT_NEW = "approved section";
const EDIT_BEFORE = `header\n${EDIT_OLD}\nfooter\n`;
const FIXTURE = `
  import assert from 'node:assert/strict';
  import { readFileSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  export function query({ prompt, options }) {
    assert.deepEqual(options.tools, ['Read', 'Write', 'Edit', 'AskUserQuestion']);
    assert.equal(options.permissionMode, 'default');
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.strictMcpConfig, true);
    assert.deepEqual(JSON.parse(options.extraArgs.settings), {permissions:{ask:['Write', 'Edit']}});
    assert.deepEqual(options.disallowedTools, ['Bash', 'Agent', 'Task']);
    assert.equal(options.allowedTools, undefined);
    return {
      async connect() {},
      async interrupt() {},
      async *[Symbol.asyncIterator]() {
        yield {type:'system',subtype:'init',session_id:'backend-fixture',
          permissionMode:'default',mcp_servers:prompt === 'bad-init' ? [{}] : [],
          tools:['Read','Write','Edit','ToolSearch']};
        const edit = prompt.startsWith('edit-');
        const file_path = join(options.cwd, 'sample.txt');
        const input = edit
          ? {file_path,old_string:${JSON.stringify(EDIT_OLD)},new_string:${JSON.stringify(EDIT_NEW)}}
          : {file_path,content:${JSON.stringify(CONTENT)}};
        const callbackInput = edit
          ? { ...input, replace_all: false, ...(prompt === 'edit-changed-args' ? {new_string:'changed args'} : {}) }
          : prompt === 'changed-args' ? {...input,content:'changed args'} : input;
        const tool = prompt === 'unsupported' ? 'MultiEdit' : edit ? 'Edit' : 'Write';
        const id = prompt === 'missing-id' ? undefined : 'toolu_fixture';
        const beforeTool = options.hooks.PreToolUse[0].hooks[0];
        if (prompt !== 'unobserved') {
          const pre = await beforeTool({tool_name:tool,tool_input:input},id);
          assert.equal(pre.hookSpecificOutput.permissionDecision, tool !== 'MultiEdit' && id !== undefined ? 'ask' : 'deny');
        }
        const result = await options.canUseTool(tool,callbackInput,{toolUseID:id});
        if (result.behavior === 'allow') {
          assert.deepEqual(result.updatedInput, callbackInput);
          const pre = await beforeTool({tool_name:tool,tool_input:input},id);
          assert.equal(pre.hookSpecificOutput.permissionDecision, 'ask');
          const body = edit ? readFileSync(file_path, 'utf8').replace(input.old_string, () => input.new_string) : input.content;
          writeFileSync(result.updatedInput.file_path,body);
          const after = await beforeTool({tool_name:tool,tool_input:input},id);
          assert.equal(after.hookSpecificOutput.permissionDecision, 'deny');
          const repeat = await options.canUseTool(tool,callbackInput,{toolUseID:'toolu_fixture'});
          assert.equal(repeat.behavior, 'deny');
        }
        yield {type:'result',subtype:'success',result:result.behavior};
      },
    };
  }
`;

function makeFixture(t: TestContext): { root: string; target: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oc10-cb-write-test-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return { root, target: join(root, "sample.txt") };
}

test("CodeBuddy 严格原生写入仅用于隔离的 edit/operator 会话", async () => {
  const options = { executable: process.execPath, stateRoot: "/tmp/state", workspaceRoot: "/tmp/copy", serverEpoch: 1, strictNativeWriteApprovals: true };
  assert.throws(() => new CodebuddyAdapter(options), { code: "PROFILE_NOT_ALLOWED" });
  const sandboxProfile = "/tmp/strict/profile.sb";
  assert.throws(() => new CodebuddyAdapter({ ...options, sandboxProfile, approvalMode: "platform_auto" }), { code: "PROFILE_NOT_ALLOWED" });
  const adapter = new CodebuddyAdapter({ ...options, sandboxProfile });
  await assert.rejects(adapter.createSession({
    workspaceRoot: options.workspaceRoot, profile: "review", policyProfile: "review", runDir: options.stateRoot,
    model: { providerID: "codebuddy", modelID: "fixture" },
  }), { code: "PROFILE_NOT_ALLOWED" });
  assert.equal(adapter.workerPid, null);
});

test("CodeBuddy 原生批准只展示可完整核对的副本内文件与全文", (t) => {
  const { root, target } = makeFixture(t);
  assert.equal(prepareCodebuddyNativeWrite({ file_path: "sample.txt", content: CONTENT }, root), null);
  assert.equal(prepareCodebuddyNativeWrite({ file_path: join(root, ".env"), content: CONTENT }, root), null);
  assert.equal(prepareCodebuddyNativeWrite({ file_path: target, content: "\n".repeat(1_000) }, root), null);
  assert.equal(prepareCodebuddyNativeWrite({ file_path: target, content: CONTENT, append: true }, root), null);
  assert.equal(prepareCodebuddyNativeWrite({ file_path: target, content: "\ud800" }, root), null);
  const fresh = prepareCodebuddyNativeWrite({ file_path: target, content: CONTENT }, root);
  assert.deepEqual(JSON.parse(fresh!.argumentsText), { tool: "Write", file_path: target, content: CONTENT });
  assert.equal(fresh?.targetPath, "sample.txt");
  assert.equal(fresh?.baselineIdentity, null);
  writeFileSync(target, "original\n");
  const replace = prepareCodebuddyNativeWrite({ file_path: target, content: CONTENT }, root);
  assert.deepEqual(JSON.parse(replace!.argumentsText), { tool: "Write", file_path: target, content: CONTENT, previousContent: "original\n" });
  assert.ok(replace?.baselineIdentity);
});

test("Qoder 相对路径解析为副本内审批路径，拒绝越界和受保护目标", (t) => {
  const { root, target } = makeFixture(t);
  const input = { file_path: "sample.txt", content: CONTENT };
  assert.deepEqual(prepareSdkNativeWrite(input, root, false)?.input, { ...input, file_path: target });
  for (const file_path of ["../sample.txt", ".env", "/etc/hosts"]) {
    assert.equal(prepareSdkNativeWrite({ ...input, file_path }, root, false), null);
  }
});

test("CodeBuddy 自动审批只允许工作区规则中的精确 Edit", (t) => {
  const { root, target } = makeFixture(t);
  writeFileSync(target, EDIT_BEFORE);
  const edit = prepareCodebuddyNativeEdit({ file_path: target, old_string: EDIT_OLD, new_string: EDIT_NEW }, root);
  assert.ok(edit);
  const workspace: WorkspaceConfig = {
    id: "codebuddy-edit",
    root,
    profiles: ["review", "edit"],
    codebuddyWritePreview: true,
    codebuddyAutoApproval: { paths: ["sample.txt"], commandIds: [] },
  };
  const request = {
    requestKind: "tool_permission",
    toolName: "Edit",
    argumentsText: edit.argumentsText,
    targetPaths: ["sample.txt"],
  } as const;
  assert.equal(decideCodebuddyToolApproval(workspace, root, "edit", request), "allow_once");
  assert.equal(decideCodebuddyToolApproval(workspace, root, "review", request), "deny");
  assert.equal(decideCodebuddyToolApproval(workspace, root, "edit", { ...request, targetPaths: ["other.txt"] }), "deny");
  assert.equal(decideCodebuddyToolApproval(workspace, root, "edit", {
    ...request, argumentsText: JSON.stringify({ ...JSON.parse(edit.argumentsText), matchCount: 2 }),
  }), "deny");
  writeFileSync(target, "different file contents\n");
  assert.equal(decideCodebuddyToolApproval(workspace, root, "edit", request), "deny");
});

test("CodeBuddy Edit 预览完整替换文本并限定匹配范围", (t) => {
  const { root, target } = makeFixture(t);
  const input = { file_path: target, old_string: EDIT_OLD, new_string: EDIT_NEW };
  assert.equal(prepareCodebuddyNativeEdit(input, root), null);
  writeFileSync(target, `${"header\n".repeat(2_000)}${EDIT_OLD}\n`);
  const prepared = prepareCodebuddyNativeEdit(input, root);
  assert.ok(prepared?.baselineIdentity);
  assert.equal(prepared.targetPath, "sample.txt");
  const expected = { ...input, replace_all: false };
  assert.deepEqual(prepared.input, expected);
  assert.deepEqual(JSON.parse(prepared.argumentsText), { tool: "Edit", ...expected, matchCount: 1 });
  assert.equal(prepareCodebuddyNativeEdit({ ...input, old_string: " old section" }, root), null);
  assert.equal(prepareCodebuddyNativeEdit({ ...input, new_string: "" }, root), null);
  assert.ok(prepareCodebuddyNativeEdit({ ...input, old_string: EDIT_OLD + "\n", new_string: "" }, root));
  assert.equal(prepareCodebuddyNativeEdit({ ...input, replace_all: "true" }, root), null);
  assert.equal(prepareCodebuddyNativeEdit({ ...input, extra: true }, root), null);
  assert.equal(prepareCodebuddyNativeEdit({ ...input, file_path: "/etc/hosts" }, root), null);
  assert.equal(prepareCodebuddyNativeEdit({ ...input, file_path: join(root, ".env") }, root), null);

  writeFileSync(target, `${EDIT_OLD}\n${EDIT_OLD}\n`);
  assert.equal(prepareCodebuddyNativeEdit(input, root), null);
  const all = prepareCodebuddyNativeEdit({ ...input, replace_all: true }, root);
  assert.ok(all?.baselineIdentity && all.baselineIdentity !== prepared.baselineIdentity);
  assert.deepEqual(JSON.parse(all.argumentsText), { tool: "Edit", ...input, replace_all: true, matchCount: 2 });

  for (const unsafe of [`\uFEFF${EDIT_OLD}\n`, `${EDIT_OLD}\r\n`, `${EDIT_OLD}\0`]) {
    writeFileSync(target, unsafe);
    assert.equal(prepareCodebuddyNativeEdit(input, root), null);
  }
  writeFileSync(target, "a".repeat(1_000));
  assert.equal(prepareCodebuddyNativeEdit({ ...input, old_string: "a", new_string: "b".repeat(500), replace_all: true }, root), null);
});

test("CodeBuddy worker 只转发真实调用的未过期单次批准", { timeout: 22_000 }, async (t) => {
  const scenarios = ["allow", "deny", "changed", "expired", "stopped", "missing-id", "unsupported", "unobserved", "changed-args", "bad-init",
    "bad-policy",
    "candidate-deny", "candidate-stopped", "candidate-allow", "candidate-extra-tool"];
  for (const scenario of scenarios) {
    await t.test(scenario, { timeout: 2_500 }, async (sub) => {
      const { root, target } = makeFixture(sub);
      const sdk = join(root, "fake-sdk.mjs");
      const decision = scenario.startsWith("candidate-") ? scenario.slice("candidate-".length) : scenario;
      const cli = join(root, "candidate-cli");
      writeFileSync(cli, "#!/bin/sh\nprintf '%s\\n' 2.190.0\n", { mode: 0o700 });
      writeFileSync(sdk, FIXTURE
        .replace("['Read', 'Write', 'Edit', 'AskUserQuestion']", "['Write']")
        .replace("{permissions:{ask:['Write', 'Edit']}}", "{permissions:{ask:['Write']}}")
        .replace("['Bash', 'Agent', 'Task']", JSON.stringify(CODEBUDDY_CANDIDATE_DISALLOWED_TOOLS.filter(tool => tool !== "Edit")))
        .replace("const edit = prompt.startsWith('edit-');", `if (prompt === 'extra-tool') {
          const file_path = join(options.cwd, 'sample.txt');
          const edit = {file_path, old_string:'baseline', new_string:'changed'};
          const editMatcher = options.hooks.PreToolUse.find(entry => entry.matcher === 'Edit');
          const denyEdit = await editMatcher.hooks[0]({tool_name:'Edit', tool_input:edit}, 'dedicated-edit');
          assert.equal(denyEdit.hookSpecificOutput.permissionDecision, 'deny');
          const beforeTool = options.hooks.PreToolUse.find(entry => entry.matcher === undefined).hooks[0];
          for (const tool of [...options.disallowedTools, 'Edit', 'edit', 'WRITE', 'UnregisteredTool']) {
            const id = 'forbidden-' + tool;
            const input = tool === 'Read' ? {file_path} : edit;
            const pre = await beforeTool({tool_name:tool, tool_input:input}, id);
            assert.equal(pre.hookSpecificOutput.permissionDecision, 'deny');
            assert.equal(pre.hookSpecificOutput.permissionDecisionReason, '原生验收只允许 Write');
            const permission = await options.canUseTool(tool, input, {toolUseID:id});
            assert.deepEqual(permission, {behavior:'deny', message:'原生验收只允许 Write'});
          }
          assert.equal(readFileSync(file_path, 'utf8'), 'baseline');
          yield {type:'result',subtype:'success',result:'blocked'};
          return;
        } const edit = prompt.startsWith('edit-');`)
        .replace("assert.equal(options.allowedTools, undefined);", "assert.equal(options.allowedTools, undefined); assert.equal(options.extraArgs['tool-mode'], 'cli');")
        .replace("tools:['Read','Write','Edit','ToolSearch']",
          `${decision === "allow" ? "codebuddy_code_version:'9.9.9'," : ""}plugins:[],tools:${decision === "extra-tool" ? "['Write','ToolSearch']" : "['Write']"}`));
      if (decision === "changed") writeFileSync(target, "original\n");
      if (decision === "extra-tool") writeFileSync(target, "baseline");
      const child = spawn(process.execPath, [WORKER,
        "--executable", cli, "--exe-binding", join(root, "binding"), "--state-dir", join(root, "state"),
        "--cwd", root, "--strict-native-write-approvals", "--sdk-module", sdk,
        "--native-write-contract-probe",
      ], { stdio: ["pipe", "pipe", "ignore"] });
      const closed = once(child, "close");
      const channel = createInterface({ input: child.stdout });
      const send = (command: WorkerCommand) => { child.stdin.write(`${encodeWorkerCommand(command)}\n`); };
      const runId = "run-fixture";
      const deadlineAt = new Date(Date.now() + 5_000).toISOString();
      let approvals = 0;
      let outcome: Extract<WorkerReport, { kind: "outcome" }> | undefined;
      try {
        for await (const line of channel) {
          const report = decodeWorkerReport(line);
          if (report?.kind === "ready") send({
            kind: "run", runId, deadlineAt, attemptId: "attempt-fixture", model: "fixture", prompt: decision,
            resume: null, sessionId: "session-fixture",
            ...(scenario === "bad-policy" ? {} : { policy: CODEBUDDY_NATIVE_WRITE_POLICY }),
          });
          if (report?.kind === "approval_requested") {
            approvals += 1;
            assert.equal(report.toolName, "Write");
            assert.equal(report.toolCallId, "toolu_fixture");
            assert.deepEqual(report.targetPaths, ["sample.txt"]);
            assert.deepEqual(JSON.parse(report.argumentsText), {
              tool: "Write", file_path: target, content: CONTENT,
              ...(decision === "changed" ? { previousContent: "original\n" } : {}),
            });
            if (decision === "changed") writeFileSync(target, "concurrent change\n");
            if (decision === "stopped") send({ kind: "cancel", runId });
            send({
              kind: "approval_decision", approvalId: report.approvalId,
              decision: decision === "deny" ? "deny" : "allow_once",
              expiresAt: decision === "expired" ? new Date(0).toISOString() : deadlineAt,
            });
          }
          if (report?.kind === "outcome") {
            outcome = report;
            break;
          }
        }
      } finally {
        channel.close();
        child.kill("SIGKILL");
        await closed;
      }
      assert.ok(outcome);
      assert.equal(approvals, ["allow", "deny", "changed", "expired", "stopped"].includes(decision) ? 1 : 0);
      if (decision === "allow") {
        assert.equal(outcome.resultText, "allow");
        assert.equal(readFileSync(target, "utf8"), CONTENT);
      } else if (decision === "changed") {
        assert.equal(outcome.failureCode, "APPROVAL_EXPIRED");
        assert.equal(readFileSync(target, "utf8"), "concurrent change\n");
      } else if (decision === "extra-tool") {
        assert.equal(outcome.resultText, "blocked");
        assert.equal(readFileSync(target, "utf8"), "baseline");
      } else {
        assert.equal(existsSync(target), false);
        if (decision === "deny") assert.equal(outcome.failureCode, "APPROVAL_DENIED");
        if (decision === "expired") assert.equal(outcome.failureCode, "APPROVAL_EXPIRED");
        if (decision === "bad-init" || decision === "bad-policy") {
          assert.equal(outcome.failureCode, "PROFILE_NOT_ALLOWED");
        }
      }
    });
  }
});

test("CodeBuddy legacy native entry stays closed even with the previous CLI fixture", async (t) => {
  const { root } = makeFixture(t);
  const sdk = join(root, "sdk-that-must-not-be-imported.mjs");
  writeFileSync(sdk, "throw Error('SDK must not load');");
  const child = spawn(process.execPath, [WORKER,
    "--executable", CLI, "--exe-binding", join(root, "binding"), "--state-dir", join(root, "state"),
    "--cwd", root, "--strict-native-write-approvals", "--sdk-module", sdk,
  ], { stdio: ["ignore", "pipe", "ignore"] });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(stdout, /原生变更缺少经过验收/);
  assert.doesNotMatch(stdout, /SDK must not load|"kind":"ready"/);
});
