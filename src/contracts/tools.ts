/**
 * MCP 工具输入契约（v0.1 工具面）+ 注册门禁。
 *
 * 两条硬规则：
 * 1. 所有对象都是 strict：未知字段一律拒绝。尤其不能出现 cwd / env / command /
 *    providerKey 这类「把执行位置、环境或凭证交给调用方」的字段；
 * 2. 能力没实现就不注册工具（技术规格 §9）。`registrableTools()` 只放行
 *    stage=v0.1 且被显式标记为已实现的工具，OC-01 阶段这份集合是空的。
 *
 * `agent_start` 的顶层 `model` 与 `workspacePath` 只用于查找 daemon 中的模型
 * 和本机 operator 授权。其它工具和嵌套位置继续应用危险字段黑名单。
 */
import { z } from "zod";
import { COMMAND_PREVIEW_ID, temporaryCommandSchema } from "./controlled-command.ts";
import { ID_PREFIX, isId, type IdKind } from "./ids.ts";
import { QUESTION_KINDS } from "./input.ts";

export const TOOL_NAMES = [
  "agent_capabilities",
  "workspace_list",
  "agent_start",
  "agent_get",
  "agent_wait",
  "agent_events",
  "agent_result",
  "agent_interrupt",
  "agent_cancel",
  "agent_steer",
  "agent_answer",
  "agent_sessions",
  "agent_close",
  "artifact_read",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/**
 * 危险字段黑名单（按「去掉分隔符、转小写」后的名字比较）。
 * 这些字段一旦被允许，就等于把工作区/环境/可执行文件/凭证的决定权交给调用方。
 */
export const FORBIDDEN_INPUT_KEYS = [
  "cwd",
  "workdir",
  "workingdirectory",
  "env",
  "environment",
  "envvars",
  "command",
  "cmd",
  "argv",
  "args",
  "shell",
  "executable",
  "binary",
  "script",
  "path",
  "filepath",
  "filename",
  "dir",
  "directory",
  "root",
  "workspaceroot",
  "workspacepath",
  "provider",
  "providerkey",
  "providerid",
  "model",
  "modelkey",
  "apikey",
  "token",
  "secret",
  "credential",
  "credentials",
  "authorization",
  "url",
  "uri",
  "endpoint",
  "baseurl",
  "host",
  "port",
  "principal",
  "principalid",
  "ownerid",
  "userid",
] as const;

const FORBIDDEN_SET: ReadonlySet<string> = new Set(FORBIDDEN_INPUT_KEYS);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export interface ForbiddenKeyHit {
  readonly key: string;
  readonly path: string;
  readonly normalized: string;
}

/** 递归扫描（含嵌套对象与数组），深度上限 6，超出即视为可疑并报告。
 * exemptTopLevel 仅在顶层（path 为 "$.<key>"）生效：这些键由该工具的 schema
 * 显式声明并校验类型，嵌套位置仍按黑名单拒绝。 */
export function findForbiddenKey(
  value: unknown,
  path = "$",
  depth = 0,
  exemptTopLevel: ReadonlySet<string> = EMPTY_EXEMPT,
): ForbiddenKeyHit | null {
  if (depth > 6) return { key: "<depth>", path, normalized: "<depth>" };
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const hit = findForbiddenKey(value[index], `${path}[${index}]`, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (depth === 0 && exemptTopLevel.has(key)) continue;
    const normalized = normalizeKey(key);
    if (FORBIDDEN_SET.has(normalized)) return { key, path: `${path}.${key}`, normalized };
    const hit = findForbiddenKey(child, `${path}.${key}`, depth + 1);
    if (hit) return hit;
  }
  return null;
}

const EMPTY_EXEMPT: ReadonlySet<string> = new Set<string>();

/**
 * strict 对象 + 危险字段扫描。所有工具输入都必须经它构造。
 * exemptTopLevel：撞上黑名单但被该工具 schema 显式声明为合法的顶层字段
 * 豁免只作用于顶层键名。其它工具、嵌套对象与数组里的同名字段仍被拒绝。
 */
function toolObject<T extends z.ZodRawShape>(
  shape: T,
  options: { readonly exemptTopLevel?: readonly string[] } = {},
): z.ZodObject<T> {
  const exempt = new Set(options.exemptTopLevel ?? []);
  const base = z.strictObject(shape);
  // 运行时只多一条检查，形状不变；这里的断言只为保住 z.infer 的对象类型。
  return base.superRefine((value, ctx) => {
    const hit = findForbiddenKey(value, "$", 0, exempt);
    if (hit) {
      ctx.addIssue({
        code: "custom",
        message: `不允许的字段 ${hit.key}（${hit.path}）：路径/环境/命令/凭证必须由服务端决定`,
      });
    }
  }) as unknown as z.ZodObject<T>;
}

const idString = (kind: IdKind) =>
  z.string().refine((value) => isId(kind, value), { message: `不是合法的 ${ID_PREFIX[kind]} id` });

const workspaceIdSchema = idString("workspace");
const runIdSchema = idString("run");
const sessionIdSchema = idString("session");
const artifactIdSchema = idString("artifact");

const clientRequestIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, "clientRequestId 只允许字母数字与 . _ : -");

const serviceEpochSchema = z.number().int().min(0);

const profileSchema = z.enum(["review", "edit"]);

/** 一次 prompt 的字符上限。技术规格按 64 KiB 总输入计，这里先按字符保守收紧。 */
const PROMPT_MAX_CHARS = 65536;

export const agentCapabilitiesInput = toolObject({});

export const workspaceListInput = toolObject({
  cursor: z.string().max(256).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

/**
 * OC-08：完整模型标识 `providerID/modelID`。schema 只做类型与长度收紧，
 * 格式与允许列表在服务端受理路径校验（INVALID_ARGUMENT／PROFILE_NOT_ALLOWED）；
 * 省略时沿用会话最近一次已受理选择，新会话用 default。
 * OC-09 起对 codebuddy/qoder 后端该值为后端原生模型 ID 单段字符串，
 * 同样在受理路径按该后端允许列表校验。
 */
const modelRefSchema = z.string().min(3).max(257);

export const automaticOperationsInput = z.strictObject({
  patch: z.literal(true).optional().describe("同意本次请求按工作区自动审批规则应用补丁"),
  commandId: z.string().regex(COMMAND_PREVIEW_ID, "命令 ID 只允许 1–32 个小写字母、数字和连字符")
    .optional().describe("同意本次请求按工作区自动审批规则执行这个登记命令"),
  temporaryCommand: temporaryCommandSchema.optional().describe("同意本次执行指定的工具与完整参数；工具必须在工作区登记"),
}).refine((value) => value.patch !== undefined || value.commandId !== undefined || value.temporaryCommand !== undefined, {
  message: "automaticOperations 至少提供 patch、commandId 或 temporaryCommand",
}).refine((value) => value.commandId === undefined || value.temporaryCommand === undefined, {
  message: "同一轮最多选择一个自动命令",
}).meta({ minProperties: 1, description: "本次请求同意自动执行的操作，至少提供一项；须符合工作区策略" });

export type AutomaticOperations = z.infer<typeof automaticOperationsInput>;

export const contextArtifactIdsInput = z.array(artifactIdSchema).max(32);

export const WORKSPACE_PATH_FALLBACK = "宿主未提供可靠的工作区绝对路径。请从 workspace_list 选择已有 workspaceId，或请本机操作员选择并授权目录。";

export const workspacePathInput = z.string().max(4096)
  .regex(/^\//, "workspacePath 必须是本机绝对目录路径。请使用已有 workspaceId 或请本机操作员选择目录。")
  .refine((value) => !/[\0\r\n]/.test(value), "workspacePath 不能包含控制字符")
  .describe("本机操作员已明确授权的项目绝对路径。与 workspaceId 二选一。");

const agentStartFields = {
  prompt: z.string().min(1).max(PROMPT_MAX_CHARS),
  clientRequestId: clientRequestIdSchema,
  serviceEpoch: serviceEpochSchema,
  sessionId: sessionIdSchema.optional(),
  profile: profileSchema.optional(),
  /** 新会话用显式后端或配置默认值，续接绑定会话已持久化的后端。 */
  backend: z.enum(["opencode", "codebuddy", "qoder"]).optional(),
  model: modelRefSchema.optional(),
  automaticOperations: automaticOperationsInput.optional(),
  contextArtifactIds: contextArtifactIdsInput.optional().describe("显式附给 OpenCode 或 CodeBuddy 的已登记文本工件"),
  timeoutMs: z.number().int().min(1000).max(3_600_000).optional(),
};

export const agentStartByWorkspaceIdInput = toolObject(
  { workspaceId: workspaceIdSchema, ...agentStartFields },
  { exemptTopLevel: ["model"] },
);

export const agentStartByWorkspacePathInput = toolObject(
  { workspacePath: workspacePathInput, ...agentStartFields },
  { exemptTopLevel: ["model", "workspacePath"] },
);

export const agentStartInput = toolObject(
  { workspaceId: workspaceIdSchema.optional(), workspacePath: workspacePathInput.optional(), ...agentStartFields },
  { exemptTopLevel: ["model", "workspacePath"] },
).superRefine(({ workspaceId, workspacePath }, ctx) => {
  if (workspaceId === undefined && workspacePath === undefined) {
    ctx.addIssue({ code: "custom", message: WORKSPACE_PATH_FALLBACK });
  } else if (workspaceId !== undefined && workspacePath !== undefined) {
    ctx.addIssue({ code: "custom", message: "workspaceId 与 workspacePath 必须二选一" });
  }
}).meta({ oneOf: [{ required: ["workspaceId"] }, { required: ["workspacePath"] }] });

export const agentGetInput = toolObject({ runId: runIdSchema });

export const agentWaitInput = toolObject({
  runs: z
    .array(
      z.strictObject({
        runId: runIdSchema,
        afterRevision: z.number().int().min(0).optional(),
      }),
    )
    .min(1)
    .max(8),
  returnWhen: z.enum(["any_change", "any_terminal", "all_terminal"]).optional(),
  timeoutMs: z.number().int().min(0).max(25_000).optional(),
});

export const agentEventsInput = toolObject({
  runId: runIdSchema,
  afterSeq: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const agentResultInput = toolObject({
  runId: runIdSchema,
  section: z.enum(["agentReported", "observed", "verification"]).optional(),
  offset: z.number().int().min(0).optional(),
  limitChars: z.number().int().min(1).max(16_000).optional(),
});

export const agentInterruptInput = toolObject({
  runId: runIdSchema,
  clientRequestId: clientRequestIdSchema,
  expectedRevision: z.number().int().min(0),
  serviceEpoch: serviceEpochSchema,
});

export const agentCancelInput = toolObject({
  runId: runIdSchema,
  clientRequestId: clientRequestIdSchema,
  expectedRevision: z.number().int().min(0),
  serviceEpoch: serviceEpochSchema,
});

export const agentSteerInput = toolObject({
  runId: runIdSchema,
  clientRequestId: clientRequestIdSchema,
  serviceEpoch: serviceEpochSchema,
  message: z.string().min(1).max(8000).refine((value) => value.trim().length > 0),
});

export const agentAnswerInput = toolObject({
  runId: runIdSchema,
  clientRequestId: clientRequestIdSchema,
  serviceEpoch: serviceEpochSchema,
  inputRequestId: idString("input"),
  answer: z.strictObject({
    kind: z.enum(QUESTION_KINDS),
    selections: z.array(z.string().min(1).max(256)).max(12),
    text: z.string().min(1).max(8000).nullable(),
  }),
});

export const agentSessionsInput = toolObject({
  cursor: z.string().max(256).optional(),
  workspaceId: workspaceIdSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const agentCloseInput = toolObject({
  sessionId: sessionIdSchema,
  clientRequestId: clientRequestIdSchema,
  expectedRevision: z.number().int().min(0),
  serviceEpoch: serviceEpochSchema,
});

export const artifactReadInput = toolObject({
  artifactId: artifactIdSchema,
  offset: z.number().int().min(0).optional(),
  limitChars: z.number().int().min(1).max(16_000).optional(),
});

export interface ToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

export interface ToolDefinition {
  readonly name: ToolName;
  readonly stage: "v0.1" | "v0.2" | "v0.3";
  /** 计划由哪个任务实现；用于「未实现不注册」的门禁，不是完成声明。 */
  readonly implementedIn: string;
  readonly annotations: ToolAnnotations;
  readonly schema: z.ZodObject<z.ZodRawShape>;
  readonly summary: string;
}

const readOnly = (idempotent = true): ToolAnnotations => ({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: idempotent,
  openWorldHint: false,
});

const mutating = (idempotent: boolean, destructive: boolean): ToolAnnotations => ({
  readOnlyHint: false,
  destructiveHint: destructive,
  idempotentHint: idempotent,
  openWorldHint: false,
});

export const TOOL_MANIFEST: readonly ToolDefinition[] = [
  {
    name: "agent_capabilities",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: readOnly(),
    schema: agentCapabilitiesInput,
    summary: "返回各后端与工作区组合的可用 profile、版本、工具及 serviceEpoch。查询不启动探针",
  },
  {
    name: "workspace_list",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: readOnly(),
    schema: workspaceListInput,
    summary: "列出本主体已登记的工作区 ID 与登记 profile。实际准入看 agent_capabilities",
  },
  {
    name: "agent_start",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: mutating(true, true),
    schema: agentStartInput,
    summary: "按已有 workspaceId 或经本机授权的 workspacePath 受理执行，快速返回 runId。两个选择字段须二选一。",
  },
  {
    name: "agent_get",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: readOnly(),
    schema: agentGetInput,
    summary: "读取 run 持久快照与结果指针",
  },
  {
    name: "agent_wait",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: readOnly(),
    schema: agentWaitInput,
    summary: "有界等待多个 run，返回 resultReady，等待回答时带 pendingInput。超时只结束等待",
  },
  {
    name: "agent_events",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: readOnly(),
    schema: agentEventsInput,
    summary: "按 seq 分页读取业务事件；只读，不改书签",
  },
  {
    name: "agent_result",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: readOnly(),
    schema: agentResultInput,
    summary: "分页读取结果；未完成返回 RESULT_NOT_READY",
  },
  {
    name: "agent_interrupt",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: mutating(true, false),
    schema: agentInterruptInput,
    summary: "请求中断当前执行，保留可继续的逻辑会话",
  },
  {
    name: "agent_cancel",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: mutating(true, false),
    schema: agentCancelInput,
    summary: "幂等取消 run，并撤销尚未执行的 successor",
  },
  {
    name: "agent_steer",
    stage: "v0.1",
    implementedIn: "OC-11",
    annotations: mutating(true, true),
    schema: agentSteerInput,
    summary: "给正在运行的 OpenCode 或 CodeBuddy 轮次追加指令，返回本轮接收回执",
  },
  {
    name: "agent_answer",
    stage: "v0.1",
    implementedIn: "OC-11",
    annotations: mutating(true, true),
    schema: agentAnswerInput,
    summary: "转交用户对 pendingInput 的事实回答，继续同一 OpenCode 或 CodeBuddy 轮次",
  },
  {
    name: "agent_sessions",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: readOnly(),
    schema: agentSessionsInput,
    summary: "列出本主体的逻辑会话与可恢复等级",
  },
  {
    name: "agent_close",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: mutating(true, false),
    schema: agentCloseInput,
    summary: "关闭 idle 会话资源；保留历史，活跃时返回 SESSION_BUSY",
  },
  {
    name: "artifact_read",
    stage: "v0.1",
    implementedIn: "OC-05",
    annotations: readOnly(),
    schema: artifactReadInput,
    summary: "按 artifactId 分页读取受控文本工件；拒绝任意 path/URL",
  },
];

export function findTool(name: string): ToolDefinition | undefined {
  return TOOL_MANIFEST.find((tool) => tool.name === name);
}

/**
 * 只返回「本版本要发布 + 已实际实现」的工具。
 * 传空集合是 OC-01 的正确状态：还没有 gateway，因此一个都不注册。
 */
export function registrableTools(implemented: ReadonlySet<ToolName>): readonly ToolDefinition[] {
  return TOOL_MANIFEST.filter((tool) => tool.stage === "v0.1" && implemented.has(tool.name));
}

export function unimplementedTools(implemented: ReadonlySet<ToolName>): readonly ToolDefinition[] {
  return TOOL_MANIFEST.filter((tool) => tool.stage === "v0.1" && !implemented.has(tool.name));
}
