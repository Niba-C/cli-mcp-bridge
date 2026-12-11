import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeStore } from "../../src/storage/index.ts";
import { resolveDaemonPaths } from "../../src/daemon/layout.ts";
import { assertWorkspaceWorkerRoots, WorkspaceManager, workspaceSourceRoots } from "../../src/daemon/workspacemgr.ts";
import { ZBridgeError } from "../../src/contracts/errors.ts";

// 源工作区与仿真的 TMPDIR 互为兄弟目录，二者均位于系统临时目录。
const originalTmp = process.env.TMPDIR;
let fixtureRoot: string;
before(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "oc04-copy-"));
  const simulatedTmp = join(fixtureRoot, "tmp");
  mkdirSync(simulatedTmp, { mode: 0o700 });
  process.env.TMPDIR = simulatedTmp;
});
after(() => {
  if (originalTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmp;
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function makeSourceDir(label: string): string {
  return mkdtempSync(join(fixtureRoot, `ws-${label}-`));
}

interface Fixture {
  readonly store: BridgeStore;
  readonly dataRoot: string;
  readonly manager: WorkspaceManager;
  /** 登记需要清理的目录。 */
  readonly created: string[];
  cleanup(): void;
}

function makeFixture(): Fixture {
  const dataRoot = mkdtempSync(join(tmpdir(), "oc04-ws-"));
  const store = BridgeStore.open(join(dataRoot, "bridge.sqlite"));
  const manager = new WorkspaceManager(store, resolveDaemonPaths(dataRoot));
  const created: string[] = [dataRoot];
  return {
    store,
    dataRoot,
    manager,
    created,
    cleanup(): void {
      try {
        store.close();
      } catch {
        // 已关闭。
      }
      for (const dir of created) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 让 fixture 统一清理源目录。 */
function track(fixture: Fixture, dir: string): string {
  fixture.created.push(dir);
  return dir;
}

test("副本排除 .git、凭据与策略配置，不跟随 symlink，正常文件复制", () => {
  const fixture = makeFixture();
  const source = track(fixture, makeSourceDir("basic"));
  try {
    writeFileSync(join(source, "seed.txt"), "hello\n");
    writeFileSync(join(source, "opencode.jsonc"), '{"model":"x"}');
    writeFileSync(join(source, "opencode.json"), "{}");
    writeFileSync(join(source, ".env"), "SECRET=1");
    writeFileSync(join(source, "server.key"), "KEY");
    writeFileSync(join(source, "auth.json"), "{}");
    mkdirSync(join(source, ".git", "hooks"), { recursive: true });
    writeFileSync(join(source, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n");
    mkdirSync(join(source, "sub"), { recursive: true });
    writeFileSync(join(source, "sub", "a.md"), "A");
    const outside = join(fixtureRoot, "outside.txt");
    writeFileSync(outside, "ordinary fixture\n");
    symlinkSync(outside, join(source, "escaped-link"));
    writeFileSync(join(source, "sub", ".env.local"), "excluded text\n");

    const result = fixture.manager.register("main", source, ["review"]);
    assert.equal(result.generationBumped, false);
    assert.equal(result.workspace.generation, 1);
    const copy = result.copyRoot;
    assert.ok(copy !== null);
    assert.equal(existsSync(join(copy, "seed.txt")), true);
    assert.equal(readFileSync(join(copy, "seed.txt"), "utf8"), "hello\n");
    assert.equal(existsSync(join(copy, "sub", "a.md")), true);
    // 排除项。
    assert.equal(existsSync(join(copy, ".git")), false, ".git 不得复制（hooks 不执行）");
    assert.equal(existsSync(join(copy, ".env")), false, "凭据不得复制");
    assert.equal(existsSync(join(copy, "server.key")), false);
    assert.equal(existsSync(join(copy, "auth.json")), false);
    assert.equal(existsSync(join(copy, "opencode.json")), false, "用户策略配置不得复制");
    assert.equal(existsSync(join(copy, "opencode.jsonc")), false, "opencode.jsonc 不得复制");
    assert.equal(existsSync(join(copy, "escaped-link")), false, "symlink 一律跳过");
    assert.equal(existsSync(join(copy, "sub", ".env.local")), false);
    fixture.cleanup();
  } catch (error) {
    fixture.cleanup();
    throw error;
  }
});

test("普通重启不换 generation、不重建副本；登记变化才 +1", () => {
  const fixture = makeFixture();
  const source = track(fixture, makeSourceDir("regen"));
  try {
    writeFileSync(join(source, "a.txt"), "A\n");
    const first = fixture.manager.register("main", source, ["review"]);
    const firstGen = first.workspace.generation;
    assert.equal(firstGen, 1);
    const firstCopy = first.copyRoot;

    // 普通重启：同 root 同 profiles → 复用。
    const again = fixture.manager.register("main", source, ["review"]);
    assert.equal(again.reused, true);
    assert.equal(again.generationBumped, false);
    assert.equal(again.workspace.generation, firstGen);
    assert.equal(again.copyRoot, firstCopy);

    // profiles 变化 = 登记变化 → generation+1、新副本。
    const bumped = fixture.manager.register("main", source, ["review", "edit"]);
    assert.equal(bumped.generationBumped, true);
    assert.equal(bumped.workspace.generation, firstGen + 1);
    assert.notEqual(bumped.copyRoot, firstCopy);
    fixture.cleanup();
  } catch (error) {
    fixture.cleanup();
    throw error;
  }
});

test("同 slug 换目录拒绝；副本目标已存在拒绝；重叠路径拒绝", () => {
  const fixture = makeFixture();
  const source = track(fixture, makeSourceDir("conflict"));
  const other = track(fixture, makeSourceDir("other"));
  try {
    writeFileSync(join(source, "a.txt"), "A\n");
    writeFileSync(join(other, "b.txt"), "B\n");
    fixture.manager.register("main", source, ["review"]);

    // 同 slug 不同 realpath。
    assert.throws(
      () => fixture.manager.register("main", other, ["review"]),
      (error: unknown) => error instanceof ZBridgeError && error.code === "INVALID_ARGUMENT",
    );

    // 副本目标已存在（残留/人工目录）→ 拒绝且不覆盖。
    const occupied = join(fixture.dataRoot, "workspaces", "fresh-g1");
    mkdirSync(occupied, { recursive: true });
    writeFileSync(join(occupied, "keep.txt"), "keep");
    assert.throws(
      () => fixture.manager.register("fresh", other, ["review"]),
      (error: unknown) => error instanceof ZBridgeError,
    );
    assert.equal(readFileSync(join(occupied, "keep.txt"), "utf8"), "keep", "已存在目标不得被覆盖");

    // 重叠：root 即 dataRoot 本身（源包含副本目标）。
    assert.throws(
      () => fixture.manager.register("overlap", fixture.dataRoot, ["review"]),
      (error: unknown) => error instanceof ZBridgeError,
    );
    fixture.cleanup();
  } catch (error) {
    fixture.cleanup();
    throw error;
  }
});

test("$TMPDIR 下的 root 与 HOME 本身仍被拒绝", () => {
  const fixture = makeFixture();
  try {
    const tmpWorkspace = mkdtempSync(join(tmpdir(), "oc04-tmp-ws-"));
    fixture.created.push(tmpWorkspace);
    assert.throws(
      () => fixture.manager.register("tmpws", tmpWorkspace, ["review"]),
      (error: unknown) => error instanceof ZBridgeError && error.code === "WORKSPACE_NOT_ALLOWED",
    );
    assert.throws(
      () => fixture.manager.register("home", homedir(), ["review"]),
      (error: unknown) => error instanceof ZBridgeError && error.code === "WORKSPACE_NOT_ALLOWED",
    );
    fixture.cleanup();
  } catch (error) {
    fixture.cleanup();
    throw error;
  }
});

test("登记拒绝包含 daemon 数据的源目录，worker 校验覆盖其他已登记源根", () => {
  const fixture = makeFixture();
  const source = track(fixture, makeSourceDir("root-check"));
  const other = track(fixture, makeSourceDir("other-root"));
  try {
    assert.throws(() => fixture.manager.register("overlap", fixtureRoot, ["review"]), { code: "WORKSPACE_NOT_ALLOWED" });
    const sourceAlias = join(fixtureRoot, source.slice(fixtureRoot.length + 1).toUpperCase());
    const first = fixture.manager.register("main", existsSync(sourceAlias) ? sourceAlias : source, ["review"]).workspace;
    const second = fixture.manager.register("other", other, ["review"]).workspace;
    const roots = workspaceSourceRoots([first, second]);
    assert.deepEqual(roots, [realpathSync(source), realpathSync(other)]);
    const paths = resolveDaemonPaths(fixture.dataRoot);
    const state = join(paths.dataRoot, "backends", "session");
    assert.doesNotThrow(() => assertWorkspaceWorkerRoots(first, paths, state, [], roots));
    assert.throws(() => assertWorkspaceWorkerRoots(first, paths, join(realpathSync(other), "state"), [], roots),
      { code: "WORKSPACE_NOT_ALLOWED" });
  } finally {
    fixture.cleanup();
  }
});

test("缺失的旧副本不会在原代际重建，明确刷新创建新代际", () => {
  const fixture = makeFixture();
  const source = track(fixture, makeSourceDir("missing-copy"));
  try {
    writeFileSync(join(source, "seed.txt"), "original\n");
    const first = fixture.manager.register("main", source, ["review"]);
    assert.ok(first.copyRoot);
    rmSync(first.copyRoot, { recursive: true });
    const reused = fixture.manager.register("main", source, ["review"]);
    assert.equal(reused.workspace.generation, 1);
    assert.equal(reused.copy, null);
    assert.equal(existsSync(first.copyRoot), false);
    assert.throws(() => assertWorkspaceWorkerRoots(reused.workspace, resolveDaemonPaths(fixture.dataRoot),
      join(fixture.dataRoot, "session")), { code: "WORKSPACE_NOT_ALLOWED" });

    const refreshed = fixture.manager.register("main", source, ["review"], { refreshCopy: true });
    assert.equal(refreshed.workspace.generation, 2);
    assert.ok(refreshed.copyRoot);
    assert.equal(readFileSync(join(refreshed.copyRoot, "seed.txt"), "utf8"), "original\n");
  } finally {
    fixture.cleanup();
  }
});

test("登记回调与代际指针同事务，失败后保留原副本和登记", () => {
  const fixture = makeFixture();
  const source = track(fixture, makeSourceDir("registration-hook"));
  try {
    writeFileSync(join(source, "seed.txt"), "seed\n");
    assert.throws(() => fixture.manager.register("main", source, ["review"], {
      onRegistered: (workspace, previous) => {
        assert.equal(previous, undefined);
        assert.equal(fixture.store.workspaces.require(workspace.workspaceId).generation, 1);
        throw new Error("fixture: initial baseline unavailable");
      },
    }), /fixture: initial baseline unavailable/);
    assert.deepEqual(fixture.store.workspaces.list(), []);
    assert.equal(existsSync(join(fixture.dataRoot, "workspaces", "main-g1")), false);

    const first = fixture.manager.register("main", source, ["review"]);
    assert.throws(() => fixture.manager.register("main", source, ["review"], {
      refreshCopy: true,
      onRegistered: (workspace, previous) => {
        assert.equal(previous?.workspaceId, first.workspace.workspaceId);
        assert.equal(previous.generation, 1);
        assert.equal(workspace.generation, 2);
        throw new Error("fixture: new baseline unavailable");
      },
    }), /fixture: new baseline unavailable/);
    assert.equal(fixture.store.workspaces.require(first.workspace.workspaceId).generation, 1);
    assert.ok(first.copyRoot);
    assert.equal(readFileSync(join(first.copyRoot, "seed.txt"), "utf8"), "seed\n");
    assert.equal(existsSync(join(fixture.dataRoot, "workspaces", "main-g2")), false);
    assert.equal(fixture.manager.register("main", source, ["review"], {
      onRegistered: () => assert.fail("A reused generation must keep its baseline"),
    }).reused, true);
  } finally {
    fixture.cleanup();
  }
});
