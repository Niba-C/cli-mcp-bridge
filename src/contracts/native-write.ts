import { z } from "zod";
import type { BackendApprovalRequest } from "./backend.ts";
import { payloadHash } from "./json.ts";
import { OPERATION_LIMITS } from "./operation.ts";

export const CODEBUDDY_NATIVE_WRITE_MODES = ["write", "edit", "both"] as const;

export const NATIVE_WRITE_VALIDATION_VERSION = 1;
export const MAX_NATIVE_WRITE_VALIDATION_BYTES = 4 * 1024;
const sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const identity = z.string().regex(/^\d+:\d+(?::-?\d+)?$/).max(96);
const callIdentity = z.string().min(1).max(128);
const fileBytes = z.number().int().min(0).max(OPERATION_LIMITS.maxContentBytes);

export const nativeWriteValidationSchema = z.strictObject({
  version: z.literal(NATIVE_WRITE_VALIDATION_VERSION),
  tool: z.enum(["write", "edit"]),
  targetPath: z.string().min(1).max(1024),
  backendSessionId: callIdentity,
  messageId: callIdentity,
  toolCallId: callIdentity,
  backendRequestId: callIdentity,
  attemptId: callIdentity,
  serverEpoch: z.number().int().nonnegative(),
  inputSha256: sha256,
  baselineIdentity: identity.nullable(),
  parentIdentity: identity,
  beforeSha256: sha256.nullable(),
  afterSha256: sha256,
  beforeBytes: fileBytes,
  afterBytes: fileBytes,
  addedBytes: fileBytes,
  removedBytes: fileBytes,
  replacements: z.number().int().min(1).max(OPERATION_LIMITS.maxContentBytes),
  digest: sha256,
});

export type NativeWriteValidation = Readonly<z.infer<typeof nativeWriteValidationSchema>>;
export type NativeWriteOutcome = "completed" | "failed" | "unknown";

export function nativeWriteDigest(fields: Omit<NativeWriteValidation, "digest">): string {
  return payloadHash(fields);
}

export function hasValidNativeWriteDigest(value: unknown): value is NativeWriteValidation {
  const parsed = nativeWriteValidationSchema.safeParse(value);
  if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data), "utf8") > MAX_NATIVE_WRITE_VALIDATION_BYTES) return false;
  const { digest, ...fields } = parsed.data;
  const missing = fields.beforeSha256 === null;
  return missing === (fields.baselineIdentity === null) && (!missing || (fields.tool === "write" && fields.beforeBytes === 0)) &&
    fields.afterSha256 !== fields.beforeSha256 && fields.afterBytes - fields.beforeBytes === fields.addedBytes - fields.removedBytes &&
    digest === nativeWriteDigest(fields);
}

export function nativeAwareApprovalPayloadHash(
  request: Pick<BackendApprovalRequest, "requestKind" | "toolName" | "toolCallId" | "argumentsText" | "targetPaths" | "nativeWrite">,
  attemptId: string,
  serverEpoch: number,
): string {
  return payloadHash({
    kind: request.requestKind,
    toolName: request.toolName,
    toolCallId: request.toolCallId,
    argumentsText: request.argumentsText,
    targetPaths: [...request.targetPaths],
    serverEpoch,
    attemptId,
    ...(request.nativeWrite === undefined ? {} : { nativeWriteDigest: request.nativeWrite.digest }),
  });
}
