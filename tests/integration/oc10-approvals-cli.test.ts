/**
 * OC-10-04：`backends approvals` 命令（integration）。
 *
 * 这条命令存在的理由：审批模式必须是**显式配置**，不能靠手改 JSON 时猜字段；
 * 同时它要在写盘前用同一套 `checkNativeApprovalMode` 拒绝未验证组合，
 * 避免「配了 auto 其实没生效」或「配错后端」。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseArgs } from "../../src/cli/args.ts";
import { runCommand } from "../../src/cli/commands.ts";
import { configTemplate } from "../../src/contracts/config.ts";
import { CODEBUDDY_PINNED_CLI_VERSION, QODER_PINNED_CLI_VERSION } from "../../src/contracts/version.ts";

async function command(args: readonly string[]) {
  const parsed = parseArgs(args);
  return runCommand(parsed.positional, parsed.flags);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "oc10-approvals-"));
  const config = join(root, "config.json");
  const data = join(root, "data");
  const base = JSON.parse(JSON.stringify(configTemplate())) as Record<string, unknown>;
  base["workspaces"] = [];
  const backends = base["backends"] as Record<string, unknown>;
  // 用当前 node 作为「可执行文件」：只验证配置写入，不启动后端。
  backends["qoder"] = {
    adapter: "qoder-sdk",
    enabled: false,
    pinnedVersion: QODER_PINNED_CLI_VERSION,
    executable: process.execPath,
    auth: { mode: "cli-login" },
    models: { default: "qoder-max", allowed: ["qoder-max"] },
  };
  backends["codebuddy"] = {
    adapter: "codebuddy-sdk",
    enabled: false,
    pinnedVersion: CODEBUDDY_PINNED_CLI_VERSION,
    executable: process.execPath,
    auth: { mode: "cli-login" },
    models: { default: "glm-5.3", allowed: ["glm-5.3"] },
  };
  writeFileSync(config, `${JSON.stringify(base)}\n`, { mode: 0o600 });
  return {
    root,
    config,
    flags: ["--config", config, "--data-dir", data, "--json"],
    backups: () => readdirSync(root).filter((name) => name.includes(".bak-")).length,
    read: () => JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>,
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // 受限环境拒删临时目录属环境噪声。
      }
    },
  };
}

test("backends approvals qoder platform_auto：写盘、带回备份，重复执行不再写文件", async () => {
  const f = fixture();
  try {
    const before = f.backups();
    const first = await command(["backends", "approvals", "qoder", "platform_auto", ...f.flags]);
    assert.equal(first.exitCode, 0, first.output);
    const written = f.read()["backends"] as Record<string, Record<string, unknown>>;
    assert.deepEqual(written["qoder"]?.["approvals"], { mode: "platform_auto" });
    assert.equal(f.backups(), before + 1, "改配置必须留备份");
    const payload = JSON.parse(first.output) as Record<string, unknown>;
    assert.equal(payload["changed"], true);
    assert.equal(payload["restartRequired"], true);

    const second = await command(["backends", "approvals", "qoder", "platform_auto", ...f.flags]);
    assert.equal(second.exitCode, 0);
    assert.equal((JSON.parse(second.output) as Record<string, unknown>)["changed"], false);
    assert.equal(f.backups(), before + 1, "无变化时不新增备份");
  } finally {
    f.cleanup();
  }
});

test("backends approvals codebuddy platform_auto：明确拒绝（未验证）且不写文件", async () => {
  const f = fixture();
  try {
    const before = readFileSync(f.config, "utf8");
    const result = await command(["backends", "approvals", "codebuddy", "platform_auto", ...f.flags]);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.output, /自动拒绝/);
    assert.equal(readFileSync(f.config, "utf8"), before, "被拒绝的配置不能落盘");
  } finally {
    f.cleanup();
  }
});

test("backends approvals opencode：没有该配置项，直接说明", async () => {
  const f = fixture();
  try {
    const result = await command(["backends", "approvals", "opencode", "operator", ...f.flags]);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.output, /opencode 不提供平台原生审批/);
  } finally {
    f.cleanup();
  }
});

test("backends approvals 缺参数或非法模式：用法错误，不是静默成功", async () => {
  const f = fixture();
  try {
    const missing = await command(["backends", "approvals", "qoder", ...f.flags]);
    assert.notEqual(missing.exitCode, 0);
    const bad = await command(["backends", "approvals", "qoder", "bypassPermissions", ...f.flags]);
    assert.notEqual(bad.exitCode, 0);
    assert.match(bad.output, /operator \| platform_auto/);
  } finally {
    f.cleanup();
  }
});
