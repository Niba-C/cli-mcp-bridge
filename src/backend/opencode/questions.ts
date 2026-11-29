import { z } from "zod";
import type { BackendEventSink } from "../../contracts/backend.ts";
import { isAnswerRepresentable, type QuestionSchema } from "../../contracts/input.ts";

const label = z.string().min(1).max(256).refine((value) => value.trim().length > 0);
const questionSchema = z.object({
  question: z.string().min(1).max(2_048).refine((value) => value.trim().length > 0),
  multiple: z.boolean().optional(),
  options: z.array(z.object({ label, description: z.string().optional() })).min(2).max(4)
    .refine((options) => new Set(options.map((option) => option.label)).size === options.length),
});
const questionList = z.array(z.object({
  id: z.string().min(1).max(128),
  sessionID: z.string().min(1).max(128),
  tool: z.object({ messageID: z.string().min(1), callID: z.string().min(1) }).optional(),
  questions: z.unknown(),
}));

export interface NativeQuestionRequest {
  readonly id: string;
  readonly sessionId: string;
  readonly toolMessageId: string | null;
  readonly toolCallId: string | null;
  readonly questions: readonly QuestionSchema[] | null;
}

export function parseQuestions(raw: unknown): readonly NativeQuestionRequest[] | null {
  const parsed = questionList.safeParse(raw);
  if (!parsed.success || new Set(parsed.data.map(({ id }) => id)).size !== parsed.data.length) return null;
  return parsed.data.map((request) => {
    const choices = z.array(questionSchema).min(1).max(4).safeParse(request.questions);
    return {
      id: request.id, sessionId: request.sessionID,
      toolMessageId: request.tool?.messageID ?? null, toolCallId: request.tool?.callID ?? null,
      questions: choices.success ? choices.data.map(({ question, multiple, options }) => ({
        kind: multiple === true ? "multi_choice" : "single_choice",
        question,
        options: options.map(({ label: name, description }) => ({
          label: name, value: name, ...(description === undefined ? {} : { description: description.slice(0, 512) }),
        })),
      })) : null,
    };
  });
}

/** OpenCode expects one answer array per question, in the original order. */
export async function collectAnswers(
  request: NativeQuestionRequest, sink: BackendEventSink, signal: AbortSignal,
): Promise<readonly (readonly string[])[] | "unsupported" | "aborted"> {
  if (request.questions === null) return "unsupported";
  const answers: (readonly string[])[] = [];
  for (const question of request.questions) {
    if (signal.aborted) return "aborted";
    let abort: () => void = () => undefined;
    const aborted = new Promise<"aborted">((resolve) => {
      abort = () => resolve("aborted");
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      sink.emit({ type: "input_requested", schema: question });
      const answer = await Promise.race([sink.requestInput(question), aborted]);
      if (signal.aborted || answer === "aborted") return "aborted";
      if (answer === null || answer === "unsupported" || !isAnswerRepresentable(question, answer) ||
        new Set(answer.selections).size !== answer.selections.length) return "unsupported";
      answers.push(answer.selections);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  return answers;
}
