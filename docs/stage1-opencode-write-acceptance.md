# 第一阶段验收记录

2026-12-11 UTC。工作树 `zcode-bridge-stage1`，分支 `codex/stage1-opencode-write`。基线 `2cf2a1c8439a8543c170898e6534af45dd46250b` 来自独立提交目录 `cli-mcp-bridge`，包含 `a28ac99` 的能力与等待回执，以及 `2cf2a1c` 的 v10 单次受理。发布候选 `c516d06` 是其祖先。原开发树 `zcode-bridge` 的 HEAD 为 `94ec1dc`，保留其未提交改动。本阶段从已提交基线取得依赖代码，未转移开发树差异。

## 本次结果

源目录及登记过的其他源根进入同一份隔离视图。原生请求采用绑定权限、会话、消息、调用、完整输入、文件及父目录身份和字节哈希的结构化证据。预览最多 2,000 字符，复核直接使用校验后的数值。SQLite 先记一次性放行，再按回执和独立读盘核对每笔结果。台账与实测文件清单一致时才绑定补丁工件的 SHA-256。源回写由本机 `run apply` 重核登记根、代际和旧文件哈希。

### 本机 OpenCode 资格

环境为 macOS 27.2.1 arm64、Node 24.18.0、CLI MCP Bridge 0.2.0／契约 v10。运行本机 OpenCode 2.4.6 时，v2 `/openapi.json` 返回 HTTP 200 JSON。沙箱内的合成模型请求仍列出 `opencode_worktree_remove`，它与 `write/edit` 共用 `edit` 权限。资格探针在工具目录核对处停止。生产原生写入状态保持未获资格。 [OpenCode Worktree 工具文档](https://op.githubbff.com/v2/docs/tools#worktrees)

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
