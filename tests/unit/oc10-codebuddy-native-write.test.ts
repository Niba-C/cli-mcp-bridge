import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CodebuddyAdapter } from "../../src/backend/codebuddy/adapter.ts";
import { prepareCodebuddyNativeEdit, prepareCodebuddyNativeWrite } from "../../src/backend/codebuddy/native-write.ts";
import { prepareSdkNativeWrite } from "../../src/backend/native-write.ts";
import type { WorkspaceConfig } from "../../src/contracts/config.ts";
import { decideCodebuddyToolApproval } from "../../src/daemon/automatic-approval.ts";

const WORKER = fileURLToPath(new URL("../../src/backend/codebuddy/worker-main.ts", import.meta.url));
const CLI = fileURLToPath(new URL("../fixtures/oc09-fake-codebuddy-cli.mjs", import.meta.url));
const CONTENT = "approved text\n";
const EDIT_OLD = "old section";
const EDIT_NEW = "approved section";
const EDIT_BEFORE = `header\n${EDIT_OLD}\nfooter\n`;
function makeFixture(t: TestContext): { root: string; target: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oc10-cb-write-test-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return { root, target: join(root, "sample.txt") };
}

test("CodeBuddy 严格原生写入仅用于隔离的 edit/operator 会话", async () => {
  const options = { executable: process.execPath, stateRoot: "/tmp/state", workspaceRoot: "/tmp/copy", serverEpoch: 1, nativeWriteMode: "write" as const };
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

test("CodeBuddy legacy native entry stays closed even with the previous CLI fixture", async (t) => {
  const { root } = makeFixture(t);
  const sdk = join(root, "sdk-that-must-not-be-imported.mjs");
  writeFileSync(sdk, "throw Error('SDK must not load');");
  const child = spawn(process.execPath, [WORKER,
    "--executable", CLI, "--exe-binding", join(root, "binding"), "--state-dir", join(root, "state"),
    "--cwd", root, "--strict-native-write-approvals", "--native-write-contract-probe", "--sdk-module", sdk,
  ], { stdio: ["ignore", "pipe", "ignore"] });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(stdout, /原生变更缺少经过验收/);
  assert.doesNotMatch(stdout, /SDK must not load|"kind":"ready"/);
});
