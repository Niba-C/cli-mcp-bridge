/**
 * OC-10-03 补丁格式测试（纯文本解析，不碰文件系统）。
 *
 * 重点不是「能解析正常样例」，而是「不合法输入一律拒绝且不猜测」——
 * 受控补丁的整个安全性建立在「内容行必须显式 + 前缀」上。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import {
  canonicalizePatch,
  extractPatchPayloads,
  parsePatchPayload,
  parsePatchesFromText,
  PatchFormatError,
  patchInstruction,
  renderPatch,
  summarizePatch,
  PATCH_BEGIN,
  PATCH_END,
  PATCH_MARKER_CLOSE,
  PATCH_MARKER_OPEN,
} from "../../src/contracts/patch.ts";

function block(body: string): string {
  return `${PATCH_MARKER_OPEN}\n${body}\n${PATCH_MARKER_CLOSE}`;
}

function expectReason(fn: () => unknown, reason: string): void {
  assert.throws(fn, (error: unknown) => {
    if (!(error instanceof PatchFormatError)) return false;
    assert.equal(error.reason, reason);
    return true;
  });
}

test("解析 add／update／delete 三合一，内容行按 + 前缀还原", () => {
  const text = block(
    [
      PATCH_BEGIN,
      "*** Add File: docs/new.md",
      "+# 标题",
      "+",
      "+正文",
      "*** Update File: src/a.ts",
      "+export const a = 1;",
      "*** Delete File: tmp/old.txt",
      PATCH_END,
    ].join("\n"),
  );
  const [patch] = parsePatchesFromText(text);
  assert.ok(patch);
  assert.deepEqual(patch.files, [
    { kind: "add", path: "docs/new.md", content: "# 标题\n\n正文\n" },
    { kind: "update", path: "src/a.ts", content: "export const a = 1;\n" },
    { kind: "delete", path: "tmp/old.txt", content: null },
  ]);
});

test("++ 表示内容本身以 + 开头；空文件就是指令后直接下一条指令", () => {
  const parsed = parsePatchPayload(
    [PATCH_BEGIN, "*** Add File: a.txt", "++加号开头", "*** Add File: b.txt", PATCH_END].join("\n"),
  );
  assert.deepEqual(parsed.files, [
    { kind: "add", path: "a.txt", content: "+加号开头\n" },
    { kind: "add", path: "b.txt", content: "" },
  ]);
});

test("多个补丁块各自解析；没有块时返回空数组而不是报错", () => {
  const text = [block([PATCH_BEGIN, "*** Add File: a.txt", "+a", PATCH_END].join("\n")), "说明文字", block([PATCH_BEGIN, "*** Delete File: b.txt", PATCH_END].join("\n"))].join("\n");
  const patches = parsePatchesFromText(text);
  assert.equal(patches.length, 2);
  assert.deepEqual(parsePatchesFromText("没有补丁的普通回答"), []);
});

test("拒绝项：缺 Begin/End、内容行缺 + 前缀、delete 带内容、路径重复或非法", () => {
  const cases: Array<{ readonly name: string; readonly body: string; readonly reason: string }> = [
    { name: "缺 Begin", body: ["*** Add File: a.txt", "+x", PATCH_END].join("\n"), reason: "begin_missing" },
    { name: "缺 End", body: [PATCH_BEGIN, "*** Add File: a.txt", "+x"].join("\n"), reason: "end_missing" },
    { name: "内容行缺 +", body: [PATCH_BEGIN, "*** Add File: a.txt", "没有前缀", PATCH_END].join("\n"), reason: "content_line_invalid" },
    { name: "delete 带内容", body: [PATCH_BEGIN, "*** Delete File: a.txt", "+x", PATCH_END].join("\n"), reason: "delete_with_content" },
    { name: "重复路径", body: [PATCH_BEGIN, "*** Add File: a.txt", "+1", "*** Update File: a.txt", "+2", PATCH_END].join("\n"), reason: "directive_duplicate" },
    { name: "绝对路径", body: [PATCH_BEGIN, "*** Add File: /etc/passwd", "+x", PATCH_END].join("\n"), reason: "path_invalid" },
    { name: "路径穿越", body: [PATCH_BEGIN, "*** Add File: ../x", "+x", PATCH_END].join("\n"), reason: "path_invalid" },
    { name: "空补丁", body: [PATCH_BEGIN, PATCH_END].join("\n"), reason: "empty_patch" },
    { name: "内容不属于任何文件", body: [PATCH_BEGIN, "+孤儿内容", PATCH_END].join("\n"), reason: "trailing_content" },
  ];
  for (const item of cases) {
    expectReason(() => parsePatchPayload(item.body), item.reason);
  }
});

test("标记不配对一律拒绝：半截补丁不能进入可批准状态", () => {
  expectReason(() => extractPatchPayloads(`${PATCH_MARKER_OPEN}\n${PATCH_BEGIN}\n`), "marker_unbalanced");
  expectReason(() => extractPatchPayloads(`${PATCH_END}\n${PATCH_MARKER_CLOSE}`), "marker_unbalanced");
});

test("renderPatch 与 parse 互为逆运算（规范化后重新解析得到同一份清单）", () => {
  const files = [
    { kind: "update" as const, path: "a.txt", content: "+首行\n第二行\n" },
    { kind: "add" as const, path: "b.txt", content: "" },
    { kind: "delete" as const, path: "c.txt", content: null },
  ];
  const rendered = renderPatch(files);
  assert.deepEqual(parsePatchPayload(rendered).files, files);
  assert.equal(renderPatch(parsePatchPayload(rendered).files), rendered, "渲染必须稳定，否则 contentHash 不可复现");
});

test("canonicalizePatch 拒绝超限正文，且渲染结果可直接回显", () => {
  const big = "x".repeat(256 * 1024);
  assert.throws(
    () => canonicalizePatch([PATCH_BEGIN, "*** Add File: a.txt", `+${big}`, PATCH_END].join("\n")),
    (error: unknown) => error instanceof ZBridgeError && error.code === "INVALID_ARGUMENT",
  );
  const canonical = canonicalizePatch([PATCH_BEGIN, "*** Add File: a.txt", "+ok", PATCH_END].join("\n"));
  assert.equal(canonical.text, `${PATCH_BEGIN}\n*** Add File: a.txt\n+ok\n${PATCH_END}\n`);
  assert.equal(canonical.files.length, 1);
});

test("summarizePatch 只给路径与字节数，不含正文", () => {
  const summary = summarizePatch([{ kind: "add", path: "a.txt", content: "hello\n" }]);
  assert.match(summary, /A a\.txt \(6B\)/);
  assert.doesNotMatch(summary, /hello/);
});

test("注入给模型的说明包含完整的块标记，避免模型生成不可解析的形态", () => {
  const instruction = patchInstruction();
  assert.ok(instruction.includes(PATCH_MARKER_OPEN));
  assert.ok(instruction.includes(PATCH_MARKER_CLOSE));
  assert.ok(instruction.includes(PATCH_BEGIN));
  assert.ok(instruction.includes(PATCH_END));
});

test("控制面文件一律拒绝：.git、后端配置、MCP 配置、.env 都不能作为补丁目标", () => {
  const protectedPaths = [
    ".git",
    ".git/config",
    ".git/hooks/pre-commit",
    ".mcp.json",
    "opencode.json",
    "opencode.jsonc",
    ".claude/settings.json",
    ".opencode/config.json",
    ".env",
    ".env.local",
    ".zbridge/state.json",
  ];
  for (const path of protectedPaths) {
    expectReason(
      () => parsePatchPayload(`${PATCH_BEGIN}\n*** Update File: ${path}\n+x\n${PATCH_END}\n`),
      "path_protected",
    );
  }
});

test("与受保护前缀相近的普通文件仍可写（.gitignore 不是 .git/）", () => {
  const parsed = parsePatchPayload(`${PATCH_BEGIN}\n*** Update File: .gitignore\n+node_modules\n${PATCH_END}\n`);
  assert.equal(parsed.files[0]?.path, ".gitignore");
  assert.equal(parsed.files[0]?.content, "node_modules\n");
});
