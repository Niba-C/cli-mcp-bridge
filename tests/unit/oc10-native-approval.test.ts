/**
 * OC-10-04：平台原生审批策略的契约、配置与能力声明（离线单元）。
 *
 * 这里锁三件事，避免接线时把口径放宽：
 * 1. `platform_auto` 只在实测通过的后端可用（CodeBuddy 的自动拒绝未取证）；
 * 2. `platform_auto` 必须带非空禁用清单（auto 跳过回调，静态禁用是唯一执行前限制）；
 * 3. 能力表把「平台自行放行」与「人工批准」分开，且不因此放开原生写入／shell。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { configTemplate, validateConfigObject } from "../../src/contracts/config.ts";
import {
  NATIVE_APPROVAL_SUPPORT,
  NATIVE_APPROVAL_MODES,
  checkNativeApprovalMode,
  isNativeApprovalMode,
  resolveExecutionPolicy,
} from "../../src/contracts/execution-policy.ts";
import {
  nativeApprovalCapability,
  patchCapability,
  reviewOnlyCapability,
} from "../../src/contracts/operation.ts";
import {
  CODEBUDDY_PINNED_CLI_VERSION,
  QODER_PINNED_CLI_VERSION,
} from "../../src/contracts/version.ts";

function configWith(backend: "qoder" | "codebuddy", mutate: (entry: Record<string, unknown>) => void): unknown {
  const config = JSON.parse(JSON.stringify(configTemplate())) as Record<string, unknown>;
  const backends = config["backends"] as Record<string, unknown>;
  backends[backend] = {
    adapter: backend === "qoder" ? "qoder-sdk" : "codebuddy-sdk",
    enabled: false,
    pinnedVersion: backend === "qoder" ? QODER_PINNED_CLI_VERSION : CODEBUDDY_PINNED_CLI_VERSION,
    executable: backend === "qoder" ? "/opt/homebrew/bin/qodercli" : "/opt/homebrew/bin/codebuddy",
    auth: { mode: "cli-login" },
    models: { default: "test-model", allowed: ["test-model"] },
  };
  mutate(backends[backend] as Record<string, unknown>);
  return config;
}

function entryOf(result: ReturnType<typeof validateConfigObject>, backend: "qoder" | "codebuddy"): Record<string, unknown> {
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("unreachable");
  return result.config.backends[backend] as unknown as Record<string, unknown>;
}

test("平台审批支持矩阵按实测取证：Qoder 可接 auto，CodeBuddy 的回调由本机决定", () => {
  assert.equal(NATIVE_APPROVAL_SUPPORT.qoder.platformAuto, "verified");
  assert.equal(NATIVE_APPROVAL_SUPPORT.codebuddy.platformAuto, "unverified");
  assert.equal(NATIVE_APPROVAL_SUPPORT.opencode.platformAuto, "not_applicable");
  assert.equal(NATIVE_APPROVAL_SUPPORT.qoder.evidenceRef, "docs/COMPATIBILITY.md#审批与协作");
  assert.equal(NATIVE_APPROVAL_SUPPORT.codebuddy.evidenceRef, "docs/COMPATIBILITY.md#审批与协作");
});

test("checkNativeApprovalMode：operator 恒可用，platform_auto 只对已验证后端放行", () => {
  for (const backend of ["opencode", "codebuddy", "qoder"] as const) {
    assert.equal(checkNativeApprovalMode(backend, "operator"), null);
  }
  assert.equal(checkNativeApprovalMode("qoder", "platform_auto"), null);
  const codebuddyProblem = checkNativeApprovalMode("codebuddy", "platform_auto");
  assert.ok(codebuddyProblem !== null);
  assert.match(codebuddyProblem, /自动拒绝/);
  const opencodeProblem = checkNativeApprovalMode("opencode", "platform_auto");
  assert.ok(opencodeProblem !== null);
  assert.match(opencodeProblem, /不提供平台原生审批/);
});

test("isNativeApprovalMode 只认两个已定义取值，其它一律 false", () => {
  for (const mode of NATIVE_APPROVAL_MODES) assert.equal(isNativeApprovalMode(mode), true);
  for (const value of ["auto", "bypassPermissions", "", null, undefined, 1]) {
    assert.equal(isNativeApprovalMode(value), false);
  }
});

test("策略快照：operator 与 platform_auto 都开审计，platform_auto 必须带非空禁用清单", () => {
  const operator = resolveExecutionPolicy("qoder", "operator", ["Bash", "Write", "Bash"]);
  assert.equal(operator.mode, "operator");
  assert.deepEqual(operator.disallowedTools, ["Bash", "Write"]);
  assert.equal(operator.auditHooks, true);
  assert.equal(operator.policyVersion, "oc10-native-v1:qoder:operator");

  const auto = resolveExecutionPolicy("qoder", "platform_auto", ["Bash", "Write", "Edit"]);
  assert.equal(auto.mode, "platform_auto");
  assert.deepEqual(auto.disallowedTools, ["Bash", "Write", "Edit"]);
  assert.equal(auto.auditHooks, true);
  assert.equal(auto.policyVersion, "oc10-native-v1:qoder:platform_auto");

  // 空清单的 auto 等于「什么都不禁的自审」，必须拒绝而不是静默接受。
  assert.throws(() => resolveExecutionPolicy("qoder", "platform_auto", []), /非空 disallowedTools/);
  assert.throws(() => resolveExecutionPolicy("qoder", "platform_auto", ["  ", ""]), /非空 disallowedTools/);
  // 未验证后端不能出策略快照（配置层与运行时双保险）。
  assert.throws(() => resolveExecutionPolicy("codebuddy", "platform_auto", ["Write"]), /platform_auto/);
});

test("配置：approvals 段缺省为 operator，Qoder 可显式选 platform_auto", () => {
  const defaults = validateConfigObject(configWith("qoder", () => undefined));
  assert.deepEqual(entryOf(defaults, "qoder")["approvals"], { mode: "operator" });

  const auto = validateConfigObject(
    configWith("qoder", (entry) => {
      entry["approvals"] = { mode: "platform_auto" };
    }),
  );
  assert.deepEqual(entryOf(auto, "qoder")["approvals"], { mode: "platform_auto" });
});

test("配置：CodeBuddy 配 platform_auto 明确拒绝，并说明原因（不静默降级）", () => {
  const result = validateConfigObject(
    configWith("codebuddy", (entry) => {
      entry["approvals"] = { mode: "platform_auto" };
    }),
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  const issue = result.issues.find((text) => text.includes("approvals.mode"));
  assert.ok(issue !== undefined, `issues=${result.issues.join(" | ")}`);
  assert.match(issue, /自动拒绝/);
});

test("配置：approvals 段是 strict 的，未知字段与非法模式都被拒绝", () => {
  const unknownField = validateConfigObject(
    configWith("qoder", (entry) => {
      entry["approvals"] = { mode: "operator", reviewer: "model" };
    }),
  );
  assert.equal(unknownField.ok, false);

  const badMode = validateConfigObject(
    configWith("qoder", (entry) => {
      entry["approvals"] = { mode: "bypassPermissions" };
    }),
  );
  assert.equal(badMode.ok, false);
});

test("能力表：platformNative 只在该后端实测通过且配置显式选用时为 true", () => {
  const qoderAuto = nativeApprovalCapability("qoder", "platform_auto");
  assert.deepEqual(qoderAuto.approvals, { operator: true, platformNative: true, staticPreauthorization: false });

  // 没选 auto 时不宣称平台原生。
  assert.equal(nativeApprovalCapability("qoder", "operator").approvals.platformNative, false);
  // 未验证后端即便被传错参数也不会变成 true（防御性）。
  assert.equal(nativeApprovalCapability("codebuddy", "platform_auto").approvals.platformNative, false);
  assert.equal(nativeApprovalCapability("opencode", "platform_auto").approvals.platformNative, false);
});

test("能力表：原生写入与 shell 仍关闭，patch 保持开启", () => {
  for (const mode of NATIVE_APPROVAL_MODES) {
    for (const backend of ["opencode", "codebuddy", "qoder"] as const) {
      const capability = nativeApprovalCapability(backend, mode);
      assert.deepEqual(capability.edit, { patch: true, native: false });
      assert.equal(capability.shell, false);
      // operator 出口在任何模式下都保留。
      assert.equal(capability.approvals.operator, true);
    }
  }
  // 旧基线的语义不变，不被 04 顺手改写。
  assert.deepEqual(reviewOnlyCapability("qoder").edit, { patch: false, native: false });
  assert.deepEqual(patchCapability("qoder").approvals, {
    operator: true,
    platformNative: false,
    staticPreauthorization: false,
  });
});
