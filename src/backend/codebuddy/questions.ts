import type { QuestionOption, QuestionSchema } from "../../contracts/input.ts";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** The SDK returns answers keyed by the exact question text and using the original labels. */
export function codebuddyQuestions(input: Record<string, unknown>): readonly QuestionSchema[] | null {
  const raw = input["questions"];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) return null;
  const questions: QuestionSchema[] = [];
  const texts = new Set<string>();
  for (const item of raw) {
    const record = asRecord(item);
    const question = record?.["question"];
    const rawOptions = record?.["options"];
    if (typeof question !== "string" || !question.trim() || question.length > 2_048 || texts.has(question) ||
      !Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 4) return null;
    const options: QuestionOption[] = [];
    const labels = new Set<string>();
    for (const candidate of rawOptions) {
      const option = asRecord(candidate);
      const label = option?.["label"];
      const description = option?.["description"];
      if (typeof label !== "string" || !label.trim() || label.length > 256 || labels.has(label)) return null;
      labels.add(label);
      options.push({ value: label, label, ...(typeof description === "string" ? { description: description.slice(0, 512) } : {}) });
    }
    texts.add(question);
    questions.push({ kind: record?.["multiSelect"] === true ? "multi_choice" : "single_choice", question, options });
  }
  return questions;
}
