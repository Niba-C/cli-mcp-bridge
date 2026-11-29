import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { BridgeStore } from "../../src/storage/index.ts";

const target = process.env["OC10_TEST_NATIVE_WRITE_TARGET"];
const expected = process.env["OC10_TEST_NATIVE_WRITE_CONTENT"];
assert.ok(target && isAbsolute(target) && expected !== undefined);

const decide = BridgeStore.prototype.recordLocalApprovalDecision;
BridgeStore.prototype.recordLocalApprovalDecision = function (...args: Parameters<typeof decide>) {
  const approval = decide.apply(this, args);
  const { argumentsText, toolName } = approval.summary;
  if (approval.state === "approved" && (toolName === "Write" || toolName === "write")) {
    const input = JSON.parse(argumentsText) as { file_path?: string; filePath?: string; content?: string };
    if ((input.file_path ?? input.filePath) === target && input.content === expected) {
      // The decision has committed. The waiting callback and IPC reply are still suspended.
      process.kill(process.pid, "SIGKILL");
    }
  }
  return approval;
};
