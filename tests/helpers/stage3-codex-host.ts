import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { CLI_MAIN } from "./oc04-harness.ts";

export interface HostToolResult {
  readonly content?: unknown;
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

export interface HostToolClient {
  readonly host?: string;
  callTool(request: { name: string; arguments: Record<string, unknown> }): Promise<HostToolResult>;
  close(): Promise<void>;
}

/** Starts a fresh installed Codex app-server with one temporary stdio server and no model turn. */
export async function connectCodexGateway(
  root: string, workspaces: readonly string[], dataRoot: string,
): Promise<HostToolClient> {
  const server = "stage3_bridge";
  const options = ["-c", "features.plugins=false", "-c", "features.apps=false", "-c", "features.hooks=false"];
  const list = () => JSON.parse(execFileSync("codex", ["mcp", "list", ...options, "--json"], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  })) as { name: string; enabled: boolean }[];
  for (const { name } of list()) {
    assert.match(name, /^[A-Za-z0-9_-]+$/);
    options.push("-c", "mcp_servers." + name + ".enabled=false");
  }
  const localEntry = [CLI_MAIN, "mcp", "serve", "--data-dir", dataRoot];
  options.push("-c", 'approval_policy="never"', "-c", "mcp_servers." + server + ".command=" + JSON.stringify(process.execPath),
    "-c", "mcp_servers." + server + ".args=" + JSON.stringify(localEntry), "-c", "mcp_servers." + server + ".required=true");
  for (const cwd of [root, ...workspaces]) options.push("-c", "projects." + JSON.stringify(cwd) + '.trust_level="trusted"');
  assert.deepEqual(list().filter(({ enabled }) => enabled).map(({ name }) => name), [server]);

  const child = spawn("codex", ["app-server", "--stdio", ...options], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  child.stdin.on("error", () => undefined);
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const closed = once(child, "close");
  void closed.catch(() => undefined);
  child.on("close", () => {
    for (const waiter of pending.values()) waiter.reject(new Error("Codex app-server exited before returning an RPC result"));
  });
  child.on("error", (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    let reply: { id?: number; method?: string; result?: unknown; error?: { code?: number } };
    try { reply = JSON.parse(line) as typeof reply; } catch { return; }
    if (reply.id === undefined || reply.method !== undefined) return;
    const waiter = pending.get(reply.id);
    if (reply.error === undefined) waiter?.resolve(reply.result);
    else waiter?.reject(new Error("Codex app-server RPC rejected with code " + reply.error.code));
  });

  let nextId = 0;
  async function rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const id = ++nextId;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error("Codex app-server RPC timeout: " + method)), 30_000);
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      }) as T;
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }

  async function close(): Promise<void> {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill("SIGTERM"), 3_000);
    try {
      const [code] = await closed;
      assert.equal(code, 0);
    } finally {
      clearTimeout(timeout);
    }
  }

  try {
    const identity = await rpc<{ userAgent: string }>("initialize", {
      clientInfo: { name: "stage3_bridge_acceptance", version: "1" }, capabilities: { experimentalApi: true },
    });
    child.stdin.write('{"method":"initialized"}\n');
    const threads = new Map<string, Promise<{ thread: { id: string; cwd?: string }; cwd?: string }>>();
    return {
      host: identity.userAgent,
      async callTool({ name, arguments: args }) {
        const cwd = typeof args["workspacePath"] === "string" && workspaces.includes(args["workspacePath"])
          ? args["workspacePath"] : root;
        let thread = threads.get(cwd);
        if (thread === undefined) {
          thread = rpc("thread/start", { cwd, ephemeral: true, sandbox: "read-only", approvalPolicy: "never" });
          threads.set(cwd, thread);
        }
        const started = await thread;
        const hostPath = started.cwd ?? started.thread.cwd;
        assert.equal(hostPath, cwd);
        const argumentsForHost = cwd === root ? args : { ...args, workspacePath: hostPath };
        return rpc("mcpServer/tool/call", { threadId: started.thread.id, server, tool: name, arguments: argumentsForHost });
      },
      close,
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
