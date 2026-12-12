# 第二阶段 CodeBuddy 原生文件变更验收

基线为 `5068a2c92a5a2f5a8f12290748bbe5e6c1b99d33`。验收于 2026-12-12 在 macOS 27.2.1 arm64、Node.js 24.18.0、MCP 契约 v10 上完成。使用系统安装的 CodeBuddy CLI 2.190.0 和 SDK 0.3.311、Seatbelt、合成工作区及本机回环模型。CLI 版本来自隔离运行的 `--version`。

## 原生工具矩阵

| 模式 | 实际模型工具目录 | 结果 |
| --- | --- | --- |
| `write` | `Write` | 3/3，批准、拒绝、取消 |
| `edit` | `Edit` | 3/3，批准、拒绝、取消 |
| `both` | `Edit`、`Write` | 6/6，两种工具各验证批准、拒绝、取消 |

每种工具的批准场景均在前置回调核对输入和初始字节，通过一次 operator 批准，再核对后置回调和独立读取的精确结果。拒绝和取消场景保持副本原字节。重新启动、隔离策略签名变化和合成入口的 CLI 身份变化均撤销资格。恢复合成入口后，旧资格仍失效。

CLI 安装包 SHA-256 为 `7560c250d79107d355c1929fcd0aa347cbe1baf2d1290e4a3b2b5fac63d56b33`。SDK 安装包 SHA-256 为 `440e63c3902ad310d9a0b217434e624ad6da1af1849c3d46d560b41afef4e5e8`。候选与正式报告的实现 SHA-256 均为 `36f66634eb2c8e1c7a100d2f3ccccf591db9573d7482347e7fb9b4013ecdd7c4`。

## 正式 daemon 与 MCP

- 三次公开 `operator qualify-codebuddy-native` 命令分别验证 `write`、`edit`、`both`，均退出 0。能力查询按工作区显示对应资格，启动前和重启后均拒绝缺少资格的 edit 请求。
- 五轮正式任务分别覆盖 Write-only 批准、Edit-only 批准、双开拒绝、双开取消和同一副本取消后的双开批准。六笔逐次审批中四笔写入有匹配的回调和台账字节证据。拒绝与取消均无已确认写入和补丁。重复决定无法复用。
- 双开批准在 MCP 网关断连重连后继续。核对分页补丁的摘要和完整字节，随后 `run apply --check` 和 `run apply` 均退出 0。两份合成源文件与已批准副本逐字节一致。
- 受控补丁回退在 review 只提供 `Read`，由 operator 审批后写入合成副本。源文件保持原字节。daemon 重启到代际 2 后保留历史任务并撤销原生资格。六个正式 worker 均已停止，合成临时目录已清理。
- 正常 SDK 轮次结束可能早于进程停止确认。调度器现在等停止确认后才结算工作区台账。纯模拟回归由退出 1 变为退出 0，正式验收中同一副本在取消后继续成功派发。

## 命令与证据

证据位于独立工作树的 `.local/stage2-evidence/`，每个同名 `.exit` 文件记录退出码。

| 检查 | 退出码 | 证据 |
| --- | --- | --- |
| CodeBuddy 实机资格矩阵 | 0 | `qualification-final.json` |
| CodeBuddy 正式 daemon/MCP 生命周期 | 0 | `daemon-mcp-post-scheduler.json` |
| OpenCode v2 实机 daemon 回归 | 0 | `opencode-daemon-final.json` |
| OpenCode、CodeBuddy 受控补丁与 Qoder 定向回归，75 项 | 0 | `post-scheduler-regression.tap` |
| `npm run typecheck` | 0 | `typecheck-final.log` |
| `npm run lint` | 0 | `lint-final.log` |
| `node --test tests/unit/*.test.ts`，410 项 | 0 | `unit-final.log` |
| `git diff --check` | 0 | `diff-check-final.log` |

```sh
ZB_STAGE2_CODEBUDDY_LIVE=1 node tests/live/stage2-codebuddy-qualification.mjs --codebuddy "$(command -v codebuddy)"
ZB_STAGE2_CODEBUDDY_LIVE=1 node tests/live/stage2-codebuddy-daemon.mjs --codebuddy "$(command -v codebuddy)"
ZB_STAGE1_DAEMON_LIVE=1 node tests/live/stage1-opencode-daemon.mjs --opencode /opt/homebrew/bin/opencode
```

恢复验证使用合成 SQLite 状态和模拟传输断开。真实供应商账号、额外 CLI/SDK 组合和真实进程崩溃仍在本轮验收范围之外。其他运行身份需要在当前 daemon 中取得对应工具模式资格。
