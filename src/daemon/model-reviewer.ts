import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCodebuddySystemSdk } from "../backend/codebuddy/system-sdk.ts";
import { sandboxTempDir, scrubWorkerEnv } from "../backend/sdk-env.ts";
import type { ReviewDescriptor, ReviewResult } from "../contracts/model-review.ts";
import { buildWorkerIsolationPolicy, wrapWithSandbox, writeIsolationProfile } from "../core/seatbelt.ts";

export interface ApprovalReviewer {
  readonly model: string;
  review(operation: ReviewDescriptor, expiresAt: string, signal: AbortSignal): Promise<ReviewResult>;
}

interface ReviewerOptions {
  readonly executable: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly dataRoot: string;
  readonly protectedRoots: readonly string[];
  readonly protectedSourceRoots?: () => readonly string[];
  readonly sdkModule?: string | undefined;
  readonly testSdkModule?: string;
}

const WORKER = fileURLToPath(new URL("../backend/codebuddy/review-worker.ts", import.meta.url));

function readResult(text: string): ReviewResult {
  try {
    const value = JSON.parse(text);
    if (value?.verdict === "allow" && value.reason === "routine") return { verdict: "allow", reason: "routine" };
    if (value?.verdict === "deny" && value.reason === "disproportionate") return { verdict: "deny", reason: "disproportionate" };
    if (value?.verdict === "defer" &&
      (value.reason === "unavailable" || value.reason === "invalid" || value.reason === "rate_limited" ||
       value.reason === "insufficient_context")) return { verdict: "defer", reason: value.reason };
  } catch {
    // A malformed receipt does not authorize the operation.
  }
  return { verdict: "defer", reason: "invalid" };
}

export class CodebuddyApprovalReviewer implements ApprovalReviewer {
  readonly model: string;
  private readonly options: ReviewerOptions;

  constructor(options: ReviewerOptions) {
    this.options = options;
    this.model = options.model;
  }

  async review(operation: ReviewDescriptor, expiresAt: string, signal: AbortSignal): Promise<ReviewResult> {
    if (signal.aborted) return { verdict: "defer", reason: "cancelled" };
    // Leave part of the original deadline for the operator if automatic review cannot decide.
    const timeoutMs = Math.min(this.options.timeoutMs, Math.floor((Date.parse(expiresAt) - Date.now()) / 2));
    if (!Number.isFinite(timeoutMs) || timeoutMs < 100) return { verdict: "defer", reason: "timeout" };
    let directory: string | undefined;
    try {
      directory = mkdtempSync(join(this.options.dataRoot, "approval-review-"));
      const cwd = join(directory, "workspace");
      const state = join(directory, "worker");
      mkdirSync(cwd, { mode: 0o700 });
      const env = scrubWorkerEnv(process.env);
      env["TMPDIR"] = sandboxTempDir(state);
      delete env["CODEBUDDY_API_KEY"];
      delete env["CODEBUDDY_AUTH_TOKEN"];
      const profile = writeIsolationProfile(join(directory, "reviewer.sb"), buildWorkerIsolationPolicy({
        dataRoot: this.options.dataRoot, workspaceRoot: cwd, stateRoot: state,
        extraDenyRead: this.options.protectedRoots,
        protectedSourceRoots: this.options.protectedSourceRoots?.(),
      }));
      const command = wrapWithSandbox(profile, {
        executable: process.execPath,
        args: [WORKER, this.options.executable, this.model, state,
          this.options.testSdkModule ?? resolveCodebuddySystemSdk(this.options.executable, this.options.sdkModule)],
      });
      const child = spawn(command.executable, command.args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
      return await new Promise<ReviewResult>((resolve) => {
        let output = "";
        let stopped: "timeout" | "cancelled" | "invalid" | undefined;
        const killGroup = () => {
          if (child.pid !== undefined) {
            try { process.kill(-child.pid, "SIGKILL"); } catch { /* Process already exited. */ }
          }
        };
        const stop = (reason: NonNullable<typeof stopped>) => {
          stopped ??= reason;
          killGroup();
        };
        const cancel = () => stop("cancelled");
        const timer = setTimeout(() => stop("timeout"), timeoutMs);
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          output += chunk;
          if (output.length > 1024) stop("invalid");
        });
        child.stdin.on("error", () => undefined);
        child.on("error", () => undefined);
        signal.addEventListener("abort", cancel, { once: true });
        child.once("close", (code) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
          killGroup();
          if (stopped !== undefined) resolve({ verdict: "defer", reason: stopped });
          else resolve(code === 0 ? readResult(output) : { verdict: "defer", reason: "unavailable" });
        });
        child.stdin.end(JSON.stringify({ ticket: randomUUID(), operation }));
      });
    } catch {
      return { verdict: "defer", reason: "unavailable" };
    } finally {
      if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    }
  }
}
