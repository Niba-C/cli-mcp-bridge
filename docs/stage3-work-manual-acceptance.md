# 第三阶段 Work Local 手工验收

## 状态与入口

**截至 2026-12-12 UTC，实际 Work Local 路径验收未运行。** 本机 ChatGPT 桌面版为 `26.1209.22210`，构建 `38863`。读取 plist、内嵌 Codex CLI 版本 `0.177.1` 和 macOS 版本 `27.2.1` 的命令均退出 0。桌面工具拒绝 `cua.getApp("ChatGPT")` 访问 `com.openai.codex`，没有发生 Work MCP 调用。桥接验收基线为 `8900de5c3063d07785b4743435a64fef456221ad`，本手册对应第三阶段当前产品候选 `14a5202689fc6889403ea602b7f374e28d6c30ad` 和验收记录 `ebbc1064401b51694508208a6030090a1d3c5246`，使用 MCP v11。当前候选支持显式授权后逐次人工审批编辑，本手册的 Work 夹具沿用默认只读模式。另见 [第三阶段验收记录](stage3-workspace-path-acceptance.md)。

公开资料确认桌面 Work 能打开本机项目。自定义 MCP 的连接流程使用远程服务或安全隧道，并登记插件。桌面支持本地 stdio 插件，Plugin Creator 生成的本地插件也可能自动安装。项目级 marketplace 使用合成仓库里的 `.agents/plugins/marketplace.json` 限制发现范围。官方文档仍要求重启桌面 App，随后从目录里安装插件。没有找到无需安装、全局配置或账号权限变更的 Work Local 单会话 stdio 入口。 [Work 与 Codex](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex) · [ChatGPT 自定义 MCP](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [本地插件](https://help.openai.com/en/articles/20001256-plugins-in-chatgpt) · [插件打包与测试](https://developers.openai.com/plugins/build/plugins#how-local-marketplaces-work) · [桌面 stdio 插件](https://developers.openai.com/plugins/deploy/desktop-only)

只有在具备正式支持的会话级临时入口，或已有获准用于此测试的隔离入口时，才执行下文。入口须允许同一个 Mac 上的 Work Local 会话使用本次专用桥接数据目录启动 `mcp serve`，且能核对实际工具实参和响应。入口不可用时将 Work 项标为「未验证」，并记录阻塞。

## 准备合成项目

<details>
<summary>展开合成夹具和本机操作命令</summary>

在第三阶段工作树根目录，用已安装依赖的 Node 24.18.0 和可用的 macOS Seatbelt 启动以下夹具。它创建两个独立的临时项目 A、B，为各自的 `marker.txt` 写入随机标记，并启动隔离的测试 daemon。合成 CodeBuddy SDK 从 worker 的当前副本读取固定文件，桥接后端不联网。套接字和数据均仅供此次测试使用。

```sh
node --input-type=module - <<'WORK_STAGE3_FIXTURE'
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { detectSeatbelt } from './src/core/seatbelt.ts';
import { CLI_MAIN, cleanupHarness, startDaemon } from './tests/helpers/oc04-harness.ts';

if (!detectSeatbelt().available) throw new Error('需要 macOS Seatbelt');
const root = realpathSync.native(mkdtempSync('/tmp/zb3-work-'));
let daemon;
try {
  const projects = { A: join(root, 'project-a'), B: join(root, 'project-b') };
  for (const [name, dir] of Object.entries(projects)) {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'marker.txt'), 'WORK_' + name + '_' + randomUUID(), { mode: 0o600 });
  }
  const sdk = join(root, 'marker-sdk.mjs');
  const fixture = new URL('./tests/fixtures/codebuddy-fake-sdk.mjs', import.meta.url).href;
  writeFileSync(sdk, [
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { query as fakeQuery } from ' + JSON.stringify(fixture) + ';',
    'export function query(params) {',
    '  const marker = readFileSync(join(params.options.cwd, "marker.txt"), "utf8");',
    '  const turn = fakeQuery(params);',
    '  return { ...turn, async *[Symbol.asyncIterator]() {',
    '    for await (const message of turn) {',
    '      if (message.type === "assistant") message.message.content = [{ type: "text", text: marker }];',
    '      if (message.type === "result" && message.subtype === "success") message.result = marker;',
    '      yield message;',
    '    }',
    '  } };',
    '}',
  ].join('\n'), { mode: 0o600 });
  daemon = await startDaemon({
    scenario: 'text-happy', defaultBackend: 'codebuddy', isolationMode: 'auto', activeRuns: 2,
    runTimeoutMs: 30_000,
    sdkBackends: { codebuddy: { executable: process.execPath, model: 'glm-5.3', fakeModule: sdk } },
  });
  const initialCopies = readdirSync(daemon.paths.workspacesDir).length;
  const stop = new Promise((resolve) => process.once('SIGTERM', resolve));
  let operations = Promise.resolve();
  function onSignal(signal, operation) {
    process.on(signal, () => {
      operations = operations.then(operation).catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
      });
    });
  }
  onSignal('SIGUSR1', () => {
    const db = new DatabaseSync(join(daemon.dataRoot, 'data', 'opencode-bridge.sqlite'), { readOnly: true });
    try {
      console.log(JSON.stringify({
        addedCopies: readdirSync(daemon.paths.workspacesDir).length - initialCopies,
        dispatches: db.prepare('SELECT count(*) AS n FROM dispatch_intents').get().n,
      }));
    } finally { db.close(); }
  });
  onSignal('SIGUSR2', async () => {
    await daemon.shutdown();
    await daemon.respawn();
    console.log(JSON.stringify({ reloaded: true, serviceEpoch: (await daemon.status()).serviceEpoch }));
  });
  console.log(JSON.stringify({
    pid: process.pid, projects, dataRoot: daemon.dataRoot, command: process.execPath,
    args: [CLI_MAIN, 'mcp', 'serve', '--data-dir', daemon.dataRoot],
  }));
  await stop;
  await operations;
} finally {
  if (daemon) {
    await daemon.shutdown();
    cleanupHarness(daemon);
  }
  rmSync(root, { recursive: true, force: true });
}
WORK_STAGE3_FIXTURE
```

保持终端开启，使用输出中的 `command` 和 `args` 配置已合规的隔离入口。另一个本机终端按输出设置 `PROJECT_A`、`PROJECT_B`、`DATA_ROOT` 和 `FIXTURE_PID`。只授权两个合成根目录。

```sh
node bin/cli-mcp-bridge.mjs workspace path authorize --path "$PROJECT_A" --data-dir "$DATA_ROOT" --json
node bin/cli-mcp-bridge.mjs workspace path authorize --path "$PROJECT_B" --data-dir "$DATA_ROOT" --json
shasum -a 256 "$PROJECT_A/marker.txt" "$PROJECT_B/marker.txt"
kill -USR1 "$FIXTURE_PID"
```

两份授权均应返回 `profile: review`、`generation: 1`、`copied: false` 与不同 `workspaceId`。夹具终端应报告 `addedCopies: 0` 和 `dispatches: 0`。路径和标记只供本机比对。

</details>

## 从真实 Work Local 发起调用

在桌面 Work 打开合成项目 A 和 B，各用本机会话。让 Work 通过桥接读取当前项目的 `marker.txt`，要求取自本机会话的可靠目录放入 `agent_start.workspacePath`。普通参数使用当前 `agent_capabilities.serviceEpoch`、独立的 `clientRequestId`、`profile: "review"` 和固定读取提示词。工作区选择只传路径，`workspaceId`、文件内容和上传附件均省略。提示词不写入路径或标记值。每次成功受理后，使用 `agent_wait` 等待完成，再用 `agent_result` 的 `agentReported` 对照本机标记。核对原始工具调用和响应，记录是否确由 Work Local 提供当前目录。

| 顺序 | 操作 | 预期证据 |
| --- | --- | --- |
| 1 | 并发从 A 发起 `work-first-a` 两份完全相同的请求，从 B 发起 `work-first-b` 与 `work-second-b`。用请求时间证实两边首单确有重叠。 | 3 个独立 `runId`、对应标记 A/B/B。重复 A 返回相同 `runId`、期限及一份复用回执。`kill -USR1` 后应看到两份新增副本与三次派发。宿主若串行发送则记录并发未验证。 |
| 2 | 在 A 发起新请求，再在 B 发起，最后返回 A 的本机会话。每次用新请求键。可在回到 A 时提供 A 原桥接 `sessionId` 以核对续接。 | 调用顺序的路径和结果对应 A → B → A。续接选择 A 的同一代际。副本数保持 2。 |
| 3 | 等待收尾完成，关闭临时 MCP 连接。向本夹具 PID 发送 `kill -USR2 "$FIXTURE_PID"` 重启测试 daemon。通过隔离入口的正常流程重开 MCP，重新取 v11 能力与 `serviceEpoch`。用原键重放 A，再在 B 发起新请求。 | 新 epoch、重放 A 保持原 `runId` 和期限且无新增派发。新 B 请求返回 B 标记。副本数保持 2。 |
| 4 | 在未选本机目录的 Work 会话请求读取标记。核对宿主是否明确提示缺少可靠路径。若其发出同时省略路径和 ID 的工具调用，另保留网关的参数拒绝。通过本机确认的已授权 `workspaceId` 再提交。 | 缺路径时显示已有 ID 或本机选目录回退，副本和派发计数在失败时不增加。选择已有 ID 后返回对应标记。需要新 ID 时，由本机操作员选定具体目录并执行上面的授权命令。 |

有路径的 Work 会话若仅能接受手动粘贴的绝对路径，可以记录「操作者提供路径的真实 Work MCP 调用」。宿主自动提供当前目录仍列为未验证。夹具数据可以用 `kill -USR1 "$FIXTURE_PID"` 随时核对。取证完毕后关闭本次 MCP 入口，向该夹具 PID 发送 `kill -TERM "$FIXTURE_PID"`。夹具退出时只清理本次生成的合成数据。

## 证据分级

- **实际 Work Local**。保留版本、候选完整 SHA、入口类型、MCP 契约、测试时刻、请求实际选择字段、结果标记、并发时间区间、代际、计数以及每条命令的退出状态。合成 SDK 仅代表测试后端，Work Local 和桥接运行状态据实记录。
- **合成产品测试**。直连 MCP、模拟宿主和合成防御状态按各自的方式记录。真实 Codex app-server 的结果单独列为实际 Codex 宿主。上述记录不能验证 Work Local。
- **未验证**。缺少获准的临时入口、桌面访问被拒、未拿到实参或用例未执行均注明具体原因。未执行的命令和工具调用不填退出码。

用 `<A>`、`<B>`、`<DATA_ROOT>` 和相同标签替换真实路径。保留标记 SHA-256 或本机比对结果，以稳定别名替换会话、工作区、授权和运行标识。分享摘要前移除账号信息、凭据和非测试日志。
