/**
 * OC-10-02 契约层测试：路径与形状校验、状态机、能力默认值、决策来源分层。
 *
 * 这些是纯函数，不碰数据库与文件系统；它们的价值在于把「什么算合法提议」
 * 和「什么状态能跳到什么状态」钉死，避免后续阶段在实现里放宽。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DECISION_ACTORS, HUMAN_DECISION_ACTORS, SYSTEM_DECISION_ACTORS } from "../../src/contracts/approval.ts";
import {
  OPERATION_LIMITS,
  OPERATION_STATES,
  OperationRejectedError,
  REVIEW_ONLY_EXECUTION,
  assertOperationProposal,
  assertRelativeTargetPath,
  canTransitionOperation,
  isSettledOperationState,
  isSha256,
  reviewOnlyCapability,
  type OperationTarget,
} from "../../src/contracts/operation.ts";

const SHA_A = `sha256:${"a".repeat(64)}`;
const SHA_B = `sha256:${"b".repeat(64)}`;

function expectRejection(fn: () => void, reason: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof OperationRejectedError, `期望 OperationRejectedError，收到 ${String(error)}`);
    assert.equal(error.reason, reason);
    return true;
  });
}

test("目标路径只接受安全的 POSIX 相对路径", () => {
  for (const ok of ["a.txt", "src/contracts/operation.ts", "a/b/c.md", ".hidden", "dir..name/file"]) {
    assert.doesNotThrow(() => assertRelativeTargetPath(ok), `应接受 ${ok}`);
  }
  expectRejection(() => assertRelativeTargetPath(""), "path_empty");
  expectRejection(() => assertRelativeTargetPath("/etc/passwd"), "path_absolute");
  expectRejection(() => assertRelativeTargetPath("C:\\Windows\\x.dll"), "path_backslash");
  expectRejection(() => assertRelativeTargetPath("a\\b.txt"), "path_backslash");
  expectRejection(() => assertRelativeTargetPath("../outside.txt"), "path_traversal");
  expectRejection(() => assertRelativeTargetPath("a/../../b"), "path_traversal");
  // 不做「先规范化再放行」：`.` 段与空段一律拒绝，避免掩盖意图。
  expectRejection(() => assertRelativeTargetPath("./a.txt"), "path_not_posix");
  expectRejection(() => assertRelativeTargetPath("a//b.txt"), "path_not_posix");
  expectRejection(() => assertRelativeTargetPath("a/b/"), "path_not_posix");
  expectRejection(() => assertRelativeTargetPath("a\u0000b"), "path_control_char");
});

test("补丁提议必须给出完整目标与基线，且拒绝超限与重复", () => {
  const good: OperationTarget[] = [{ path: "a.txt", baseSha256: SHA_A }];
  assert.doesNotThrow(() =>
    assertOperationProposal({
      kind: "patch_apply",
      targets: good,
      contentText: "--- a.txt\n+++ a.txt\n@@\n-a\n+b\n",
      baselineFiles: { "a.txt": SHA_A },
    }),
  );

  // 新增文件没有基线，允许 baseSha256=null 且不进 baselineFiles。
  assert.doesNotThrow(() =>
    assertOperationProposal({
      kind: "patch_apply",
      targets: [{ path: "new.txt", baseSha256: null }],
      contentText: "+hello\n",
      baselineFiles: {},
    }),
  );

  expectRejection(
    () => assertOperationProposal({ kind: "patch_apply", targets: [], contentText: "x", baselineFiles: {} }),
    "empty_targets",
  );
  expectRejection(
    () => assertOperationProposal({ kind: "patch_apply", targets: good, contentText: "", baselineFiles: { "a.txt": SHA_A } }),
    "content_empty",
  );
  expectRejection(
    () =>
      assertOperationProposal({
        kind: "patch_apply",
        targets: good,
        contentText: "x".repeat(OPERATION_LIMITS.maxContentBytes + 1),
        baselineFiles: { "a.txt": SHA_A },
      }),
    "content_too_large",
  );
  expectRejection(
    () =>
      assertOperationProposal({
        kind: "patch_apply",
        targets: [good[0]!, good[0]!],
        contentText: "x",
        baselineFiles: { "a.txt": SHA_A },
      }),
    "duplicate_target",
  );
  expectRejection(
    () =>
      assertOperationProposal({
        kind: "patch_apply",
        targets: [{ path: "a.txt", baseSha256: "deadbeef" }],
        contentText: "x",
        baselineFiles: { "a.txt": SHA_A },
      }),
    "hash_malformed",
  );
  // 已有文件的补丁必须登记基线，否则无法判断是否覆盖了别人的改动。
  expectRejection(
    () => assertOperationProposal({ kind: "patch_apply", targets: good, contentText: "x", baselineFiles: {} }),
    "hash_malformed",
  );
  expectRejection(
    () =>
      assertOperationProposal({
        kind: "patch_apply",
        targets: [{ path: "a.txt", baseSha256: SHA_A }],
        contentText: "x",
        baselineFiles: { "a.txt": SHA_A, "../escape": SHA_B },
      }),
    "path_traversal",
  );
});

test("shell 命令允许空目标清单，但仍然拒绝越界路径与超限", () => {
  assert.doesNotThrow(() =>
    assertOperationProposal({ kind: "shell_exec", targets: [], contentText: "npm test", baselineFiles: {} }),
  );
  expectRejection(
    () =>
      assertOperationProposal({
        kind: "shell_exec",
        targets: [{ path: "/usr/bin/env", baseSha256: null }],
        contentText: "ls",
        baselineFiles: {},
      }),
    "path_absolute",
  );
});

test("状态机只允许单向推进，终态不可再变", () => {
  assert.equal(canTransitionOperation("proposed", "approved"), true);
  assert.equal(canTransitionOperation("proposed", "denied"), true);
  assert.equal(canTransitionOperation("proposed", "applied"), false, "未授权不能直接执行");
  assert.equal(canTransitionOperation("approved", "applied"), true);
  assert.equal(canTransitionOperation("approved", "failed"), true);
  assert.equal(canTransitionOperation("approved", "unknown"), true);
  assert.equal(canTransitionOperation("unknown", "applied"), true, "结果不明可由人工核对收敛");
  assert.equal(canTransitionOperation("unknown", "unknown"), false);
  for (const terminal of ["applied", "denied", "expired", "cancelled", "failed"] as const) {
    assert.equal(isSettledOperationState(terminal), true, `${terminal} 应为终态`);
    for (const to of OPERATION_STATES) {
      assert.equal(canTransitionOperation(terminal, to), false, `${terminal} 不应能迁移到 ${to}`);
    }
  }
  assert.equal(isSettledOperationState("unknown"), true, "unknown 阻塞后续执行，按已结算处理");
  assert.equal(isSettledOperationState("proposed"), false);
  assert.equal(isSettledOperationState("approved"), false);
});

test("能力默认全关：结构就位不等于已开放", () => {
  assert.deepEqual(REVIEW_ONLY_EXECUTION.edit, { patch: false, native: false });
  assert.equal(REVIEW_ONLY_EXECUTION.shell, false);
  assert.equal(REVIEW_ONLY_EXECUTION.operations.contractAvailable, true);
  assert.equal(REVIEW_ONLY_EXECUTION.operations.proposeEnabled, false);
  assert.deepEqual(REVIEW_ONLY_EXECUTION.profiles, ["review"]);

  for (const id of ["opencode", "codebuddy", "qoder"] as const) {
    const capability = reviewOnlyCapability(id);
    assert.equal(capability.backendId, id);
    assert.deepEqual(capability.edit, { patch: false, native: false });
    assert.equal(capability.shell, false);
    // operator 是永久出口；平台原生与静态预授权在未验收前必须为 false。
    assert.equal(capability.approvals.operator, true);
    assert.equal(capability.approvals.platformNative, false);
    assert.equal(capability.approvals.staticPreauthorization, false);
  }
});

test("决策来源分层：只有 operator 代表人工批准", () => {
  assert.deepEqual(
    [...DECISION_ACTORS],
    ["operator", "platform_native", "static_preauthorization", "model_review", "product_expiry", "channel_lost"],
  );
  assert.deepEqual([...HUMAN_DECISION_ACTORS], ["operator"]);
  assert.deepEqual([...SYSTEM_DECISION_ACTORS], ["product_expiry", "channel_lost"]);
  // 平台自动策略与静态预授权都不是「用户批准过」，不得混入人工集合。
  assert.equal((HUMAN_DECISION_ACTORS as readonly string[]).includes("platform_native"), false);
  assert.equal((HUMAN_DECISION_ACTORS as readonly string[]).includes("static_preauthorization"), false);
  assert.equal((SYSTEM_DECISION_ACTORS as readonly string[]).includes("platform_native"), false);
});

test("哈希形状校验只认 sha256:<64 hex>", () => {
  assert.equal(isSha256(SHA_A), true);
  assert.equal(isSha256(`sha256:${"A".repeat(64)}`), false, "大写十六进制不接受");
  assert.equal(isSha256("sha256:abc"), false);
  assert.equal(isSha256(`md5:${"a".repeat(64)}`), false);
  assert.equal(isSha256(undefined), false);
});
