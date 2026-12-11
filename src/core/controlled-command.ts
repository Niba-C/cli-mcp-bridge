import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { constants as systemConstants } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ZBridgeError } from "../contracts/errors.ts";
import { PATCH_PROTECTED_EXACT_PATHS, PATCH_PROTECTED_PATH_PREFIXES } from "../contracts/operation.ts";
import { groupHasMembers, processIdentity, readProcessTable } from "./proc.ts";
import { canonicalPath, wrapWithSandbox } from "./seatbelt.ts";

export interface ControlledCommandOptions {
  readonly executable: string;
  readonly args: readonly string[];
  readonly workspaceRoot: string;
  readonly stateRoot: string;
  readonly profilePath: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly readOnlyWorkspace?: boolean;
  readonly protectedSourceRoots?: readonly string[];
  /** 将退出回执写入 profile 旁的受保护文件，并绑定到该次执行。 */
  readonly exitReceiptBinding?: string;
  readonly onStopRequested?: (reason: "cancelled" | "timeout" | "startup_failed") => void;
  /** 在任何用户命令可运行之前，同步持久化 supervisor 的身份。 */
  readonly onSpawned: (identity: { readonly pid: number; readonly pgid: number; readonly processIdentity: string }) => undefined;
}

export interface ControlledCommandResult {
  readonly reason: "exit" | "cancelled" | "timeout" | "startup_failed" | "unconfirmed";
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly confirmedStopped: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputTruncated: boolean;
}

const OUTPUT_LIMIT = 64 * 1024;
const STOP_GRACE_MS = 500;
const EXIT_RECEIPT_LIMIT = 1_024;

interface CommandExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

export function controlledCommandReceiptPath(profilePath: string): string {
  return `${profilePath}.exit`;
}

function decodeExit(text: string, pid: number, binding: string): CommandExit | null {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (value?.["pid"] !== pid || value["binding"] !== binding) return null;
    const code = value["exitCode"];
    const signal = value["signal"];
    if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255 && signal === null) {
      return { exitCode: code, signal: null };
    }
    if (code === null && typeof signal === "string" && Object.hasOwn(systemConstants.signals, signal)) {
      return { exitCode: null, signal: signal as NodeJS.Signals };
    }
  } catch {
    // 文件可能为空或只写入了部分记录。
  }
  return null;
}

export function readControlledCommandExit(profilePath: string, pid: number, binding: string): CommandExit | null {
  let fd: number | undefined;
  try {
    fd = openSync(controlledCommandReceiptPath(profilePath), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size < 1 || stat.size > EXIT_RECEIPT_LIMIT) return null;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return null;
    return decodeExit(bytes.toString("utf8"), pid, binding);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** 实际执行环境。批准与派发应使用同一组确定值。 */
export function controlledCommandEnvironment(stateRoot: string): Readonly<Record<string, string>> {
  return {
    HOME: join(stateRoot, "home"),
    TMPDIR: join(stateRoot, "tmp"),
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
  };
}

const SUPERVISOR = `
import { spawn } from 'node:child_process';
import { fsyncSync, writeSync } from 'node:fs';
const [binding, executable, ...args] = process.argv.slice(1);
let command;
let stopped = false;
const stop = () => {
  stopped = true;
  command?.kill('SIGKILL');
};
process.once('SIGTERM', stop);
process.stdin.once('end', stop);
process.stdin.once('data', (data) => {
  if (String(data) !== 'go' || stopped) return;
  command = spawn(executable, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  const settle = (exitCode, signal) => {
    if (!stopped || binding === '') {
      try {
        writeSync(3, JSON.stringify({ pid: process.pid, binding, exitCode, signal }));
        if (binding !== '') fsyncSync(3);
      } catch { /* missing or invalid receipt stays unknown */ }
    }
    process.exit(0);
  };
  command.once('error', () => settle(126, null));
  command.once('exit', settle);
});
`;

function isInside(root: string, path: string): boolean {
  const from = relative(root, path);
  return from === "" || (!isAbsolute(from) && from !== ".." && !from.startsWith(`..${sep}`));
}

function renderCommandProfile(
  executable: string, cwd: string, state: string, readOnlyWorkspace: boolean, protectedSourceRoots: readonly string[],
): string {
  const q = (value: string): string => JSON.stringify(value);
  const subpath = (value: string): string => `(subpath ${q(value)})`;
  const ancestors = new Set<string>();
  for (const value of [cwd, state, executable]) {
    for (let path = dirname(value); path !== sep; path = dirname(path)) ancestors.add(path);
  }
  const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const protectedName = (value: string): string => escapeRegex(value).replace(/[a-z]/gi,
    (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`);
  const protectedNames = [
    ...PATCH_PROTECTED_EXACT_PATHS.map(protectedName),
    ...PATCH_PROTECTED_PATH_PREFIXES.filter((prefix) => prefix.endsWith("/")).map((prefix) => protectedName(prefix.slice(0, -1))),
    ...[".codebuddy", ".ssh", ".aws"].map(protectedName),
    `${protectedName(".env.")}[^/]+`,
  ];
  const protectedPath = `^${escapeRegex(cwd)}/([^/]+/)*(${protectedNames.join("|")})(/|$)`;
  const sourceFilters = protectedSourceRoots.map(subpath).join(" ");
  const protectedPattern = protectedPath.replaceAll('"', '\\"');
  return [
    "(version 1)",
    "(deny default)",
    `(allow process-exec (literal ${q(executable)}))`,
    "(allow sysctl-read)",
    // Node 的 realpath 会逐级访问祖先元数据，不需要读取这些目录里的其他文件。
    ...(ancestors.size === 0 ? [] : [`(allow file-read-metadata (literal ${[...ancestors].map(q).join(" ")}))`]),
    // macOS dyld 会读取根目录本身。literal 不会授权它的子目录。
    `(allow file-read* (literal ${q(executable)} "/" "/dev/null" "/dev/urandom" "/dev/random") ${[
      cwd, state, "/System", "/usr/lib", "/usr/share", "/private/var/db/dyld",
    ].map(subpath).join(" ")})`,
    `(allow file-write* ${readOnlyWorkspace ? "" : subpath(cwd)} ${subpath(state)} (literal "/dev/null"))`,
    ...(readOnlyWorkspace ? [`(deny file-read* (regex #"${protectedPattern}"))`] : []),
    ...(sourceFilters === "" ? [] : [`(deny file-read* ${sourceFilters})`, `(deny file-write* ${sourceFilters})`]),
    "(deny network*)",
    // 目前只运行单进程命令；内核拦截 fork，防止留下无法证明退出的脱离后代。
    "(deny process-fork)",
  ].join("\n");
}

/** 执行已冻结的直接 argv。受信 supervisor 收到 go 前不会启动目标命令。 */
export async function runControlledCommand(options: ControlledCommandOptions): Promise<ControlledCommandResult> {
  const [cwd, state, executable] = [options.workspaceRoot, options.stateRoot, options.executable].map((path) => {
    if (!isAbsolute(path) || path.includes("\0")) throw new ZBridgeError("INVALID_ARGUMENT", "命令路径必须是绝对路径");
    return realpathSync.native(path);
  }) as [string, string, string];
  const protectedSourceRoots = [...new Set((options.protectedSourceRoots ?? []).map(canonicalPath))];
  if (protectedSourceRoots.some((root) => isInside(root, executable) ||
    [cwd, state].some((writable) => isInside(root, writable) || isInside(writable, root)))) {
    throw new ZBridgeError("WORKSPACE_NOT_ALLOWED", "命令的可执行文件或可写目录与登记的源目录重叠");
  }
  if (!isAbsolute(options.profilePath)) throw new ZBridgeError("INVALID_ARGUMENT", "沙箱规则路径必须是绝对路径");
  const profileParent = realpathSync.native(join(options.profilePath, ".."));
  const profilePath = join(profileParent, options.profilePath.split(sep).at(-1)!);
  if (cwd === sep || state === sep || isInside(cwd, profilePath) || isInside(state, profilePath) ||
    isInside(cwd, state) || isInside(state, cwd) || isInside(cwd, executable) || isInside(state, executable) ||
    options.args.some((arg) => arg.includes("\0")) || !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1 || options.timeoutMs > 300_000) {
    throw new ZBridgeError("INVALID_ARGUMENT", "命令需要独立可信的可执行文件、状态目录和沙箱规则");
  }

  const env = controlledCommandEnvironment(state);
  mkdirSync(env["HOME"]!, { mode: 0o700 });
  mkdirSync(env["TMPDIR"]!, { mode: 0o700 });
  writeFileSync(profilePath, renderCommandProfile(executable, cwd, state, options.readOnlyWorkspace === true, protectedSourceRoots),
    { flag: "wx", mode: 0o600 });
  try {
    const sandboxed = wrapWithSandbox(profilePath, { executable, args: options.args });
    return await superviseCommand(sandboxed.executable, sandboxed.args, cwd, env, options, profilePath);
  } finally {
    rmSync(profilePath, { force: true });
  }
}

async function superviseCommand(
  executable: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
  options: ControlledCommandOptions,
  profilePath: string,
): Promise<ControlledCommandResult> {
  const binding = options.exitReceiptBinding ?? "";
  const receiptFd = binding === "" ? undefined
    : openSync(controlledCommandReceiptPath(profilePath), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  const worker = (() => {
    try {
      return spawn(process.execPath, ["--input-type=module", "-e", SUPERVISOR, binding, executable, ...args], {
        cwd, env, stdio: ["pipe", "pipe", "pipe", receiptFd ?? "pipe"], detached: true,
      });
    } finally {
      if (receiptFd !== undefined) closeSync(receiptFd);
    }
  })();
  let outputTruncated = false;
  let stdout: Buffer = Buffer.alloc(0);
  let stderr: Buffer = Buffer.alloc(0);
  const append = (current: Buffer, chunk: Buffer): Buffer => {
    const remaining = OUTPUT_LIMIT - current.length;
    if (chunk.length > remaining) outputTruncated = true;
    return remaining === 0 ? current : Buffer.concat([current, chunk.subarray(0, remaining)]);
  };
  worker.stdout!.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
  worker.stderr!.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
  let receipt = "";
  // 目标进程只继承 stdout/stderr，fd 3 只收可信 supervisor 的退出回执。
  worker.stdio[3]?.on("data", (chunk: Buffer) => { receipt += chunk.toString("utf8"); });
  const input = worker.stdin!;
  input.on("error", () => undefined);

  let reason: ControlledCommandResult["reason"] = "exit";
  let verifiedPid: number | undefined;
  let verifiedIdentity: string | undefined;
  let dispatchReleased = false;
  const closed = new Promise<void>((resolve) => worker.once("close", () => resolve()));
  let signalStop: () => void = () => undefined;
  const stopSignal = new Promise<void>((resolve) => { signalStop = resolve; });
  const spawned = new Promise<boolean>((resolve) => {
    worker.once("spawn", () => resolve(true));
    worker.once("error", () => resolve(false));
  });
  const stop = (why: "cancelled" | "timeout" | "startup_failed"): void => {
    if (reason !== "exit") return;
    reason = why;
    try {
      options.onStopRequested?.(why);
    } catch {
      // 记录停止意图失败时仍须发出停止信号，并使退出文件作废。
      if (receiptFd !== undefined) {
        try { rmSync(controlledCommandReceiptPath(profilePath), { force: true }); } catch { /* 后续以进程核对为准 */ }
      }
    }
    input.end();
    worker.kill("SIGTERM");
    signalStop();
  };
  const cancel = (): void => stop("cancelled");
  const timeout = setTimeout(() => stop("timeout"), options.timeoutMs);
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted === true) cancel();
  try {
    const started = await spawned;
    if (started && reason === "exit" && worker.pid !== undefined) {
      const pid = worker.pid;
      const table = readProcessTable();
      const identity = table.ok && table.rows.some((row) => row.pid === pid && row.pgid === pid && row.ppid === process.pid)
        ? processIdentity(pid) : null;
      if (identity === null) stop("startup_failed");
      else {
        verifiedPid = pid;
        verifiedIdentity = identity;
        try {
          options.onSpawned({ pid, pgid: pid, processIdentity: identity });
          if (reason === "exit") {
            dispatchReleased = true;
            input.write("go");
          }
        } catch {
          stop("startup_failed");
        }
      }
    } else if (reason === "exit") stop("startup_failed");
    await Promise.race([closed, stopSignal]);
    if (reason !== "exit") await Promise.race([closed, delay(STOP_GRACE_MS, undefined, { ref: false })]);
    const present = (): boolean | null => {
      if (!started) return false;
      if (verifiedPid === undefined) return worker.exitCode === null && worker.signalCode === null;
      const table = readProcessTable();
      return table.ok ? groupHasMembers(table.rows, verifiedPid) : null;
    };
    const groupStillPresent = present();
    if (groupStillPresent !== false) {
      if (groupStillPresent && verifiedPid !== undefined && processIdentity(verifiedPid) === verifiedIdentity) {
        try { process.kill(-verifiedPid, "SIGKILL"); } catch { /* 核对退出以进程表为准 */ }
      } else if (!dispatchReleased) worker.kill("SIGKILL");
      await Promise.race([closed, delay(STOP_GRACE_MS, undefined, { ref: false })]);
    }
    const observed = verifiedPid === undefined ? null : binding === ""
      ? decodeExit(receipt, verifiedPid, binding)
      : readControlledCommandExit(profilePath, verifiedPid, binding);
    return {
      reason: reason === "exit" && observed === null ? (dispatchReleased ? "unconfirmed" : "startup_failed") : reason,
      exitCode: observed?.exitCode ?? null, signal: observed?.signal ?? null, confirmedStopped: present() === false,
      stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8"), outputTruncated,
    };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", cancel);
    input.destroy();
  }
}
