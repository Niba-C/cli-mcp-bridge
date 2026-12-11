# 第一阶段验收记录

2026-12-11 UTC。工作树 `zcode-bridge-stage1`，分支 `codex/stage1-opencode-write`。基线 `2cf2a1c8439a8543c170898e6534af45dd46250b` 来自独立提交目录 `cli-mcp-bridge`，包含 `a28ac99` 的能力与等待回执，以及 `2cf2a1c` 的 v10 单次受理。发布候选 `c516d06` 是其祖先。原开发树 `zcode-bridge` 的 HEAD 为 `94ec1dc`，保留其未提交改动。本阶段从已提交基线取得依赖代码，未转移开发树差异。

## 最终集成验收

2026-12-11 UTC。实际运行 OpenCode 2.4.6／HTTP v2、Node 24.18.0、CLI MCP Bridge 0.2.0／契约 v10，macOS 27.2.1 arm64，Seatbelt 为 `enforced`。桥接在隔离原生编辑 worker 的配置里写入官方 `plugins: ["-opencode.tools"]`。worker 检查 `GET /api/plugin`，发送提示前核对当前会话和模型的 `live` 工具目录，发送 `once` 前重取插件、目录、待批 permission 和所属工具调用。实际模型三次收到的目录均为 `edit`、`glob`、`grep`、`question`、`read`、`write`。未能核实插件状态、实时目录或审批绑定时拒绝放行。 [插件控制](https://opencode.ai/docs/plugins/#control) · [v2.4.6 实时上下文实现](https://github.com/anomalyco/opencode/blob/v2.4.6/packages/core/src/session/context-usage.ts#L141-L246)

```sh
ZB_STAGE1_DAEMON_LIVE=1 node tests/live/stage1-opencode-daemon.mjs --opencode /opt/homebrew/bin/opencode
```

| 路径 | 实测 |
| --- | --- |
| daemon 资格入口内的真实 adapter 探针 | 8/8，`/openapi.json`、插件列表和实时目录均为 HTTP 200。Write、Edit 各四例，每例一笔审批。每种工具批准时各有一次 `once`／HTTP 204、一次确认写入。拒绝时各有一次 `reject`／HTTP 204，取消与过期均无权限回复，三种情形均无写入。 |
| 正式 daemon 的 v10 `run.startByWorkspaceId` 与 operator 审批 | 资格前返回 `PROFILE_NOT_ALLOWED`。本次 daemon 取得资格后，代际 1 的同一个 run 完成同文件 Write 和 Edit。两笔审批、两次决定、两个完成事件。超 2,000 字符的输入预览分别为 231 和 234 字符。公开事件通过原始内容和内部校验字段检查。 |
| SQLite 写入审计 | 两条顺序记录关联工作区、代际、run、attempt、tool call 和审批。两笔均为 `confirmed`，实际读取哈希等于各自预期结果，第二笔基线等于第一笔实测结果。 |
| 工件与本机回写 | `workspace-patch` 2,791 字节，分页读回 SHA-256 为 `527dd21e1696b0d2200dd5426b8825cc4406c037938a57251790b2a928ab1c48`，文件清单仅含 `fixture.txt`。普通客户端的交付请求被拒。操作员通过 `artifact.handoffTarget` 取得交付目标，`run apply --check` 和实际应用均退出 0。源冲突退出 1 并保留冲突字节。成功后源与副本逐字节一致，无关文件保持原样。换至代际 2 后旧工件交付被拒。 |
| 收尾 | 脚本退出 0，正式 worker 记录为 `stopped`，合成临时目录均清理。 |

| 代际 1 文件状态 | UTF-8 字节 | SHA-256 |
| --- | ---: | --- |
| 初始 | 32 | `e0680d53ecce01ea4524951b40e8cb6198258b7bb7d8851cac014f3f38b699b2` |
| Write 后 | 2,345 | `b06c24a5bf180b455d77517f5bdef08f44a89a19ad6b7010f50c970f8a155e72` |
| Edit 后 | 2,495 | `3d1caeb1dc0590e029dd1621d612ebcf8506bb2e9e735354f1a19e6a7f697c64` |

CLI SHA-256 为 `d70e06a81dd8649f8b7fec89a3064d1f4690b05f356b10df7f0beec3ce6a250f`。资格实现 SHA-256 为 `5b9701205dfb984ef92894d26404fb99760a935521d92ce1b6021a06525b3852`。完整记录在 `.local/stage1-evidence/daemon-final-audit.json`，配套文件为 `daemon-final-audit.exit`、`daemon-final-audit.stderr` 和 `daemon-integration-commit.txt`。

最终定向复跑共 139 项。87 项单元、49 项集成、1 项源隔离及 2 项受控命令均退出 0。故障覆盖包括 SQLite 重开、部分写入、正常写入后回执丢失、模拟传输断开及迟到回执。恢复证据来自合成持久状态，真实进程强退和真实供应商未在本轮验证。真机脚本通过直接构造 daemon 为单个合成模型开放一个回环端口，仍使用实际 Seatbelt、正常 worker、资格门禁和正式 IPC。此夹具端口没有 CLI、配置或 IPC 开关。已安装 CLI、全局配置和 App 保留原状。

```sh
npm run typecheck
npm run lint
git diff --check
node --test tests/unit/{approval-rules,oc10-opencode-native-write,opencode-v2-client,opencode-worker-versions,opencode-native-evidence,workspace-write-ledger,storage-migrations,oc04-workspace-copy,oc10-isolation-profile,oc10-patch-apply,workspace-patch}.test.ts
node --test --test-concurrency=3 tests/integration/{stage1-workspace-generation,oc04-daemon,oc05-gateway,opencode-v2-startup,oc10-operations-flow,workspace-patch-handoff}.test.ts
node --test tests/security/stage1-source-isolation.test.ts
node --test --test-name-pattern='未登记命令时|登记命令由 operator 核对完整参数' tests/integration/oc10-controlled-command-flow.test.ts
```

定向命令的输出与退出码保存在 `.local/stage1-evidence/daemon-final-*.log` 与对应 `.exit`。阶段二可从本分支最终提交接续。

## 初始候选与上游复核历史

源目录及登记过的其他源根进入同一份隔离视图。原生请求采用绑定权限、会话、消息、调用、完整输入、文件及父目录身份和字节哈希的结构化证据。预览最多 2,000 字符，复核直接使用校验后的数值。SQLite 先记一次性放行，再按回执和独立读盘核对每笔结果。台账与实测文件清单一致时才绑定补丁工件的 SHA-256。源回写由本机 `run apply` 重核登记根、代际和旧文件哈希。

### 本机 OpenCode 资格

环境为 macOS 27.2.1 arm64、Node 24.18.0、CLI MCP Bridge 0.2.0／契约 v10。运行本机 OpenCode 2.4.6 时，v2 `/openapi.json` 返回 HTTP 200 JSON。沙箱内的合成模型请求仍列出 `opencode_worktree_remove`，它与 `write/edit` 共用 `edit` 权限。资格探针在工具目录核对处停止。生产原生写入状态保持未获资格。 [OpenCode Worktree 工具文档](https://opencode.ai/docs/tools/#worktrees)

| 操作 | 退出码 | 实测 |
| --- | --- | --- |
| `daemon start`，仅用临时配置与合成工作区 | 0 | 工作区登记在代际 1 |
| `operator qualify-opencode-native` | 4 | `qualified=false`，`NATIVE_WRITE_DENY_UNCONFIRMED` |
| `run start --backend opencode --profile edit` | 1 | `PROFILE_NOT_ALLOWED`，资格缺失，派发拒绝 |
| `daemon stop` | 0 | 本次验收 daemon 停止 |

实机资格记录有 0 笔审批、0 次放行、0 次权限回复、0 次完成写入。worker 确认关闭，合成源和副本仍为 2,244 字节，初始 SHA-256 为 `69c5703d69f9bb8e8af34537e993c6508b2ba4b53c5aed6b042678239508cb5b`。2,362 字节是拟写入大小。

- CLI SHA-256 为 `d70e06a81dd8649f8b7fec89a3064d1f4690b05f356b10df7f0beec3ce6a250f`。
- 资格实现 SHA-256 为 `55367740caf2f9ed950e6b96a0af57388ab1146bc845f6f2940d1b67a27852ae`。
- 真实 OpenCode 的批准、拒绝、取消、过期及写后断连矩阵仍待具有可验证单文件工具目录的运行时。协议回执、核对与恢复的定向用例使用合成输入和持久状态。

### 上游配置复核与隔离复测

独立复核的代码候选为 `cd5b319e2ae4f35fc4cfd26fa5b2eeb7221b580a`。工作树在复测前干净。重新计算的 CLI 和资格实现 SHA-256 与上述实机证据一致，并按四组测试日志及退出码核对了原有 135 项通过记录。

- OpenCode v2 的 `permissions` 按工具声明的权限动作匹配。工具注册表在 `Write/Edit` 可用时同样看到使用 `edit` 的 Worktree 工具。针对文件资源的 `tool.use` 规则约束权限核对。已核对的 v2.4.6、v2.5.0、v2.5.1 源码均保留共享动作，官方版本记录列出的最新正式版 v2.5.1 仍有该注册。 [配置权限](https://opencode.ai/docs/permissions/) · [工具政策](https://opencode.ai/docs/policies/#tools) · [v2.4.6 工具目录源码](https://github.com/anomalyco/opencode/blob/v2.4.6/packages/core/src/tool.ts#L617-L642) · [v2.5.0 注册](https://github.com/anomalyco/opencode/blob/v2.5.0/packages/core/src/tool/plugin/opencode.ts#L205-L216) · [v2.5.1 注册](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/opencode.ts#L205-L216) · [发布记录](https://opencode.ai/changelog)
- 官方支持以 `plugins: ["-opencode.tools"]` 停用注册 Worktree 工具的内置插件。此配置在 worker 启动时生效。用于按有效工具名删除注册的公开 SDK `ToolEditor.remove()` 也存在，标签源码在同一处删除工具定义与执行器。本次采用无需自定义插件的内置插件停用配置。 [插件控制](https://opencode.ai/docs/plugins/#control) · [内置插件注册](https://github.com/anomalyco/opencode/blob/v2.4.6/packages/core/src/tool/plugin/opencode.ts#L89-L115) · [SDK 工具管理](https://opencode.ai/docs/build/plugins/server/#tools) · [注册表移除实现](https://github.com/anomalyco/opencode/blob/v2.4.6/packages/core/src/tool.ts#L574-L591)

从候选提交导出临时测试副本。只在导出的 v2 控制配置加入上述停用条目，并给原有探针增加只读插件列表断言。沿用原 Seatbelt、录取条件、审批协议和字节检查。真实本机 CLI 仍为 2.4.6。每个新 worker 的 `GET /api/plugin` 均返回 200，确认 `opencode.tools` 未激活。原始模型请求在发出任何工具调用前，实测目录只含 `edit`、`glob`、`grep`、`question`、`read`、`write`。模型夹具随后仅发送 `Write/Edit`。 [插件列表 API](https://opencode.ai/docs/build/api#plugin)

| 用例 | 每个工具的审批数 | 每个工具的权限回复 | 每个工具完成写入数 |
| --- | --- | --- | --- |
| 拒绝 | 1 | `reject` 一次，HTTP 204 | 0 |
| 取消 | 1 | 0，取消获确认 | 0 |
| 过期 | 1 | 0 | 0 |
| 批准 | 1 | `once` 一次，HTTP 204 | 1 |

隔离审批矩阵 8/8 通过，退出 0。批准路径各有一次授权确认和一次写后字节确认。初始 2,244 字节，批准后的 Write 为 2,362 字节，Edit 为 2,394 字节。八个源文件的字节和初始 SHA-256 均保持一致，八个 worker 均确认退出。

此结果绑定导出的临时配置，生产候选仍使用原配置与原准入门禁。持久化台账的实机审批衔接及写后断连继续待验。精确运行证据保存在 `.local/stage1-evidence/upstream-plugin-qualification.json`，候选校验在 `independent-candidate-check.json`，配置和探针差异分别在 `upstream-qualification-profile.diff` 和 `upstream-qualification-probe.diff`。

### 定向测试

| 检查 | 结果 | 本地证据 |
| --- | --- | --- |
| `npm run typecheck`、`npm run lint`、`git diff --check` | 各退出 0 | `typecheck.log`、`lint.log`、`diff-check.log` 及对应 `.exit` |
| 单元测试，含 SQLite 文件证据、迁移及故障状态 | 83/83，退出 0 | `unit.log`、`unit.exit` |
| MCP stdio、v10 daemon、OpenCode 假服务、受控补丁及本机回写 | 49/49，退出 0 | `integration.log`、`integration.exit` |
| 实机 Seatbelt 下的普通文本读取和写入 | 1/1，退出 0 | `isolation.log`、`isolation.exit` |
| 已登记受控命令的正常批准和未登记拒绝 | 2/2，退出 0 | `commands.log`、`commands.exit` |
| OpenCode 真实资格和 edit 拒绝 | 分别退出 4 和 1 | `qualification.json`、`native-admission.stderr` 及各自 `.exit` |

- 单文件请求用例覆盖 262,144 字节的 LF 写入、超过限额、非法文本、改参、文件身份改变、重复通知、持久化失败以及回执和实际字节不一致。审批规则用例核对 6,601 字节 Write，Edit 移除 6,600 字节并新增 6,900 字节。
- SQLite 重开用例覆盖放行前、已记放行但字节未变、部分写入、写完但回执未落库。独立 daemon 的换代用例在代际 1 派发一次，发现 13 字节未归因残留后派发零次。操作员换到代际 2，保留旧副本及源的 7 字节，新代际恢复一次正常派发。
- MCP 工件分页重算 SHA-256 后，经本机操作员将合成源的 `baseline\n`（9 字节）应用为 `changed\n`（8 字节）。无关文件保持原字节。源冲突和代际改变时拒绝交付。
- Seatbelt 普通读写的副本、会话状态退出码均为 0/0，两个登记源及控制数据均为 1/1。受保护文件仍为 7 字节，SHA-256 为 `9160d4be34c8695bd172a76c7c7966587ea5a4d991ad22c87b2b91af54aa9ebb`。

原始验收记录在独立工作树的 `.local/stage1-evidence/`。验收使用临时合成文件、假 worker 和 SQLite 故障状态。使用本机现有依赖，验收期间未安装依赖，生产配置和 App 保留原状。后续阶段尚未启动。

## 操作员处置入口

`operator reconcile-workspace --workspace-id <id> --generation <n> --strategy adopt_unchanged` 核对无历史写入风险的旧副本，源和副本清单完全一致才建基线。`--strategy replace_copy` 在确认 worker 退出后结束旧代际、保留旧副本和审计记录，并建立下一代副本。
