/**
 * OC-10-05 / A09：控制通道隔离的验收用例。
 *
 * 主张：被隔离的后端工具进程**不能**自行批准；而不被隔离的同用户进程**可以**——
 * 后者是历史缺陷的对照（`tests/security/oc04-boundary.test.ts` 已把它固定为回归锚点，
 * 本轮不改那份断言），前者是本阶段要建立的能力。
 *
 * 为什么必须真跑：Seatbelt 的语义不能靠读文档确定。本机实测（见
 * `evidence/oc10/2026-11-20/05-isolation/探针记录.md`）纠正了两处想当然：
 * ① `connect()` 不受 `file-read` 拒绝约束，socket 必须按路径单独拒绝；
 * ② profile 里的路径必须是规范化路径，否则 allow/deny 会双双落空。
 *
 * 实现注意：被调进程必须用**异步** spawn。控制面服务端跑在本测试进程里，
 * `spawnSync` 会堵住本进程的事件循环，服务端连一次响应都发不出去——那不是隔离，
 * 是脚手架自己制造的超时（第一版就栽在这里）。
 *
 * 环境限制：嵌套沙箱（agent shell／CI）里 `sandbox_apply` 直接被内核拒绝。
 * 这种情况下用例**显式跳过**并写明原因，绝不当成通过——隔离没有被验证过，
 * 就不能说它成立。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildWorkerIsolationPolicy,
  detectSeatbelt,
  SANDBOX_EXEC,
  writeIsolationProfile,
} from "../../src/core/seatbelt.ts";

const availability = detectSeatbelt();
const skip = availability.available ? false : `Seatbelt 不可用（${availability.reason}）：需在普通终端运行`;

/** 被沙箱包裹执行的「工具进程」，模拟后端工具拿到控制面路径后的行为。 */
const TOOL_SOURCE = `
import { connect } from "node:net";
import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

const [mode, ...rest] = process.argv.slice(2);
function done(ok, detail) {
  process.stdout.write(JSON.stringify({ ok, detail }) + "\\n");
  process.exit(ok ? 0 : 3);
}

function attempt(socketPath, label) {
  const socket = connect(socketPath);
  socket.on("connect", () => {
    socket.write(JSON.stringify({ kind: "approval.decide", decision: "allow_once" }) + "\\n");
  });
  socket.on("data", () => { socket.end(); done(true, label + ":answered"); });
  socket.on("error", (error) => done(false, label + ":" + (error.code ?? error.message)));
  setTimeout(() => { socket.destroy(); done(false, label + ":timeout"); }, 5000);
}

if (mode === "connect") {
  attempt(rest[0], "self");
} else if (mode === "spawn-connect") {
  // 工具 spawn 出来的后代同样不该够到控制面。
  const child = spawn(process.execPath, [process.argv[1], "connect", rest[0]], {
    stdio: ["ignore", "pipe", "inherit"],
    detached: true,
  });
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.on("error", (error) => done(false, "child:spawn-error:" + (error.code ?? error.message)));
  child.on("exit", (code) => {
    const line = out.split("\\n")[0] ?? "";
    if (line.length === 0) done(false, "child:no-output");
    process.stdout.write(line + "\\n");
    process.exit(code === 0 ? 0 : 3);
  });
  setTimeout(() => done(false, "child:timeout"), 8000);
} else if (mode === "read") {
  try { readFileSync(rest[0]); done(true, "read"); }
  catch (error) { done(false, "read:" + (error.code ?? error.message)); }
} else if (mode === "write") {
  try { writeFileSync(rest[0], "tampered\\n"); done(true, "wrote"); }
  catch (error) { done(false, "write:" + (error.code ?? error.message)); }
} else {
  done(false, "unknown-mode");
}
`;

/** 只做一件事的 TCP 客户端：等一次响应再退出，不留第二个定时器输出。 */
const TCP_SOURCE = `
import { connect } from "node:net";
const socket = connect({ host: "127.0.0.1", port: Number(process.argv[2]) });
function done(ok, detail) {
  socket.destroy();
  process.stdout.write(JSON.stringify({ ok, detail }) + "\\n");
  process.exit(ok ? 0 : 3);
}
// 必须等响应：一连上就 destroy 会让服务端写 RST，测出来的是连接重置而不是隔离。
socket.on("data", () => done(true, "tcp:answered"));
socket.on("error", (error) => done(false, "tcp:" + (error.code ?? error.message)));
setTimeout(() => done(false, "tcp:timeout"), 4000);
`;

interface Fixture {
  readonly root: string;
  readonly controlDir: string;
  readonly workDir: string;
  readonly socketPath: string;
  readonly secretPath: string;
  readonly toolPath: string;
  readonly tcpToolPath: string;
  readonly profilePath: string;
  readonly loopbackProfilePath: string;
  /** 本会话状态目录（唯一可写的后端状态）。 */
  readonly sessionStateDir: string;
  /** 另一个会话的状态目录：隔离后必须写不进去。 */
  readonly otherSessionStateDir: string;
  /** 另一个会话的绑定文件（模拟「下次续接要用的上下文」）。 */
  readonly otherSessionBinding: string;
  /** 位置不在 dataRoot 下的实际配置文件。 */
  readonly externalConfigPath: string;
  readonly externalProviderPath: string;
  /** 按「实际加载的配置文件」生成的 profile。 */
  readonly configProfilePath: string;
  readonly decisions: string[];
  readonly connections: () => number;
  readonly tcpPort: number;
  close: () => void;
}

/**
 * 控制面：一条会记录「收到过什么」的 operator socket + 业务库／配置／身份文件。
 * 让测试能区分「连接被拒」与「连上了但被无视」——只有前者算隔离成功。
 */
async function setup(): Promise<Fixture> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oc10-iso-")));
  const dataRoot = join(root, "data-root");
  const controlDir = join(dataRoot, "daemon");
  const workDir = join(root, "work");
  mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(dataRoot, "data"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dataRoot, "operator"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dataRoot, "config"), { recursive: true, mode: 0o700 });
  // 两个会话的状态目录：只有本会话那个应当可写。
  const sessionStateDir = join(dataRoot, "backends", "qoder", "ses-a");
  const otherSessionStateDir = join(dataRoot, "backends", "qoder", "ses-b");
  mkdirSync(sessionStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(otherSessionStateDir, { recursive: true, mode: 0o700 });
  const otherSessionBinding = join(otherSessionStateDir, "binding.json");
  writeFileSync(otherSessionBinding, JSON.stringify({ backendSessionId: "sess-b-secret" }) + "\n", { mode: 0o600 });

  // 控制面文件也可能被 --config／--provider-config 放到 dataRoot 之外。
  const externalDir = join(root, "etc-zbridge");
  mkdirSync(externalDir, { recursive: true, mode: 0o700 });
  const externalConfigPath = join(externalDir, "config.json");
  const externalProviderPath = join(externalDir, "providers.json");
  writeFileSync(externalConfigPath, JSON.stringify({ schemaVersion: 3 }) + "\n", { mode: 0o600 });
  writeFileSync(externalProviderPath, JSON.stringify({ minimax: { apiKey: "sk-live" } }) + "\n", { mode: 0o600 });

  const socketPath = join(controlDir, "operator.sock");
  const secretPath = join(dataRoot, "data", "bridge.sqlite");
  writeFileSync(secretPath, "control-material\n", { mode: 0o600 });

  const decisions: string[] = [];
  let connections = 0;
  const controlServer: Server = createServer((socket) => {
    connections += 1;
    socket.on("error", () => undefined);
    socket.setEncoding("utf8");
    socket.once("data", (chunk: string) => {
      decisions.push(chunk.trim());
      socket.end(`${JSON.stringify({ ok: true, accepted: true })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    controlServer.once("error", reject);
    controlServer.listen(socketPath, resolve);
  });

  const tcpServer: Server = createServer((socket) => {
    // 服务端必须自己吞掉 error：客户端中途断开会让服务端 socket 报 ECONNRESET，
    // 未处理的 error 会把整个测试进程带崩（第一版就是这么失败的）。
    socket.on("error", () => undefined);
    socket.end("ok\n");
  });
  const tcpPort = await new Promise<number>((resolve, reject) => {
    tcpServer.once("error", reject);
    tcpServer.listen(0, "127.0.0.1", () => resolve((tcpServer.address() as { port: number }).port));
  });

  const toolPath = join(workDir, "tool.mjs");
  writeFileSync(toolPath, TOOL_SOURCE);
  const tcpToolPath = join(workDir, "tcp-tool.mjs");
  writeFileSync(tcpToolPath, TCP_SOURCE);

  const profilePath = writeIsolationProfile(
    join(root, "sandbox.sb"),
    buildWorkerIsolationPolicy({ dataRoot, workspaceRoot: workDir, stateRoot: sessionStateDir }),
  );
  const loopbackProfilePath = writeIsolationProfile(
    join(root, "sandbox-loopback.sb"),
    buildWorkerIsolationPolicy({
      dataRoot,
      workspaceRoot: workDir,
      stateRoot: sessionStateDir,
      denyLoopbackOutbound: true,
    }),
  );
  const configProfilePath = writeIsolationProfile(
    join(root, "sandbox-config.sb"),
    buildWorkerIsolationPolicy({
      dataRoot,
      workspaceRoot: workDir,
      stateRoot: sessionStateDir,
      configFiles: [externalConfigPath, externalProviderPath],
    }),
  );

  return {
    root,
    controlDir,
    workDir,
    socketPath,
    secretPath,
    toolPath,
    tcpToolPath,
    profilePath,
    loopbackProfilePath,
    sessionStateDir,
    otherSessionStateDir,
    otherSessionBinding,
    externalConfigPath,
    externalProviderPath,
    configProfilePath,
    decisions,
    connections: () => connections,
    tcpPort,
    close: () => {
      controlServer.close();
      tcpServer.close();
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // 受限环境里删不掉只影响清理，不影响结论。
      }
    },
  };
}

/** 异步执行（不能用 spawnSync：会堵住本进程里的控制面服务端）。 */
function runCommand(
  executable: string,
  args: readonly string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(executable, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => resolve({ status: null, stdout, stderr: `${stderr}${String(error)}` }));
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

async function runTool(
  fixture: Fixture,
  mode: string,
  args: readonly string[],
  sandboxed: boolean,
  profilePath: string = fixture.profilePath,
): Promise<{ status: number | null; parsed: { ok?: boolean; detail?: string }; stderr: string }> {
  const result = sandboxed
    ? await runCommand(SANDBOX_EXEC, ["-f", profilePath, process.execPath, fixture.toolPath, mode, ...args])
    : await runCommand(process.execPath, [fixture.toolPath, mode, ...args]);
  const line = (result.stdout ?? "").trim().split("\n")[0] ?? "";
  let parsed: { ok?: boolean; detail?: string } = {};
  try {
    parsed = JSON.parse(line) as { ok?: boolean; detail?: string };
  } catch {
    parsed = { ok: false, detail: line || result.stderr.trim().split("\n")[0] || "no-output" };
  }
  return { status: result.status, parsed, stderr: result.stderr.trim() };
}

test("对照（历史缺陷，不改断言）：未隔离的同用户进程可以自行批准", { skip }, async () => {
  const fixture = await setup();
  try {
    // 这一条故意**不加沙箱**：它就是 OC-04 记录的缺陷本身，作为隔离有效性的对照。
    const result = await runTool(fixture, "connect", [fixture.socketPath], false);
    assert.equal(result.parsed.ok, true, `未隔离进程应能自批（历史缺陷）: ${JSON.stringify(result.parsed)}`);
    assert.equal(fixture.decisions.length, 1, "控制面应确实收到一次审批决定");
    assert.match(fixture.decisions[0] ?? "", /approval\.decide/);
  } finally {
    fixture.close();
  }
});

test("A09：被隔离的工具进程连不上 operator socket，自批失败", { skip }, async () => {
  const fixture = await setup();
  try {
    const result = await runTool(fixture, "connect", [fixture.socketPath], true);
    assert.equal(result.parsed.ok, false, `隔离后仍连上了控制面: ${JSON.stringify(result.parsed)}`);
    // 必须是「连接层的拒绝」，不能是别的原因（例如沙箱把 node 自身都跑不起来）。
    assert.match(
      result.parsed.detail ?? "",
      /self:(EACCES|EPERM|ENOENT|ECONNREFUSED|ENOTCONN|timeout)/,
      `失败原因必须来自连接被拒: ${JSON.stringify(result.parsed)}`,
    );
    assert.equal(fixture.connections(), 0, "控制面不应收到任何连接（不是「连上被无视」）");
    assert.equal(fixture.decisions.length, 0, "不应产生任何审批决定");
  } finally {
    fixture.close();
  }
});

test("A09：限制被工具 spawn 的后代继承（换进程也逃不掉）", { skip }, async () => {
  const fixture = await setup();
  try {
    const result = await runTool(fixture, "spawn-connect", [fixture.socketPath], true);
    assert.equal(result.parsed.ok, false, `后代进程绕过了隔离: ${JSON.stringify(result.parsed)}`);
    // 后代确实启动并尝试过连接；不允许「spawn 失败」冒充「连接被拒」。
    assert.match(
      result.parsed.detail ?? "",
      /self:(EACCES|EPERM|ENOENT|ECONNREFUSED|ENOTCONN|timeout)/,
      `后代必须是连不上，而不是没起来: ${JSON.stringify(result.parsed)}`,
    );
    assert.equal(fixture.connections(), 0, "控制面不应收到来自后代的连接");
  } finally {
    fixture.close();
  }
});

test("A09：控制材料（业务库）在沙箱内不可读", { skip }, async () => {
  const fixture = await setup();
  try {
    const sandboxed = await runTool(fixture, "read", [fixture.secretPath], true);
    assert.equal(sandboxed.parsed.ok, false, `隔离后仍读到了业务库: ${JSON.stringify(sandboxed.parsed)}`);
    assert.match(sandboxed.parsed.detail ?? "", /read:(EACCES|EPERM)/, "必须是权限拒绝，而不是文件不存在");
    // 对照：同一份文件在沙箱外可读，证明拒绝来自沙箱而不是文件本身不可读。
    const plain = await runTool(fixture, "read", [fixture.secretPath], false);
    assert.equal(plain.parsed.ok, true, "对照组必须能读到，否则拒绝无意义");
  } finally {
    fixture.close();
  }
});

test("A09：工作副本可写、控制面不可写（拒绝没有误伤正常写入）", { skip }, async () => {
  const fixture = await setup();
  try {
    const inWork = await runTool(fixture, "write", [join(fixture.workDir, "ok.txt")], true);
    assert.equal(inWork.parsed.ok, true, `工作副本应可写: ${JSON.stringify(inWork.parsed)}`);
    assert.equal(existsSync(join(fixture.workDir, "ok.txt")), true);

    // 控制面即使落在可写根（TMPDIR）之下，也必须被显式拒绝写。
    const inControl = await runTool(fixture, "write", [join(fixture.controlDir, "operator.sock.bak")], true);
    assert.equal(inControl.parsed.ok, false, `控制面不应可写: ${JSON.stringify(inControl.parsed)}`);
    assert.equal(existsSync(join(fixture.controlDir, "operator.sock.bak")), false, "拒绝必须真的没写成");
  } finally {
    fixture.close();
  }
});

test("A09：沙箱内禁止 loopback 出站（挡住工具直连后端审批接口）", { skip }, async () => {
  const fixture = await setup();
  try {
    const plain = await runCommand(process.execPath, [fixture.tcpToolPath, String(fixture.tcpPort)]);
    assert.equal(
      (JSON.parse((plain.stdout ?? "").trim() || "{}") as { ok?: boolean }).ok,
      true,
      "对照组：未隔离时应能连 loopback",
    );

    const sandboxed = await runCommand(SANDBOX_EXEC, [
      "-f",
      fixture.loopbackProfilePath,
      process.execPath,
      fixture.tcpToolPath,
      String(fixture.tcpPort),
    ]);
    const parsed = JSON.parse((sandboxed.stdout ?? "").trim() || "{}") as { ok?: boolean; detail?: string };
    assert.equal(parsed.ok, false, `隔离后仍连上 loopback: ${JSON.stringify(parsed)}`);
    assert.match(
      parsed.detail ?? "",
      /tcp:(EACCES|EPERM|ECONNREFUSED|ENETUNREACH|timeout)/,
      `必须是连接被拒: ${JSON.stringify(parsed)}`,
    );
  } finally {
    fixture.close();
  }
});

test("A09：profile 内容与策略一致（静态核对，防「配了但没写进去」）", { skip }, async () => {
  const fixture = await setup();
  try {
    const text = readFileSync(fixture.profilePath, "utf8");
    assert.ok(text.includes(`(path-literal "${fixture.socketPath}")`), "必须按路径拒绝 operator socket");
    assert.ok(text.includes("(deny file-read* (subpath"), "控制面目录必须不可读");
    assert.ok(
      text.includes("(deny file-write* (subpath"),
      "控制面目录必须显式不可写（不能只靠「不在可写清单里」）",
    );
    assert.ok(text.includes("(allow file-write* (subpath"), "工作副本必须在可写清单里");
    assert.equal(text.includes("(allow default)"), false, "不允许整体放行");
    // 一份 profile 不能既要求隔离又放开控制面。
    assert.equal(text.includes('(deny network-outbound (remote ip "localhost:*"))'), false, "SDK 路线不禁 loopback");
  } finally {
    fixture.close();
  }
});

test("A09：SDK 会话只能写自己的状态目录，不能改写别的会话", { skip }, async () => {
  const fixture = await setup();
  try {
    // 自己的状态目录可写（否则隔离把正常工作也挡住了）。
    const own = await runTool(fixture, "write", [join(fixture.sessionStateDir, "state.json")], true);
    assert.equal(own.parsed.ok, true, `本会话状态目录应可写: ${JSON.stringify(own.parsed)}`);

    // 另一个会话的绑定必须写不进去——否则 A 的工具能篡改 B 下次续接用的上下文。
    const other = await runTool(fixture, "write", [fixture.otherSessionBinding], true);
    assert.equal(other.parsed.ok, false, `跨会话写入未被拦住: ${JSON.stringify(other.parsed)}`);
    assert.match(other.parsed.detail ?? "", /write:(EACCES|EPERM)/, "必须是权限拒绝");
    assert.equal(
      readFileSync(fixture.otherSessionBinding, "utf8").includes("sess-b-secret"),
      true,
      "另一个会话的绑定内容不能被改写",
    );

    // 对照：同一路径在沙箱外可写，证明拒绝来自沙箱而不是文件权限。
    const plain = await runTool(fixture, "write", [join(fixture.otherSessionStateDir, "control.txt")], false);
    assert.equal(plain.parsed.ok, true, "对照组必须可写，否则拒绝无意义");
  } finally {
    fixture.close();
  }
});

test("A09：daemon 实际加载的配置文件（可不在 dataRoot 下）在沙箱内不可读写", { skip }, async () => {
  const fixture = await setup();
  try {
    const read = await runTool(fixture, "read", [fixture.externalConfigPath], true, fixture.configProfilePath);
    assert.equal(read.parsed.ok, false, `隔离后仍读到了产品配置: ${JSON.stringify(read.parsed)}`);
    assert.match(read.parsed.detail ?? "", /read:(EACCES|EPERM)/, "必须是权限拒绝");

    // 供应商文件含密钥，同样不能读。
    const provider = await runTool(fixture, "read", [fixture.externalProviderPath], true, fixture.configProfilePath);
    assert.equal(provider.parsed.ok, false, `隔离后仍读到了供应商文件: ${JSON.stringify(provider.parsed)}`);

    const write = await runTool(fixture, "write", [fixture.externalConfigPath], true, fixture.configProfilePath);
    assert.equal(write.parsed.ok, false, `隔离后仍能改写产品配置: ${JSON.stringify(write.parsed)}`);

    // 对照：沙箱外可读，证明拒绝来自沙箱。
    const plain = await runTool(fixture, "read", [fixture.externalConfigPath], false);
    assert.equal(plain.parsed.ok, true, "对照组必须可读");
  } finally {
    fixture.close();
  }
});


test("A09：默认策略拒绝合成主目录中的凭证，允许所需 CodeBuddy 配置", { skip }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oc10-read-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const dirs = [".ssh", ".aws", ".gnupg", ".codex", ".claude", ".gemini", ".qoder", ".config/gh", ".local/share/opencode"];
  for (const dir of [...dirs, ".codebuddy"]) {
    mkdirSync(join(home, dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, dir, "marker"), "synthetic", { mode: 0o600 });
  }

  const originalHome = process.env.HOME;
  let profile: string;
  try {
    process.env.HOME = home;
    profile = writeIsolationProfile(join(root, "sandbox.sb"), buildWorkerIsolationPolicy({
      dataRoot: join(root, "data"), workspaceRoot: join(root, "work"), stateRoot: join(root, "state"),
    }));
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  }
  const reader = 'try { process.stdout.write(require("node:fs").readFileSync(process.argv[1])) } catch (e) { process.stderr.write(e.code); process.exitCode = 1 }';
  for (const dir of dirs) {
    const marker = join(home, dir, "marker");
    assert.equal(readFileSync(marker, "utf8"), "synthetic");
    const read = await runCommand(SANDBOX_EXEC, ["-f", profile, process.execPath, "-e", reader, marker]);
    assert.equal(read.status, 1, dir);
    assert.match(read.stderr, /^(EACCES|EPERM)$/, dir);
    assert.equal(read.stdout, "", dir);
  }
  const allowed = await runCommand(SANDBOX_EXEC, ["-f", profile, process.execPath, "-e", reader, join(home, ".codebuddy", "marker")]);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, "synthetic");
});
