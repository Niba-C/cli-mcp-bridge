/** Opt-in test of per-mode qualification using the installed CLI and SDK with synthetic files. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { CodebuddyNativeEvidence } from "../../src/backend/codebuddy/native-qualification.ts";
import { resolveCodebuddySystemSdk } from "../../src/backend/codebuddy/system-sdk.ts";

if (process.platform !== "darwin" || process.env.ZB_STAGE2_CODEBUDDY_LIVE !== "1") {
  console.error("Set ZB_STAGE2_CODEBUDDY_LIVE=1 on macOS and pass --codebuddy with the installed CLI path.");
  process.exit(3);
}

const { values } = parseArgs({ options: { codebuddy: { type: "string" }, "sdk-file": { type: "string" } } });
assert.ok(values.codebuddy && isAbsolute(values.codebuddy), "Pass the absolute installed --codebuddy path.");
assert.ok(values["sdk-file"] === undefined || isAbsolute(values["sdk-file"]), "--sdk-file must be absolute.");
const root = mkdtempSync("/private/tmp/ocbridge-codebuddy-identity.");
const cliLink = join(root, "cli");
const sdkModuleId = resolveCodebuddySystemSdk(values.codebuddy, values["sdk-file"]);
const isolationKey = "stage2-codebuddy-direct-fixture";
const options = { executable: cliLink, sdkModuleId, isolationKey, protectedSourceRoots: [root] };
const evidence = new CodebuddyNativeEvidence();
const report = { qualifications: [], invalidation: {}, pass: false };

const unavailable = (cache, mode, changed = {}) => assert.throws(
  () => cache.require({ ...options, mode, ...changed }),
  { code: "PROFILE_NOT_ALLOWED" },
);

try {
  symlinkSync(values.codebuddy, cliLink);
  unavailable(evidence, "write");
  for (const mode of ["write", "edit", "both"]) {
    const result = await evidence.qualify({ ...options, mode });
    report.qualifications.push(result);
    if (result.qualified) assert.equal(evidence.check({ ...options, mode }).evidenceRef, result.evidenceRef);
    else unavailable(evidence, mode);
  }
  if (report.qualifications.every((result) => result.qualified)) {
    unavailable(new CodebuddyNativeEvidence(), "write");
    report.invalidation.freshInstance = true;
    unavailable(evidence, "both", { isolationKey: isolationKey + "-changed" });
    unavailable(evidence, "both");
    unavailable(evidence, "write");
    report.invalidation.changedPolicy = true;
    const restored = await evidence.qualify({ ...options, mode: "write" });
    report.invalidation.requalification = restored;
    assert.equal(restored.qualified, true);
    unlinkSync(cliLink);
    symlinkSync("/usr/bin/false", cliLink);
    unavailable(evidence, "write");
    unlinkSync(cliLink);
    symlinkSync(values.codebuddy, cliLink);
    unavailable(evidence, "write");
    report.invalidation.changedExecutable = true;
    report.pass = true;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
  console.log(JSON.stringify(report, null, 2));
  if (!report.pass) process.exitCode = 4;
}
