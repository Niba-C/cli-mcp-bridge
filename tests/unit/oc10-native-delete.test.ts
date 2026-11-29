import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareNativeDeleteCommand } from "../../src/backend/native-delete.ts";

const contents = "待删原文\n";

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oc10-delete-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "copy");
  mkdirSync(root);
  const file = join(root, "test's file.txt");
  writeFileSync(file, contents);
  const command = `/bin/rm -- '${file.replaceAll("'", "'\\''")}'`;
  return { dir, root, file, command };
}

test("原生删除匹配一个普通文本文件，完整保留命令、调用参数和原文", (t) => {
  const { dir, root, file, command } = fixture(t);
  const input = { command, description: "Delete the fixture", timeout: 2_000 };
  const prepared = prepareNativeDeleteCommand(input, root);
  assert.ok(prepared);
  assert.equal(prepared.targetPath, "test's file.txt");
  assert.deepEqual(JSON.parse(prepared.argumentsText), { tool: "Bash", ...input, filePath: file, previousContent: contents });
  assert.equal(prepareNativeDeleteCommand({ ...input, workdir: dir }, root, "bash"), null);
  assert.ok(prepareNativeDeleteCommand({ ...input, workdir: root }, root, "bash"));

  const outside = join(dir, "outside.txt");
  const link = join(root, "link.txt");
  const protectedFile = join(root, ".env");
  for (const path of [outside, protectedFile]) writeFileSync(path, contents);
  symlinkSync(outside, link);
  for (const parameters of [
    { command: command + "\n" }, { command: `${command} '${file}'` }, { command: "/bin/rm -- relative.txt" },
    { command: `/bin/rm -- ${outside}` }, { command: `/bin/rm -- ${link}` }, { command: `/bin/rm -- ${protectedFile}` },
    { command, run_in_background: true }, { command, dangerouslyDisableSandbox: true }, { command, env: {} },
  ]) assert.equal(prepareNativeDeleteCommand(parameters, root), null);
});

test("OpenCode 的受控执行入口只处理当前工作副本的单文件删除", (t) => {
  const { dir, root, file, command } = fixture(t);
  const runner = fileURLToPath(new URL("../../bin/ocbridge-delete-shell.mjs", import.meta.url));
  const run = (cwd: string, input: string) => spawnSync(process.execPath, [runner, "-c", input], {
    cwd, env: { ...process.env, ZB_OPENCODE_DELETE_ROOT: root },
  });
  assert.equal(run(root, "/bin/true").status, 2);
  assert.equal(run(dir, command).status, 2);
  assert.ok(existsSync(file));
  assert.equal(run(root, command).status, 0);
  assert.equal(existsSync(file), false);
});
