/**
 * 受控补丁格式（OC-10-03）。
 *
 * 为什么自定义格式而不用 unified diff
 * -----------------------------------
 * 1. **可校验**：本格式只允许「整文件替换／新增／删除」三种语义，应用结果与
 *    提议内容一一对应，可以用 sha256 直接证明「应用后就是提议的那份内容」。
 *    unified diff 的行号、上下文容错会让「应用成功但结果不是模型说的那样」变成常态。
 * 2. **可复算**：规范化后的补丁文本就是 `contentText`，它的哈希进 payloadHash；
 *    没有空白、行号这类与语义无关的噪声。
 * 3. **不可歧义**：内容行必须带 `+` 前缀。省略前缀的行一律拒绝，不做猜测性修复——
 *    宁可让提议失败，也不把「模型少写了前缀」变成「文件少了半段」。
 *
 * 代价：Update 要求给出**完整**新内容，大文件会占配额。上限沿用
 * `OPERATION_LIMITS.maxContentBytes`（256 KiB），超出直接拒绝，不截断。
 *
 * 文本中的形态（模型输出）
 * ------------------------
 * ```
 * <<<ZBRIDGE_PATCH
 * *** Begin Patch
 * *** Add File: docs/new.md
 * +# 新文档
 * *** Update File: src/a.ts
 * +export const a = 1;
 * *** Delete File: tmp/old.txt
 * *** End Patch
 * ZBRIDGE_PATCH>>>
 * ```
 * 标记 `<<<ZBRIDGE_PATCH` / `ZBRIDGE_PATCH>>>` 的作用是把它与普通代码块区分开：
 * 模型在回答里贴示例代码不会被误当成提议。
 */
import { assertPatchTargetAllowed, byteLengthUtf8, OPERATION_LIMITS, OperationRejectedError } from "./operation.ts";
import { ZBridgeError } from "./errors.ts";

/** 模型输出里的块标记；daemon 只认标记内的内容。 */
export const PATCH_MARKER_OPEN = "<<<ZBRIDGE_PATCH";
export const PATCH_MARKER_CLOSE = "ZBRIDGE_PATCH>>>";

export const PATCH_BEGIN = "*** Begin Patch";
export const PATCH_END = "*** End Patch";
const DIRECTIVE_ADD = "*** Add File: ";
const DIRECTIVE_UPDATE = "*** Update File: ";
const DIRECTIVE_DELETE = "*** Delete File: ";
/** 内容行前缀；`++x` 表示内容本身以 `+` 开头。 */
const CONTENT_PREFIX = "+";

export type PatchFileKind = "add" | "update" | "delete";

/** 一个目标文件的变更。`content` 是**完整新内容**；delete 为 null。 */
export interface PatchFileOp {
  readonly kind: PatchFileKind;
  readonly path: string;
  readonly content: string | null;
}

export interface ParsedPatch {
  readonly files: readonly PatchFileOp[];
}

/**
 * 解析失败原因码。写进事件与错误 details，便于调用方稳定分支；
 * 与 operation 的拒收码分开：这里描述「补丁文本不合格式」，那里描述「操作不合法」。
 */
export const PATCH_REJECTIONS = [
  "marker_unbalanced",
  "marker_missing",
  "begin_missing",
  "end_missing",
  "directive_missing",
  "directive_unknown",
  "directive_duplicate",
  "content_line_invalid",
  "delete_with_content",
  "empty_patch",
  "content_too_large",
  "too_many_files",
  "path_invalid",
  "path_protected",
  "trailing_content",
] as const;
export type PatchRejection = (typeof PATCH_REJECTIONS)[number];

export class PatchFormatError extends ZBridgeError {
  readonly reason: PatchRejection;
  constructor(reason: PatchRejection, message: string, details?: Record<string, string | number>) {
    super("INVALID_ARGUMENT", message, details === undefined ? {} : { details });
    this.name = "PatchFormatError";
    this.reason = reason;
  }
}

/**
 * 提取文本里所有**完整**的补丁块（含 Begin/End Patch 行）。
 * 标记不配对、或只出现开始标记没有结束标记时，抛 marker_unbalanced——
 * 半截补丁绝不能进入可批准状态。
 */
export function extractPatchPayloads(text: string): readonly string[] {
  const payloads: string[] = [];
  let cursor = 0;
  for (;;) {
    const open = text.indexOf(PATCH_MARKER_OPEN, cursor);
    if (open === -1) break;
    const bodyStart = text.indexOf("\n", open);
    if (bodyStart === -1) throw new PatchFormatError("marker_unbalanced", "补丁开始标记后没有内容");
    const close = text.indexOf(PATCH_MARKER_CLOSE, bodyStart);
    if (close === -1) throw new PatchFormatError("marker_unbalanced", "补丁块缺少结束标记");
    payloads.push(text.slice(bodyStart + 1, close));
    cursor = close + PATCH_MARKER_CLOSE.length;
  }
  const strayClose = text.indexOf(PATCH_MARKER_CLOSE, cursor);
  if (strayClose !== -1) throw new PatchFormatError("marker_unbalanced", "补丁块结束标记没有对应开始标记");
  return payloads;
}

/** 把行尾统一成 `\n`；`\r\n` 只做规范化，不改变语义。 */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * 解析单个补丁块。严格模式：
 * - 必须以 `*** Begin Patch` 开始、`*** End Patch` 结束（两者之间只允许指令与内容行）；
 * - 每个文件先出现指令，再出现内容行；
 * - 内容行必须以 `+` 开头；完全空行（长度为 0）忽略；
 * - delete 不允许内容行；
 * - 同一路径不得重复。
 */
export function parsePatchPayload(payload: string): ParsedPatch {
  const lines = normalizeNewlines(payload).split("\n");
  // 首尾空行由块边界产生，先剔除，避免把模型多写的空行当成格式错误。
  while (lines.length > 0 && (lines[0] ?? "").trim() === "") lines.shift();
  while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") lines.pop();
  if (lines.length === 0) throw new PatchFormatError("empty_patch", "补丁块为空");
  if (lines[0] !== PATCH_BEGIN) throw new PatchFormatError("begin_missing", `补丁块第一行必须是 ${PATCH_BEGIN}`);
  if (lines[lines.length - 1] !== PATCH_END) {
    throw new PatchFormatError("end_missing", `补丁块最后一行必须是 ${PATCH_END}`);
  }

  const files: PatchFileOp[] = [];
  const seen = new Set<string>();
  let current: { kind: PatchFileKind; path: string; lines: string[] } | null = null;

  const flush = (): void => {
    if (current === null) return;
    const content = current.lines.length === 0 ? "" : `${current.lines.join("\n")}\n`;
    if (current.kind === "delete") {
      if (current.lines.length > 0) {
        throw new PatchFormatError("delete_with_content", `删除指令不接受内容行: ${current.path}`);
      }
      files.push({ kind: "delete", path: current.path, content: null });
    } else {
      files.push({ kind: current.kind, path: current.path, content });
    }
    current = null;
  };

  for (const line of lines.slice(1, -1)) {
    if (line === "") continue; // 指令之间的空行无语义
    if (line.startsWith("*** ")) {
      if (!line.startsWith(DIRECTIVE_ADD) && !line.startsWith(DIRECTIVE_UPDATE) && !line.startsWith(DIRECTIVE_DELETE)) {
        // `*** End Patch` 只允许出现在最后一行；中间出现即为格式错误。
        throw new PatchFormatError("directive_unknown", `无法识别的指令: ${line.slice(0, 64)}`);
      }
      flush();
      const kind: PatchFileKind = line.startsWith(DIRECTIVE_ADD)
        ? "add"
        : line.startsWith(DIRECTIVE_UPDATE)
          ? "update"
          : "delete";
      const prefix = kind === "add" ? DIRECTIVE_ADD : kind === "update" ? DIRECTIVE_UPDATE : DIRECTIVE_DELETE;
      const path = line.slice(prefix.length).trim();
      if (path.length === 0) throw new PatchFormatError("directive_missing", "指令缺少目标路径");
      if (seen.has(path)) throw new PatchFormatError("directive_duplicate", `同一路径出现多次: ${path}`);
      seen.add(path);
      try {
        // 一次校验到位：相对路径规则 + 受保护的控制面文件（.git／后端配置／.env 等）。
        assertPatchTargetAllowed(path);
      } catch (error) {
        if (error instanceof OperationRejectedError) {
          // 受保护路径单独一个原因码：调用方要能区分「路径写错」与「想改控制面」。
          const reason: PatchRejection = error.reason === "path_protected" ? "path_protected" : "path_invalid";
          throw new PatchFormatError(reason, `目标路径不合法: ${path}（${error.reason}）`, {
            path,
            reason: error.reason,
          });
        }
        throw error;
      }
      current = { kind, path, lines: [] };
      continue;
    }
    if (current === null) {
      throw new PatchFormatError("trailing_content", `内容行不属于任何文件: ${line.slice(0, 64)}`);
    }
    if (!line.startsWith(CONTENT_PREFIX)) {
      throw new PatchFormatError("content_line_invalid", `内容行必须以 + 开头: ${current.path}`);
    }
    current.lines.push(line.slice(CONTENT_PREFIX.length));
  }
  flush();

  if (files.length === 0) throw new PatchFormatError("empty_patch", "补丁块没有包含任何文件");
  if (files.length > OPERATION_LIMITS.maxTargets) {
    throw new PatchFormatError("too_many_files", `单次补丁最多 ${OPERATION_LIMITS.maxTargets} 个文件`);
  }
  return { files };
}

/** 提取并解析文本中的全部补丁。没有补丁块返回空数组（不是错误）。 */
export function parsePatchesFromText(text: string): readonly ParsedPatch[] {
  return extractPatchPayloads(text).map((payload) => parsePatchPayload(payload));
}

/**
 * 规范化渲染。**这是 `contentText` 的唯一来源**：
 * 解析 → 渲染 → 落库 → 哈希，四处必须是同一份字符串。
 */
export function renderPatch(files: readonly PatchFileOp[]): string {
  const lines: string[] = [PATCH_BEGIN];
  for (const file of files) {
    const directive =
      file.kind === "add" ? DIRECTIVE_ADD : file.kind === "update" ? DIRECTIVE_UPDATE : DIRECTIVE_DELETE;
    lines.push(`${directive}${file.path}`);
    if (file.kind === "delete") continue;
    const content = file.content ?? "";
    // 末尾换行不产生空内容行；空文件就是「指令后直接下一个指令」。
    const body = content.endsWith("\n") ? content.slice(0, -1) : content;
    if (body.length === 0) continue;
    for (const line of body.split("\n")) lines.push(`${CONTENT_PREFIX}${line}`);
  }
  lines.push(PATCH_END);
  const rendered = `${lines.join("\n")}\n`;
  if (byteLengthUtf8(rendered) > OPERATION_LIMITS.maxContentBytes) {
    throw new PatchFormatError(
      "content_too_large",
      `补丁正文 ${byteLengthUtf8(rendered)} 字节超过上限 ${OPERATION_LIMITS.maxContentBytes}`,
    );
  }
  return rendered;
}

/** 一次解析 + 规范化：模型输出 → 可落库的补丁文本与文件清单。 */
export function canonicalizePatch(payload: string): { readonly text: string; readonly files: readonly PatchFileOp[] } {
  const parsed = parsePatchPayload(payload);
  const text = renderPatch(parsed.files);
  // 渲染后重新解析一次，保证「落库文本」与「执行的清单」完全一致；
  // 渲染器若因 bug 丢行，这里会立刻暴露，而不是等到应用阶段。
  const recheck = parsePatchPayload(text);
  if (JSON.stringify(recheck.files) !== JSON.stringify(parsed.files)) {
    throw new PatchFormatError("content_line_invalid", "补丁规范化后与解析结果不一致，拒绝登记");
  }
  return { text, files: parsed.files };
}

/** 人类可读的变更摘要（diff 工件用）。不含完整正文，只说明每个文件做了什么。 */
export function summarizePatch(files: readonly PatchFileOp[]): string {
  const lines: string[] = [`# patch summary`, `# files=${files.length}`];
  for (const file of files) {
    const marker = file.kind === "add" ? "A" : file.kind === "update" ? "M" : "D";
    const size = file.content === null ? "-" : `${byteLengthUtf8(file.content)}B`;
    lines.push(`${marker} ${file.path} (${size})`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 注入给模型的格式说明。三后端共用同一段文本（都是 prompt 通道），
 * 因此不需要为 CLI 差异各写一套。
 */
export function patchInstruction(): string {
  return [
    "【受控补丁协议】",
    "如果你要修改工作副本中的文件，请在回答里输出一个补丁块，格式严格如下：",
    PATCH_MARKER_OPEN,
    PATCH_BEGIN,
    `${DIRECTIVE_ADD}相对路径/新文件.txt`,
    "+文件第一行",
    "+文件第二行",
    `${DIRECTIVE_UPDATE}相对路径/已有文件.txt`,
    "+该文件修改后的完整内容（逐行加 + 前缀）",
    `${DIRECTIVE_DELETE}相对路径/要删除.txt`,
    PATCH_END,
    PATCH_MARKER_CLOSE,
    "规则：",
    `0. 块内第一行必须是 ${PATCH_BEGIN}，最后一行必须是 ${PATCH_END}；缺任何一行整块作废（不做猜测性修复）；`,
    "1. 路径必须是相对工作副本根的 POSIX 路径，不能是绝对路径、不能含 ..；",
    "2. Update 必须给出该文件的完整新内容，不是差异片段；",
    "3. 每个内容行都要以 + 开头，空行写成一个 +；",
    "4. 一个补丁块里可以包含多个文件，最多 32 个；",
    "5. 该块只是提议，不会立即写入；需要人工批准后由 daemon 应用。",
  ].join("\n");
}
