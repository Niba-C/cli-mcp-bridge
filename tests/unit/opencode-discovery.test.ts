import assert from "node:assert/strict";
import { test } from "node:test";
import { discoverOpenCodeProtocol } from "../../src/backend/opencode/discovery.ts";

test("auto discovery selects the successful actual probe and does not try the other protocol after a match", async () => {
  const calls: string[] = [];
  assert.equal(await discoverOpenCodeProtocol(async protocol => { calls.push(protocol); return protocol === "v2"; }), "v2");
  assert.deepEqual(calls, ["v2"]);
  calls.length = 0;
  assert.equal(await discoverOpenCodeProtocol(async protocol => { calls.push(protocol); return protocol === "v1"; }), "v1");
  assert.deepEqual(calls, ["v2", "v1"]);
});

test("auto discovery rejects unknown or unconfirmed worker shutdown", async () => {
  await assert.rejects(discoverOpenCodeProtocol(async () => false), { code: "BACKEND_PROTOCOL_MISMATCH" });
  const calls: string[] = [];
  const fatal = new Error("previous worker stop unconfirmed");
  await assert.rejects(discoverOpenCodeProtocol(async protocol => { calls.push(protocol); throw fatal; }), fatal);
  assert.deepEqual(calls, ["v2"]);
});
