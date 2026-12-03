import { z } from "zod";

export const MODEL_REVIEW_POLICY = "model-review-v1";
export const RECOMMENDED_APPROVAL_MODEL = "glm-5.3-flash";

// The reviewer receives only enumerations and counts. Paths, file bytes,
// command arguments, credentials and the originating conversation stay local.
export const reviewDescriptorSchema = z.strictObject({
  operation: z.enum(["read", "create", "replace", "edit", "node_test"]),
  area: z.enum(["source", "tests", "docs", "other"]),
  beforeBytes: z.number().int().nonnegative(),
  addedBytes: z.number().int().nonnegative(),
  removedBytes: z.number().int().nonnegative(),
  replacements: z.number().int().nonnegative(),
});

export type ReviewDescriptor = z.infer<typeof reviewDescriptorSchema>;

export const reviewRequestSchema = z.strictObject({
  ticket: z.uuid(),
  operation: reviewDescriptorSchema,
});

const responseSchema = z.strictObject({
  ticket: z.uuid(),
  verdict: z.enum(["allow", "deny", "defer"]),
  reason: z.enum(["routine", "disproportionate", "insufficient_context"]),
});

export type ReviewResult =
  | { readonly verdict: "allow"; readonly reason: "routine" }
  | { readonly verdict: "deny"; readonly reason: "disproportionate" }
  | { readonly verdict: "defer"; readonly reason: "insufficient_context" | "unavailable" | "invalid" | "timeout" | "cancelled" | "rate_limited" };

export type ModelReviewReceipt = ReviewResult & { readonly model: string; readonly baseline: string; readonly policyVersion: string };

export function parseReviewVerdict(text: string, ticket: string): ReviewResult {
  try {
    if (text.length <= 512) {
      const parsed = responseSchema.safeParse(JSON.parse(text));
      if (parsed.success && parsed.data.ticket === ticket) {
        const { verdict, reason } = parsed.data;
        if (verdict === "allow" && reason === "routine") return { verdict, reason };
        if (verdict === "deny" && reason === "disproportionate") return { verdict, reason };
        if (verdict === "defer" && reason === "insufficient_context") return { verdict, reason };
      }
    }
  } catch {
    // Invalid responses leave the original request for the operator.
  }
  return { verdict: "defer", reason: "invalid" };
}
