/**
 * SDK 后端 worker 的环境边界（OC-10-05）。
 *
 * 问题：`spawn(node, [...], { env: { ...process.env } })` 会把 daemon 进程的**全部**
 * 环境变量交给后端 worker，再由 worker 交给 CLI，最后被模型驱动的工具子进程读到。
 * daemon 是长期运行的，用户 shell 里的 `*_API_KEY`、各类 `TOKEN`／`SECRET` 很可能
 * 就在其中——工具进程没有理由看见它们。
 *
 * 取舍：不做白名单（真实 CLI 需要的变量随版本变化，白名单一旦漏项会让后端整条
 * 链路起不来，那种失败很难归因），改为**剔除敏感项**。判定只看键名，不看值，
 * 不打印、不落库。
 */

import { mkdirSync } from "node:fs";
import { createServer } from "node:net";

/** 键名命中即剔除：凭证类环境变量没有可信的穷举，只能按命名约定拦。 */
const SENSITIVE_KEY = /(^|_)(API_?KEY|ACCESS_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_?KEY|SESSION_?KEY)(_|$)/i;

/** 明确不属于后端运行所需、且含控制面语义的键。 */
const ALWAYS_DROP = new Set(["OPENCODE_SERVER_PASSWORD", "ZB_OPERATOR_TOKEN"]);

/**
 * 后端自身的认证变量：**保留**。
 *
 * CodeBuddy 允许用 `CODEBUDDY_API_KEY`／`CODEBUDDY_AUTH_TOKEN` 代替全局认证文件；
 * 剔掉会让「用环境变量认证」的部署整条链路起不来，而这种失败很难归因到隔离改动。
 * 代价要说清：这两个值仍然会被工具子进程读到——它们是「后端 API 凭证」，
 * 不是「操作者批准能力」，两者的区别在权限模型里成立，但环境层面的泄露是真的。
 */
const BACKEND_AUTH_KEYS = new Set(["CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN"]);

export function scrubWorkerEnv(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (ALWAYS_DROP.has(key)) continue;
    if (BACKEND_AUTH_KEYS.has(key)) {
      result[key] = value;
      continue;
    }
    if (SENSITIVE_KEY.test(key)) continue;
    result[key] = value;
  }
  return result;
}

/** 哪些键会被剔除（供测试与审计展示，不含值）。 */
export function scrubbedKeys(source: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(source)
    .filter((key) => !BACKEND_AUTH_KEYS.has(key) && (ALWAYS_DROP.has(key) || SENSITIVE_KEY.test(key)))
    .sort();
}

/**
 * 沙箱内的临时目录（OC-10-05）。
 *
 * 隔离 profile **不再放行全局 `TMPDIR`**：那等于把「可写范围按会话收窄」这条
 * 限制作废——只要别的会话目录也在 TMPDIR 下，工具就能写进去。所以沙箱里把
 * `TMPDIR` 指到本会话可写根内的子目录，工具照常能写临时文件，但写不到别处。
 */
export function sandboxTempDir(stateRoot: string): string {
  const dir = `${stateRoot}/tmp`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function reserveLoopbackPort(): Promise<number | null> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.on("error", () => resolve(null));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port > 0 ? port : null));
    });
  });
}
