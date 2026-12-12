# MCP 工具

后台运行后，客户端先查询能力和工作区，再提交任务。所有查询工具都不发起新的模型推理任务。

| 工具 | 用途 |
|---|---|
| `agent_capabilities` | 当前契约、serviceEpoch、后端与工作区组合的可用 profile、模型允许列表和限制 |
| `workspace_list` | 已登记且允许访问的工作区及登记 profile |
| `agent_start` | 创建任务或继续原会话，返回稳定 runId |
| `agent_get` | 当前状态、sessionId 和 revision |
| `agent_wait` | 有界等待任务变化或终结，返回结果可读状态及待回答的问题 |
| `agent_events` | 分页读取事件 |
| `agent_result` | 分页读取结果、观测与验证记录 |
| `agent_interrupt` | 中断当前执行，保留会话 |
| `agent_cancel` | 取消任务 |
| `agent_steer` | 向 OpenCode 或 CodeBuddy 的同一活动轮次追加指令 |
| `agent_answer` | 转交用户对后端事实问题的回答 |
| `agent_sessions` | 列出会话 |
| `agent_close` | 关闭空闲会话，保留历史 |
| `artifact_read` | 按 artifactId 读取结果工件 |

## 提交与续接

```json
{
  "workspaceId": "<workspace_list 返回的 ID>",
  "prompt": "只读检查当前项目，列出发现的问题。",
  "clientRequestId": "review-example-001",
  "serviceEpoch": 1,
  "profile": "review",
  "backend": "qoder",
  "model": "<该后端允许列表中的原生模型 ID>"
}
```

`serviceEpoch` 取自本次 `agent_capabilities`。选定后端和 `workspaceId` 后，在 `backends[].workspaces[]` 查找该组合，从 `profiles` 选择可用 profile。`edit.state` 为 `available`、`unverified` 或 `unavailable`。`edit.mode` 区分 `patch`、`native_write` 和 `preview`，有准入限制时查看 `edit.reason`。`workspaces: null` 表示旧 daemon 尚未提供组合详情，`[]` 表示当前无组合。

逐后端的 `profiles` 汇总该后端的可见组合。`supportedProfiles` 和 `execution.profiles` 汇总全部可用组合。`execution.edit.patch` 表示受控补丁可用，`execution.edit.native` 表示存在已验收的原生写入组合。Qoder 的预览见组合行。通用 shell 和 MCP 审批入口保持关闭。

`opencode_protocol_unverified` 表示 daemon 尚无 OpenCode 协议探测结果。查询只读取现有证据，任务受理时重新检查准入。受控文本补丁通过 `review` 提议。Qoder 组合的 `edit.preview.write` 和 `edit.preview.delete` 表示当前启用的预览。

从所选后端的 `models.allowed` 读取模型允许列表。OpenCode 使用 `providerID/modelID`，CodeBuddy 和 Qoder 使用原生模型 ID。顶层 `models` 和 `editEnabled` 用于兼容。新会话省略后端或模型时使用配置默认值。续接时传原 `sessionId`，省略 `backend` 或 `model` 时沿用已绑定后端或最近选择。

同一 `clientRequestId` 和相同参数重试返回原任务与期限，改参数会冲突。受理响应超时或断连时，用原请求重试。同一会话忙碌时可用 `agent_steer` 处理当前轮次。

## 路径工作区与兼容

使用已有的 `workspaceId`，或传入当前项目的绝对 `workspacePath`，每次选其一。路径须先经 [本机操作员授权](USAGE.md#按项目路径登记只读工作区)。后台保存授权的规范路径和目录身份，首次受理时才建立隔离副本，默认只读。获取不到可靠当前路径时，通过 `workspace_list` 选已授权的 ID，或请本机操作员选定项目目录并提供授权返回的 ID。即使宿主为 MCP 进程设置了 cwd，客户端也应显式提交工作区选择。

契约 v11 增加路径受理，沿用原有 ID 调用。`agent_capabilities.workspaceSelection` 提供路径能力与 daemon 契约版本。新版 daemon 仍接受 v10 gateway 的 ID 受理与原回执重放。收到 `daemon_contract_upgrade_required` 时，更新 daemon 并重载宿主 MCP 入口。`serviceEpoch` 取自当前能力查询；同参数回执重放保留首次任务的代际和期限。路径授权撤销后，既有会话和回执也受当前授权约束。

路径工作区须启用本机 Seatbelt。显式编辑授权只对登记的合格后端生效，每次原生变更通过本机操作员逐次批准。后台按代际固定源清单和副本，源变化后用新会话发起刷新。上一代若有任务在排队、执行或收尾，或者存在未核对写入、待交付工件，后台会返回具体阻断原因。配套的操作员命令见 [使用文档](USAGE.md#按项目路径登记只读工作区)。

## 等待与分页

```json
{
  "runs": [{"runId": "<runId>", "afterRevision": 1}],
  "returnWhen": "any_change",
  "timeoutMs": 20000
}
```

最多同时等待 8 个 run，单次最多 25 秒。`timeoutMs=0` 返回当前快照。超时只结束等待。每个 `runs[]` 元素的 `resultReady` 为 `true` 时，可读取 `agent_result`。`terminal=true` 表示 run 已进入终态。需要全部工件时，等到 `finalizing=false`，再核对 `agent_result.artifactStatus`。`all_terminal` 会等待收尾。

结果和工件单页最多 16000 个 Unicode 码点；用 `page.nextOffset` 翻页。事件用 `afterSeq` 翻页，单页最多 100 条。`agent_result.section` 可选 `agentReported`、`observed`、`verification`；省略时返回组合文本。

模型自述与实际观测、验证记录分开返回。`selectedModel` 是选择值，`observedModel` 来自后端消息，缺少证据时为 null。工件标注 `truncated`；`artifactStatus` 说明缺失和截断。`workspace-diff` 列出文件状态与哈希。`workspace-patch` 给出可导出的逐行文本变更，晚批应用的补丁可从 `patch-applied` 读取。

## 同轮交互与工件

- `agent_steer` 接受 `runId`、`serviceEpoch`、`clientRequestId` 和 `message`。OpenCode 在同一活动轮次的下一模型步骤读取追加内容。
- `agent_wait.runs[]` 只在 `state="waiting_input"` 时返回 `pendingInput`。它与 `agent_get.pendingInput` 同形，包含 `inputRequestId`、`question` 和 `expiresAt`，当前没有有效问题时为 `null`。向用户转述 `question` 并收到回答后，调用 `agent_answer`，带上该 `runId`、当前 `serviceEpoch`、新的 `clientRequestId`、`inputRequestId` 和 `answer`。单选示例为 `{"kind":"single_choice","selections":["青色"],"text":null}`，多选用 `multi_choice`。工具审批走本地配置或 operator。
- OpenCode 和 CodeBuddy 可在 `agent_start.contextArtifactIds` 接收有权读取的文本工件。正文和工件按 64 KiB 限制，重试时保留原工件列表。
- `workspace_list` 按后端在 `opencodeCommandTools`、`codebuddyCommandTools` 或 `qoderCommandTools` 中列出可用的临时工具 ID。用 `agent_start.automaticOperations` 指定本轮操作并在 `prompt` 写明任务。Qoder 的自动命令使用新的 `review` 会话。 [配置示例](USAGE.md#qoder-受控命令)

## 混合审批

可在 **审批 → 审批模型** 选择独立裁决模型或关闭。设置在后台下次启动时生效。关闭后继续按已有规则和人工队列处理。

查询 `workspace_list.workspaces[].modelApprovalBackends`，选中该工作区启用的后端，用 `edit` 发起普通文件开发任务。需要测试时请后端提议用已登记的 Node 工具运行一个测试文件，省略 `automaticOperations`。Qoder 使用同一工作区的 `review` 会话提交测试。 [启用步骤](USAGE.md#独立模型审批)

`agent_events` 的 `run.approval_review` 提供审批编号、请求哈希、裁决模型、策略版本、结果和理由。`run.approval_decided` 记录文件请求的实际决定来源。`agent_get.operations` 的 `modelReview` 记录测试裁决，`decisionSource` 和 `state` 记录操作结果。需要人工时使用本地 operator 通道。验收可用 `agent_result` 与 `artifact_read` 查询 `workspace-diff`、`workspace-patch` 和 `command-result`。

## 停止与关闭

`agent_interrupt` / `agent_cancel` 要求 runId、clientRequestId、当前 run 的 expectedRevision 和 serviceEpoch；`agent_close` 使用 sessionId 及当前 session revision。停止未确认时按结果中的状态处理，不把超时或连接中断当作已取消。

`profile="edit"` 由工作区和后端配置启用。`timeoutMs` 须与服务端设定一致。工具按 `tools/list` 返回的 schema 校验参数。
