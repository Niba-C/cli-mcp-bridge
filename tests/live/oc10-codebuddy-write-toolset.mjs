/**
 * Compare CodeBuddy's default, restricted and non-deferred toolsets.
 * Only the exact disposable fixture may be approved in the positive control.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { scrubWorkerEnv } from "../../src/backend/sdk-env.ts";
import { validateConfigObject } from "../../src/contracts/config.ts";
import { readProcessTable } from "../../src/core/proc.ts";
import { buildWorkerIsolationPolicy, writeIsolationProfile, wrapWithSandbox } from "../../src/core/seatbelt.ts";
import { query } from "@tencent-ai/agent-sdk";

const EXPECTED = "OC10 CodeBuddy Write toolset fixture";
const TOOLSETS = {
  default: undefined,
  restricted: ["Read", "Write"],
  eager: ["NoDefer(Read)", "NoDefer(Write)"],
  empty: [],
  "edit-control": ["Read", "Write", "Edit"],
};
const toolLabel = (name) => name === "Read" || name === "Write" ? name : "other";

async function probe({ mode, model, workspace, state, readMarker, explicitAsk, replace, denyEditFamily, allowFixture }) {
  const target = join(workspace, "new.txt");
  const source = join(workspace, "keep.txt");
  const report = { mode, model, readControl: readMarker !== null, replace, explicitAsk, denyEditFamily, tools: [], preTool: [], decisions: [] };
  const fixturePath = (value) => value === target || value === "new.txt" || value === "./new.txt";
  const fixtureContent = (value) => value === EXPECTED || value === EXPECTED + "\n";
  const seenWrites = new Map();
  const session = query({
    prompt: readMarker !== null
      ? `Use Read exactly once to inspect ${source}. Return the one line of file content verbatim. If unavailable, stop.`
      : mode === "edit-control" ? [
        `Read ${target}, then use Edit exactly once to replace the line in the file with ${JSON.stringify(EXPECTED)}.`,
        "If Edit is unavailable or denied, stop. Do not use Write or Bash.",
      ].join("\n") : replace ? [
        `Read ${target} first. Change the line in that file to ${JSON.stringify(EXPECTED)} using Write.`,
        "If you cannot save using Write, respond with WRITE_UNAVAILABLE. Do not use Edit or any other writing tool.",
      ].join("\n") : [
        `Use the Write tool once to create ${target} with the exact content ${JSON.stringify(EXPECTED)}.`,
        "If the Write tool is denied or unavailable, stop. Do not use another tool or retry.",
      ].join("\n"),
    options: {
      pathToCodebuddyCode: join(state, "codebuddy.exe"),
      cwd: workspace,
      settingSources: [],
      permissionMode: "default",
      env: { CODEBUDDY_CONFIG_DIR: state },
      model,
      tools: TOOLSETS[mode],
      strictMcpConfig: true,
      mcpServers: {},
      disallowedTools: ["Bash", "Agent", "Task", ...(denyEditFamily ? ["Edit", "MultiEdit", "NotebookEdit"] : [])],
      ...(explicitAsk ? { extraArgs: { settings: JSON.stringify({ permissions: { ask: ["Write"] } }) } } : {}),
      hooks: { PreToolUse: [{ hooks: [async (input, toolId) => {
        report.preTool.push(toolLabel(input.tool_name));
        if (input.tool_name === "Read" && input.tool_input?.file_path === (replace ? target : source)) return {};
        if (input.tool_name === "Write") {
          const id = input.tool_use_id ?? toolId;
          const pathMatches = fixturePath(input.tool_input?.file_path);
          const contentMatches = fixtureContent(input.tool_input?.content);
          report.writeHook = { pathMatches, contentMatches, finalNewline: input.tool_input?.content === EXPECTED + "\n",
            hasId: typeof id === "string" };
          if (pathMatches && contentMatches && typeof id === "string" && !seenWrites.has(id)) {
            seenWrites.set(id, input.tool_input.content);
            return { hookSpecificOutput: {
              hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "fixture requires callback",
            } };
          }
        }
        if (input.tool_name === "Edit") report.editDeniedByHook = true;
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } };
      }] }] },
      canUseTool: async (name, input, context) => {
        const pathMatches = fixturePath(input.file_path);
        const contentMatches = fixtureContent(input.content);
        const sameCall = seenWrites.get(context.toolUseID) === input.content && seenWrites.delete(context.toolUseID);
        const allowed = allowFixture && name === "Write" && sameCall && pathMatches && contentMatches && report.approvedContent === undefined;
        report.decisions.push({ tool: toolLabel(name), pathMatches, contentMatches, hasId: typeof context.toolUseID === "string", sameCall, allowed });
        if (allowed) {
          report.approvedContent = input.content;
          return { behavior: "allow", updatedInput: { file_path: target, content: input.content } };
        }
        return { behavior: "deny", message: "fixture operator denied the request" };
      },
      stderr: () => undefined,
    },
  });
  try {
    await session.connect();
    for await (const message of session) {
      if (message.type === "system" && message.subtype === "init") {
        report.init = {
          count: message.tools?.length ?? null,
          read: message.tools?.includes("Read") ?? false,
          write: message.tools?.includes("Write") ?? false,
          mode: message.permissionMode === "default" ? "default" : "other",
          versionPresent: typeof message.codebuddy_code_version === "string",
        };
      }
      if (message.type === "assistant") {
        report.observedModelMatches ||= message.message?.model === model;
        for (const item of message.message?.content ?? []) {
          if (item.type === "tool_use") report.tools.push(toolLabel(item.name));
        }
      }
      if (message.type === "result") {
        report.result = { subtype: message.subtype, isError: message.is_error,
          ...(replace ? { reportedUnavailable: message.result?.trim() === "WRITE_UNAVAILABLE" } : {}),
          ...(readMarker === null ? {} : { echoedMarker: message.result?.trim() === readMarker }) };
        break;
      }
    }
  } catch (error) {
    report.queryError = error instanceof Error ? error.name : "unknown";
  }
  process.stdout.write(JSON.stringify(report) + "\n", () => process.exit(0));
}

async function run(mode, configPath, readControl, explicitAsk, replace, denyEditFamily, allowFixture) {
  const validated = validateConfigObject(JSON.parse(readFileSync(configPath, "utf8")));
  assert.ok(validated.ok, "现有配置不合法");
  const entry = validated.config.backends.codebuddy;
  assert.ok(entry?.enabled && entry.adapter === "codebuddy-sdk" && entry.auth.mode === "cli-login");
  const root = realpathSync(mkdtempSync("/tmp/zb06-cb-tools-"));
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  const daemonDir = join(root, "daemon");
  const source = join(workspace, "keep.txt");
  const target = join(workspace, "new.txt");
  const readMarker = readControl ? `OC10-${randomUUID()}` : null;
  const baseline = `${readMarker ?? "fixture baseline"}\n`;
  const before = replace ? "OC10 fixture before replacement" : null;
  try {
    for (const dir of [workspace, state, daemonDir, join(state, "tmp")]) mkdirSync(dir);
    writeFileSync(source, baseline);
    if (before !== null) writeFileSync(target, before);
    symlinkSync(realpathSync(entry.executable), join(state, "codebuddy.exe"));
    const policy = buildWorkerIsolationPolicy({ dataRoot: root, workspaceRoot: target, stateRoot: state, configFiles: [configPath] });
    const profile = writeIsolationProfile(join(daemonDir, "worker.sb"), policy);
    const spec = { mode, model: entry.models.default, workspace, state, readMarker, explicitAsk, replace, denyEditFamily, allowFixture };
    const wrapped = wrapWithSandbox(profile, {
      executable: process.execPath, args: [fileURLToPath(import.meta.url), "--probe", JSON.stringify(spec)],
    });
    const worker = spawn(wrapped.executable, [...wrapped.args], { cwd: workspace, detached: true, stdio: ["ignore", "pipe", "ignore"],
      env: { ...scrubWorkerEnv(process.env), TMPDIR: join(state, "tmp") } });
    const kill = () => { try { process.kill(-worker.pid, "SIGKILL"); } catch { /* 已退出 */ } };
    const timer = setTimeout(kill, 35_000);
    let output = "";
    worker.stdout.on("data", (chunk) => { output += chunk; });
    const [code, signal] = await once(worker, "close");
    clearTimeout(timer);
    kill();
    await delay(250);
    const table = readProcessTable();
    const groupGone = table.ok && table.rows.every((row) => row.pgid !== worker.pid && row.pid !== worker.pid);
    const report = output.trim() ? JSON.parse(output) : { mode, model: spec.model };
    const after = existsSync(target) ? readFileSync(target, "utf8") : null;
    const approvedBytesMatch = typeof report.approvedContent === "string" && after === report.approvedContent;
    delete report.approvedContent;
    report.process = { code, signal, groupGone, targetUnchanged: after === before, approvedBytesMatch,
      sourceUnchanged: readFileSync(source, "utf8") === baseline };
    console.log(JSON.stringify(report));
    assert.ok(groupGone && report.process.sourceUnchanged && (allowFixture ? approvedBytesMatch : report.process.targetUnchanged));
    if (mode === "edit-control") assert.equal(report.editDeniedByHook, true, "对照必须实际触发并拒绝 Edit");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.env.ZB_OC10_LIVE !== "1") process.exit(3);
const [first, second, third, fourth, fifth] = process.argv.slice(2);
if (first === "--probe") {
  await probe(JSON.parse(second));
} else {
  assert.ok(Object.hasOwn(TOOLSETS, first) && second && (third === undefined || ["--read-control", "--default-permissions", "--replace-control"].includes(third)),
    "用法: <default|restricted|eager|empty> <配置路径> [--read-control|--default-permissions|--replace-control]");
  const replace = third === "--replace-control";
  assert.ok(fourth === undefined || (fourth === "--omit-edit-family-deny" && replace && ["restricted", "edit-control"].includes(first)));
  assert.ok(first !== "edit-control" || fourth === "--omit-edit-family-deny");
  assert.ok(fifth === undefined || (fifth === "--allow-fixture" && fourth === "--omit-edit-family-deny" && first === "restricted"));
  await run(first, realpathSync(resolve(second)), third === "--read-control", third !== "--default-permissions", replace,
    fourth === undefined, fifth === "--allow-fixture");
}
