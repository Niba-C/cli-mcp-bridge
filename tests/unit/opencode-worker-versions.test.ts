import assert from "node:assert/strict";
import { test } from "node:test";
import { ZBridgeError } from "../../src/contracts/errors.ts";
import { assertPinnedVersion, buildControlledConfig } from "../../src/backend/opencode/profile.ts";
import { buildWorkerEnv, pinnedServeCommand, serveCommandForVersion } from "../../src/backend/opencode/worker.ts";

test("OpenCode 版本选择保留 V1 命令并让 V2 使用独占 stdio 服务", () => {
  const executable = "/tools/opencode";
  assert.deepEqual(serveCommandForVersion(executable, "1.18.32"), pinnedServeCommand(executable));
  const v2Args = ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0", "--log-level", "warn"];
  assert.deepEqual(serveCommandForVersion(executable, "2.0.0").args, v2Args);
  assert.deepEqual(serveCommandForVersion(executable, "2.4.3").args, v2Args);
  assert.equal(assertPinnedVersion("2.4.3", "2.4.3"), "2.4.3");
  for (const expected of ["1.18.32", "2.4.2", "2.4.3-beta.1", "3.0.0"]) {
    assert.throws(
      () => assertPinnedVersion("2.4.3", expected),
      (error: unknown) => error instanceof ZBridgeError && error.code === "BACKEND_PROTOCOL_MISMATCH",
    );
  }
});

test("OpenCode V2 用原生权限格式，先保留已知读取工具", () => {
  const common = {
    providers: { deepseek: { options: { apiKey: "{env:DEEPSEEK_API_KEY}" } } },
    defaultModelRef: "deepseek/deepseek-chat",
    policyProfile: "edit",
    deleteShellPath: "/tools/delete",
  } as const;
  const v2 = buildControlledConfig({ ...common, version: "2.4.3" });
  assert.deepEqual(v2["permissions"], [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
  ]);
  assert.equal(v2["permission"], undefined);
  assert.equal(v2["shell"], undefined);
  assert.equal(v2["formatter"], false);
  assert.deepEqual(v2["enabled_providers"], ["deepseek"]);
  const v20 = buildControlledConfig({ ...common, version: "2.0.0" });
  assert.deepEqual(v20["permissions"], v2["permissions"]);
  assert.deepEqual(buildControlledConfig({ ...common, version: "2.0.4" })["permissions"], v2["permissions"]);
});

test("OpenCode V2 保留旧供应商配置，也能读取原生供应商配置", () => {
  const legacy = { npm: "@ai-sdk/openai-compatible", options: { baseURL: "https://example.test/v1" } };
  const native = { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://example.test/v1" } };
  const config = buildControlledConfig({
    providers: { legacy, native },
    defaultModelRef: "native/model",
    policyProfile: "review",
    version: "2.4.3",
  });
  assert.deepEqual(config["provider"], { legacy });
  assert.deepEqual(config["providers"], { native });
  assert.deepEqual(config["enabled_providers"], ["legacy", "native"]);
});

test("OpenCode V2 只在明确开启受控 edit 时请求单次文件审批", () => {
  const common = {
    providers: { deepseek: {} },
    defaultModelRef: "deepseek/deepseek-chat",
    policyProfile: "edit",
    version: "2.4.3",
  } as const;
  const enabled = buildControlledConfig({ ...common, strictNativeWriteApprovals: true, allowNativeWrite: true });
  assert.deepEqual(enabled["plugins"], ["-opencode.tools"]);
  const rules = enabled["permissions"] as Array<{ action: string; resource: string; effect: string }>;
  assert.deepEqual(rules.filter(({ effect }) => effect === "ask"), [
    { action: "edit", resource: "*", effect: "ask" },
  ]);
  assert.deepEqual(rules[0], { action: "*", resource: "*", effect: "deny" });
  for (const input of [
    { ...common, strictNativeWriteApprovals: true },
    { ...common, allowNativeWrite: true },
    { ...common, policyProfile: "review", strictNativeWriteApprovals: true, allowNativeWrite: true },
  ] as const) {
    const disabled = buildControlledConfig(input);
    assert.equal(disabled["plugins"], undefined);
    assert.ok(!(disabled["permissions"] as typeof rules).some(({ effect }) => effect === "ask"));
  }
});

test("OpenCode V2 不加载工作区配置，只转发登记供应商声明的凭据环境变量", () => {
  const { env } = buildWorkerEnv({
    protocol: "v2",
    runDir: "/runtime",
    configPath: "/runtime/opencode.json",
    password: "random-password",
    providerConfigs: { deepseek: { env: ["DEEPSEEK_API_KEY", "OPENCODE_PASSWORD", "OPENCODE_CONFIG_CONTENT"] } },
    registeredProviderIDs: ["deepseek"],
    baseEnv: {
      DEEPSEEK_API_KEY: "local-provider-token",
      OPENCODE_PASSWORD: "inherited-password",
      OPENCODE_CONFIG_CONTENT: '{"permissions":[]}',
    },
  });
  assert.equal(env["DEEPSEEK_API_KEY"], "local-provider-token");
  assert.equal(env["OPENCODE_CONFIG_PROJECT_DISABLE"], "1");
  assert.equal(env["OPENCODE_CONFIG_CONTENT"], undefined);
  assert.equal(env["OPENCODE_PASSWORD"], undefined);
  assert.equal(env["OPENCODE_SERVER_PASSWORD"], "random-password");
});
