# CLI MCP Bridge

将本地 AI 编码 Agent 接入 MCP 客户端，使用你自己的账号。

Bridge local AI coding CLIs to MCP clients using your own accounts.

支持 **CodeBuddy、Qoder 和 OpenCode**。MCP 客户端可以派发审查任务，在隔离副本中修改文件与运行测试，并取回结果和可审核的补丁。

本项目完全由 GPT 主导开发，可能存在各种问题，且不承诺后续更新。

本项目独立开发，与这些服务商无隶属关系。用户自行安装官方 CLI、登录自己的账号并承担相应费用；项目不提供账号、密钥或免费额度。第三方服务仍受各自条款约束，见 [第三方服务说明](THIRD_PARTY_SERVICES.md)。

## 当前范围

- 本机 stdio MCP 与后台 daemon，14 个 MCP 工具，外部契约 v11。
- 三个固定后端、按后端配置模型允许列表；同一会话固定后端，可选择允许的模型。
- SQLite 保存任务、回执和会话，支持断连后找回、重启后续接。
- Codex 已验证按明确的路径使用桥接；Work Local 已验证显式路径的只读调用，自动项目识别和 Work 写入暂不作支持承诺。
- 默认同时执行 1 个任务，可配置为 1 至 4 个。不同工作副本可以并行，同一副本独占执行。
- 三后端提供受控补丁和登记命令。单文件编辑由管理员按工作区在 macOS Seatbelt 下开启。
- OpenCode 和 CodeBuddy 支持运行中追加指令、事实问答、附加文本工件和临时测试命令。 [调用示例](docs/MCP.md#同轮交互与工件)

当前验证平台为 **macOS、Node.js 24.18.0**。Windows 尚不支持；Linux 未做实际验收。各后端的探测和认证要求见 [兼容性](docs/COMPATIBILITY.md)。

## 从源码安装

取得源码后，在项目目录安装锁定依赖并选择安装方式。

```sh
node --version  # 要求 >=24.18.0 <25，验证基线为 24.18.0
npm ci --ignore-scripts
npm run install:local
```

安装时任选一种。

- **管理面板** `npm run install:local -- panel`。在 macOS 14 或更新版本上使用 Swift 工具链构建，安装后从「应用程序」打开 **CLI MCP Bridge**。应用复用构建时使用的本机 Node，不内置 Node、供应商 CLI 或 SDK。需要独立运行时（例如 Qoder 的 SDK）时可安装命令行版。可用 `--applications-dir <目录>` 指定安装位置。
- **命令行** `npm run install:local -- cli`。将运行时安装到 `~/.local/lib/cli-mcp-bridge`，将命令安装到 `~/.local/bin`。主命令是 `cli-mcp-bridge`，兼容别名为 `ocbridge` 和 `zbridge`。

`--ignore-scripts` 跳过依赖安装脚本。选择任一种方式都需要自行安装和登录要使用的官方后端 CLI。下文使用的 `node bin/cli-mcp-bridge.mjs` 可直接从源码运行。

## 首次配置：以 Qoder 为例

1. 自行安装兼容版本的 [Qoder CLI](https://docs.qoder.com/cli/quick-start)，运行 `qodercli` 完成官方登录，并查看本人账号当前可用的原生模型 ID。
2. 创建独立配置。下面的 CLI 路径、模型 ID 和工作区路径需要换成你自己的值：

```sh
mkdir -p "$HOME/.config/cli-mcp-bridge"
node bin/cli-mcp-bridge.mjs config init \
  --backend qoder --executable /absolute/path/to/qodercli \
  --auth cli-login --model YOUR_MODEL_ID \
  --out "$HOME/.config/cli-mcp-bridge/config.json"
```

生成的配置尚未登记工作区。编辑 `config.json`，将 `workspaces` 改为：

```json
[
  {
    "id": "my-project",
    "name": "My project",
    "root": "/absolute/path/to/your/project",
    "profiles": ["review"]
  }
]
```

工作区必须是明确的项目目录，不能使用根目录、整个用户目录或系统临时目录。配置样例也可从 [config/qoder.example.json](config/qoder.example.json) 复制；不要把编辑后的私有配置提交到仓库。

3. 校验并启动。这里使用独立的数据目录，避免操作旧版本后台：

```sh
node bin/cli-mcp-bridge.mjs config validate \
  --config "$HOME/.config/cli-mcp-bridge/config.json"
node bin/cli-mcp-bridge.mjs start \
  --config "$HOME/.config/cli-mcp-bridge/config.json" \
  --data-dir "$HOME/.local/share/cli-mcp-bridge"
node bin/cli-mcp-bridge.mjs status \
  --config "$HOME/.config/cli-mcp-bridge/config.json" \
  --data-dir "$HOME/.local/share/cli-mcp-bridge" --json
```

启动后台不代表模型可用；第一次提交任务才会发起模型请求。配置其他后端、在线模型目录和审批，见 [使用说明](docs/USAGE.md)。

## 接入 MCP 客户端

管理面板用户可在「配置」页的更多菜单中复制 MCP 启动参数。复制的参数指向当前应用包内的运行时和已选择的数据目录。

在客户端的 stdio MCP 配置中添加以下条目，将三个绝对路径替换为本机实际值。配置键名按客户端要求调整。

```json
{
  "mcpServers": {
    "cli-mcp-bridge": {
      "command": "/absolute/path/to/node",
      "args": [
        "/absolute/path/to/cli-mcp-bridge/bin/cli-mcp-bridge.mjs",
        "mcp", "serve",
        "--data-dir", "/absolute/path/to/your/bridge-data"
      ]
    }
  }
}
```

`--data-dir` 必须与后台启动时一致；该入口连接已运行的后台。支持标准 stdio MCP 的客户端可使用，具体客户端界面接入需自行验证。工具调用流程见 [MCP 工具](docs/MCP.md)。

## 数据与权限

工作区会复制到后台管理的副本中；模型输入、读取的代码及输出会按后端功能发送给服务商。任务结果、事件、会话和备份保存在本机数据目录中，备份可能包含凭据。只选择你有权交给服务商处理的代码。

通过管理面板或本机 `operator` 管理通用规则、工作区规则和待批项。对符合条件的请求，可以单次允许或保存工作区规则。写入与命令预览使用 macOS Seatbelt 工作副本，审核 diff 后可用 `run apply` 交付到源目录。 [配置与审批](docs/USAGE.md#分层自动审批)

从 0.1.0 升级时请重启 daemon 并重载 MCP 客户端。旧命令和默认路径仍可使用。具体位置见 [使用说明](docs/USAGE.md#默认路径与兼容)。

## 开发与验证

```sh
npm test
npm run check:release
```

`npm test` 使用模拟后端，不调用真实模型；SDK 的真实验收单独显式开启。见 [测试说明](docs/TESTING.md) 和 [发布验证记录](docs/VALIDATION.md)。

## 许可证

本项目自有代码采用 [Apache-2.0](LICENSE)。第三方 SDK、CLI 和在线服务保留各自许可与使用条款，见 [依赖声明](THIRD-PARTY-NOTICES.md)。参与贡献前阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题见 [SECURITY.md](SECURITY.md)。
