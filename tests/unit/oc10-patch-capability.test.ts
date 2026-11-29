/**
 * OC-10-03 能力声明：受控补丁对三后端开放，但原生写入与 shell 一律关闭。
 *
 * 这一层只证明「产品声明了什么」，不证明任何后端真机运行过补丁流程；
 * 真机证据必须由探针或宿主验收单独提供（任务书 §3 OC-10-03 验收）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PATCH_EXECUTION, patchCapability, reviewOnlyCapability } from "../../src/contracts/operation.ts";
import { BACKEND_IDS } from "../../src/contracts/version.ts";

test("三后端都声明 patch 可用，native／shell 仍关闭", () => {
  for (const backendId of BACKEND_IDS) {
    const capability = patchCapability(backendId);
    assert.equal(capability.backendId, backendId);
    assert.deepEqual(capability.edit, { patch: true, native: false });
    assert.equal(capability.shell, false, "shell 是独立能力，不随 patch 一起开放");
    assert.deepEqual(capability.approvals, {
      operator: true,
      platformNative: false,
      staticPreauthorization: false,
    });
  }
});

test("产品级摘要：proposeEnabled=true，profiles 仍只有 review", () => {
  assert.deepEqual(PATCH_EXECUTION.profiles, ["review"]);
  assert.deepEqual(PATCH_EXECUTION.edit, { patch: true, native: false });
  assert.equal(PATCH_EXECUTION.shell, false);
  assert.equal(PATCH_EXECUTION.operations.contractAvailable, true);
  assert.equal(PATCH_EXECUTION.operations.proposeEnabled, true);
});

test("只读基线常量保持不变：旧 daemon 回退时不会凭空多出能力", () => {
  for (const backendId of BACKEND_IDS) {
    assert.deepEqual(reviewOnlyCapability(backendId).edit, { patch: false, native: false });
  }
});
