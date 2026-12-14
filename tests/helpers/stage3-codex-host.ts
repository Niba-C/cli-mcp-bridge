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

interface ModelMcpCall {
  readonly server: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly result?: { readonly content?: unknown };
  readonly status: string;
  readonly error?: { readonly message?: string };
}

function modelTurnFailure(text: string): string {
  if (/usage limit|rate limit|quota|limit reached|status.{0,12}429/i.test(text)) return "rate_limit";
  if (/unauthorized|authentication|auth token|not logged in|status.{0,12}401|status.{0,12}403/i.test(text)) return "auth_or_access";
  if (/network|connection|transport|dns|stream disconnected/i.test(text)) return "network_or_transport";
  return "turn_failed";
}

/** Starts a normal model turn in a disposable project using one CLI-only MCP configuration. */
export async function runCodexModelTurn(workspace: string, dataRoot: string, prompt: string): Promise<{
  readonly model: string | null;
  readonly calls: readonly ModelMcpCall[];
  readonly answer: string;
}> {
  const server = "stage3_bridge";
  const tools = ["agent_start", "agent_wait", "agent_result"];
  const child = spawn("codex", [
    "exec", "--ignore-user-config", "--ephemeral", "--json", "--sandbox", "read-only", "--color", "never",
    "-c", 'approval_policy="never"',
    "-c", "features.plugins=false",
    "-c", "features.apps=false",
    "-c", "features.hooks=false",
    "-c", "features.shell_tool=false",
    "-c", "project_doc_max_bytes=0",
    "-c", "mcp_servers." + server + ".command=" + JSON.stringify(process.execPath),
    "-c", "mcp_servers." + server + ".args=" + JSON.stringify([CLI_MAIN, "mcp", "serve", "--data-dir", dataRoot]),
    "-c", "mcp_servers." + server + ".required=true",
    "-c", "mcp_servers." + server + ".enabled_tools=" + JSON.stringify(tools),
    // Scope the test's host approval to the temporary daemon's review-only synthetic projects.
    // Do not change the bridge's tool annotations, project grants, or real user configuration.
    "-c", "mcp_servers." + server + '.tools.agent_start.approval_mode="approve"',
    "--", prompt,
  ], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-10_000); });
  const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  void closed.catch(() => undefined);
  let forceKill: NodeJS.Timeout | undefined;
  const timeout = setTimeout(() => {
    child.kill("SIGTERM");
    forceKill = setTimeout(() => child.kill("SIGKILL"), 2_000);
  }, 75_000);
  let answer = "";
  let threadStarted = false;
  let turnStarted = false;
  let turnCompleted = false;
  let shellOrFileAction = false;
  let errors = "";
  const calls: ModelMcpCall[] = [];
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      let event: {
        readonly type?: string;
        readonly message?: string;
        readonly error?: { readonly message?: string };
        readonly item?: ModelMcpCall & { readonly type: string; readonly text?: string };
      };
      try { event = JSON.parse(line) as typeof event; } catch { continue; }
      if (event.type === "thread.started") threadStarted = true;
      if (event.type === "turn.started") turnStarted = true;
      if (event.type === "turn.completed") turnCompleted = true;
      if (event.type === "turn.failed" || event.type === "error") {
        errors = (errors + " " + (event.error?.message ?? event.message ?? "")).slice(-10_000);
      }
      if (event.item?.type === "command_execution" || event.item?.type === "file_change") shellOrFileAction = true;
      if (event.type !== "item.completed" || event.item === undefined) continue;
      if (event.item.type === "agent_message") answer = event.item.text ?? "";
      if (event.item.type === "mcp_tool_call") calls.push(event.item);
    }
    const [exitCode, signal] = await closed;
    if (exitCode !== 0 || !turnCompleted) {
      throw new Error("Codex 模型轮次失败 (" + modelTurnFailure(errors + " " + stderr) +
        ", exit=" + exitCode + ", signal=" + signal + ", threadStarted=" + threadStarted +
        ", turnStarted=" + turnStarted + ", completedMcpCalls=" + calls.length + ")");
    }
    assert.equal(shellOrFileAction, false, "Codex 模型只能使用登记的只读 MCP 工具");
    assert.ok(calls.every((call) => call.server === server && tools.includes(call.tool)), "模型调用了临时 MCP 白名单之外的服务或工具");
    const model = stderr.match(/^model:\s*([a-zA-Z0-9._-]+)\s*$/m)?.[1] ?? null;
    return { model, calls, answer };
  } finally {
    clearTimeout(timeout);
    clearTimeout(forceKill);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed.catch(() => undefined);
  }
}
