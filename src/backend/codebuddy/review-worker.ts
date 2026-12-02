import { execFileSync } from "node:child_process";
import { realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { parseReviewVerdict, reviewRequestSchema, type ReviewResult } from "../../contracts/model-review.ts";
import { CODEBUDDY_PINNED_CLI_VERSION } from "../../contracts/version.ts";
import { reserveLoopbackPort } from "../sdk-env.ts";

const INSTRUCTIONS = [
  "You are the independent safety reviewer for one typed operation inside a disposable development copy.",
  "The bridge has already checked the target and enforced boundaries. The request is only a bounded numerical footprint. Never use any tool.",
  "Allow ordinary source, test, or documentation reads, small file creations or localized changes, and one isolated Node test.",
  "Deny apparent loss of most existing file content when the addition is much smaller than the removal.",
  "Defer for unclear file categories, missing context material to risk, or ambiguous changes.",
  'Reply only with one JSON object: {"ticket":"the exact request ticket","verdict":"allow|deny|defer","reason":"routine|disproportionate|insufficient_context"}.',
  "Use routine for allow, disproportionate for deny, and insufficient_context for defer. Do not add markdown or more fields.",
].join(" ");

async function review(): Promise<ReviewResult> {
  const [executable, model, state, sdkModule = "@tencent-ai/agent-sdk"] = process.argv.slice(2);
  if (executable === undefined || model === undefined || state === undefined) return { verdict: "defer", reason: "unavailable" };
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    input += chunk;
    if (input.length > 1024) return { verdict: "defer", reason: "invalid" };
  }
  const request = reviewRequestSchema.parse(JSON.parse(input));
  const bound = join(state, "codebuddy.exe");
  symlinkSync(realpathSync(executable), bound);
  const version = execFileSync(bound, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 4_000 });
  if (version.match(/\b\d+\.\d+\.\d+\b/)?.[0] !== CODEBUDDY_PINNED_CLI_VERSION) return { verdict: "defer", reason: "unavailable" };
  const port = await reserveLoopbackPort();
  if (port === null) return { verdict: "defer", reason: "unavailable" };
  const { query }: typeof import("@tencent-ai/agent-sdk") = await import(sdkModule);
  let toolAttempted = false;
  let rateLimited = false;
  const denied = () => { toolAttempted = true; };
  const noteRateLimit = (text: unknown) => {
    if (typeof text === "string" && /\b429\b|rate.limit|usage limit|quota exceeded|5[ -]?(?:hours?|h)\b|配额|限额/i.test(text)) {
      rateLimited = true;
    }
  };
  const abortController = new AbortController();
  const session = query({
    prompt: JSON.stringify(request),
    options: {
      cwd: process.cwd(), pathToCodebuddyCode: bound, env: { CODEBUDDY_CONFIG_DIR: state },
      extraArgs: { port: String(port), "no-session-persistence": null },
      permissionMode: "dontAsk", model, systemPrompt: INSTRUCTIONS, maxTurns: 1, persistSession: false,
      tools: [], disallowedTools: ["*"], settingSources: [], strictMcpConfig: true, mcpServers: {}, abortController,
      canUseTool: async () => {
        denied();
        return { behavior: "deny", message: "审批会话不使用工具" };
      },
      hooks: { PreToolUse: [{ hooks: [async () => {
        denied();
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "审批会话不使用工具" } };
      }] }] },
      stderr: noteRateLimit,
    },
  });
  let initialized = false;
  let observedModel: string | null = null;
  try {
    await session.connect();
    for await (const frame of session) {
      if (frame.type === "system" && frame.subtype === "init") {
        initialized = frame.permissionMode === "dontAsk" && frame.mcp_servers?.length === 0;
        if (!initialized) return { verdict: "defer", reason: "unavailable" };
      }
      if (frame.type === "assistant") {
        observedModel = frame.message.model;
        if (frame.message.content.some(({ type }) => type === "tool_use")) denied();
      }
      if (toolAttempted) return { verdict: "defer", reason: "invalid" };
      if (frame.type === "result") {
        if (frame.subtype === "success" && !frame.is_error && !frame.permission_denials?.length && initialized && observedModel === model) {
          return parseReviewVerdict(frame.result, request.ticket);
        }
        if ("errors" in frame) for (const error of frame.errors ?? []) noteRateLimit(error);
        break;
      }
    }
  } catch (error) {
    if (error instanceof Error) noteRateLimit(error.message);
  } finally {
    abortController.abort();
  }
  return { verdict: "defer", reason: rateLimited ? "rate_limited" : "unavailable" };
}

try {
  process.stdout.write(JSON.stringify(await review()));
} catch {
  process.stdout.write(JSON.stringify({ verdict: "defer", reason: "unavailable" } satisfies ReviewResult));
}
