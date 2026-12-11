import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildWorkerIsolationPolicy,
  canonicalPath,
  controlChannelIsolationStatus,
  detectSeatbelt,
  renderSeatbeltProfile,
  resolveIsolationRuntime,
  wrapWithSandbox,
  type SeatbeltPolicy,
} from "../../src/core/seatbelt.ts";
import { scrubWorkerEnv, scrubbedKeys } from "../../src/backend/sdk-env.ts";
import { configTemplate, validateConfigObject } from "../../src/contracts/config.ts";

function policy(overrides: Partial<SeatbeltPolicy> = {}): SeatbeltPolicy {
  return {
    denyReadRoots: ["/control/data", "/control/operator"],
    denyUnixSockets: ["/control/daemon/operator.sock", "/control/daemon/client.sock"],
    writableRoots: ["/work/copy"],
    denyLoopbackOutbound: true,
    ...overrides,
  };
}

test("canonicalPath 解析符号链接：/var 与 /private/var 不能各算一套", () => {
  const root = mkdtempSync(join(tmpdir(), "oc10-canon-"));
  try {
    const real = join(root, "real.txt");
    writeFileSync(real, "x");
    const link = join(root, "link.txt");
    symlinkSync(real, link);
    assert.equal(canonicalPath(link), canonicalPath(real), "符号链接必须归一到同一路径");
    // 不存在的路径：先规范化最深的已存在祖先，再接回剩余段。
    // 否则 profile 会在目录创建前写下 `/var/…` 字面值，等目录真建好就对不上了。
    assert.equal(canonicalPath(join(root, "missing", "..", "missing2")), join(canonicalPath(root), "missing2"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("profile 必须是默认拒绝，且 allow 写在 deny 之前（后写的规则覆盖前面的）", () => {
  const text = renderSeatbeltProfile(policy());
  assert.equal(text.includes("(allow default)"), false, "不允许整体放行");
  assert.match(text, /^\(version 1\)\n\(deny default\)/);
  const allowNetwork = text.indexOf("(allow network*)");
  const denySocket = text.indexOf("(deny network-outbound (remote unix-socket");
  const denyLoopback = text.indexOf('(deny network-outbound (remote ip "localhost:*"))');
  assert.ok(allowNetwork >= 0 && allowNetwork < denySocket, "socket 拒绝必须在 allow network 之后");
  assert.ok(denySocket < denyLoopback, "两条拒绝的相对顺序保持稳定");
});

test("控制面 socket 按路径精确拒绝，而不是靠目录不可读", () => {
  const text = renderSeatbeltProfile(policy());
  for (const socket of ["/control/daemon/operator.sock", "/control/daemon/client.sock"]) {
    assert.ok(
      text.includes(`(deny network-outbound (remote unix-socket (path-literal "${socket}")))`),
      `缺少 ${socket} 的路径拒绝`,
    );
  }
  // 目录不可读挡不住 connect()（实测 B2），所以 denyRead 只负责文件读取。
  assert.ok(text.includes("(deny file-read* (subpath \"/control/data\")"), "控制面目录仍需不可读");
  // 写必须显式拒绝，且排在 allow-write 之后：可写清单里含 TMPDIR，
  // 临时部署的 dataRoot 完全可能落在 TMPDIR 下，「不在可写清单里」不足以保护。
  const allowWrite = text.indexOf("(allow file-write*");
  const denyWrite = text.indexOf("(deny file-write*");
  assert.ok(denyWrite > allowWrite, "写拒绝必须写在 allow-write 之后才生效");
  assert.ok(text.includes("(deny file-write* (subpath \"/control/data\")"), "控制面目录必须显式不可写");
});

test("可写根去重并规范化，且不会因为策略为空而产生裸 allow", () => {
  const text = renderSeatbeltProfile(policy({ writableRoots: ["/work/copy", "/work/copy", "/work/tmp"] }));
  assert.equal(text.match(/\(subpath "\/work\/copy"\)/g)?.length, 1, "重复根只出现一次");
  assert.ok(text.includes("(subpath \"/work/tmp\")"));
  const empty = renderSeatbeltProfile(policy({ writableRoots: [], denyReadRoots: [], denyUnixSockets: [] }));
  assert.ok(empty.includes("(allow file-write*)"), "无限制时写成裸 allow，而不是空 subpath 列表");
  assert.equal(empty.includes("(deny file-read*"), false);
  assert.equal(empty.includes("unix-socket"), false);
});

test("loopback 出站拒绝可关闭（daemon 连后端是入站，不受影响）", () => {
  const on = renderSeatbeltProfile(policy({ denyLoopbackOutbound: true }));
  const off = renderSeatbeltProfile(policy({ denyLoopbackOutbound: false }));
  assert.ok(on.includes('(deny network-outbound (remote ip "localhost:*"))'));
  assert.equal(off.includes("localhost:*"), false);
  // 两种情况下都不会拒绝入站——否则 daemon 连不上 worker。
  assert.equal(on.includes("network-inbound"), false);
});

test("路径中的引号与反斜杠被转义，不会截断 profile", () => {
  const text = renderSeatbeltProfile(policy({ denyUnixSockets: ['/tmp/we"ird\\name.sock'] }));
  // 注意：/tmp 与 /private/tmp 不同，渲染前会规范化，所以只断言转义形态。
  assert.ok(text.includes('we\\"ird\\\\name.sock'), text);
  assert.equal(text.split("\n").filter((line) => line.includes("unix-socket")).length, 1, "转义后仍是一行一条规则");
});

test("wrapWithSandbox 只前置 sandbox-exec，不丢原命令参数", () => {
  const wrapped = wrapWithSandbox("/tmp/p.sb", { executable: "/usr/bin/node", args: ["worker.js", "--cwd", "/w"] });
  assert.equal(wrapped.executable, "/usr/bin/sandbox-exec");
  assert.deepEqual([...wrapped.args], ["-f", "/tmp/p.sb", "/usr/bin/node", "worker.js", "--cwd", "/w"]);
});

test("detectSeatbelt 区分三种失败，不把「环境不允许」说成「可用」", () => {
  const ok = detectSeatbelt(() => ({ status: 0, stderr: "" }));
  assert.equal(ok.available, true);

  const nested = detectSeatbelt(() => ({ status: 65, stderr: "sandbox-exec: sandbox_apply: Operation not permitted\n" }));
  assert.equal(nested.available, false);
  assert.equal(nested.reason, "sandbox-apply-denied");

  const broken = detectSeatbelt(() => ({ status: null, stderr: "", error: { message: "ENOENT" } }));
  assert.equal(broken.available, false);
  assert.equal(broken.reason, "probe-spawn-error");

  const rejected = detectSeatbelt(() => ({ status: 65, stderr: "sandbox-exec: unbound variable: !!x!!\n" }));
  assert.equal(rejected.available, false);
  assert.equal(rejected.reason, "probe-failed");
});

test("运行时状态只在「要求隔离 ∧ 机制可用」时才是 enforced", () => {
  const available = () => ({ available: true, reason: null, detail: null });
  const denied = () => ({ available: false, reason: "sandbox-apply-denied", detail: "…" });

  assert.deepEqual(resolveIsolationRuntime("off", available), { enforced: false, reason: "disabled" });
  assert.deepEqual(resolveIsolationRuntime("auto", available), { enforced: true, reason: null });
  // 配了 auto 但沙箱不可用：必须是未隔离，且带上原因，不能默认已隔离。
  const degraded = resolveIsolationRuntime("auto", denied);
  assert.equal(degraded.enforced, false);
  assert.equal(degraded.reason, "sandbox-apply-denied");
});

test("工作进程策略：控制面不可读，可写范围只到本会话，实际配置也在拒绝清单", () => {
  const policy = buildWorkerIsolationPolicy({
    dataRoot: "/data",
    workspaceRoot: "/work",
    stateRoot: "/data/backends/qoder/ses-a",
    // 实际加载位置可以任意：`--config`／`--provider-config` 指到哪就保护哪。
    configFiles: ["/etc/zbridge/config.json", "/home/u/.config/providers.json"],
  });
  const expectedDeny = [
    "/data/config",
    "/data/daemon",
    "/data/data",
    "/data/operator",
    ...[".ssh", ".aws", ".gnupg", ".codex", ".claude", ".gemini", ".qoder", ".config/gh", ".local/share/opencode"].map(
      (dir) => join(homedir(), dir),
    ),
    "/etc/zbridge/config.json",
    "/home/u/.config/providers.json",
  ].sort();
  assert.deepEqual([...policy.denyReadRoots].sort(), expectedDeny, "配置本体与供应商文件必须按实际路径拒绝读");
  assert.deepEqual([...policy.denyWriteRoots ?? []].sort(), expectedDeny, "同一批控制面材料也必须拒绝写");
  assert.deepEqual([...policy.denyUnixSockets].sort(), [
    "/data/daemon/client.sock",
    "/data/daemon/operator.sock",
  ]);
  assert.ok(policy.writableRoots.includes("/work"), "工作副本必须可写");
  assert.ok(policy.writableRoots.includes("/data/backends/qoder/ses-a"), "本会话状态目录必须可写");
  // 关键：不能放开整棵后端目录，否则 A 会话能改写 B 会话的绑定／会话状态。
  assert.equal(policy.writableRoots.includes("/data/backends"), false, "不得放开整棵 backends");
  assert.equal(policy.writableRoots.includes("/data/backends/qoder"), false, "不得放开同后端全部会话");
  // 全局 TMPDIR 不再放行：否则「按会话收窄」在临时部署里会被绕过。
  assert.equal(policy.writableRoots.some((path) => path === tmpdir()), false, "全局 TMPDIR 不应在可写清单里");
  assert.equal(policy.denyLoopbackOutbound, false, "SDK 路线默认不禁 loopback");

  const opencode = buildWorkerIsolationPolicy({
    dataRoot: "/data",
    workspaceRoot: "/work",
    stateRoot: "/data/backend/run",
    denyLoopbackOutbound: true,
  });
  assert.equal(opencode.denyLoopbackOutbound, true, "OpenCode 路线必须禁 loopback 出站");
});

test("隔离状态：只有「配了 ∧ 机制可用 ∧ 真的在沙箱内起来过」才是 enforced", () => {
  const required = { enforced: true, reason: null };
  // 只满足配置与探测：这就是 P2 指出的状态误报，必须仍是 unverified。
  assert.equal(controlChannelIsolationStatus(required, { sandboxed: 0, unsandboxed: 0 }), "unverified");
  assert.equal(controlChannelIsolationStatus(required, { sandboxed: 1, unsandboxed: 0 }), "enforced");
  // 观察到「要求隔离却没走沙箱」的启动：退回 unverified（少报不多报）。
  assert.equal(controlChannelIsolationStatus(required, { sandboxed: 3, unsandboxed: 1 }), "unverified");
  // 前提不成立时，启动次数再多也不能宣称隔离。
  assert.equal(
    controlChannelIsolationStatus({ enforced: false, reason: "sandbox-apply-denied" }, { sandboxed: 3, unsandboxed: 0 }),
    "unverified",
  );
});

test("worker 环境剔除敏感命名：daemon 的凭证不进工具进程", () => {
  const source = {
    PATH: "/usr/bin",
    HOME: "/Users/x",
    LANG: "zh_CN.UTF-8",
    QODER_SKIP_DOWNLOAD: "1",
    ANTHROPIC_API_KEY: "sk-ant",
    OPENAI_API_KEY: "sk-openai",
    GITHUB_TOKEN: "ghp_x",
    MY_SECRET: "s",
    DB_PASSWORD: "p",
    SSH_PRIVATE_KEY: "k",
    AWS_CREDENTIAL: "c",
    OPENCODE_SERVER_PASSWORD: "p",
    ZB_OPERATOR_TOKEN: "t",
    // 后端自身认证：有意保留（剔掉会让用环境变量认证的部署起不来）。
    CODEBUDDY_API_KEY: "cb",
    UNSET: undefined,
  };
  const env = scrubWorkerEnv(source);
  for (const key of ["PATH", "HOME", "LANG", "QODER_SKIP_DOWNLOAD", "CODEBUDDY_API_KEY"]) {
    assert.equal(env[key], (source as Record<string, string | undefined>)[key], `${key} 应保留`);
  }
  for (const key of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "MY_SECRET", "DB_PASSWORD", "SSH_PRIVATE_KEY", "AWS_CREDENTIAL", "OPENCODE_SERVER_PASSWORD", "ZB_OPERATOR_TOKEN", "UNSET"]) {
    assert.equal(Object.hasOwn(env, key), false, `${key} 不应传给 worker`);
  }
  // 审计视图只给键名，不给值。
  const listed = scrubbedKeys(source);
  assert.ok(listed.includes("ANTHROPIC_API_KEY"));
  assert.equal(listed.includes("CODEBUDDY_API_KEY"), false, "保留项不应出现在剔除清单里");
  assert.equal(listed.some((key) => key.includes("sk-ant")), false, "清单不能含值");
});

test("配置：isolation 段缺省为 off，可显式选 auto，非法值被拒绝", () => {
  const base = configTemplate() as unknown as Record<string, unknown>;
  const without = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  delete without["isolation"];
  const parsed = validateConfigObject(without);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.config.isolation.mode, "off", "缺省必须是关闭，不能默认打开会改变运行条件的开关");

  const auto = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  auto["isolation"] = { mode: "auto" };
  const parsedAuto = validateConfigObject(auto);
  assert.equal(parsedAuto.ok, true);
  if (parsedAuto.ok) assert.equal(parsedAuto.config.isolation.mode, "auto");

  const unknownKey = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  unknownKey["isolation"] = { mode: "auto", something: true };
  assert.equal(validateConfigObject(unknownKey).ok, false, "strict：未知字段必须拒绝");

  const badMode = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  badMode["isolation"] = { mode: "yolo" };
  assert.equal(validateConfigObject(badMode).ok, false, "只接受 off／auto");
});
