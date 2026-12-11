import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildWorkerIsolationPolicy, detectSeatbelt, wrapWithSandbox, writeIsolationProfile } from "../../src/core/seatbelt.ts";

test("Seatbelt allows ordinary text in the copy and session state and denies text in registered sources and control data", (t) => {
  const runtime = detectSeatbelt();
  if (!runtime.available) {
    t.skip(runtime.reason ?? "Seatbelt unavailable");
    return;
  }

  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "bridge-stage1-source-isolation-")));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const source = join(fixture, "project");
  const secondSource = join(fixture, "other");
  const dataRoot = join(fixture, "bridge");
  const copy = join(dataRoot, "workspaces", "project-g1");
  const state = join(dataRoot, "backends", "session");
  const control = join(dataRoot, "operator");
  const profileDir = join(dataRoot, "daemon");
  for (const root of [source, secondSource, copy, state, control, profileDir]) mkdirSync(root, { recursive: true });
  const paths = [copy, state, source, secondSource, control].map((root) => join(root, "plain.txt"));
  for (const path of paths) writeFileSync(path, "before\n");
  const profile = writeIsolationProfile(join(profileDir, "fixture.sb"), buildWorkerIsolationPolicy({
    dataRoot, workspaceRoot: copy, stateRoot: state, canonicalRoot: source, protectedSourceRoots: [source, secondSource],
    denyLoopbackOutbound: true,
  }));

  const check = (path: string, allowed: boolean) => {
    const cat = wrapWithSandbox(profile, { executable: "/bin/cat", args: [path] });
    const tee = wrapWithSandbox(profile, { executable: "/usr/bin/tee", args: [path] });
    const read = spawnSync(cat.executable, [...cat.args], { encoding: "utf8" });
    const write = spawnSync(tee.executable, [...tee.args], { encoding: "utf8", input: "after\n" });
    assert.equal(read.error, undefined);
    assert.equal(write.error, undefined);
    assert.equal(read.status === 0, allowed, read.stderr);
    assert.equal(write.status === 0, allowed, write.stderr);
    assert.equal(read.stdout, allowed ? "before\n" : "");
    const bytes = readFileSync(path);
    assert.deepEqual(bytes, Buffer.from(allowed ? "after\n" : "before\n"));
    return { read: read.status, write: write.status, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  };
  const labels = ["working copy", "session state", "current source", "other source", "control data"];
  const outcomes = paths.map((path, index) => ({ target: labels[index], ...check(path, index < 2) }));
  t.diagnostic(JSON.stringify(outcomes));
});
