import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { BridgeStore } from "../../src/storage/index.ts";

const target = process.env["OC10_TEST_NATIVE_WRITE_TARGET"];
const expected = process.env["OC10_TEST_NATIVE_WRITE_CONTENT"];
const expectsDeletion = process.env["OC10_TEST_NATIVE_DELETE"] === "1";
assert.ok(target && isAbsolute(target) && expected !== undefined);

const complete = BridgeStore.prototype.completeRunWithResult;
BridgeStore.prototype.completeRunWithResult = function (...args: Parameters<typeof complete>) {
  let matches = false;
  try {
    matches = readFileSync(target, "utf8") === expected && !expectsDeletion;
  } catch (error) {
    matches = expectsDeletion && (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (matches && this.runs.require(args[0]).state === "draining") {
    process.kill(process.pid, "SIGKILL");
  }
  return complete.apply(this, args);
};
