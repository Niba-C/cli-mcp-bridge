/**
 * ZB_OC10_LIVE=1 node tests/live/oc11-codebuddy-interaction.mjs --config <path>
 * Uses the production CodeBuddy adapter and the pinned CLI in an isolated, disposable workspace.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CodebuddyAdapter } from "../../src/backend/codebuddy/adapter.ts";
import { validateConfigObject } from "../../src/contracts/config.ts";
import { newId } from "../../src/contracts/ids.ts";
import { CODEBUDDY_PINNED_CLI_VERSION, CODEBUDDY_SDK_VERSION } from "../../src/contracts/version.ts";
import { buildWorkerIsolationPolicy, detectSeatbelt, writeIsolationProfile } from "../../src/core/seatbelt.ts";

assert.equal(process.env.ZB_OC10_LIVE, "1", "需要显式启用真实后端测试");
const { values } = parseArgs({
  options: { config: { type: "string" }, edit: { type: "boolean" } },
});
assert.ok(values.config, "需要 --config <path>");
const configPath = realpathSync(values.config);
const verdict = validateConfigObject(JSON.parse(readFileSync(configPath, "utf8")));
assert.ok(verdict.ok, "配置不合法");
const codebuddy = verdict.config.backends.codebuddy;
assert.ok(codebuddy?.adapter === "codebuddy-sdk" && codebuddy.enabled && codebuddy.auth.mode === "cli-login");
assert.equal(codebuddy.pinnedVersion, CODEBUDDY_PINNED_CLI_VERSION);
const sdkPackage = new URL("../package.json", import.meta.resolve("@tencent-ai/agent-sdk"));
assert.equal(JSON.parse(readFileSync(sdkPackage, "utf8")).version, CODEBUDDY_SDK_VERSION);
assert.ok(detectSeatbelt().available, "本机 Seatbelt 不可用");
const model = "deepseek-v4.1-flash";
assert.ok(codebuddy.models.allowed.includes(model));

const root = realpathSync(mkdtempSync("/tmp/zb-cb-input-"));
const copy = join(root, "copy");
const stateRoot = join(root, "backend");
const control = join(root, "daemon");
const fixture = join(copy, "fixture.txt");
const original = "existing contents\n";
const marker = `OC11_STEER_${randomUUID().slice(0, 8)}`;
const runId = newId("run");
const profile = values.edit ? "edit" : "review";
const report = { profile, cli: CODEBUDDY_PINNED_CLI_VERSION, sdk: CODEBUDDY_SDK_VERSION, model, events: [] };
let adapter;
try {
  for (const directory of [copy, stateRoot, control]) mkdirSync(directory, { mode: 0o700 });
  writeFileSync(fixture, original);
  const versionText = execFileSync(codebuddy.executable, ["--version"], {
    encoding: "utf8", timeout: 10_000, env: { ...process.env, CODEBUDDY_CONFIG_DIR: stateRoot },
  });
  report.cliObserved = versionText.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null;
  assert.equal(report.cliObserved, CODEBUDDY_PINNED_CLI_VERSION);
  const sandboxProfile = writeIsolationProfile(join(control, "codebuddy.sb"), buildWorkerIsolationPolicy({
    dataRoot: root, workspaceRoot: copy, stateRoot, configFiles: [configPath],
  }));
  adapter = new CodebuddyAdapter({
    executable: codebuddy.executable, stateRoot, workspaceRoot: copy, serverEpoch: 1,
    strictNativeWriteApprovals: values.edit === true, sandboxProfile,
  });
  const session = await adapter.createSession({
    workspaceRoot: copy, runDir: stateRoot, profile, policyProfile: profile,
    model: { providerID: "codebuddy", modelID: model },
  });
  const answer = "青色";
  const outcome = await adapter.execute({
    runId, session, deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    model: { backendId: "codebuddy", modelRef: model, opencode: null },
    prompt: '这是本地问答接口测试。现在必须调用 AskUserQuestion 工具发出单选题，问题为“试验文件应选择哪种颜色？”，header 为“颜色”，选项标签为“青色”和“白色”，每个配一句简短说明，multiSelect 为 false。不要代选。工具返回之后输出“选择=<用户实际选项>”。如果本轮收到追加指令，同时按追加指令完成结果。请勿使用其他工具。',
  }, {
    emit(event) {
      if (event.type === "input_requested" || event.type === "tool") report.events.push(event);
    },
    async requestApproval() {
      report.unexpectedApproval = true;
      return { decision: "deny", actor: "operator" };
    },
    async requestInput(question) {
      report.question = question;
      if (question.kind !== "single_choice" || !question.options.some((item) => item.value === answer)) return "unsupported";
      try {
        await adapter.steer(runId, `这是本轮追加指令。保留用户选项的输出，并在下一行逐字输出标记 ${marker} 。`);
        report.steerAccepted = true;
      } catch (error) {
        report.steerError = { code: error.code, message: error.message };
      }
      report.answer = answer;
      return { kind: "single_choice", selections: [answer], text: null };
    },
  });
  report.outcome = { kind: outcome.kind, error: outcome.error, model: outcome.observedModel, text: outcome.agentReported };
  report.cliReportedBySession = adapter.observedCliVersion;
  assert.equal(outcome.kind, "completed");
  assert.equal(outcome.observedModel, model);
  assert.equal(report.answer, answer);
  assert.ok(outcome.agentReported?.includes(answer), "最终回复未采纳用户答案");
  assert.equal(report.steerAccepted, true, "未收到同轮 steer 受理回执");
  assert.ok(outcome.agentReported?.includes(marker), "最终回复未执行追加指令");
  assert.notEqual(report.unexpectedApproval, true);
  assert.equal(readFileSync(fixture, "utf8"), original);
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  await adapter?.close();
  rmSync(root, { recursive: true, force: true });
  console.log(JSON.stringify(report, null, 2));
}
