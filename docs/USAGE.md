# 使用说明

所有示例使用 `cli-mcp-bridge` 命令；未执行本机链接安装时，替换为 `node bin/cli-mcp-bridge.mjs`。

对独立实例，`start`、`restart`、`status`、`backends`、`models` 一并传入相同的 `--config` 和 `--data-dir`。`stop`、`mcp serve`、`operator` 通过 `--data-dir` 定位后台。

## 后端配置

首次可从对应的 `config/*.example.json` 复制并修改，或用 `config init` 生成。CodeBuddy 和 Qoder 初始配置还需登记 `workspaces`，见 README。

| 后端 | 初始认证 | 模型格式 |
|---|---|---|
| CodeBuddy | 官方 CLI 已登录，`--auth cli-login` | 官方账号可用的原生 ID |
| Qoder | 官方 CLI 已登录，或本人 PAT 文件 | 官方账号可用的原生 ID |
| OpenCode | 私有 provider 文件 | `providerID/modelID` |

CodeBuddy 仅支持 `cli-login`；`credential-file` 当前会明确拒绝。Qoder 的 PAT 文件格式为 `{"accessToken":"<your-token>"}`，保存在仓库之外并设为 0600，然后用 `--auth credential-file --auth-file /absolute/private/auth.json` 引用。桥接配置不直接保存 token。

在已有配置中添加后端：

```sh
cli-mcp-bridge backends configure codebuddy \
  --executable /absolute/path/to/codebuddy --auth cli-login --model YOUR_MODEL_ID \
  --config /absolute/private/config.json --data-dir /absolute/private/data
cli-mcp-bridge backends enable codebuddy \
  --config /absolute/private/config.json --data-dir /absolute/private/data
cli-mcp-bridge backends default codebuddy \
  --config /absolute/private/config.json --data-dir /absolute/private/data
```

`backends configure` 首次登记的项默认禁用；`config init --backend …` 创建的首个项则启用。配置变更保存后执行 `restart`，已有会话仍绑定原后端。

### OpenCode

以 `config/example.config.json` 为起点，设置 `backends.opencode.executable`、`providerConfigFile` 和 `modelProfiles`。私有 provider 文件使用 `{ "providers": { "供应商ID": { /* 对应 OpenCode provider 配置 */ } } }`，内容包括模型定义和该供应商所需的认证项；具体 provider 配置遵循已安装 OpenCode 的官方文档。

也可以使用已有 OpenCode JSON/JSONC 导入指定模型：

```sh
cli-mcp-bridge models add provider/model --from /absolute/private/opencode.jsonc \
  --config /absolute/private/config.json --provider-config /absolute/private/providers.json \
  --data-dir /absolute/private/data --default
```

只导入所选模型与供应商配置，不导入全局插件或 MCP。导入产生的私有文件和备份不得提交仓库。只使用自己已获授权的供应商账号或 API Key。

## 模型与目录

```sh
cli-mcp-bridge models list --backend qoder
cli-mcp-bridge models list --available --online --backend qoder
cli-mcp-bridge models add YOUR_MODEL_ID --backend qoder
cli-mcp-bridge models default YOUR_MODEL_ID --backend qoder
cli-mcp-bridge models remove OLD_MODEL_ID --backend qoder --replacement YOUR_MODEL_ID
```

以上默认使用兼容路径；独立实例需追加对应路径参数。省略 `--backend` 固定操作 OpenCode，不随当前默认后端改变。

允许列表是本地声明，不保证账号拥有该模型。`--online` 通过官方 SDK 查询当前账号模型目录，涉及网络认证但不发送推理 prompt；不自动修改允许列表。模型名称、定价、免费活动和可用性以本人账号当前显示及服务商规则为准。

## 启停与状态

```sh
cli-mcp-bridge start --config /absolute/private/config.json --data-dir /absolute/private/data
cli-mcp-bridge status --config /absolute/private/config.json --data-dir /absolute/private/data --json
cli-mcp-bridge restart --config /absolute/private/config.json --data-dir /absolute/private/data
cli-mcp-bridge stop --data-dir /absolute/private/data
```

任务、排队项或审批存在时，普通 stop/restart 拒绝停止；确定要中断时显式加 `--force`。`status` 不启动 SDK worker，不调用模型；`restartRequired` 表示磁盘配置与后台加载配置不同。

`BACKEND_PROTOCOL_MISMATCH` 通常需要检查 CLI 锁定版本；不要直接修改版本常量跳过兼容性核对。`STOP_UNCONFIRMED` 或 `unknown` 表示不能确认执行结果，需先核对本机进程和任务，不应重复提交同一操作。

## 按项目路径登记只读工作区

在本机确认当前项目的准确目录后，用操作员通道授权该目录。选择当前本机用户拥有的单个项目根目录。支持用户主目录下的具体项目和系统临时目录里的独立项目。后台拒绝宽泛目录、敏感目录、项目目录的符号链接别名，以及与桥接状态或其他授权重叠的目录。daemon 保存目录的规范绝对路径和文件系统身份。

```sh
cli-mcp-bridge workspace path authorize --path /absolute/projects/example \
  --data-dir /absolute/private/data --json
cli-mcp-bridge workspace path list --data-dir /absolute/private/data --json
```

授权返回 `authorizationId`、`workspaceId` 和代际，默认执行模式为只读 `review`。目录绝对路径保存在本机，授权和列表输出用 ID 标识。第一个通过受理检查的任务才会建立隔离副本。执行路径工作区需要 macOS Seatbelt，并启用 daemon 的隔离配置。

支持项目路径的宿主调用 `agent_start` 时传入当前项目的绝对 `workspacePath`。切换项目后以新项目路径创建会话，续接使用原会话绑定的工作区和代际。宿主取不到可靠路径时，使用已有的 `workspaceId`，或由本机操作员选定准确目录、完成授权，再使用返回的 ID。同一请求只能选路径或 ID。升级契约后重载宿主的 MCP 入口以获取最新工具定义。

副本按源清单和文件哈希核对，覆盖未提交改动和可纳入的未跟踪文件。源发生变化时，后台只在工作区空闲、写入结果可核对且工件已处理的情况下刷新到新代际。存在待交付工件时先核对交付结果，再记录该代际的交付或放弃决定。这个操作只登记决定，副本和代际证据均保留。

```sh
cli-mcp-bridge workspace path disposition WORKSPACE_ID --generation GENERATION \
  --disposition delivered --data-dir /absolute/private/data --json
```

确认不再交付时，将 `delivered` 改为 `abandoned`。撤销项目路径授权使用 `authorizationId`，撤权在重启后仍生效，也覆盖旧会话、受理回执、排队任务和待审批项。

```sh
cli-mcp-bridge workspace path revoke AUTHORIZATION_ID \
  --data-dir /absolute/private/data --json
```

这组路径授权通过本机 CLI 管理。`sandbox_auto` 保持关闭，旧代际副本保留供核对。

### 显式开启逐次审批编辑

路径授权默认为只读。为一个项目的单文件原生编辑选择一个后端，登记时加 `--edit-backend opencode` 或 `--edit-backend codebuddy`。已有授权的范围固定，变更范围需先撤权再新建授权。SQLite v11 中已有路径授权升级后仍为只读。

```sh
cli-mcp-bridge workspace path authorize --path /absolute/projects/example \
  --edit-backend codebuddy --data-dir /absolute/private/data --json
cli-mcp-bridge operator qualify-codebuddy-native --mode both --data-dir /absolute/private/data
# OpenCode 授权使用
cli-mcp-bridge operator qualify-opencode-native --data-dir /absolute/private/data
```

通过资格检查后，使用 `agent_start` 指定获准的 `backend` 和 `profile: "edit"`。Seatbelt 将修改限制在该项目的隔离副本。每个普通文本 Write 或 Edit 须由本机操作员核对审批摘要后逐次选择 `allow_once`。每轮只允许同一个文件，自动操作、永久批准、删除及批量写入均被拒绝。daemon 重启后重新确认当前后端资格。

`workspace-patch` 包含实际落盘和台账一致的变更，可分页读取并核对 SHA-256。通常交付工件即可。若操作员另外确认要写回，从登记源目录运行 `run apply --check --artifact-id ID --sha256 HASH --data-dir DATA`，确认源基线和代际吻合后，用 `--confirm-source-write` 替换 `--check`。CLI 复核当前授权、源目录身份、目标旧哈希和写后字节。回写过程中同一目录的撤权和新任务受理会提示忙碌。工件处理完毕后执行 `workspace path disposition`。

## 审批与隔离编辑

在管理面板的「审批」或本机终端查看并处理待批项。

```sh
cli-mcp-bridge operator approvals --data-dir /absolute/private/data --json
cli-mcp-bridge operator decide --data-dir /absolute/private/data \
  --approval-id APPROVAL_ID --decision allow_once \
  --payload-hash PAYLOAD_HASH --server-epoch SERVER_EPOCH --attempt-id ATTEMPT_ID
```

使用列表返回的实际值，审阅工具、路径和参数后决定。拒绝使用 `--decision deny`。工具事实提问通过 [MCP 同轮问答](MCP.md#同轮交互与工件) 处理。

在 macOS 配置根对象设置 `"isolation":{"mode":"auto"}`。为目标 `workspaces` 项加入 `"profiles":["review","edit"]` 及需要的预览开关。校验和重启后，使用 `agent_start` 选择该工作区、后端及 `profile="edit"`。预览在登记工作区的副本内修改单个普通文本文件。

| 后端 | 新建及替换 | 删除 |
|---|---|---|
| OpenCode | `nativeWritePreview` | `opencodeNativeDeletePreview` |
| CodeBuddy | `codebuddyWritePreview` 和 `codebuddyNativeWriteMode` | 受控补丁 |
| Qoder | `qoderWritePreview` | `qoderNativeDeletePreview` |

CodeBuddy 默认从系统 CLI 安装解析 SDK，可用 `backends configure codebuddy --sdk-file /absolute/path/to/sdk-entry.js` 指定受信任的入口。将工作区的 `codebuddyWritePreview` 设为 `true` 并选择 `codebuddyNativeWriteMode`。可选 `write`、`edit`、`both`，省略时为 `both`。每个模式独立验收。本机操作员对当前 daemon 执行 `cli-mcp-bridge operator qualify-codebuddy-native --mode <write|edit|both> --data-dir <d>`。资格绑定实际 CLI、SDK、桥接实现和隔离策略。重启或身份变更后需要重新验收。每次原生变更需单独人工决定。通过回执和字节核对的变更以工作区补丁交付。

CodeBuddy 的 `review` 会话可使用受控补丁。通过 `--controlled-patch true` 启用受控补丁代写，要求 `isolation.mode=auto`、`operator` 审批和 `cli-login`。

启用 OpenCode v2 的原生写入预览前，对当前 daemon 执行 `cli-mcp-bridge operator qualify-opencode-native --data-dir <d>`。资格验证绑定当前运行条件，缺少通过记录时拒绝开启预览。

Qoder 预览要求 `auth.mode="cli-login"` 及 `approvals.mode="operator"`。OpenCode 的写入预览使用模型提供的 `write` 工具，删除按模型使用 `apply_patch` 或受控的单文件 `bash` 删除。Qoder 默认按轮新建会话，`qoderLiveSessionPreview` 可在同一运行的 daemon 中保留写入会话。

### 分层自动审批

在 macOS 配置根对象设置 `"isolation":{"mode":"auto"}`，重启后台，然后打开 **审批 → 自动审批规则**。选择全局或指定工作区。**启用常用规则** 会允许 CodeBuddy 在隔离工作副本内读取、查找文件和搜索。现有及新登记的工作区默认继承通用规则。

符合执行条件的请求依次匹配工作区规则、通用规则和已有自动审批配置。每条规则绑定后端、执行模式、工具和相对路径。同一范围内精确路径优先，其他重叠规则按拒绝、询问、允许的顺序判定。显式询问直接进入人工队列。开启独立模型审批后，合格的未命中请求先送独立会话裁决。采用旧版 JSON 规则的工作区默认拒绝未命中的请求，可以在工作区策略中改为询问。

待批请求可选 **仅本次允许**、**此工作区始终允许**或**拒绝**。始终允许会放行本次调用并保存精确规则。之后可修改或撤销，在「最近规则命中」查看依据。关闭规则继承的工作区使用自身规则和已配置的审批策略。

```sh
cli-mcp-bridge operator common-rules
cli-mcp-bridge operator rules --json
cli-mcp-bridge operator rule-set --backend codebuddy --profile edit --tool edit \
  --selector exact --path docs/README.md --effect ask \
  --workspace-id WORKSPACE_ID --generation GENERATION
cli-mcp-bridge operator rule-remove --rule-id RULE_ID
```

终端审批可用 `--decision allow_always` 保存精确规则。OpenCode 和 CodeBuddy 的已登记命令可在面板保存规则并执行，或使用 `operator approve --remember`。后续任务仍需通过 `automaticOperations.commandId` 或 `--auto-command` 选中此命令。可执行文件、参数或超时等定义变化后会重新待批。

规则和继承设置保存在本机数据库中，修改后立即生效。工作区重新登记并更新代际时，需为新代际重新设置工作区规则。文件变更受各后端的原生预览开关限制。Qoder 使用本机审批规则时选择 `operator`。

### 独立模型审批

保持 `isolation.mode="auto"`。在管理面板打开 **审批 → 审批模型**，刷新 CodeBuddy 本机登录账户的目录后选择并保存。目录提供 `glm-5.3-flash` 时，面板将它推荐给首次选择的用户。执行任务的模型在 **模型** 页面独立设置。

选择 **规则与人工审批** 并保存，可关闭独立裁决。工作区设置和已有规则会保留。保存时备份原配置，新的模式和模型在后台下次启动时生效。运行中的后台继续使用已加载的设置，面板会显示当前状态。也可从终端管理。

```sh
cli-mcp-bridge config approval-reviewer show --online
cli-mcp-bridge config approval-reviewer set glm-5.3-flash
cli-mcp-bridge config approval-reviewer off
```

顶层配置的 `enabled` 省略时沿用启用行为。

```json
{
  "approvalReviewer": { "model": "glm-5.3-flash", "timeoutMs": 15000 }
}
```

在工作区对象添加 `modelApprovalBackends: ["codebuddy", "opencode", "qoder"]`，选用所需后端。OpenCode 和 Qoder 的文件审批需要 `edit` 和对应的原生写入预览。Qoder 使用 `approvals.mode="operator"`，让 SDK 在执行前调用桥接。CodeBuddy 原生 Write/Edit 由操作员逐次审批。安全检查和显式规则优先。独立允许或拒绝记为 `model_review`，无法判断、无效、不可用或超时交由原人工队列。

独立会话只接收一次性票据、操作类型、文件类别和变更量。原审批的路径、文件内容、命令参数和任务上下文留在本机。

要自动审批测试，在相应的 `codebuddyCommandTools`、`opencodeCommandTools` 或 `qoderCommandTools` 中登记一次运行桥接所用的 Node 绝对路径。后端可提议 `--test --test-isolation=none` 加一个副本内已有的 `.test.js`、`.test.mjs`、`.test.cjs` 或同类 `.spec` 文件。测试在只读副本中运行，Seatbelt 禁止读取受保护文件、联网和派生进程。Qoder 在 `review` 会话发起测试。

用 `cli-mcp-bridge config validate` 检查配置，重启后在 `workspace_list` 核对 `modelApprovalBackends`。 [MCP 调用与审计](MCP.md#混合审批)

### 既有 JSON 规则与临时命令

下面字段合入已启用隔离的工作区对象。把可执行文件换成本机 Node 的绝对路径。

```json
{
  "nativeWritePreview": true,
  "opencodeNativeDeletePreview": true,
  "opencodeAutoApproval": {
    "paths": ["notes/**", "example.txt"],
    "commandIds": ["smoke"]
  },
  "commandPreview": [
    {
      "id": "smoke",
      "backend": "opencode",
      "executable": "/absolute/path/to/node",
      "args": ["--test", "--test-isolation=none", "smoke.test.mjs"],
      "timeoutMs": 12000
    }
  ],
  "opencodeCommandTools": [{"id": "node", "executable": "/absolute/path/to/node"}]
}
```

CodeBuddy 对应字段为 `codebuddyAutoApproval` 和 `codebuddyCommandTools`，登记命令的 `backend` 设为 `codebuddy`。规则中的路径相对于副本，命令 ID 必须在当前工作区为所选后端登记。

- 既有路径规则可批准或拒绝原生文件变更。可为该工作区把未命中行为设为询问。
- `review` 任务可提出受控补丁。用 `automaticOperations: {"patch":true}` 选中该轮补丁，全部目标符合规则时应用到副本。登记命令使用 `automaticOperations: {"commandId":"smoke"}`。
- 临时命令无需预登记完整参数。用 `automaticOperations: {"temporaryCommand":{"tool":"node","parameters":["--test","--test-isolation=none","smoke.test.mjs"],"timeoutMs":12000}}` 授权匹配的提议。执行器逐项传入参数，在副本内执行一个隔离进程，最长 20 秒。结果保存为 `command-result`。
- 需人工决定的提议保留为待批项。用 `cli-mcp-bridge operator operations --run-id RUN_ID` 查询，用 `operator operation` 读完整内容，`operator approve` 或 `operator deny` 处理。该轮选中并按规则自动决定的来源为 `static_preauthorization`。

### Qoder 受控命令

使用 Qoder 的 `cli-login`，将 `isolation.mode` 设为 `auto`，并在工作区启用 `review`。下例向工作区登记一个固定测试命令和一个支持本轮参数的临时工具。将 `executable` 换成本机 Node 的实际绝对路径。

```json
{
  "commandPreview": [
    {
      "id": "smoke",
      "backend": "qoder",
      "executable": "/absolute/path/to/node",
      "args": ["--test", "--test-isolation=none", "smoke.test.mjs"],
      "timeoutMs": 12000
    }
  ],
  "qoderAutoApproval": {"commandIds": ["smoke"]},
  "qoderCommandTools": [{"id": "node", "executable": "/absolute/path/to/node"}]
}
```

用 `backend="qoder"` 和 `profile="review"` 发起新会话，以 `automaticOperations.commandId` 选中登记命令，或用 `automaticOperations.temporaryCommand` 指定精确工具、参数和超时。daemon 核对模型提议后在工作副本里执行，记为 `static_preauthorization`，输出见 `command-result`。启用 `platform_auto` 时，Qoder 自身的 review 工具由平台判断并记录在 `run.tool_policy`。Qoder 原生文件变更预览使用 `edit` 和 `operator`。

### 从副本交付改动

通过 `agent_result` 和 `artifact_read` 读完 `workspace-patch` 或相应的 `patch-applied`，核对 `sha256`。在登记的源目录运行检查。基线一致时去掉 `--check` 应用。

```sh
cli-mcp-bridge run apply --data-dir /absolute/private/data \
  --artifact-id ARTIFACT_ID --sha256 SHA256 --check
```

基线变化时应先检查源目录中的改动，再重新生成补丁。

## 默认路径与兼容

| 用途 | 省略参数时的兼容路径 |
|---|---|
| 桥接配置 | `~/.config/opencode-bridge/config.json` |
| OpenCode 私有 provider 文件 | `~/.config/opencode-bridge/minimax-provider.json` |
| 数据、会话和备份 | `~/Library/Application Support/OpenCodeBridge` |

旧的 `ocbridge`、`zbridge` 入口继续可用。新项目名没有自动搬迁这些文件。首次使用推荐采用 README 中的显式独立路径，避免误启停旧实例；macOS Unix socket 的路径长度有限，数据目录不宜过深。

配置 v2 只读兼容；`config migrate --config /absolute/private/config.json` 可显式迁移到 v3，修改前备份。v1 / ZCode 配置不兼容。配置备份和启动备份可能含凭据，请只保留在本机。

`--json` 输出便于程序读取。退出码：0 成功；1 运行错误；2 用法/配置错误；3 策略拒绝或忙碌；4 前置条件或状态不能确认；5 不支持。
