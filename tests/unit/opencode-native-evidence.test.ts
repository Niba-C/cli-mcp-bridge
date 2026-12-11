import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenCodeNativeEvidence } from "../../src/backend/opencode/native-evidence.ts";
import { isClientKind, isOperatorKind, validatePayload } from "../../src/daemon/protocol.ts";

test("OpenCode native qualification is operator-only and accepts no imported proof", () => {
  const command = "opencode.native.qualify";
  assert.equal(isClientKind(command), false);
  assert.equal(isOperatorKind(command), true);
  assert.deepEqual(validatePayload(command, {}), {});
  assert.throws(() => validatePayload(command, { qualified: true }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => validatePayload(command, { executable: process.execPath }), { code: "INVALID_ARGUMENT" });
});

test("a fresh daemon grants no native access and cannot qualify another protocol", async () => {
  const evidence = new OpenCodeNativeEvidence();
  assert.throws(() => evidence.require(process.execPath, "v2"), { code: "PROFILE_NOT_ALLOWED" });
  await assert.rejects(() => evidence.qualify(process.execPath, "v1"), { code: "PROFILE_NOT_ALLOWED" });
  assert.throws(() => evidence.require(process.execPath, "v2"), { code: "PROFILE_NOT_ALLOWED" });
});
