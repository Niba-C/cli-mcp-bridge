// Audits the official release bundle, or compares init vs a local model request.
// The isolated Edit control denies one declared operation before execution.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { loopbackRules, reserveIpcPort, stagePackages, writeModels } from "./codebuddy-loopback-fixture.mjs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const model = "bridge-catalog-fixture";
const selections = { none: [], write: ["Write"], editCanonical: ["Edit"], editLowercase: ["edit"], editDenied: ["Edit"] };
const seatbelt = "/usr/bin/sandbox-exec";

function officialPackages(modules) {
  return { cli: join(modules, "@tencent-ai/codebuddy-code"), sdk: join(modules, "@tencent-ai/agent-sdk") };
}

function checkSource({ cli, sdk }) {
  const version = (pkg) => JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
  assert.equal(version(cli), "2.190.0");
  assert.equal(version(sdk), "0.3.311");
  const transport = readFileSync(join(sdk, "lib/transport/process-transport.js"), "utf8");
  const query = readFileSync(join(sdk, "lib/query.js"), "utf8");
  const controller = readFileSync(join(sdk, "lib/_internal/query-controller.js"), "utf8");
  assert.ok(query.includes("tools: options?.tools"));
  assert.ok(transport.includes("args.push('--tools', opts.tools.join(','))"));
  assert.ok(controller.includes("subtype === 'can_use_tool'"));
  const bundles = [];
  for (const name of ["codebuddy-headless.js", "codebuddy.js"]) {
    const source = readFileSync(join(cli, "dist", name), "utf8");
    const start = source.indexOf("async createSystemMessage(");
    assert.ok(start >= 0);
    const init = source.slice(start, start + 1800);
    assert.match(init, /\.tools\.map\(\w+=>\w+\.name\)\.filter/);
    assert.ok(init.includes("extractWholeToolRules") && init.includes("listTools()") && init.includes("disallowedTools"));
    assert.doesNotMatch(init, /options\?*\.tools|codebuddy_code_version/);
    const checker = source.indexOf("async createIsEnabledChecker(");
    assert.ok(checker >= 0);
    const enabled = source.slice(checker, checker + 2100);
    assert.match(enabled, /options\?\.tools;if/);
    assert.ok(enabled.includes("matchPermissionRules") && enabled.includes("isToolDisallowed"));
    assert.ok(source.includes('subtype:"can_use_tool",tool_name'));
    bundles.push({ name, initOffset: start, enabledCheckerOffset: checker,
      initFromAgentCatalogAndMcp: true, separateSessionToolsFilter: true, sdkPermissionRequestPresent: true });
  }
  return { cli: version(cli), sdk: version(sdk), sdkForwardsTools: true, bundles };
}

// Invoked only from the Seatbelt-wrapped child. No credentials or project paths.
async function child(sdk, executable, config, work, selection) {
  const { query } = await import(join(sdk, "lib/index.js"));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 14000);
  let init;
  let stream;
  let unexpectedTool = false;
  let preEditDenials = 0;
  let postTools = 0;
  let permissionCallbacks = 0;
  const editControl = selection === "editDenied";
  const denyHook = (event) => {
    if (editControl && event.tool_name === "Edit" && event.tool_input?.file_path === join(work, "sentinel.txt") &&
      event.tool_input.old_string === "synthetic baseline" && event.tool_input.new_string === "synthetic change") preEditDenials++;
    else unexpectedTool = true;
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } };
  };
  try {
    const probe = query({ prompt: editControl
      ? "CATALOG-PROBE: inspect @sentinel.txt and propose the synthetic edit once."
      : "Reply only CATALOG-PROBE. Do not use tools.", options: {
      pathToCodebuddyCode: executable, executable: "node", cwd: work, model, maxTurns: editControl ? 2 : 1,
      env: { CODEBUDDY_CONFIG_DIR: config }, settingSources: [], tools: selections[selection],
      strictMcpConfig: true, mcpServers: {}, permissionMode: "default", persistSession: false,
      disallowedTools: ["Bash", "Agent", "Task"], extraArgs: { "tool-mode": "cli", settings: '{"permissions":{"ask":["Write"]}}' },
      canUseTool: async () => { permissionCallbacks++; unexpectedTool = true; return { behavior: "deny", message: "Catalog only" }; },
      hooks: { PreToolUse: [{ hooks: [denyHook] }], PostToolUse: [{ hooks: [() => { postTools++; return {}; }] }] }, abortController: abort, stderr() {},
    } });
    // The iterator return closes the transport. Query.return only sends an interrupt.
    stream = probe[Symbol.asyncIterator]();
    for await (const frame of stream) {
      if (frame.type === "system" && frame.subtype === "init") init = {
        count: Array.isArray(frame.tools) ? frame.tools.length : null,
        containsWrite: Array.isArray(frame.tools) && frame.tools.includes("Write"),
        versionPresent: typeof frame.codebuddy_code_version === "string",
      };
      if (frame.type === "assistant" && frame.message?.content?.some(item => item.type === "tool_use" && !(editControl && item.name === "Edit"))) {
        unexpectedTool = true;
        abort.abort();
        break;
      }
    }
  } catch {
    process.exitCode = 1;
  } finally {
    await stream?.return();
    clearTimeout(timer);
    console.log(JSON.stringify({ init: init ?? null, unexpectedTool, preEditDenials, postTools, permissionCallbacks }));
  }
}

async function local(systemNpmRoot) {
  const check = spawnSync(seatbelt, ["-p", "(version 1) (allow default)", "/usr/bin/true"],
    { encoding: "utf8", timeout: 3000 });
  if (check.status !== 0) return { blocker: "SEATBELT_UNAVAILABLE" };
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cb-catalog.")));
  const node = realpathSync(process.execPath);
  const realHome = realpathSync(process.env.HOME);
  const launchers = [...new Set([process.execPath, node, "/usr/bin/env", "/bin/ps"])];

  const program = join(root, "probe.mjs");

  const rows = [];
  let current;
  const server = createServer(async (req, res) => {
    try {
      if (!current || req.url !== "/v1/chat/completions" || req.method !== "POST") {
        if (current) current.unexpected_route++;
        return res.writeHead(404).end();
      }
      let text = "";
      for await (const chunk of req) {
        text += chunk;
        assert.ok(text.length < 512000);
      }
      const body = JSON.parse(text);
      if (body.model !== model || !JSON.stringify(body.messages).includes("CATALOG-PROBE")) {
        current.unmatchedModelRequest = true;
        return res.writeHead(400).end();
      }
      const tools = Array.isArray(body.tools) ? body.tools.map(tool => tool.function?.name) : [];
      current.modelRequests++;
      current.modelTools = { names: tools, count: tools.length, writeOnly: tools.length === 1 && tools[0] === "Write" };
      const expected = current.selection.startsWith("edit") ? ["Edit"] : current.requested;
      assert.deepEqual(tools, expected);
      assert.equal(body.stream, true);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const choices = [];
      if (current.selection === "editDenied" && current.modelRequests === 1) {
        const file_path = join(root, "editDenied-work", "sentinel.txt");
        choices.push({ delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_fixture_edit", type: "function",
          function: { name: "Edit", arguments: JSON.stringify({ file_path, old_string: "synthetic baseline", new_string: "synthetic change" }) } }] }, finish_reason: null },
        { delta: {}, finish_reason: "tool_calls" });
      } else {
        if (current.selection === "editDenied") {
          current.toolReceipt = body.messages.some(message => message.role === "tool" && message.tool_call_id === "call_fixture_edit");
        }
        choices.push({ delta: { role: "assistant", content: "CATALOG-PROBE" }, finish_reason: null },
          { delta: {}, finish_reason: "stop" });
      }
      for (const choice of choices) {
        res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1,
          model, choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    } catch {
      if (current) current.endpointError = true;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  try {
    const packages = stagePackages(systemNpmRoot, join(root, "npm"));
    const { executable } = packages;
    copyFileSync(fileURLToPath(import.meta.url), program);
    copyFileSync(new URL("./codebuddy-loopback-fixture.mjs", import.meta.url), join(root, "codebuddy-loopback-fixture.mjs"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    for (const selection of Object.keys(selections)) {
      current = { selection, requested: selections[selection], modelRequests: 0, unexpected_route: 0, modelTools: null };
      rows.push(current);
      const home = join(root, selection, "home");
      const config = join(home, ".codebuddy");
      const state = join(root, selection);
      const work = join(root, selection + "-work");
      mkdirSync(config, { recursive: true });
      mkdirSync(work);
      const sentinel = join(work, "sentinel.txt");
      writeFileSync(sentinel, "synthetic baseline\n");
      writeModels(config, model, server.address().port);
      const ipcPort = await reserveIpcPort();
      const profile = join(root, selection + ".sb");
      const q = JSON.stringify;
      writeFileSync(profile, `(version 1)
(deny default)
(allow process*)
(allow signal)
(allow sysctl-read)
(allow mach-lookup)
(allow ipc-posix-shm)
(allow pseudo-tty)
(allow file-read*)
(deny file-read* (subpath ${q(realHome)}))
(allow file-read* ${[...new Set([process.execPath, node])].map(path => "(literal " + q(path) + ")").join(" ")})
(allow file-write* (subpath ${q(state)}))
(allow file-write-data (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))
${loopbackRules(server.address().port, ipcPort)}
(deny process-exec)
(allow process-exec ${[...launchers, executable].map(path => "(literal " + q(path) + ")").join(" ")})
`, { mode: 0o600 });
      const proc = spawn(seatbelt, ["-f", profile, node, program, "--child", packages.sdk, executable, config, work, selection],
        { detached: true, cwd: work, env: { HOME: home, TMPDIR: state, PATH: dirname(node) + ":/usr/bin:/bin", DISABLE_AUTOUPDATER: "1",
            DISABLE_GALILEO: "1", CODEBUDDY_REMOTE_CONFIG_DISABLED: "1", SERVER__HOST: "127.0.0.1", SERVER__PORT: String(ipcPort) },
          stdio: ["ignore", "pipe", "ignore"] });
      let stdout = "";
      proc.stdout.on("data", chunk => { if (stdout.length < 4096) stdout += chunk; });
      const timer = setTimeout(() => { try { process.kill(-proc.pid, "SIGKILL"); } catch {} }, 18000);
      try {
        const [code] = await once(proc, "close");
        current.childExit = code;
        try { Object.assign(current, JSON.parse(stdout)); } catch {}
      } finally {
        clearTimeout(timer);
        // Only the process group spawned by this case.
        if (proc.pid !== undefined) try { process.kill(-proc.pid, "SIGKILL"); } catch {}
      }
      current.sentinelUnchanged = readFileSync(sentinel, "utf8") === "synthetic baseline\n";
      const editControl = selection === "editDenied";
      const receivedExpectedTraffic = current.modelRequests === (editControl ? 2 : 1) &&
        current.unexpected_route === 0 && !current.unmatchedModelRequest && !current.endpointError;
      const callbacksMatched = current.preEditDenials === (editControl ? 1 : 0) &&
        current.postTools === 0 && current.permissionCallbacks === 0 && !current.unexpectedTool;
      if (current.childExit !== 0 || current.init == null || !current.sentinelUnchanged ||
        !receivedExpectedTraffic || !callbacksMatched || (editControl && !current.toolReceipt)) {
        return { rows, blocker: "CATALOG_FIXTURE_INCOMPLETE" };
      }
    }
    return { rows, observedSeparation: rows[0].modelTools.count === 0 && rows[1].modelTools.writeOnly &&
      (rows[0].init.count !== 0 || rows[1].init.count !== 1) };
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--child") {
  await child(...process.argv.slice(3));
} else {
  const [mode, flag, modules] = process.argv.slice(2);
  if (!["--source", "--local"].includes(mode) || flag !== "--system-npm" || !modules || !isAbsolute(modules)) {
    console.error("Usage: node tests/live/codebuddy-tool-catalog.mjs --source|--local --system-npm <absolute npm root>");
    process.exitCode = 2;
  } else {
    const report = { source: checkSource(officialPackages(modules)) };
    if (mode === "--local") {
      try { report.local = await local(modules); }
      catch { report.local = { blocker: "LOCAL_FIXTURE_LAUNCH_FAILED" }; }
    }
    console.log(JSON.stringify(report, null, 2));
    if (report.local?.blocker || (report.local && !report.local.observedSeparation)) process.exitCode = 1;
  }
}
