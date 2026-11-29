/**
 * daemon 实际派发给后端的 prompt 文本（测试用）。
 *
 * OC-10-03 起 `Scheduler` 在派发前注入受控补丁协议说明（`daemon.ts` 的 `patchPrompt`），
 * 所以「后端到底收到了什么」必须用这份完整文本，而不是原始 prompt。
 *
 * 这里刻意保持**精确相等**而不是改成 `includes`：那些断言要证明的是
 * 「只派发了一次、内容就是这一份」。用包含关系会让防重放检查失去意义
 * （旧 prompt 被重放时也包含新 prompt 的子串的可能性不低）。
 */
import { patchInstruction } from "../../src/contracts/patch.ts";

export function dispatchPrompt(userPrompt: string): string {
  return `${patchInstruction()}\n\n${userPrompt}`;
}
