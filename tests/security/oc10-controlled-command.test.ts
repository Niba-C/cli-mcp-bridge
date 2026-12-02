import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { runControlledCommand, type ControlledCommandOptions } from "../../src/core/controlled-command.ts";
import { groupHasMembers, processIdentity, readProcessTable } from "../../src/core/proc.ts";
import { detectSeatbelt } from "../../src/core/seatbelt.ts";

const seatbelt = detectSeatbelt();
const testOptions = { skip: seatbelt.available ? false : `Seatbelt unavailable: ${seatbelt.reason}` };

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oc10-command-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const workspaceRoot = join(root, "copy");
  const stateRoot = join(root, "state");
  mkdirSync(workspaceRoot);
  mkdirSync(stateRoot);
  return {
    root,
    options: {
      executable: process.execPath,
      workspaceRoot,
      stateRoot,
      profilePath: join(root, "command.sb"),
      timeoutMs: 5_000,
      onSpawned: () => undefined,
    } satisfies Omit<ControlledCommandOptions, "args">,
  };
}

test("受控命令只访问副本，不能读控制材料、联网或派生进程", testOptions, async (t) => {
  const { root, options } = fixture(t);
  const source = join(root, "control.txt");
  writeFileSync(source, "control-only\n");
  const server = createServer((socket) => socket.end("connected"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const script = join(options.workspaceRoot, "fixture.mjs");
  writeFileSync(script, `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { connect } from 'node:net';
    import { spawnSync } from 'node:child_process';
    const [control, arg, port] = process.argv.slice(2);
    const refused = (action) => { try { action(); return false; } catch { return true; } };
    const socket = connect(Number(port), '127.0.0.1');
    const networkDenied = await new Promise(resolve => {
      socket.once('connect', () => resolve(false));
      socket.once('error', () => resolve(true));
    });
    socket.destroy();
    writeFileSync('result.txt', arg);
    console.log(JSON.stringify({
      arg, cwd: process.cwd(),
      deniedRead: refused(() => readFileSync(control)),
      deniedWrite: refused(() => writeFileSync(control, 'changed')),
      noInheritance: !Object.hasOwn(process.env, 'ZB_COMMAND_FIXTURE_SECRET'),
      deniedFork: spawnSync(process.execPath, ['-e', 'process.exit(0)']).error !== undefined,
      networkDenied,
    }));
  `);
  const previous = process.env["ZB_COMMAND_FIXTURE_SECRET"];
  process.env["ZB_COMMAND_FIXTURE_SECRET"] = "fixture-only";
  t.after(() => {
    if (previous === undefined) delete process.env["ZB_COMMAND_FIXTURE_SECRET"];
    else process.env["ZB_COMMAND_FIXTURE_SECRET"] = previous;
  });
  const literal = "one argument ; literal";
  const outcome = await runControlledCommand({ ...options, args: [script, source, literal, String(address.port)] });
  assert.equal(outcome.confirmedStopped, true);
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome));
  assert.deepEqual(JSON.parse(outcome.stdout), {
    arg: literal, cwd: options.workspaceRoot, deniedRead: true, deniedWrite: true,
    noInheritance: true, deniedFork: true, networkDenied: true,
  });
  assert.equal(readFileSync(join(options.workspaceRoot, "result.txt"), "utf8"), literal);
  assert.equal(readFileSync(source, "utf8"), "control-only\n");
  assert.equal(existsSync(options.profilePath), false);
});

test("命令进程身份未落库时，不放行目标命令", testOptions, async (t) => {
  const { options } = fixture(t);
  const marker = join(options.workspaceRoot, "ran");
  const outcome = await runControlledCommand({
    ...options,
    args: ["-e", "require('node:fs').writeFileSync('ran', '')"],
    onSpawned: () => {
      assert.equal(existsSync(marker), false);
      throw new Error("simulated persistence failure");
    },
  });
  assert.equal(outcome.reason, "startup_failed");
  assert.equal(outcome.confirmedStopped, true);
  assert.equal(existsSync(marker), false);
});

test("支持不派生进程的 Node 测试命令", testOptions, async (t) => {
  const { options } = fixture(t);
  const script = join(options.workspaceRoot, "smoke.test.mjs");
  writeFileSync(script, `
    import assert from 'node:assert/strict';
    import { test } from 'node:test';
    test('fixture', () => assert.equal(4 + 6, 10));
  `);
  const outcome = await runControlledCommand({ ...options, args: ["--test", "--test-isolation=none", script] });
  assert.equal(outcome.confirmedStopped, true);
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome));
  assert.match(outcome.stdout, /pass 1/);
});

test("独立审批的测试模式允许读取普通夹具，拒绝副本写入及嵌套控制文件读取", testOptions, async (t) => {
  const { options } = fixture(t);
  const nested = join(options.workspaceRoot, "nested");
  mkdirSync(nested);
  writeFileSync(join(nested, "public.txt"), "fixture\n");
  writeFileSync(join(nested, ".ENV.local"), "disposable sentinel\n");
  writeFileSync(join(options.workspaceRoot, "readonly.test.mjs"), `
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { test } from 'node:test';
    const denied = (error) => error?.code === 'EPERM' || error?.code === 'EACCES';
    test('read-only copy', () => {
      assert.equal(readFileSync('nested/public.txt', 'utf8'), 'fixture\\n');
      assert.throws(() => readFileSync('nested/.ENV.local'), denied);
      assert.throws(() => writeFileSync('nested/public.txt', 'changed'), denied);
      assert.throws(() => writeFileSync('new.txt', 'changed'), denied);
    });
  `);
  const outcome = await runControlledCommand({ ...options, readOnlyWorkspace: true,
    args: ["--test", "--test-isolation=none", "readonly.test.mjs"] });
  assert.equal(outcome.confirmedStopped, true);
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome));
  assert.equal(readFileSync(join(nested, "public.txt"), "utf8"), "fixture\n");
});

test("取消时等待已运行命令和 supervisor 退出", testOptions, async (t) => {
  const { options } = fixture(t);
  const signal = new AbortController();
  const started = join(options.workspaceRoot, "started");
  const running = runControlledCommand({
    ...options,
    signal: signal.signal,
    args: ["-e", "require('node:fs').writeFileSync('started', '');setInterval(() => {}, 1000)"],
  });
  for (let tries = 0; tries < 50 && !existsSync(started); tries += 1) await delay(25);
  signal.abort();
  const outcome = await running;
  assert.equal(existsSync(started), true, JSON.stringify(outcome));
  assert.equal(outcome.reason, "cancelled");
  assert.equal(outcome.confirmedStopped, true);
});

test("发起方被强退后，supervisor 回收已运行的受控命令", testOptions, async (t) => {
  const { root, options } = fixture(t);
  const ownership = join(root, "ownership.json");
  const started = join(options.workspaceRoot, "started");
  const module = new URL("../../src/core/controlled-command.ts", import.meta.url).href;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", `
    import { writeFileSync } from 'node:fs';
    const { runControlledCommand } = await import(process.argv[1]);
    const options = JSON.parse(process.argv[2]);
    await runControlledCommand({ ...options,
      args: ["-e", "require('node:fs').writeFileSync('started', '');setInterval(() => {}, 1000)"],
      onSpawned: (record) => writeFileSync(process.argv[3], JSON.stringify(record)),
    });
  `, module, JSON.stringify(options), ownership], { stdio: "ignore" });
  const closed = new Promise<void>((resolve) => parent.once("close", () => resolve()));
  try {
    for (let tries = 0; tries < 80 && !existsSync(started) && parent.exitCode === null; tries += 1) await delay(25);
    assert.equal(existsSync(started), true, "强退发起方前，命令必须已实际运行");
    const recorded = JSON.parse(readFileSync(ownership, "utf8"));
    assert.equal(processIdentity(recorded.pid), recorded.processIdentity);
    assert.equal(parent.kill("SIGKILL"), true);
    await closed;
    for (let tries = 0; tries < 80; tries += 1) {
      const table = readProcessTable();
      if (table.ok && !groupHasMembers(table.rows, recorded.pgid)) return;
      await delay(25);
    }
    assert.fail("强退后受控命令进程组未在规定时间退出");
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
    await closed;
    if (existsSync(ownership)) {
      const recorded = JSON.parse(readFileSync(ownership, "utf8"));
      if (processIdentity(recorded.pid) === recorded.processIdentity) {
        try { process.kill(-recorded.pgid, "SIGKILL"); } catch { /* 进程组可能刚退出 */ }
      }
    }
  }
});
