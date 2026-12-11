/**
 * OpenCode 2.x HTTP routes and transcript projection. The loopback service
 * belongs to the bridge, which submits one foreground turn per session.
 */
import type { ModelSelection } from "../../contracts/backend.ts";
import type { NativeWriteValidation } from "../../contracts/native-write.ts";
import { isAnswerRepresentable, type QuestionOption, type QuestionSchema } from "../../contracts/input.ts";
import {
  OpenCodeApi,
  type AbortResult,
  type HealthResult,
  type MessagesResult,
  type PermissionsResult,
  type PromptInput,
  type PromptResult,
  type ProviderResult,
  type QuestionsResult,
  type SessionCreateInput,
  type SessionResult,
  type StatusResult,
  type VoidResult,
} from "./client.ts";
import type { HttpFailure, HttpResult, HttpSuccess, OpencodeHttpClient } from "./http.ts";
import { hasExactOpencodeNativeCatalog, OPENCODE_V2_WORKTREE_PLUGIN, opencodeV2PermissionRules } from "./profile.ts";
import { isBackendMessageId, parsePermissionList, type OpencodeMessage, type OpencodePart } from "./protocol.ts";
import type { NativeQuestionRequest } from "./questions.ts";

const sessions = "/api/session";
const controls = new Set([
  "agent-switched", "model-switched", "location-switched", "synthetic", "system", "skill", "shell", "compaction",
]);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function string(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function dataOf(body: unknown): unknown {
  return record(body)?.["data"];
}

function badResponse(result: HttpSuccess, message: string): HttpFailure {
  return { ok: false, kind: "unknown", status: result.status, message, body: null };
}

function notSent(message: string): HttpFailure {
  return { ok: false, kind: "not_sent", status: null, message, body: null };
}

function noContent(result: HttpResult, message: string): VoidResult {
  if (!result.ok) return result;
  return result.status === 204 ? { ok: true } : badResponse(result, message);
}

function pathFor(sessionId: string): string {
  return `${sessions}/${encodeURIComponent(sessionId)}`;
}

function sessionResult(result: HttpResult, expectedId?: string): SessionResult {
  if (!result.ok) return result;
  const sessionId = string(record(dataOf(result.body))?.["id"]);
  return sessionId !== null && sessionId.startsWith("ses_") && (expectedId === undefined || expectedId === sessionId)
    ? { ok: true, sessionId }
    : badResponse(result, "OpenCode 2.x 会话回执无法确认 ID");
}

function partOf(content: unknown, messageId: string, index: number): OpencodePart | null {
  const item = record(content);
  const type = item?.["type"];
  if (item === null || (type !== "text" && type !== "reasoning" && type !== "tool")) return null;
  const state = record(item["state"]);
  const status = state?.["status"];
  const toolState = status === "streaming" ? "pending"
    : status === "running" || status === "completed" || status === "error" ? status
    : "unknown";
  return {
    id: `${messageId}:${index}`,
    messageId,
    type,
    text: string(item["text"]),
    callId: type === "tool" ? string(item["id"]) : null,
    toolName: type === "tool" ? string(item["name"]) : null,
    toolState,
    toolInput: record(state?.["input"]),
    synthetic: false,
    ignored: false,
  };
}

/**
 * The V2 timeline has no parentID. A projected assistant belongs to the
 * preceding delivered user message in this ordered, private transcript.
 * Parked inbox items are never included in this mapping.
 */
function parseSnapshot(body: unknown, sessionId: string): readonly OpencodeMessage[] | null {
  const newestFirst = dataOf(body);
  if (!Array.isArray(newestFirst)) return null;
  const messages: OpencodeMessage[] = [];
  const seenIds = new Set<string>();
  let userIndex: number | null = null;
  let assistantIndex: number | null = null;
  for (const raw of newestFirst.slice().reverse()) {
    const entry = record(raw);
    if (entry === null) return null;
    const type = string(entry["type"]);
    const id = string(entry["id"]);
    const time = record(entry["time"]);
    const createdMs = number(time?.["created"]);
    if (type === null || id === null || !isBackendMessageId(id) || seenIds.has(id) || createdMs === null ||
      (entry["sessionID"] !== undefined && entry["sessionID"] !== sessionId)) return null;
    seenIds.add(id);
    if (type === "idle") {
      const outcome = entry["outcome"];
      if (outcome !== "succeeded" && outcome !== "failed" && outcome !== "interrupted") return null;
      for (const index of [userIndex, assistantIndex]) {
        const previous = index === null ? undefined : messages[index];
        if (index !== null && previous !== undefined) {
          messages[index] = { ...previous, v2IdleOutcome: outcome };
        }
      }
      userIndex = null;
      assistantIndex = null;
      continue;
    }
    if (controls.has(type)) continue;
    if (type !== "user" && type !== "assistant") return null;
    const content = type === "user" ? [{ type: "text", text: entry["text"] }] : entry["content"];
    if (!Array.isArray(content)) return null;
    const parts = content.map((item, index) => partOf(item, id, index));
    if (parts.some((part) => part === null)) return null;
    const model = record(entry["model"]);
    const tokens = record(entry["tokens"]);
    const transcriptIndex = messages.length;
    if (type === "user") {
      userIndex = transcriptIndex;
      assistantIndex = null;
    } else if (userIndex !== null) {
      assistantIndex = transcriptIndex;
    }
    messages.push({
      id,
      sessionId,
      role: type,
      parentId: type === "assistant" && userIndex !== null ? messages[userIndex]?.id ?? null : null,
      createdMs,
      completedMs: number(time?.["completed"]),
      finish: string(entry["finish"]),
      errorName: string(record(entry["error"])?.["type"]),
      providerId: string(model?.["providerID"]),
      modelId: string(model?.["id"]),
      inputTokens: number(tokens?.["input"]),
      outputTokens: number(tokens?.["output"]),
      parts: parts.filter((part) => part !== null),
      transcriptIndex,
    });
  }
  return messages;
}

type InboxResult = { readonly ok: true; readonly ids: readonly string[] } | HttpFailure;

interface QuestionField {
  readonly key: string;
  readonly schema: QuestionSchema;
}

function questionField(raw: unknown, index: number): QuestionField | null {
  const field = record(raw);
  const key = string(field?.["key"]);
  const question = string(field?.["description"]);
  const type = field?.["type"];
  const choices = field?.["options"];
  if (key === null || key !== `q${index}` || question === null || !question.trim() || question.length > 2_048 ||
    (type !== "string" && type !== "multiselect") || !Array.isArray(choices) || choices.length < 2 || choices.length > 4) return null;
  const options: QuestionOption[] = [];
  const values = new Set<string>();
  for (const rawOption of choices) {
    const option = record(rawOption);
    const value = string(option?.["value"]);
    const label = string(option?.["label"]);
    if (value === null || label === null || !value.trim() || !label.trim() || value.length > 256 || label.length > 256 ||
      values.has(value)) return null;
    const description = string(option?.["description"]);
    values.add(value);
    options.push({ value, label, ...(description === null ? {} : { description: description.slice(0, 512) }) });
  }
  return { key, schema: { question, kind: type === "string" ? "single_choice" : "multi_choice", options } };
}

const OPENAPI_ROUTE = "/openapi.json";

function openApiDocument(body: unknown): Record<string, unknown> | null {
  const document = record(body);
  const version = string(document?.openapi);
  return document && version && /^3\.[01]\.\d+$/.test(version) && record(document.paths) ? document : null;
}

/** The release schema uses local component references. Never fetch locations from the document. */
function schemaAt(document: Record<string, unknown>, input: unknown): Record<string, unknown> | null {
  const schema = record(input);
  if (schema === null || !Object.hasOwn(schema, "$ref")) return schema;
  const ref = string(schema["$ref"]);
  const name = ref && /^#\/components\/schemas\/([A-Za-z0-9_.-]+)$/.exec(ref)?.[1];
  const components = record(record(document.components)?.schemas);
  return name && components && Object.hasOwn(components, name) && Object.keys(schema).length === 1
    ? record(components[name]) : null;
}

/** Read only the declared request payload. Never try alternate write payloads. */
function permissionReplyField(document: Record<string, unknown> | null): "decision" | "reply" | null {
  if (!document) return null;
  const path = record(record(document.paths)?.["/api/session/{sessionID}/permission/{requestID}/reply"]);
  const method = record(path?.post);
  if (method?.operationId !== "session.permission.reply" || !record(record(method.responses)?.["204"])) return null;
  const json = record(record(record(method.requestBody)?.content)?.["application/json"]);
  const schema = schemaAt(document, json?.schema);
  const required = schema?.required;
  if (!Array.isArray(required) || required.length !== 1 || schema?.type !== "object" ||
      schema.allOf !== undefined || schema.anyOf !== undefined || schema.oneOf !== undefined) return null;
  const [field] = required;
  if (field !== "decision" && field !== "reply") return null;
  const props = record(schema.properties);
  if (!props || Object.keys(props).some(key => key !== field && key !== "message")) return null;
  const value = schemaAt(document, props[field]);
  const values = value?.enum;
  return value?.type === "string" && Array.isArray(values) && values.includes("once") && values.includes("reject") ? field : null;
}

interface PendingForm {
  readonly sessionId: string;
  readonly fields: readonly QuestionField[];
}

export class OpenCodeV2Api extends OpenCodeApi {
  readonly #version: string;
  readonly #allowNativeWrite: boolean;
  readonly #pid: number | undefined;
  readonly #workspaceRoot: string | undefined;
  readonly #pendingForms = new Map<string, PendingForm>();

  constructor(http: OpencodeHttpClient, version: string, allowNativeWrite = false, pid?: number, workspaceRoot?: string) {
    super(http);
    this.#version = version;
    this.#allowNativeWrite = allowNativeWrite;
    this.#pid = pid;
    this.#workspaceRoot = workspaceRoot;
  }

  override async health(): Promise<HealthResult> {
    let route = "/api/info";
    let result = await this.client.requestJson(route, { timeoutMs: 5_000 });
    if (result.status === 404 || (result.ok && typeof result.body === "string" && /^\s*</.test(result.body))) {
      route = "/api/health";
      result = await this.client.requestJson(route, { timeoutMs: 5_000 });
    }
    if (!result.ok) return result;
    const body = record(result.body);
    return body?.["version"] === this.#version && typeof body["pid"] === "number" &&
        (this.#pid === undefined || body["pid"] === this.#pid) &&
        (route !== "/api/health" || body["healthy"] === true)
      ? { ok: true, version: this.#version, healthy: true, route }
      : badResponse(result, "OpenCode 2.x 健康检查未确认原 worker 的版本及身份");
  }

  async nativeToolPluginDisabled(): Promise<boolean> {
    const query = this.#workspaceRoot === undefined ? "" :
      "?" + new URLSearchParams({ "location[directory]": this.#workspaceRoot }).toString();
    const result = await this.client.requestJson("/api/plugin" + query, { timeoutMs: 5_000 });
    if (!result.ok || result.status !== 200) return false;
    const plugins = dataOf(result.body);
    if (!Array.isArray(plugins) || plugins.length === 0) return false;
    const seen = new Set<string>();
    for (const item of plugins) {
      const plugin = record(item);
      const id = string(plugin?.["id"]);
      const status = string(record(plugin?.["state"])?.["status"]);
      if (id === null || id.length === 0 || seen.has(id) || status === null ||
          (id === OPENCODE_V2_WORKTREE_PLUGIN && status !== "disabled")) return false;
      seen.add(id);
    }
    return true;
  }

  /** Inspect the version's own live context compiler for the selected model and current call. */
  async hasNativeToolCatalog(
    sessionId: string, model: ModelSelection, call?: Pick<NativeWriteValidation, "messageId" | "toolCallId" | "tool">,
  ): Promise<boolean> {
    const route = "/api/experimental/session/" + encodeURIComponent(sessionId) + "/context/raw?includePrompt=true";
    const result = await this.client.requestJson(route, { timeoutMs: 5_000 });
    if (!result.ok || result.status !== 200) return false;
    const data = record(dataOf(result.body));
    const selected = record(data?.["model"]);
    const variant = selected?.["variant"];
    const parts = data?.["parts"];
    const throughSeq = number(data?.["throughSeq"]);
    if (data?.["sessionID"] !== sessionId || data["source"] !== "live" ||
        selected?.["id"] !== model.modelID || selected["providerID"] !== model.providerID || (variant !== undefined && variant !== "default") ||
        throughSeq === null || !Number.isSafeInteger(throughSeq) || throughSeq < 0 || !Array.isArray(parts)) return false;

    const rows = parts.map(record);
    if (rows.some((part) => part === null || (part["slot"] !== "system" && part["slot"] !== "tools" && part["slot"] !== "messages"))) return false;
    const toolParts = rows.filter((part) => part?.["slot"] === "tools");
    const toolPart = toolParts[0];
    if (toolParts.length !== 1 || toolPart?.["role"] !== "tools" || toolPart["wire"] !== "tools.definitions[]" ||
        typeof toolPart["text"] !== "string") return false;
    try {
      const definitions: unknown = JSON.parse(toolPart["text"]);
      if (!Array.isArray(definitions) || !hasExactOpencodeNativeCatalog(definitions.map((item: unknown) => record(item)?.["name"]))) return false;
    } catch {
      return false;
    }
    if (call === undefined) return true;
    return throughSeq > 0 && rows.filter((part) => {
      const ref = record(part?.["ref"]);
      return part?.["slot"] === "messages" && part["role"] === "assistant" &&
        ref?.["kind"] === "part" && ref["messageID"] === call.messageId &&
        ref["partID"] === call.toolCallId && ref["toolName"] === call.tool;
    }).length === 1;
  }

  override async providers(): Promise<ProviderResult> {
    const [providers, models] = await Promise.all([
      this.client.requestJson("/api/provider"),
      this.client.requestJson("/api/model"),
    ]);
    if (!providers.ok) return providers;
    if (!models.ok) return models;
    const providerList = dataOf(providers.body);
    const modelList = dataOf(models.body);
    if (!Array.isArray(providerList)) return badResponse(providers, "OpenCode 2.x 供应商列表形状不符");
    if (!Array.isArray(modelList)) return badResponse(models, "OpenCode 2.x 模型列表形状不符");
    const ids = new Set<string>();
    const byProvider = new Map<string, Set<string>>();
    for (const entry of providerList) {
      const id = string(record(entry)?.["id"]);
      if (id === null) return badResponse(providers, "OpenCode 2.x 供应商缺少 ID");
      ids.add(id);
      byProvider.set(id, new Set());
    }
    for (const entry of modelList) {
      const model = record(entry);
      const id = string(model?.["id"]);
      const provider = string(model?.["providerID"]);
      if (provider === null || id === null) return badResponse(models, "OpenCode 2.x 模型缺少标识");
      if (model?.["enabled"] !== false) byProvider.get(provider)?.add(id);
    }
    return {
      ok: true,
      value: {
        ids: [...ids],
        connected: [...ids],
        models: Object.fromEntries([...byProvider].map(([id, names]) => [id, [...names]])),
      },
    };
  }

  override async createSession(input: SessionCreateInput): Promise<SessionResult> {
    // An advertised read endpoint permits offering the question tool. Any
    // response or answer still has to pass the session and call-ID checks.
    const description = await this.client.requestJson(OPENAPI_ROUTE, { timeoutMs: 1500 });
    const schema = description.ok ? openApiDocument(description.body) : null;
    if (this.#allowNativeWrite && !await this.nativeToolPluginDisabled()) {
      return notSent("OpenCode 未能确认原生编辑的内置工具插件已停用");
    }
    if (this.#allowNativeWrite && permissionReplyField(schema) === null) {
      return notSent("OpenCode 原生验收缺少明确的权限回复 schema");
    }
    const paths = record(schema?.paths);
    const offersForms = record(record(paths?.["/api/session/{sessionID}/form"])?.get) !== null;
    // Keep session-level rules aligned with the worker's native permissions.
    return sessionResult(await this.client.requestJson(sessions, {
      method: "POST",
      write: true,
      body: {
        title: input.title,
        model: { providerID: input.providerID, id: input.modelID },
        permissions: opencodeV2PermissionRules(this.#allowNativeWrite, offersForms),
      },
    }));
  }

  override async getSession(sessionId: string): Promise<SessionResult> {
    return sessionResult(await this.client.requestJson(pathFor(sessionId)), sessionId);
  }

  override async promptAsync(sessionId: string, input: PromptInput): Promise<PromptResult> {
    const switched = await this.client.requestJson(`${pathFor(sessionId)}/model`, {
      method: "POST",
      write: true,
      body: { model: { providerID: input.providerID, id: input.modelID } },
    });
    const selection = noContent(switched, "OpenCode 2.x 模型切换回执无法确认");
    if (!selection.ok) {
      // Only the model selection request was sent; no prompt was submitted.
      return { ...selection, kind: "rejected", body: null, message: `选择模型失败，未提交消息：${selection.message}` };
    }
    return this.submit(sessionId, input, true);
  }

  private async submit(sessionId: string, input: PromptInput, resume: boolean, timeoutMs?: number): Promise<PromptResult> {
    if (this.#allowNativeWrite && !await this.nativeToolPluginDisabled()) {
      return notSent("OpenCode 原生编辑的内置工具插件状态未确认，未提交消息");
    }
    if (this.#allowNativeWrite && !await this.hasNativeToolCatalog(sessionId, input)) {
      return notSent("OpenCode 当前模型的原生编辑工具目录未确认，未提交消息");
    }
    const result = await this.client.requestJson(`${pathFor(sessionId)}/prompt`, {
      method: "POST",
      write: true,
      timeoutMs,
      body: { id: input.messageID, text: input.text, delivery: "steer", resume },
    });
    if (!result.ok) return result;
    const receipt = record(dataOf(result.body));
    return receipt?.["id"] === input.messageID && receipt["sessionID"] === sessionId &&
      receipt["type"] === "user" && receipt["delivery"] === "steer" && record(receipt["payload"])?.["text"] === input.text
      ? { ok: true, status: result.status }
      : badResponse(result, "OpenCode 2.x 消息受理回执无法确认");
  }

  override async appendPrompt(sessionId: string, input: PromptInput, timeoutMs: number): Promise<VoidResult> {
    const result = await this.submit(sessionId, input, false, timeoutMs);
    return result.ok ? { ok: true } : result;
  }

  override async messages(sessionId: string): Promise<MessagesResult> {
    const result = await this.client.requestJson(`${pathFor(sessionId)}/message?order=desc&limit=200`);
    if (!result.ok) return result;
    const messages = parseSnapshot(result.body, sessionId);
    return messages === null ? badResponse(result, "OpenCode 2.x 会话消息形状不符")
      : { ok: true, value: { messages, skipped: 0 } };
  }

  override async questions(sessionId?: string): Promise<QuestionsResult> {
    if (sessionId === undefined) return notSent("OpenCode 2.x 问答接口需要会话 ID");

    const result = await this.client.requestJson(`${pathFor(sessionId)}/form`);
    if (!result.ok && result.status === 404) return { ok: true, value: [] };
    if (!result.ok) return result;
    const forms = dataOf(result.body);
    if (!Array.isArray(forms)) return badResponse(result, "OpenCode 2.x 待答表单形状不符");
    const requests: NativeQuestionRequest[] = [];
    const seen = new Set<string>();
    for (const [id, tracked] of this.#pendingForms) {
      if (tracked.sessionId === sessionId) this.#pendingForms.delete(id);
    }
    for (const raw of forms) {
      const form = record(raw);
      const id = string(form?.["id"]);
      if (id === null || !id.startsWith("frm_") || id.length > 128 || seen.has(id) || form?.["sessionID"] !== sessionId) {
        return badResponse(result, "OpenCode 2.x 待答表单缺少有效归属");
      }
      seen.add(id);
      const metadata = record(form["metadata"]);
      if (metadata?.["kind"] !== "question") continue;
      const tool = record(metadata["tool"]);
      const toolMessageId = string(tool?.["messageID"]);
      const toolCallId = string(tool?.["id"]);
      if (toolMessageId === null || toolCallId === null) continue;
      const rawFields = form["fields"];
      const fields = Array.isArray(rawFields) && rawFields.length > 0 && rawFields.length <= 4
        ? rawFields.map(questionField)
        : [];
      const valid = fields.filter((field): field is QuestionField => field !== null);
      const supported = valid.length > 0 && valid.length === fields.length;
      requests.push({
        id, sessionId, toolMessageId, toolCallId,
        questions: supported ? valid.map(({ schema }) => schema) : null,
      });
      if (supported) this.#pendingForms.set(id, { sessionId, fields: valid });
    }
    return { ok: true, value: requests };
  }

  override async replyQuestion(
    requestId: string, answers: readonly (readonly string[])[], timeoutMs: number, sessionId?: string,
  ): Promise<VoidResult> {
    const tracked = this.#pendingForms.get(requestId);
    if (sessionId === undefined || tracked?.sessionId !== sessionId || answers.length !== tracked.fields.length) {
      return notSent("OpenCode 2.x 未登记可回复的问题");
    }
    const entries: [string, string | readonly string[]][] = [];
    for (const [index, field] of tracked.fields.entries()) {
      const selections = answers[index];
      if (selections === undefined || new Set(selections).size !== selections.length ||
        !isAnswerRepresentable(field.schema, { kind: field.schema.kind, selections, text: null })) {
        return notSent("OpenCode 2.x 答案无法匹配已登记字段");
      }
      entries.push([field.key, field.schema.kind === "single_choice" ? selections[0]! : selections]);
    }
    this.#pendingForms.delete(requestId);
    return noContent(await this.client.requestJson(`${pathFor(sessionId)}/form/${encodeURIComponent(requestId)}/reply`, {
      method: "POST",
      write: true,
      timeoutMs,
      body: { answer: Object.fromEntries(entries) },
    }), "OpenCode 2.x 问题回复未确认");
  }

  override async permissions(): Promise<PermissionsResult> {
    const result = await this.client.requestJson("/api/permission/request");
    if (!result.ok) return result;
    const requests = dataOf(result.body);
    if (!Array.isArray(requests)) return badResponse(result, "OpenCode 2.x 待批列表形状不符");
    const value = parsePermissionList(requests.map((entry: unknown) => {
      const request = record(entry);
      const source = record(request?.["source"]);
      return {
        id: request?.["id"],
        sessionID: request?.["sessionID"],
        permission: request?.["action"],
        patterns: request?.["resources"],
        metadata: request?.["metadata"],
        tool: source?.["type"] === "tool" ? { messageID: source["messageID"], callID: source["id"] } : null,
      };
    }));
    return value.skipped === 0 ? { ok: true, value } : badResponse(result, "OpenCode 2.x 待批列表包含无法识别的请求");
  }

  override async replyPermission(
    requestId: string, reply: "once" | "reject", sessionId?: string, prepareOnce?: () => Promise<(() => boolean) | null>,
  ): Promise<VoidResult> {
    if (!sessionId) return notSent("OpenCode 2.x 权限回复需要会话 ID");
    if (reply === "once" && (!this.#allowNativeWrite || prepareOnce === undefined)) return notSent("OpenCode 2.x 原生写入审批未启用");
    const description = await this.client.requestJson(OPENAPI_ROUTE, { timeoutMs: 1500 });
    const schema = description.ok ? openApiDocument(description.body) : null;
    const field = permissionReplyField(schema);
    if (field === null) return notSent("OpenCode 未提供可确认的权限回复 schema；应停止轮次");
    if (reply === "once") {
      try {
        if (!await this.nativeToolPluginDisabled()) return notSent("OpenCode 原生编辑的内置工具插件状态未确认");
        const commit = await prepareOnce?.();
        if (commit?.() !== true) return notSent("OpenCode 原生写入未通过发放前复核");
      } catch {
        return notSent("OpenCode 原生写入无法持久化放行证据");
      }
    }
    return noContent(await this.client.requestJson(`${pathFor(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`, {
      method: "POST",
      write: true,
      body: { [field]: reply },
    }), "OpenCode 2.x 权限回复未确认");
  }

  private async inbox(sessionId: string, timeoutMs?: number): Promise<InboxResult> {
    const result = await this.client.requestJson(`${pathFor(sessionId)}/inbox`, { timeoutMs });
    if (!result.ok) return result;
    const items = dataOf(result.body);
    if (!Array.isArray(items)) return badResponse(result, "OpenCode 2.x 收件箱形状不符");
    const ids: string[] = [];
    for (const entry of items) {
      const item = record(entry);
      const id = string(item?.["id"]);
      if (item?.["sessionID"] !== sessionId || id === null || !isBackendMessageId(id)) {
        return badResponse(result, "OpenCode 2.x 收件箱包含无法确认的消息");
      }
      ids.push(id);
    }
    return { ok: true, ids };
  }

  async cancelPending(sessionId: string, messageIds: ReadonlySet<string>): Promise<VoidResult> {
    if (messageIds.size === 0) return { ok: true };
    const inbox = await this.inbox(sessionId);
    if (!inbox.ok) return inbox;
    let unconfirmed: HttpFailure | null = null;
    for (const id of inbox.ids) {
      if (!messageIds.has(id)) continue;
      const result = noContent(await this.client.requestJson(`${pathFor(sessionId)}/inbox/${encodeURIComponent(id)}`, {
        method: "DELETE", write: true,
      }), "OpenCode 2.x 收件箱撤回未确认");
      if (!result.ok) unconfirmed ??= result;
    }
    return unconfirmed ?? { ok: true };
  }

  override async abort(sessionId: string, messageIds?: ReadonlySet<string>): Promise<AbortResult> {
    const cancelled: VoidResult = messageIds === undefined ? { ok: true } : await this.cancelPending(sessionId, messageIds);
    const result = await this.client.requestJson(`${pathFor(sessionId)}/interrupt`, { method: "POST", write: true });
    if (!result.ok) return result;
    if (!cancelled.ok) return cancelled;
    const interrupted = record(result.body)?.["interrupted"];
    return typeof interrupted === "boolean" ? { ok: true, acknowledged: interrupted }
      : badResponse(result, "OpenCode 2.x 中断回执形状不符");
  }

  override async sessionStatus(sessionId: string, timeoutMs?: number): Promise<StatusResult> {
    // Read the active set after the inbox, so concurrent delivery cannot make
    // an earlier inactive snapshot and a later empty inbox look settled.
    const inbox = await this.inbox(sessionId, timeoutMs);
    if (!inbox.ok) return inbox;
    const result = await this.client.requestJson(`${sessions}/active`, { timeoutMs });
    if (!result.ok) return result;
    const active = record(dataOf(result.body));
    if (active === null) return badResponse(result, "OpenCode 2.x 活跃会话列表形状不符");
    if (Object.hasOwn(active, sessionId)) {
      return record(active[sessionId])?.["type"] === "running" ? { ok: true, value: "busy" }
        : badResponse(result, "OpenCode 2.x 活跃会话状态形状不符");
    }
    return { ok: true, value: inbox.ids.length === 0 ? "idle" : "absent" };
  }

  override async openEventStream(signal: AbortSignal): Promise<{ ok: true; body: ReadableStream<Uint8Array> } | HttpFailure> {
    const stream = await this.client.openStream("/api/event", signal);
    return stream.ok ? { ok: true, body: stream.body } : stream;
  }
}
