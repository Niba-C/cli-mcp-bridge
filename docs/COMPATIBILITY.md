# 兼容性与验证范围

当前源码候选版本 0.2.0，兼容性基线沿用下表。

| 后端 | 官方 CLI | SDK | 当前认证 |
|---|---|---|---|
| CodeBuddy | 2.173.0 | `@tencent-ai/agent-sdk` 0.3.291 | CLI 已登录 |
| Qoder | 1.1.78 | `@qoder-ai/qoder-agent-sdk` 1.0.56 | CLI 已登录 / 本人 PAT 文件 |
| OpenCode | 1.18.32、稳定版 2.x.y | HTTP/SSE 适配层，无 OpenCode SDK 依赖 | 用户私有 provider 配置 |

宿主运行时验证基线：macOS、Node.js 24.18.0。依赖版本由 `package-lock.json` 固定。Windows 的进程管理及 IPC 不适用，Linux 尚未验收，因此当前不声明跨平台支持。

CodeBuddy SDK 的 CLI 路径绑定使用指向已安装二进制的 `.exe` 符号链接，以适配锁定 SDK 的直接执行分支；不修改官方二进制，也不跳过登录或配额校验。该兼容手段需要随 SDK 版本重新核对。

Qoder 通过官方 `qodercliAuth()` / PAT 与 query/daemon 接口接入。设置和会话目录独立；CLI 本机登录由 SDK 复用。运行时显式绑定用户安装的 CLI，不下载替代版本。

## OpenCode

通过 `backends configure opencode --executable /absolute/path/to/opencode` 记录已安装的准确版本。1.18.32 使用其 HTTP/SSE 路由，2.x 使用相应的 `/api` 路由。会话须在同一代协议下续接。已通过 1.18.32、2.0.0、2.1.0 和 2.4.3 的本机 MCP 读取与重启续接验证。 [OpenCode 2.x 迁移说明](https://opencode.ai/docs/migrate-v1/#server-api-and-clients)

## 审批与协作

单文件变更和测试命令在 macOS Seatbelt 工作副本中执行。OpenCode、CodeBuddy 和 `operator` 模式的 Qoder 可使用通用和工作区规则处理原生文件变更。CodeBuddy 也可在审查模式对读取和搜索使用本地规则。Qoder 的 `platform_auto` 审查模式由平台决定。 [分层自动审批](USAGE.md#分层自动审批)

开启原生写入预览后，OpenCode 2.x、CodeBuddy 和 Qoder 可以在审批中展示 UTF-8 文本的精确局部替换。OpenCode 2.x 的删除可通过受控补丁交付。OpenCode 2.4.3 和 Qoder 1.1.78 已用真实模型验证放行、拒绝及补丁交付。CodeBuddy 2.173.0 通过了局部编辑和补丁交付回归。

## 历史实测与本轮验证

迁移前在 2026-10-29，CodeBuddy 和 Qoder 已使用本人账号完成真实 MCP 生命周期验收；OpenCode 路线也有较早的 MiniMax 受限实测记录。这些记录只说明当时指定安装、账号和模型下的结果，原始日志与数据库没有公开，也不能替代新用户的账号验证。

本次干净副本的实际验证结果单独记在 [VALIDATION.md](VALIDATION.md)。离线用例使用 fake SDK 和模拟服务，验证协议、审批、停止、恢复和数据边界；通过不代表任意账号或模型在线可用。

MCP 外部契约版本 9，配置 schema 版本 3，SQLite migration 版本 6。工具和字段以 `agent_capabilities` / `tools/list` 返回值为准。
