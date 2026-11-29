import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMMAND_MARKER_CLOSE,
  COMMAND_MARKER_OPEN,
  commandPreviewInstruction,
  extractCommandProposal,
} from "../../src/contracts/controlled-command.ts";

const BLOCK = `${COMMAND_MARKER_OPEN}\nsmoke-test\n${COMMAND_MARKER_CLOSE}`;

test("命令提议只从完整的三行标记块读取 ID", () => {
  assert.equal(extractCommandProposal("smoke-test"), null);
  assert.equal(extractCommandProposal(BLOCK), "smoke-test");
  assert.equal(extractCommandProposal(`说明\n${BLOCK}\n其他反馈`), "smoke-test");
  assert.equal(extractCommandProposal(BLOCK.replaceAll("\n", "\r\n")), "smoke-test");
});

test("命令提议拒绝参数、多行、重复及不完整的块", () => {
  for (const text of [
    `${COMMAND_MARKER_OPEN}\nsmoke-test`,
    COMMAND_MARKER_CLOSE,
    `${BLOCK}\n${BLOCK}`,
    `${BLOCK}\n${COMMAND_MARKER_CLOSE}`,
    `文字 ${BLOCK}`,
    `${BLOCK} 其他内容`,
    BLOCK.replace("smoke-test", "smoke-test "),
    BLOCK.replace("smoke-test", "smoke-test --args"),
    BLOCK.replace("smoke-test", "smoke-test\nother"),
    BLOCK.replace("smoke-test", "/usr/bin/true"),
    BLOCK.replace("smoke-test", ""),
  ]) {
    assert.throws(() => extractCommandProposal(text), { code: "INVALID_ARGUMENT" });
  }
});

test("命令提议说明只向模型给出登记 ID", () => {
  assert.equal(commandPreviewInstruction([]), "");
  const instruction = commandPreviewInstruction(["smoke-test", "check-build"]);
  assert.equal(extractCommandProposal(instruction), "smoke-test");
  assert.ok(instruction.includes("check-build"));
});
