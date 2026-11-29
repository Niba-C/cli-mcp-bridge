/**
 * OC-10-03 补丁执行器测试：真实临时目录，覆盖边界与失败形态。
 *
 * 这里验证的是「只写工作副本、基线不符不写、逃逸拒绝」；
 * 操作记录的状态流转在 integration 的闭环用例里验证。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import type { OperationTarget } from "../../src/contracts/operation.ts";
import type { PatchFileOp } from "../../src/contracts/patch.ts";
import { applyPatch, currentFileSha256, planPatch, renderPatchDiff, sha256OfText } from "../../src/core/patch-apply.ts";

interface Sandbox {
  readonly root: string;
  cleanup(): void;
}

function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "oc10-apply-"));
  return {
    root,
    // 受限环境会拒绝删除临时目录；清理失败不影响断言。
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // 保留供人工查看。
      }
    },
  };
}

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, content);
}

function targets(files: readonly PatchFileOp[], root: string): { readonly targets: readonly OperationTarget[]; readonly baselineFiles: Readonly<Record<string, string>> } {
  const list: OperationTarget[] = [];
  const baseline: Record<string, string> = {};
  for (const file of files) {
    const sha = currentFileSha256(root, file.path);
    if (sha === null) list.push({ path: file.path, baseSha256: null });
    else {
      list.push({ path: file.path, baseSha256: sha });
      baseline[file.path] = sha;
    }
  }
  return { targets: list, baselineFiles: baseline };
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof ZBridgeError && error.code === code);
}

test("新增／修改／删除同时生效，内容与预期完全一致", () => {
  const box = sandbox();
  try {
    write(box.root, "keep.txt", "unchanged\n");
    write(box.root, "edit.txt", "old\n");
    write(box.root, "gone.txt", "bye\n");
    const files: PatchFileOp[] = [
      { kind: "add", path: "docs/new.md", content: "# 新文档\n正文\n" },
      { kind: "update", path: "edit.txt", content: "new\n" },
      { kind: "delete", path: "gone.txt", content: null },
    ];
    const plan = planPatch({ root: box.root, files, ...targets(files, box.root) });
    assert.equal(plan.entries.length, 3);
    assert.ok(plan.directories.some((dir) => dir.endsWith("docs")), "缺少的目录应进入待创建清单");

    const outcome = applyPatch(plan);
    assert.equal(outcome.state, "applied");
    assert.deepEqual(outcome.written, ["docs/new.md", "edit.txt", "gone.txt"]);
    assert.equal(readFileSync(join(box.root, "docs/new.md"), "utf8"), "# 新文档\n正文\n");
    assert.equal(readFileSync(join(box.root, "edit.txt"), "utf8"), "new\n");
    assert.equal(currentFileSha256(box.root, "gone.txt"), null);
    assert.equal(readFileSync(join(box.root, "keep.txt"), "utf8"), "unchanged\n");
  } finally {
    box.cleanup();
  }
});

test("基线不符整体拒绝，一个字都不写", () => {
  const box = sandbox();
  try {
    write(box.root, "a.txt", "基线内容\n");
    const files: PatchFileOp[] = [
      { kind: "update", path: "a.txt", content: "覆盖\n" },
      { kind: "add", path: "b.txt", content: "新增\n" },
    ];
    const base = targets(files, box.root);
    // 提议之后、应用之前有人改了文件。
    write(box.root, "a.txt", "被外部改动\n");
    expectCode(() => planPatch({ root: box.root, files, ...base }), "POLICY_REVOKED");
    assert.equal(readFileSync(join(box.root, "a.txt"), "utf8"), "被外部改动\n");
    assert.equal(currentFileSha256(box.root, "b.txt"), null);
  } finally {
    box.cleanup();
  }
});

test("新增目标已存在、更新目标不存在都按基线变化拒绝", () => {
  const box = sandbox();
  try {
    write(box.root, "exists.txt", "已有\n");
    expectCode(
      () =>
        planPatch({
          root: box.root,
          files: [{ kind: "add", path: "exists.txt", content: "x\n" }],
          targets: [{ path: "exists.txt", baseSha256: null }],
          baselineFiles: {},
        }),
      "POLICY_REVOKED",
    );
    const phantom = sha256OfText("想象中的内容\n");
    expectCode(
      () =>
        planPatch({
          root: box.root,
          files: [{ kind: "update", path: "missing.txt", content: "x\n" }],
          targets: [{ path: "missing.txt", baseSha256: phantom }],
          baselineFiles: { "missing.txt": phantom },
        }),
      "POLICY_REVOKED",
    );
    // 目标未在操作里登记 → 参数错误，先于任何文件读取。
    expectCode(
      () =>
        planPatch({
          root: box.root,
          files: [{ kind: "add", path: "unlisted.txt", content: "x\n" }],
          targets: [],
          baselineFiles: {},
        }),
      "INVALID_ARGUMENT",
    );
  } finally {
    box.cleanup();
  }
});

test("路径穿越与绝对路径在计划阶段就被拒绝", () => {
  const box = sandbox();
  try {
    for (const path of ["../escape.txt", "a/../../b.txt", "/tmp/absolute.txt", "C:/win.txt", "a\\b.txt", "./x.txt"]) {
      expectCode(
        () => planPatch({ root: box.root, files: [{ kind: "add", path, content: "x\n" }], targets: [{ path, baseSha256: null }], baselineFiles: {} }),
        "INVALID_ARGUMENT",
      );
    }
  } finally {
    box.cleanup();
  }
});

test("符号链接目标与符号链接父目录都拒绝写入", () => {
  const box = sandbox();
  try {
    const outside = mkdtempSync(join(tmpdir(), "oc10-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "外部\n");
      // 目标本身是 symlink
      symlinkSync(join(outside, "secret.txt"), join(box.root, "link.txt"));
      const linkFiles: PatchFileOp[] = [{ kind: "update", path: "link.txt", content: "改掉\n" }];
      expectCode(
        () => planPatch({ root: box.root, files: linkFiles, targets: [{ path: "link.txt", baseSha256: sha256OfText("外部\n") }], baselineFiles: { "link.txt": sha256OfText("外部\n") } }),
        "UNAUTHORIZED",
      );
      // 父目录是 symlink（逃逸到外部目录）
      symlinkSync(outside, join(box.root, "dir-link"));
      const dirFiles: PatchFileOp[] = [{ kind: "add", path: "dir-link/evil.txt", content: "x\n" }];
      expectCode(
        () => planPatch({ root: box.root, files: dirFiles, targets: [{ path: "dir-link/evil.txt", baseSha256: null }], baselineFiles: {} }),
        "UNAUTHORIZED",
      );
      assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "外部\n", "外部文件不能被改动");
    } finally {
      try {
        rmSync(outside, { recursive: true, force: true });
      } catch {
        // 受限环境拒删；不影响断言。
      }
    }
  } finally {
    box.cleanup();
  }
});

test("部分写入失败时如实报告已写入范围，不宣称全部成功", () => {
  const box = sandbox();
  try {
    write(box.root, "ok.txt", "old\n");
    const files: PatchFileOp[] = [
      { kind: "update", path: "ok.txt", content: "new\n" },
      { kind: "delete", path: "missing.txt", content: null },
    ];
    // 手工构造计划：让第二条的绝对路径指向不存在的位置，模拟计划后目标消失。
    const plan = planPatch({
      root: box.root,
      files: [files[0] as PatchFileOp],
      targets: [{ path: "ok.txt", baseSha256: currentFileSha256(box.root, "ok.txt") }],
      baselineFiles: { "ok.txt": currentFileSha256(box.root, "ok.txt") as string },
    });
    const broken = {
      ...plan,
      entries: [
        ...plan.entries,
        {
          kind: "delete" as const,
          path: "missing.txt",
          baseSha256: "sha256:" + "0".repeat(64),
          actualSha256: "sha256:" + "0".repeat(64),
          actualMode: null,
          newSha256: null,
          bytes: 0,
          action: "delete" as const,
          content: null,
          oldText: "bye\n",
          absolutePath: join(box.root, "missing.txt"),
        },
      ],
    };
    const outcome = applyPatch(broken);
    assert.equal(outcome.state, "failed");
    assert.deepEqual(outcome.written, ["ok.txt"]);
    assert.equal(outcome.failedPath, "missing.txt");
    assert.match(outcome.detail, /已写入 1 个/);
    assert.equal(readFileSync(join(box.root, "ok.txt"), "utf8"), "new\n");
  } finally {
    box.cleanup();
  }
});

test("currentFileSha256 对普通文件返回 sha256: 前缀值，对缺失文件返回 null", () => {
  const box = sandbox();
  try {
    write(box.root, "a.txt", "内容\n");
    assert.equal(currentFileSha256(box.root, "a.txt"), sha256OfText("内容\n"));
    assert.equal(currentFileSha256(box.root, "nope.txt"), null);
  } finally {
    box.cleanup();
  }
});

test("执行阶段再次拒绝控制面文件：规则收紧前落库的旧记录也不能写", () => {
  const box = sandbox();
  try {
    expectCode(
      () =>
        planPatch({
          root: box.root,
          files: [{ kind: "update", path: ".git/config", content: "x\n" }],
          targets: [{ path: ".git/config", baseSha256: null }],
          baselineFiles: {},
        }),
      "INVALID_ARGUMENT",
    );
  } finally {
    box.cleanup();
  }
});

test("diff 工件：新增／修改／删除都给出可读的统一 diff", () => {
  const text = renderPatchDiff([
    { kind: "update", path: "edit.txt", oldText: "old\n", newText: "new\n" },
    { kind: "add", path: "docs/a.md", oldText: null, newText: "# 新增\n" },
    { kind: "delete", path: "gone.txt", oldText: "bye\n", newText: null },
  ]);
  assert.match(text, /--- a\/edit\.txt\n\+\+\+ b\/edit\.txt/);
  assert.match(text, /^-old$/m);
  assert.match(text, /^\+new$/m);
  assert.match(text, /--- \/dev\/null\n\+\+\+ b\/docs\/a\.md/);
  assert.match(text, /^\+# 新增$/m);
  assert.match(text, /--- a\/gone\.txt\n\+\+\+ \/dev\/null/);
  assert.match(text, /^-bye$/m);
});

test("diff 分块：相邻改动合并成一个 hunk，远处改动单独成块", () => {
  const lines = Array.from({ length: 20 }, (_, index) => `l${index + 1}`);
  const oldText = `${lines.join("\n")}\n`;
  const changed = [...lines];
  changed[1] = "X2";
  changed[18] = "X19";
  const diff = renderPatchDiff([
    { kind: "update", path: "a.txt", oldText, newText: `${changed.join("\n")}\n` },
  ]);
  const hunks = diff.split("\n").filter((line) => line.startsWith("@@ "));
  assert.equal(hunks.length, 2, `应有两个 hunk，实际：${hunks.join(" | ")}`);
  assert.equal(hunks[0], "@@ -1,5 +1,5 @@");
  assert.equal(hunks[1], "@@ -16,5 +16,5 @@");
  assert.match(diff, /^-l2$/m);
  assert.match(diff, /^\+X19$/m);
  // 未改动的行只作为上下文出现，不带 +/- 前缀。
  assert.match(diff, /^ l5$/m);
});

test("diff 降级：超长文件与二进制原文都不伪造逐行内容", () => {
  const huge = Array.from({ length: 1501 }, (_, index) => `line-${index}`).join("\n");
  const guarded = renderPatchDiff([{ kind: "update", path: "big.txt", oldText: `${huge}\n`, newText: "short\n" }]);
  assert.match(guarded, /^# 文件超过 1500 行/m);
  assert.doesNotMatch(guarded, /^-line-0$/m);

  const binary = renderPatchDiff([{ kind: "update", path: "blob.bin", oldText: null, newText: "x\n" }]);
  assert.match(binary, /^# 原文不可用/m);
});

test("末尾换行差异必须显式画出，不能报成「内容未变化」", () => {
  // alpha → alpha\n：字节不同（审核复现缺陷 2）。
  const addedNewline = renderPatchDiff([{ kind: "update", path: "a.txt", oldText: "alpha", newText: "alpha\n" }]);
  assert.doesNotMatch(addedNewline, /内容未变化/);
  assert.match(addedNewline, /^-alpha$/m);
  assert.match(addedNewline, /^\+alpha$/m);
  assert.match(addedNewline, /^\\ No newline at end of file$/m);

  // 反向：alpha\n → alpha，同样必须体现。
  const removedNewline = renderPatchDiff([{ kind: "update", path: "a.txt", oldText: "alpha\n", newText: "alpha" }]);
  assert.doesNotMatch(removedNewline, /内容未变化/);
  assert.match(removedNewline, /^\\ No newline at end of file$/m);
});

test("内容真的没变时仍如实报「内容未变化」", () => {
  const identical = renderPatchDiff([{ kind: "update", path: "a.txt", oldText: "alpha\n", newText: "alpha\n" }]);
  assert.match(identical, /内容未变化/);
  assert.doesNotMatch(identical, /No newline at end of file/);
});

test("空 diff 说明「本次未写入任何目标」，不说成「没有变更」", () => {
  assert.match(renderPatchDiff([]), /未写入任何目标/);
});
