# 兼容性与验证范围

当前源码候选版本 0.2.0，兼容性基线沿用下表。

| 后端 | 官方 CLI | SDK | 当前认证 |
|---|---|---|---|
| CodeBuddy | 用户系统安装 | 使用 CLI 安装中的 SDK，或登记受信任的本机入口 | CLI 已登录 |
| Qoder | 1.1.78 | `@qoder-ai/qoder-agent-sdk` 1.0.56 | CLI 已登录 / 本人 PAT 文件 |
| OpenCode | 在隔离环境中验证实际 v1 或 v2 协议 | HTTP/SSE 适配层，无 OpenCode SDK 依赖 | 用户私有 provider 配置 |

宿主运行时验证基线：macOS、Node.js 24.18.0。桥接自身的依赖由 `package-lock.json` 固定。Windows 的进程管理及 IPC 不适用，Linux 尚未验收，因此当前不声明跨平台支持。

CodeBuddy SDK 的 CLI 路径绑定使用指向已安装二进制的 `.exe` 符号链接。普通运行和模型目录探测会分别校验所需的 SDK 接口。CodeBuddy 原生 Write/Edit 按工具组合，对实际 CLI、SDK 和隔离策略进行验收。只有当前 daemon 中对应组合的有效资格可开放已登记的编辑预览。独立模型审批保留已验证的运行时门禁。

面板包不携带供应商 SDK。Qoder 使用命令行安装的运行时（该安装包含其锁定的 SDK），本轮未重做 Qoder 实机验收。Qoder 通过官方 `qodercliAuth()` / PAT 与 query/daemon 接口接入。设置和会话目录独立；CLI 本机登录由 SDK 复用。运行时显式绑定用户安装的 CLI，不下载替代版本。

## OpenCode

通过 `backends configure opencode --executable /absolute/path/to/opencode` 登记本机可执行文件。启动时按隔离探测的 HTTP 协议选用 v1 或 v2。管理员可以显式登记 `--protocol v1|v2`。版本字符串用于诊断，会话须在同一代协议下续接。已通过 1.18.32、2.0.0、2.1.0 和 2.4.3 的历史本机 MCP 读取与重启续接验证。

## 审批与协作

单文件变更和测试命令在 macOS Seatbelt 工作副本中执行。OpenCode 和 `operator` 模式的 Qoder 可使用通用和工作区规则处理原生文件变更。CodeBuddy 的原生变更每次由操作员批准，审查模式的读取和搜索继续使用本地规则。Qoder 的 `platform_auto` 审查模式由平台决定。 [分层自动审批](USAGE.md#分层自动审批)

OpenCode v2 的原生写入预览须为当前运行时通过隔离资格验证。OpenCode 和 Qoder 的相应预览能在审批中展示 UTF-8 文本的精确局部替换。OpenCode 2.x 的删除可通过受控补丁交付。OpenCode 2.4.3 和 Qoder 1.1.78 已用真实模型验证放行、拒绝及补丁交付。CodeBuddy 2.173.0 通过了局部编辑和补丁交付回归。

## 历史实测与本轮验证

迁移前在 2026-10-29，CodeBuddy 和 Qoder 已使用本人账号完成真实 MCP 生命周期验收；OpenCode 路线也有较早的 MiniMax 受限实测记录。这些记录只说明当时指定安装、账号和模型下的结果，原始日志与数据库没有公开，也不能替代新用户的账号验证。

本次干净副本的实际验证结果单独记在 [VALIDATION.md](VALIDATION.md)。离线用例使用 fake SDK 和模拟服务，验证协议、审批、停止、恢复和数据边界；通过不代表任意账号或模型在线可用。

MCP 外部契约版本 11，配置 schema 版本 3，SQLite migration 版本 12。工具和字段以 `agent_capabilities` 与 `tools/list` 返回值为准。
