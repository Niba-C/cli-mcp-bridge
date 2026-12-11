import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyPatch } from "../../src/core/patch-apply.ts";
import { planWorkspacePatch, renderWorkspacePatch, workspacePatchText } from "../../src/core/workspace-patch.ts";

test("工作区逐行补丁从多段 diff 重建文本并保留源文件模式", (t) => {
  const root = mkdtempSync(join(tmpdir(), "workspace-patch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const oldLines = Array.from({ length: 24 }, (_, index) => "旧行 " + index);
  const newLines = [...oldLines];
  newLines[1] = "中文替换";
  newLines[21] = "最后一处替换";
  const old = "\uFEFF" + oldLines.join("\r\n");
  const changed = "\uFEFF" + newLines.join("\r\n") + "\r\n";
  const big = "repeat\n".repeat(1501);
  const update = join(root, "edit entry.txt");
  writeFileSync(update, old);
  chmodSync(update, 0o751);
  writeFileSync(join(root, "gone.txt"), "无末尾换行");
  writeFileSync(join(root, "empty-removed.txt"), "");
  writeFileSync(join(root, "big.txt"), big);
  writeFileSync(join(root, "keep.txt"), "本来就有的改动");
  const patch = renderWorkspacePatch([
    { path: "edit entry.txt", before: old, after: changed },
    { path: "dir/新增.txt", before: null, after: "新增，无末尾换行" },
    { path: "gone.txt", before: "无末尾换行", after: null },
    { path: "empty-removed.txt", before: "", after: null },
    { path: "empty-added.txt", before: null, after: "" },
    { path: "big.txt", before: big, after: "short\n" },
  ]);
  assert.match(patch, /^-旧行 1\r$/m);
  assert.match(patch, /^\+中文替换\r$/m);
  assert.match(patch, /^\\ No newline at end of file$/m);
  assert.match(patch, /^-repeat$/m);
  assert.doesNotMatch(patch, /keep\.txt/);
  const plan = planWorkspacePatch(root, patch);
  assert.equal(readFileSync(update, "utf8"), old, "核对不写入");
  assert.equal(applyPatch(plan, { sourceHandoff: true }).state, "applied");
  assert.equal(readFileSync(update, "utf8"), changed);
  assert.equal(statSync(update).mode & 0o777, 0o751);
  assert.equal(readFileSync(join(root, "dir/新增.txt"), "utf8"), "新增，无末尾换行");
  assert.equal(readFileSync(join(root, "empty-added.txt"), "utf8"), "");
  assert.equal(readFileSync(join(root, "big.txt"), "utf8"), "short\n");
  assert.equal(readFileSync(join(root, "keep.txt"), "utf8"), "本来就有的改动");
  assert.equal(existsSync(join(root, "gone.txt")), false);
  assert.equal(existsSync(join(root, "empty-removed.txt")), false);
});

test("基线、符号链接与逐行内容校验失败时保留源文件", (t) => {
  const root = mkdtempSync(join(tmpdir(), "workspace-patch-reject-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "target.txt");
  writeFileSync(target, "old\n");
  const patch = renderWorkspacePatch([
    { path: "first.txt", before: null, after: "first\n" },
    { path: "target.txt", before: "old\n", after: "new\n" },
  ]);
  assert.throws(() => planWorkspacePatch(root, patch.replace("+new\n", "+forged\n")), { code: "BACKEND_PROTOCOL_MISMATCH" });
  writeFileSync(target, "user\n");
  assert.throws(() => planWorkspacePatch(root, patch), { code: "POLICY_REVOKED" });
  assert.equal(existsSync(join(root, "first.txt")), false, "一个文件基线变化使全批核对失败");
  assert.equal(readFileSync(target, "utf8"), "user\n");

  const create = renderWorkspacePatch([{ path: "link/new.txt", before: null, after: "new\n" }]);
  symlinkSync(root, join(root, "link"));
  assert.throws(() => planWorkspacePatch(root, create), { code: "UNAUTHORIZED" });
  assert.throws(() => renderWorkspacePatch([{ path: ".git/config", before: null, after: "x\n" }]), { code: "INVALID_ARGUMENT" });
  assert.throws(() => renderWorkspacePatch([
    { path: "dir/file.txt", before: null, after: "x\n" },
    { path: "dir", before: "before\n", after: null },
  ]), { code: "INVALID_ARGUMENT" });
  assert.equal(workspacePatchText(Buffer.from([0x00, 0x61])), null);
  assert.equal(workspacePatchText(Buffer.from([0xff])), null);
  assert.equal(workspacePatchText(Buffer.from("\uFEFFold", "utf8")), "\uFEFFold");
});

test("应用前保留外部更改的模式并拒绝被替换的源目录", (t) => {
  const container = mkdtempSync(join(tmpdir(), "workspace-patch-race-"));
  t.after(() => rmSync(container, { recursive: true, force: true }));
  const source = join(container, "source");
  const target = join(source, "file.txt");
  mkdirSync(source);
  writeFileSync(target, "old\n", { mode: 0o600 });
  const patch = renderWorkspacePatch([{ path: "file.txt", before: "old\n", after: "new\n" }]);
  const beforeChmod = planWorkspacePatch(source, patch);
  chmodSync(target, 0o640);
  assert.deepEqual(applyPatch(beforeChmod, { sourceHandoff: true }).written, []);
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.equal(readFileSync(target, "utf8"), "old\n");

  const beforeRootMoved = planWorkspacePatch(source, patch);
  renameSync(source, join(container, "original"));
  mkdirSync(source);
  writeFileSync(target, "old\n", { mode: 0o640 });
  const result = applyPatch(beforeRootMoved, { sourceHandoff: true });
  assert.equal(result.state, "failed");
  assert.match(result.detail, /WORKSPACE_NOT_ALLOWED/);
  assert.equal(readFileSync(target, "utf8"), "old\n");
});

test("补丁许可绑定计划时的普通文件，即使同字节替换也拒绝", (t) => {
  const root = mkdtempSync(join(tmpdir(), "workspace-patch-identity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "file.txt");
  writeFileSync(target, "old\n");
  const patch = renderWorkspacePatch([{ path: "file.txt", before: "old\n", after: "new\n" }]);
  const plan = planWorkspacePatch(root, patch);
  renameSync(target, join(root, "original.txt"));
  writeFileSync(target, "old\n");

  const result = applyPatch(plan);
  assert.equal(result.state, "failed");
  assert.deepEqual(result.written, []);
  assert.equal(readFileSync(target, "utf8"), "old\n");
  assert.equal(readFileSync(join(root, "original.txt"), "utf8"), "old\n");
});
