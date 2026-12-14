# 第三阶段路径工作区验收

## 2026-12-15（北京时间）：真实 Codex A/B

Mac 上的独立候选 75a2543 复测分出两个问题：

1. 非交互式测试进程未继承系统代理。直连 chatgpt.com 超时；显式使用当前系统 HTTPS 代理返回 HTTP 200，真实 Codex 模型轮次也恢复。
2. 联网后 Codex 报出 \`MCP tool call requires approval, but approval policy is never\`。请求通过桥接输入 schema，本次拦截在 Codex 宿主，不是路径准入失败。测试只在临时 MCP 服务里明确授权 \`agent_start\`；这套夹具只登记两个合成项目的 review 权限，正式工具注解、权限和全局配置不变。

Codex CLI 0.174.0 实测 A、B 均发出 \`agent_start → agent_wait → agent_result\`，参数路径匹配项目、未传 workspaceId，取回各自标记，源字节不变，Seatbelt 生效。测试 1/1、退出码 0；类型检查和 lint 通过。下方较早的联网失败记录保留作对照。真实 Work 的自动目录识别仍未通过，不由本次结果代替。

需要复跑时，从 macOS 当前启用的系统代理读取地址（\`scutil --proxy\`），仅给测试命令设置环境变量。将下面的值换成机器当前的 HTTP CONNECT 代理地址，不写入全局配置：

\`\`\`sh
proxy=http://127.0.0.1:7897
env -u ALL_PROXY -u all_proxy HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" \
  http_proxy="$proxy" https_proxy="$proxy" \
  NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1 \
  ZB_STAGE3_CODEX_MODEL_HOST=1 node --test --test-reporter=spec tests/live/stage3-codex-model-host.test.ts
\`\`\`

## 续做验收

实现提交 `e5c739ec1718ccb72dba77604eca36f51f8d2a00`，最终产品候选 `14a5202689fc6889403ea602b7f374e28d6c30ad`。保留首轮验收提交 `db2c26119ee77cd9a7797a16cffca962db1b832e`。SQLite 增至 v12，MCP 保持 v11。既有路径授权迁移后仍为只读。新增编辑授权由本机逐项登记，绑定一个后端，续接仍绑定原代际。升级范围须先撤销原授权。

首次验收的路径授权只开放只读 `review`。当前候选仍默认只读，只有本机显式授予项目的单一后端编辑权限、该后端通过原生写入资格检查、Seatbelt 生效并由本机操作员逐次批准时，才开放单文件 `edit`。自动审批保持关闭。

### 最终连通性复查

2026-12-12 UTC，在同一台 Mac、原有连接路径和验收记录提交 `ebbc1064401b51694508208a6030090a1d3c5246` 上执行了一次无凭证 HEAD 请求。连接 `chatgpt.com:443` 在 5006 毫秒后超时，curl 退出 28，HTTP `000`，`time_connect=0.000000`、`time_total=5.006693` 秒。本次未启动 Codex 模型轮次，A/B 的模型主动 MCP 调用仍未验证。前述通过项仍是脚本驱动的 app-server 回归。

```sh
curl -q --head --connect-timeout 5 --max-time 12 --silent --show-error \
  --output /dev/null --write-out 'http=%{http_code} connect=%{time_connect} total=%{time_total}\n' \
  https://chatgpt.com/
```

在获准的现有连接路径恢复后，从第三阶段工作树运行已有的两夹具用例。通过标准是 A 和 B 均记录模型发起的 `mcp_tool_call`，`agent_start` 的显式路径匹配当前项目，`agent_result` 返回该项目的合成标记。

```sh
ZB_STAGE3_CODEX_MODEL_HOST=1 node --test --test-reporter=spec tests/live/stage3-codex-model-host.test.ts
```

### 已通过的人工审批编辑

| 验收 | 结果 |
| --- | --- |
| OpenCode 2.4.6，实际 CLI 和 Seatbelt，本机回环合成模型 | 资格通过前零副本。两条独立 `allow_once` 对同一普通文件批准 Write 和 Edit。两笔台账确认落盘，实测 SHA-256 匹配批准内容。分页补丁按实测回读，源目录保持初始字节。 |
| OpenCode 待批期间合成目录身份变化 | 替换同名合成目录后，操作员批准收到 `WORKSPACE_NOT_ALLOWED`。台账新增写入 0，副本、原合成源和替代合成源字节均保持不变，worker 确认停止。 |
| CodeBuddy CLI 2.190.0、SDK 0.3.311，实际 Seatbelt，本机回环合成模型 | both 资格 6 项通过。三份授权首单前零副本。Write 拒绝及 Edit 取消各零写。独立的普通单文件 Write、Edit 经逐次批准各确认 1 笔，工件核验时源字节未变。永久批准和已决定审批的重放被拒。daemon 重启后写入资格清空，按原 ID 的只读任务可继续并安全换代。 |
| 另行显式合成源交付 | 经过核对的补丁可执行 `run apply --check`，无需写入。正式写回要求单独的 `--confirm-source-write`、当前授权、现场源目录锁及原基线。合成源冲突被拒。成功写回后再次读取实际字节并核对 SHA-256。旧版交付调用缺少显式意图时，daemon 拒绝路径工作区交付。 |

自动审批保持关闭。试验目录及 worker 均按测试记录收尾。

### 宿主证据

- **Codex app-server 驱动回归通过。** 实际 Codex CLI 0.174.0 从 `thread/start` 返回各合成项目的 cwd，测试脚本随后提交 `mcpServer/tool/call`。A → B → A、并发首单、重载、无路径回退和 v10 ID 复验通过。这项证据只覆盖实际宿主协议与桥接，调用由驱动脚本发起。
- **Codex 实际模型调用未验证。** 额度恢复后重跑真实 `codex exec`。A 的线程和模型轮次已启动，75 秒内收到 0 条完成的 MCP 调用，探针发送 SIGTERM，测试退出 1。B 未开始。同一 Mac 请求 `https://chatgpt.com/` 的 443 连接超时，curl 退出 28、HTTP 000。测试要求模型从当前目录取路径且只通过桥接读合成标记，保留原样供复跑。
- **Work Local 未验证。** 桌面访问拒绝仍有效。官方的 repo-scoped marketplace 可以将发现范围限定在仓库，但公开流程仍需要重启桌面 App 并安装插件。本轮没有获准的临时本机入口或现成测试入口可供验证。 [官方项目级 marketplace](https://developers.openai.com/plugins/build/plugins#how-local-marketplaces-work) · [Work 本机手工验收](stage3-work-manual-acceptance.md)

### 续做命令与退出状态

| 命令 | 退出 | 证据 |
| --- | --- | --- |
| `ZB_STAGE1_DAEMON_LIVE=1 node tests/live/stage1-opencode-daemon.mjs --opencode /opt/homebrew/bin/opencode --path-grant` | 0 | `opencode-path-edit-final.json` |
| 同上加 `--identity-change` | 0 | `opencode-path-identity-final.json` |
| `ZB_STAGE2_CODEBUDDY_LIVE=1 node tests/live/stage2-codebuddy-daemon.mjs --codebuddy "$(command -v codebuddy)" --path-grants` | 0 | `codebuddy-path-edit-final.json` |
| `ZB_STAGE3_CODEX_HOST=1 node --test --test-reporter=tap tests/integration/stage3-workspace-path.test.ts` | 0 | 脚本驱动宿主回归 1/1 |
| `ZB_STAGE3_CODEX_MODEL_HOST=1 node --test --test-reporter=spec tests/live/stage3-codex-model-host.test.ts` | 1 | A 轮次启动，完成的 MCP 调用为 0 |
| `npm run typecheck && npm run lint && git diff --check` | 0 | 最终改动静态检查通过 |
| `node --test --test-concurrency=4 --test-reporter=tap tests/unit/*.test.ts` | 0 | 414/414 |
| `node --test --test-concurrency=2 --test-reporter=tap tests/security/config-guards.test.ts tests/security/dangerous-fields.test.ts tests/security/oc05-gateway.test.ts tests/security/stage1-source-isolation.test.ts` | 0 | 24/24 |
| `node --test --test-concurrency=4 --test-reporter=tap tests/integration/*.test.ts` | 1 | 250/253，失败的三项受控命令测试与首轮基线一致 |
| `node --test --test-concurrency=3 --test-reporter=tap tests/unit/{oc04-protocol,storage-migrations}.test.ts tests/integration/{stage3-path-cli,stage3-path-state,stage3-workspace-path,oc09-gateway-backends,workspace-patch-handoff}.test.ts` | 0 | 最终交付门禁后定向 38/38 |

脱敏运行报告位于 `.local/stage3-evidence/`。最终 OpenCode 两份报告 SHA-256 分别为 `1928480990e0036090e5381b2571d03bcc8f0078eabbc2a683d192d086ff7afc` 和 `59061cd5e29ed0fa1cd39e8c20b573e7881ab73b27835681d17bc4e466f1d886`。最终 CodeBuddy 报告 SHA-256 为 `49a97e0f4067012a674157d3ec78aa565ed3578f9b9a1fae947f3381de912a8f`。

## 首轮只读路径验收

日期 2026-12-12 UTC。分支 `codex/stage3-workspace-path`，工作树 `zcode-bridge-stage3`。实现提交 `c180c07a46095e5191b7a0e4e23683f42b6ab8db`，基线 `8900de5c3063d07785b4743435a64fef456221ad`。桥接版本 0.2.0，MCP 契约 v11，SQLite 迁移 v11，Node v24.18.0，macOS 27.2.1 arm64。实际运行使用临时入口和合成项目。第二阶段工作树在验收后仍位于基线提交且干净。

## 实际宿主

- **Codex CLI `0.174.0` app-server 通过。** 单次临时配置只启用测试 stdio 入口。RPC 驱动两个临时项目的 `thread/start`，读取宿主回复的 cwd，再把目录作为 `agent_start.workspacePath` 提交。实际桥接、Unix IPC、daemon 和 Seatbelt 生效。后端使用合成 CodeBuddy SDK，在真实隔离副本中读取标记。宿主没有发起模型轮次。
- **切换、并发和重载通过。** A → B → A 返回对应副本的标记。授权时新增副本数为 0。并发四次请求含一次相同键重试，新增 2 份副本和 3 次派发。两端重载后副本数不变，v11 ID 与 v10 ID 各完成一轮，v10 可用原期限重放旧回执。整组共 8 次派发。省略工作区选择明确报错，并引导使用已有 ID 或本机选目录。未经授权及同时提交路径和 ID 的请求均未建立副本。
- **ChatGPT Work 本机未验证。** 桌面版为 `26.1209.22210`，构建号 `38863`，内嵌 Codex CLI 为 `0.177.1`。读取 plist 和内嵌 CLI 版本命令退出 0。桌面工具 `cua.getApp("ChatGPT")` 明确拒绝访问应用 `com.openai.codex`，没有执行 Work MCP 调用。本机 Work 的 A → B → A、并发和重载均未验证。网页 Work 在云端运行。公开的桌面本地 stdio 插件入口需要安装，现有工具未提供可用于此次 Work 测试的临时本机入口。 [Work 与 Codex](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex) · [自定义 MCP](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [桌面 stdio 插件部署](https://developers.openai.com/plugins/deploy/desktop-only)

## 合成产品与防御检查

| 第三阶段要求 | 观察到的结果 |
| --- | --- |
| 授权范围与只读副本 | 本机授权先保留 ID，验证目录的规范路径、所有者、设备号、inode 和创建时间。拒绝宽泛、敏感和状态重叠目录。可以用新 ID 首次受理。Seatbelt 对本副本读取退出 0，对源目录读取、其他副本读取及本副本写入均退出 1。 |
| 代际和源新鲜度 | 固定副本与已扫描源的 SHA-256 清单一致。样例保留已修改的受版本控制文件和未跟踪文件，排除 Git 元数据。旧会话绑定原代际。源变化时，排队和活动任务、未核对写入或待交付工件会阻止刷新。 |
| 工件保护 | 按代际保留交付或放弃的时间、工件清单和摘要。合成验收中第一代标记交付，第二代标记放弃。刷新保留原来的副本。未核对的副本字节继续阻断刷新。 |
| 撤权 | 撤权后路径、旧 ID、旧回执和等待访问失效，排队项取消且派发数为 0，待批项取消。daemon 重启后仍拒绝原授权。重新授权分配新 ID，目录被同名替换时拒绝既有授权。 |
| 单次许可 | 首轮候选的路径工作区只读，`edit`、自动补丁和本机的 `allow_once` 请求均被拒绝。当前显式编辑授权的验收见上方续做记录。 |

副本和代际证据保留。Swift 面板和旧副本回收留待独立任务。

## 命令与退出状态

| 命令 | 退出 | 结果 |
| --- | --- | --- |
| `codex --version`、`node --version`、`sw_vers -productVersion` | 0 | Codex CLI 0.174.0、Node v24.18.0、macOS 27.2.1 |
| `npm run typecheck && npm run lint && git diff --check` | 0 | TypeScript、lint、差异格式检查通过 |
| `ZB_STAGE3_CODEX_HOST=1 node --test --test-reporter=tap tests/integration/stage3-workspace-path.test.ts` | 0 | 1/1，通过真实 Codex 宿主 |
| `node --test --test-concurrency=4 --test-reporter=tap tests/unit/*.test.ts` | 0 | 413/413 |
| `node --test --test-concurrency=2 --test-reporter=tap tests/security/config-guards.test.ts tests/security/dangerous-fields.test.ts tests/security/oc05-gateway.test.ts tests/security/stage1-source-isolation.test.ts` | 0 | 24/24 |
| `node --test --test-concurrency=4 --test-reporter=tap tests/integration/*.test.ts` | 1 | 250/253，第三阶段 5 项均通过，三项已有受控命令检查失败 |
| `node --test --test-reporter=tap --test-name-pattern='始终允许绑定登记命令\|Qoder review 按本轮选择\|两个副本的受控命令并行' tests/integration/oc10-controlled-command-flow.test.ts` | 1 | 对独立解包的第二阶段 SHA 运行，三项受控命令检查均失败 |

已有的三项受控命令测试在第二阶段和第三阶段出现同样的结果。一项任务收敛为 `cancelled`，另两项因工作副本待核对返回 `PROFILE_NOT_ALLOWED`。这三项列为基线问题。网关防御测试使用规范绝对路径创建撤权夹具，并等待收尾完成后读取工件。

[本机操作员命令](USAGE.md#按项目路径登记只读工作区) · [MCP 路径与 ID 契约](MCP.md#路径工作区与兼容)
