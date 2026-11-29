import { z } from "zod";
import { ZBridgeError } from "./errors.ts";

export const COMMAND_MARKER_OPEN = "<<<ZBRIDGE_COMMAND";
export const COMMAND_MARKER_CLOSE = "ZBRIDGE_COMMAND>>>";
export const COMMAND_PREVIEW_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
// 留出启动、终态确认和回收的时间，适配 operator 通道 30 秒的应用期限。
export const COMMAND_PREVIEW_MAX_TIMEOUT_MS = 20_000;
export const TEMPORARY_COMMAND_POLICY_VERSION = "oc11-temporary-command-v1";
export const commandParametersSchema = z.array(z.string().max(1024).refine((value) => !value.includes("\0"))).max(32);
export const temporaryCommandSchema = z.strictObject({
  tool: z.string().regex(COMMAND_PREVIEW_ID),
  parameters: commandParametersSchema,
  timeoutMs: z.number().int().min(1).max(COMMAND_PREVIEW_MAX_TIMEOUT_MS).default(COMMAND_PREVIEW_MAX_TIMEOUT_MS),
});
export type TemporaryCommand = z.infer<typeof temporaryCommandSchema>;

/** 从模型文本提取已登记的命令 ID，或向已登记工具提交这轮的逐项参数。 */
export function extractCommandProposal(text: string, temporaryAllowed = false): string | TemporaryCommand | null {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const markers = lines.flatMap((line, index) =>
    line.includes(COMMAND_MARKER_OPEN) || line.includes(COMMAND_MARKER_CLOSE) ? [index] : [],
  );
  if (markers.length === 0) return null;
  const [open, close] = markers;
  if (markers.length !== 2 || open === undefined || close !== open + 2 ||
      lines[open] !== COMMAND_MARKER_OPEN || lines[close] !== COMMAND_MARKER_CLOSE) {
    throw new ZBridgeError("INVALID_ARGUMENT", "只接受一个完整的三行命令提议块");
  }
  const id = lines[open + 1];
  if (temporaryAllowed && id?.startsWith("{")) {
    try {
      const command = temporaryCommandSchema.safeParse(JSON.parse(id));
      if (command.success) return command.data;
    } catch {
      // 保持契约层统一的提议错误。
    }
    throw new ZBridgeError("INVALID_ARGUMENT", "临时命令提议须提供已登记的工具和参数数组");
  }
  if (id === undefined || !COMMAND_PREVIEW_ID.test(id)) {
    throw new ZBridgeError("INVALID_ARGUMENT", "命令提议块须包含合法的单个命令 ID");
  }
  return id;
}

export function temporaryCommandInstruction(tools: readonly string[], requested?: TemporaryCommand): string {
  if (tools.length === 0) return "";
  return [
    "【临时命令提议】",
    `可用工具为 ${tools.join("、")}。若需执行，在回答中用 ${COMMAND_MARKER_OPEN} 和 ${COMMAND_MARKER_CLOSE} 各占一行包住提议。`,
    "中间一行填 JSON 对象，包括 tool、parameters 字符串数组和可选 timeoutMs。参数逐项传给工具，不能填写 shell 管道、工作目录或环境。每轮只能提议一条命令。",
    ...(requested === undefined ? [] : ["调用方为本轮选择了以下确切命令。若要执行它，按原样输出：", COMMAND_MARKER_OPEN, JSON.stringify(requested), COMMAND_MARKER_CLOSE]),
  ].join("\n");
}

/** 只向模型公开可提出的命令 ID。 */
export function commandPreviewInstruction(ids: readonly string[]): string {
  const example = ids[0];
  if (example === undefined) return "";
  return [
    "【受控命令协议】",
    `可提议的命令 ID 为 ${ids.join("、")}。若有需要，在回答中输出一个三行提议块：`,
    COMMAND_MARKER_OPEN,
    example,
    COMMAND_MARKER_CLOSE,
    "块内只填写所选命令 ID。daemon 从本机登记读取完整参数，经操作者批准后单次执行。",
  ].join("\n");
}
