/**
 * macOS Seatbelt 隔离启动器（OC-10-05）。
 *
 * 目的：让**后端工具执行进程及其后代**够不到控制面——operator/client socket、
 * 数据库、配置、认证文件，以及后端自己的审批回复接口。仅改 cwd／HOME／目录权限
 * 或进程组都不算隔离，必须是内核强制的边界。
 *
 * 能力依据（本机实测，见 `docs/COMPATIBILITY.md#审批与协作`）：
 * - `(deny network-outbound (remote unix-socket (path-literal "…")))` 能按路径挡住
 *   Unix socket（B3）；**不能用 `deny file-read` 代替**——`connect()` 不受它约束（B2）；
 * - `(deny network-outbound (remote ip "localhost:PORT"))` 能按端口挡住 loopback（C2）；
 * - 上述拒绝会被 `detached` 出来的后代继承（C3）；
 * - 规则是「后写的覆盖先写的」，所以 allow 在前、deny 在后；
 * - profile 里的路径必须是**规范化路径**（`/private/var/…`），写 `tmpdir()` 的字面值
 *   会让 allow/deny 双双落空（第一轮 4 项 MISMATCH 的根因）。
 *
 * 本模块只做「生成 profile + 组装命令行 + 探测可用性」，不负责决定谁被隔离。
 */

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ControlChannelIsolationStatus } from "../contracts/backend.ts";

/** 沙箱策略。所有路径在渲染前会被规范化。 */
export interface SeatbeltPolicy {
  readonly workspaceReadScope?: { readonly collection: string; readonly allowed: string };
  /** 不可读的目录（控制面：数据库、配置、principal、后端状态）。 */
  readonly denyReadRoots: readonly string[];
  /** 不可写的目录（默认与不可读相同；显式拒绝，不依赖「路径不重叠」这种脆弱假设）。 */
  readonly denyWriteRoots?: readonly string[];
  /** 不可连接的 Unix socket 文件（operator/client 通道）。 */
  readonly denyUnixSockets: readonly string[];
  /** 可写目录（工作副本、worker 状态目录、每轮临时目录）。 */
  readonly writableRoots: readonly string[];
  /** 是否禁止一切 loopback 出站（用于挡住「工具直连后端审批接口」）。 */
  readonly denyLoopbackOutbound: boolean;
}

export interface SandboxedCommand {
  readonly executable: string;
  readonly args: readonly string[];
}

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * 规范化路径：解析符号链接后的真实路径。
 *
 * 这条不是洁癖：Seatbelt 按规范化路径匹配，而 macOS 的 `/var` 是 `/private/var`
 * 的符号链接。用字面路径会让 `(allow file-write* (subpath …))` 与
 * `(deny file-read* (subpath …))` 同时失效——第一轮探针就是这么被骗的。
 *
 * 路径可能尚不存在（profile 常在会话目录创建前生成），所以逐级向上找到**最深的
 * 已存在祖先**先规范化，再把剩余段接回去；否则不存在的路径会保留 `/var/…` 字面值，
 * 等到目录真被创建时又对不上。
 */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const segments: string[] = [];
  let cursor = absolute;
  for (;;) {
    try {
      if (existsSync(cursor)) {
        const real = realpathSync.native(cursor);
        return segments.length === 0 ? real : resolve(real, ...segments.reverse());
      }
    } catch {
      return absolute;
    }
    const parent = resolve(cursor, "..");
    if (parent === cursor) return absolute; // 到达根仍不存在：保持绝对化结果
    segments.push(cursor.slice(parent.length).replace(/^\//, ""));
    cursor = parent;
  }
}

function quote(text: string): string {
  // SBPL 字符串不能含换行与未转义引号；路径里出现这些字符本身就不该被接受。
  return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function subpaths(paths: readonly string[]): string {
  const unique = [...new Set(paths.map(canonicalPath))];
  return unique.length === 0 ? "" : ` ${unique.map((path) => `(subpath ${quote(path)})`).join(" ")}`;
}

/**
 * 渲染 SBPL profile。
 *
 * 顺序有意义：先 `(allow …)` 再 `(deny …)`，本机实测「后写的覆盖先写的」。
 * 不加任何 `(allow default)`——默认拒绝是这套策略的地基。
 */
export function renderSeatbeltProfile(policy: SeatbeltPolicy): string {
  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    // 进程自身：fork/exec、读自身状态。工具要能启动进程，但启动出来的同样受本 profile 约束。
    "(allow process*)",
    "(allow signal)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow ipc-posix-shm)",
    "(allow pseudo-tty)",
    // 读：先全局放行（工具链需要读系统头文件、运行时库），再挖掉控制面。
    "(allow file-read*)",
    // 写：只允许显式列出的根；必要时补 /dev 里的字符设备，否则 stdout 重定向会被拒。
    `(allow file-write*${subpaths(policy.writableRoots)})`,
    '(allow file-write-data (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))',
    "(allow network*)",
  ];

  const scope = policy.workspaceReadScope;
  if (scope !== undefined) {
    const collection = quote(canonicalPath(scope.collection));
    lines.push(`(deny file-read* (subpath ${collection}))`);
    lines.push(`(allow file-read-metadata (literal ${collection}))`);
    lines.push(`(allow file-read*${subpaths([scope.allowed])})`);
  }

  const denyRead = subpaths(policy.denyReadRoots);
  if (denyRead.length > 0) lines.push(`(deny file-read*${denyRead})`);

  // 写控制面：显式拒绝，且必须排在 allow-write 之后。
  // 不能指望「控制面目录反正不在可写清单里」——可写清单里含 TMPDIR，
  // 而测试/临时部署的 dataRoot 完全可能落在 TMPDIR 下。规则顺序才是唯一保证。
  const denyWrite = subpaths(policy.denyWriteRoots ?? policy.denyReadRoots);
  if (denyWrite.length > 0) lines.push(`(deny file-write*${denyWrite})`);

  for (const socket of new Set(policy.denyUnixSockets.map(canonicalPath))) {
    lines.push(`(deny network-outbound (remote unix-socket (path-literal ${quote(socket)})))`);
  }

  if (policy.denyLoopbackOutbound) {
    // 只挡出站：daemon 连 worker／后端是**入站**，不受影响。
    lines.push('(deny network-outbound (remote ip "localhost:*"))');
  }

  return `${lines.join("\n")}\n`;
}

/** 把目标命令包进 `sandbox-exec -f <profile>`。profile 由调用方落盘（0600）。 */
export function wrapWithSandbox(profilePath: string, command: SandboxedCommand): SandboxedCommand {
  return {
    executable: SANDBOX_EXEC,
    args: ["-f", profilePath, command.executable, ...command.args],
  };
}

/** 后端工作进程的隔离上下文（daemon 侧已知的全部路径）。 */
export interface WorkerIsolationContext {
  readonly dataRoot: string;
  /** 工作副本根：工具唯一可写的项目目录。 */
  readonly workspaceRoot: string;
  /** 当前工作区的规范化源根，以及同一守护进程登记的其它源根。 */
  readonly canonicalRoot?: string;
  readonly protectedSourceRoots?: readonly string[];
  /**
   * **本会话**的状态目录（session 级），不是整棵 `backends/`。
   *
   * 隔离的作用域必须按会话收窄：同一个 daemon 下多个会话各自跑 worker，
   * 若把整个 `backends/` 设为可写，A 会话的工具就能改写 B 会话的绑定／会话状态，
   * 下次 B 续接时用的就是被篡改的上下文。目录由调用方给出，这里不推断。
   */
  readonly stateRoot: string;
  /**
   * 额外可写目录（如 OpenCode 的 runDir）。
   *
   * **全局 `tmpdir()` 不再放行**：它会让「本会话状态目录」的范围限制形同虚设——
   * 只要别的会话目录恰好也在 TMPDIR 下（临时部署、测试、容器里很常见），
   * A 会话的工具就能写 B 会话的状态。需要临时目录的进程由调用方把 `TMPDIR`
   * 指向自己可写根内的子目录（见各 adapter）。
   */
  readonly extraWritable?: readonly string[];
  /** 是否禁止一切 loopback 出站（OpenCode：挡住工具直连后端审批接口）。 */
  readonly denyLoopbackOutbound?: boolean;
  /** 额外的不可读目录（如注入的认证文件所在目录）。 */
  readonly extraDenyRead?: readonly string[];
  /**
   * 位置不固定的控制面文件：daemon **实际加载**的配置与供应商文件。
   *
   * 不能只靠 `<dataRoot>/config` 兜底：`daemon start --config <path>` 可以把配置
   * 放在任意位置，供应商文件更是常放在 `~/.config` 下（含密钥）。这些文件既然
   * 是控制面材料，就必须按实际路径拒绝读写，而不是指望「反正不在可写清单里」。
   */
  readonly configFiles?: readonly string[];
  /** 额外的不可连接 socket。 */
  readonly extraDenySockets?: readonly string[];
}

/**
 * 由路径上下文组装工作进程的隔离策略。
 *
 * 不可读的四项是固定布局的控制面：`daemon`（两条 socket、实例锁、运行信息）、
 * `data`（SQLite 业务库）、`operator`（principal 等身份材料）、`config`
 * （默认位置的配置目录）；另有 `configFiles` 传入**实际加载**的配置与供应商文件
 * ——它们可能被 `--config`／`--provider-config` 放到任意位置。
 *
 * 注意 `backends/` 不在拒绝清单里：它是 worker 自己的状态目录，必须可写；
 * 但可写范围只到**本会话**的 `stateRoot`，不是整棵后端目录。
 */
export function buildWorkerIsolationPolicy(context: WorkerIsolationContext): SeatbeltPolicy {
  const daemonDir = join(context.dataRoot, "daemon");
  const denyReadRoots = [
    daemonDir,
    join(context.dataRoot, "data"),
    join(context.dataRoot, "operator"),
    join(context.dataRoot, "config"),
    // 位置不固定的控制面文件：配置本体与供应商文件（后者含密钥）。
    ...[".ssh", ".aws", ".gnupg", ".codex", ".claude", ".gemini", ".qoder", ".config/gh", ".local/share/opencode"].map(
      (relative) => join(homedir(), relative),
    ),
    ...(context.configFiles ?? []),
    ...(context.extraDenyRead ?? []),
    ...(context.canonicalRoot === undefined ? [] : [context.canonicalRoot]),
    ...(context.protectedSourceRoots ?? []),
  ];
  return {
    denyReadRoots,
    // 显式给出写拒绝：不依赖「它反正不在可写清单里」。
    denyWriteRoots: denyReadRoots,
    denyUnixSockets: [
      join(daemonDir, "operator.sock"),
      join(daemonDir, "client.sock"),
      ...(context.extraDenySockets ?? []),
    ],
    writableRoots: [context.workspaceRoot, context.stateRoot, ...(context.extraWritable ?? [])],
    denyLoopbackOutbound: context.denyLoopbackOutbound ?? false,
  };
}

/**
 * profile 落点由调用方决定，但**不能放在被隔离进程可写的地方**：沙箱里的工具
 * 若能改写自己的 profile，下一轮就换了一套规则。生产路径放在 `<dataRoot>/daemon/`
 * 下（该目录对被隔离进程既不可读也不可写）。
 */
export function writeIsolationProfile(profilePath: string, policy: SeatbeltPolicy): string {
  writeFileSync(profilePath, renderSeatbeltProfile(policy), { mode: 0o600 });
  return profilePath;
}

/** 隔离的运行时结论：只有「要求隔离 ∧ 机制可用」才算 enforced。 */
export interface IsolationRuntime {
  readonly enforced: boolean;
  readonly reason: string | null;
}

export function resolveIsolationRuntime(
  mode: "off" | "auto",
  detect: () => SeatbeltAvailability = () => detectSeatbelt(),
): IsolationRuntime {
  if (mode === "off") return { enforced: false, reason: "disabled" };
  const availability = detect();
  return availability.available
    ? { enforced: true, reason: null }
    : { enforced: false, reason: availability.reason };
}

/** 实际启动结果：只有真正在沙箱内起来过的工作进程才算证据。 */
export interface IsolationLaunchEvidence {
  /** 在沙箱内就绪的次数（profile 已下发 **且** worker 走到 ready）。 */
  readonly sandboxed: number;
  /** 要求隔离却以无沙箱方式起来的次数。 */
  readonly unsandboxed: number;
}

/**
 * 对外报告的隔离状态。
 *
 * `enforced` 需要三件事同时成立：配置要求隔离、Seatbelt 可应用（`runtime`），
 * 以及**本进程至少真的起过一个沙箱内的 worker**。只看前两项是状态误报——
 * 真实 CLI 完全可能在 `(deny default)` 下起不来，那时「配了 auto」什么也不证明。
 *
 * 一旦观测到「要求隔离但没走沙箱」的启动，就退回 `unverified`：宁可少报，不可多报。
 * 这个值只是**披露**，不改变产品行为（原生 edit／shell 仍由各自阶段开关控制）。
 */
export function controlChannelIsolationStatus(
  runtime: IsolationRuntime,
  evidence: IsolationLaunchEvidence,
): ControlChannelIsolationStatus {
  if (!runtime.enforced) return "unverified";
  if (evidence.unsandboxed > 0) return "unverified";
  if (evidence.sandboxed === 0) return "unverified";
  return "enforced";
}

export interface SeatbeltAvailability {
  readonly available: boolean;
  /** 不可用时的原因（用于状态披露，不用于改变产品行为）。 */
  readonly reason: string | null;
  /** 探测用的最小 profile 是否被执行，便于区分「机制不可用」与「profile 被拒」。 */
  readonly detail: string | null;
}

/** 探测执行器的最小接口（生产用 spawnSync，测试可注入）。 */
export interface SeatbeltProbeResult {
  readonly status: number | null;
  readonly stdout?: string | null;
  readonly stderr?: string | null;
  readonly error?: { readonly message?: string } | undefined;
}

export type SeatbeltProbeRunner = (file: string, args: readonly string[]) => SeatbeltProbeResult;

const defaultProbeRunner: SeatbeltProbeRunner = (file, args) => {
  const result = spawnSync(file, [...args], { encoding: "utf8", timeout: 10_000 });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error === undefined ? undefined : { message: result.error.message },
  };
};

/**
 * 探测本机能不能应用 Seatbelt。
 *
 * 注意：**嵌套沙箱里必然失败**（`sandbox_apply: Operation not permitted`），
 * 例如 agent shell／CI。调用方必须把 `available=false` 如实披露，不能当成「已隔离」，
 * 也不能静默降级成「没有隔离但看起来正常」。
 */
export function detectSeatbelt(runner: SeatbeltProbeRunner = defaultProbeRunner): SeatbeltAvailability {
  if (!existsSync(SANDBOX_EXEC)) {
    return { available: false, reason: "no-sandbox-exec", detail: null };
  }
  const probe = runner(SANDBOX_EXEC, [
    "-p",
    "(version 1)(deny default)(allow process*)(allow file-read*)",
    "/usr/bin/true",
  ]);
  if (probe.error !== undefined) {
    return { available: false, reason: "probe-spawn-error", detail: probe.error.message ?? null };
  }
  const stderr = (probe.stderr ?? "").trim();
  if (probe.status === 0) return { available: true, reason: null, detail: null };
  if (/sandbox_apply/.test(stderr)) {
    return { available: false, reason: "sandbox-apply-denied", detail: stderr.split("\n")[0] ?? null };
  }
  return { available: false, reason: "probe-failed", detail: stderr.split("\n")[0] ?? null };
}
