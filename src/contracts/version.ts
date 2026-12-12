/**
 * 对外契约版本。任何 DTO / 工具 schema / 错误码语义变化都必须改这里，
 * 并同步 docs/技术规格.md 与 docs/adr/0006-OpenCode路线.md。
 *
 * "11" 是当前 MCP 工具结果的 `contractVersion`（技术规格 §9）。
 * v11：agent_start 支持显式 workspacePath，按本机授权受理，兼容 v10 的 ID 请求。
 * v10：agent_start 通过一次带版本的 IPC 受理，公开工作区与后端的实际准入，等待回执附带结果及待答信息。
 * v9：OpenCode 接入同轮交互、工件上下文和按工作区明确授权的操作。
 * v8：CodeBuddy 同轮交互、工件上下文和临时命令，独立工作副本并行与文本修改交付。
 * v7（OC-10-06 预览）：`agent_start.profile` 由 daemon 裁决并绑定会话。
 * OpenCode 的独立写入预览需要工作区显式配置和 Seatbelt；正式执行能力表仍为 patch。
 * v6（OC-10-05）：`daemon status` / `runInfo` 的 `controlChannelIsolation` 由固定值
 * `"unverified"` 变为枚举 `"enforced" | "unverified"`——`enforced` 只在「配置要求隔离 ∧
 * 本机 Seatbelt 可应用 ∧ 本进程至少一个工作进程**确实在沙箱内就绪**（且未观测到
 * 漏隔离启动）」时为真；只满足前两项仍是 `unverified`。配置新增可选段
 * `isolation.mode`（`off`｜`auto`，默认 `off`，旧配置无需改动）。
 * edit.native／shell 仍为 false，工具面仍 12 个。
 * v5（OC-10-04）：`agent_events` 新增事件类型 `run.tool_policy`（平台执行审计：
 * tool／phase／decision_source／policy_version，**不含正文**）；
 * `backends[].execution.approvals.platformNative` 在 Qoder 显式配置
 * `approvals.mode=platform_auto` 时为 true（表示平台自行判断，**不是**用户批准）。
 * 配置新增可选段 `backends.{codebuddy,qoder}.approvals.mode`（默认 operator，
 * 旧配置无需改动）；edit.native／shell 仍为 false，工具面仍 12 个。
 * v4（OC-10-03）：`agent_get` / operator `run.get` 增加 `operations[]` 摘要
 * （受控补丁提议：operationId／kind／state／targets／哈希／期限，**不含正文**）；
 * `agent_capabilities` 的 `execution.edit.patch` 与 `operations.proposeEnabled`
 * 转为 true，shell 与 native 仍为 false；工具面仍 12 个。
 * v3（OC-10-02）：`agent_capabilities` 增加 `execution`（产品级执行能力）与
 * `backends[].execution`（逐后端能力与审批来源）；决策来源枚举扩展为
 * operator／platform_native／static_preauthorization／product_expiry／channel_lost；
 * SQLite migration v6 新增 operations 表并重建 approvals 的 CHECK。
 * 工具面**不变**（仍 12 个），edit／shell 仍默认关闭。
 * v2（OC-09）：agent_start 增加可选 backend；能力/回执/查询输出增加
 * defaultBackend、backends[] 与 backendId 归属字段；配置 schemaVersion=3、
 * SQLite migration v5 同期生效。宿主需重载 MCP 取得新 schema。
 * 注意：内部后端 DTO 与配置 schema 的迁移不自动改变外部 wire contract；
 * `CONFIG_SCHEMA_VERSION` 单独版本化，两者不联动。
 */
export const CONTRACT_VERSION = "11" as const;
export type ContractVersion = typeof CONTRACT_VERSION;

/** 产品版本与 MCP 契约版本独立。 */
export const PRODUCT_NAME = "cli-mcp-bridge";
export const PRODUCT_DISPLAY_NAME = "CLI MCP Bridge";
export const PRODUCT_VERSION = "0.2.0";

/** 兼容命令名：工作区目录、可执行入口和旧脚本仍可用 `zbridge`。 */
export const CLI_NAME = "cli-mcp-bridge";

/** 配置文件的 schemaVersion。不兼容变更必须递增并拒绝旧文件启动。 */
export const CONFIG_SCHEMA_VERSION = 3;

/**
 * OC-09 固定的三个产品后端 ID。每种最多登记一个实例，不开放别名。
 * 旧数据（migration v5 之前）一律归属 opencode。
 */
export const BACKEND_IDS = ["opencode", "codebuddy", "qoder"] as const;
export type BackendId = (typeof BACKEND_IDS)[number];

export function isBackendId(value: unknown): value is BackendId {
  return typeof value === "string" && (BACKEND_IDS as readonly string[]).includes(value);
}

/** 受控 adapter 标识；每个后端 ID 只对应一个 adapter，不做插件框架。 */
export const OPENCODE_ADAPTER_ID = "opencode-http";
export const CODEBUDDY_ADAPTER_ID = "codebuddy-sdk";
export const QODER_ADAPTER_ID = "qoder-sdk";

export const ADAPTER_BY_BACKEND: Readonly<Record<BackendId, string>> = {
  opencode: OPENCODE_ADAPTER_ID,
  codebuddy: CODEBUDDY_ADAPTER_ID,
  qoder: QODER_ADAPTER_ID,
};

/** OpenCode V1 兼容基线，也是旧配置和新模板的默认版本。 */
export const OPENCODE_PINNED_VERSION = "1.18.32";

export function opencodeProtocol(version: string): "v1" | "v2" | null {
  if (version === OPENCODE_PINNED_VERSION) return "v1";
  return /^2\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version) ? "v2" : null;
}

export function isSupportedOpencodeVersion(version: string): boolean {
  return opencodeProtocol(version) !== null;
}

/** Tool selection in the pinned OpenCode registry. */
export function opencodeModelUsesApplyPatch(modelId: string): boolean {
  return modelId.includes("gpt-") && !modelId.includes("oss") && !modelId.includes("gpt-4");
}

/**
 * OC-09-00（2026-10-25）锁定的 SDK/CLI 组合：
 * - @tencent-ai/agent-sdk 0.3.291 + 本机 codebuddy 2.173.0（homebrew 原生二进制，
 *   经受控 .exe 绑定触发 SDK directExecute；SDK 包内自带 CLI 是 2.176.0，不可用）；
 * - @qoder-ai/qoder-agent-sdk 1.0.56（qoderCliVersion=1.1.78）+ 本机 qodercli 1.1.78。
 * CLI 2.190.0／SDK 0.3.311 已通过直接 SDK 及 Adapter 候选的隔离 Write，
 * 生产原生 Write 仍关闭。版本用于诊断。原生 Write 的准入依据
 * 是对应运行路径的有效工具集、审批、文件字节和进程回收验收。
 * 历史验证见 docs/COMPATIBILITY.md。
 */
export const CODEBUDDY_PINNED_CLI_VERSION = "2.173.0";
export const QODER_PINNED_CLI_VERSION = "1.1.78";
export const CODEBUDDY_SDK_VERSION = "0.3.291";
export const QODER_SDK_VERSION = "1.0.56";

/** 本骨架冻结时锁定的运行时基线（docs/compatibility/基线.md §1）。 */
export const NODE_BASELINE = "24.18.0";
