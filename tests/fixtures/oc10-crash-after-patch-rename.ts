import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

let remaining = Number(process.env["OC10_TEST_PATCH_RENAMES"]);
assert.ok(remaining === 1 || remaining === 2);
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (basename(String(from)).startsWith(".zbridge-tmp-") && --remaining === 0) {
    process.kill(process.pid, "SIGKILL");
  }
};
syncBuiltinESMExports();
