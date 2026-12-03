# MCP 工具

后台运行后，客户端先查询能力和工作区，再提交任务。所有查询工具都不发起新的模型推理任务。

| 工具 | 用途 |
|---|---|
| `agent_capabilities` | 当前契约、serviceEpoch、后端、模型允许列表和限制 |
| `workspace_list` | 已登记且允许访问的工作区 |
| `agent_start` | 创建任务或继续原会话，返回稳定 runId |
| `agent_get` | 当前状态、sessionId 和 revision |
| `agent_wait` | 有界等待任务变化或终结 |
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

`serviceEpoch` 必须取自本次 `agent_capabilities`，工作区可用的 `profile` 从 `workspace_list.workspaces[].profiles` 读取。OpenCode 的 `model` 使用 `providerID/modelID`，CodeBuddy 和 Qoder 使用原生模型 ID。新会话省略 backend/model 使用配置默认。续接时传原 sessionId，省略 backend 继承绑定，省略 model 继承最近选择。跨后端续接会拒绝。

同一 `clientRequestId` 和相同参数重试返回原任务；改变参数会冲突。同一会话忙碌时应使用 `agent_steer` 处理当前轮次。断连后查询原 runId，不自动重建任务。

## 等待与分页

```json
{
  "runs": [{"runId": "<runId>", "afterRevision": 1}],
  "returnWhen": "any_change",
  "timeoutMs": 20000
}
```

最多同时等待 8 个 run，单次最多 25 秒。等待超时后任务继续执行。`finalizing=true` 表示模型已结束，daemon 仍在执行已授权操作或保存工件。`all_terminal` 会等待收尾。

结果和工件单页最多 16000 个 Unicode 码点；用 `page.nextOffset` 翻页。事件用 `afterSeq` 翻页，单页最多 100 条。`agent_result.section` 可选 `agentReported`、`observed`、`verification`；省略时返回组合文本。

模型自述与实际观测、验证记录分开返回。`selectedModel` 是选择值，`observedModel` 来自后端消息，缺少证据时为 null。工件标注 `truncated`；`artifactStatus` 说明缺失和截断。`workspace-diff` 列出文件状态与哈希。`workspace-patch` 给出可导出的逐行文本变更，晚批应用的补丁可从 `patch-applied` 读取。

## 同轮交互与工件

- `agent_steer` 接受 `runId`、`serviceEpoch`、`clientRequestId` 和 `message`。OpenCode 在同一活动轮次的下一模型步骤读取追加内容。
- `agent_get.state="waiting_input"` 时，向用户展示 `pendingInput.question`。收到实际回答后调用 `agent_answer`，带上该 `runId`、`serviceEpoch`、新的 `clientRequestId`、`pendingInput.inputRequestId` 和 `answer`。单选示例为 `{"kind":"single_choice","selections":["青色"],"text":null}`，多选用 `multi_choice`。多道问题依次展示。工具审批仍走本地配置或 operator。
- OpenCode 和 CodeBuddy 可在 `agent_start.contextArtifactIds` 接收有权读取的文本工件。正文和工件按 64 KiB 限制，重试时保留原工件列表。
- `workspace_list` 按后端在 `opencodeCommandTools`、`codebuddyCommandTools` 或 `qoderCommandTools` 中列出可用的临时工具 ID。用 `agent_start.automaticOperations` 指定本轮操作并在 `prompt` 写明任务。Qoder 的自动命令使用新的 `review` 会话。 [配置示例](USAGE.md#qoder-受控命令)

## 混合审批

可在 **审批 → 审批模型** 选择独立裁决模型或关闭。设置在后台下次启动时生效。关闭后继续按已有规则和人工队列处理。

查询 `workspace_list.workspaces[].modelApprovalBackends`，选中该工作区启用的后端，用 `edit` 发起普通文件开发任务。需要测试时请后端提议用已登记的 Node 工具运行一个测试文件，省略 `automaticOperations`。Qoder 使用同一工作区的 `review` 会话提交测试。 [启用步骤](USAGE.md#独立模型审批)

`agent_events` 的 `run.approval_review` 提供审批编号、请求哈希、裁决模型、策略版本、结果和理由。`run.approval_decided` 记录文件请求的实际决定来源。`agent_get.operations` 的 `modelReview` 记录测试裁决，`decisionSource` 和 `state` 记录操作结果。需要人工时使用本地 operator 通道。验收可用 `agent_result` 与 `artifact_read` 查询 `workspace-diff`、`workspace-patch` 和 `command-result`。

## 停止与关闭

`agent_interrupt` / `agent_cancel` 要求 runId、clientRequestId、当前 run 的 expectedRevision 和 serviceEpoch；`agent_close` 使用 sessionId 及当前 session revision。停止未确认时按结果中的状态处理，不把超时或连接中断当作已取消。

`profile="edit"` 由工作区和后端配置启用。`timeoutMs` 须与服务端设定一致。工具按 `tools/list` 返回的 schema 校验参数。
