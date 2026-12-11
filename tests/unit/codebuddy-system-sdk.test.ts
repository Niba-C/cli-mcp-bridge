import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveCodebuddySystemSdk } from "../../src/backend/codebuddy/system-sdk.ts";
import { ZBridgeError } from "../../src/contracts/errors.ts";

test("CodeBuddy SDK discovery resolves an explicit entry or an installed prefix without a version requirement", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codebuddy-system-sdk-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packageDir = join(root, "lib/node_modules/@tencent-ai/agent-sdk");
  mkdirSync(packageDir, { recursive: true });
  const entry = join(packageDir, "entry.cjs");
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "@tencent-ai/agent-sdk", version: "999.0.0", main: "entry.cjs" }));
  writeFileSync(entry, "module.exports = { query() {} };");
  const cli = join(root, "bin/codebuddy");
  assert.equal(resolveCodebuddySystemSdk(cli), entry);
  assert.equal(resolveCodebuddySystemSdk(cli, entry), entry);
  assert.throws(() => resolveCodebuddySystemSdk(cli, join(root, "missing.js")), (error: unknown) =>
    error instanceof ZBridgeError && error.details?.["reason"] === "codebuddy_sdk_entry_unavailable");
});
