import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { ZBridgeError } from "../../contracts/errors.ts";
import { payloadHash } from "../../contracts/json.ts";
import { detectSeatbelt, SANDBOX_EXEC } from "../../core/seatbelt.ts";
import { codebuddyQualificationTools, probeCodebuddyNative, type CodebuddyNativeProbeCase } from "./native-probe.ts";
import type { CodebuddyNativeWriteMode } from "./native-write.ts";

export { prepareCodebuddyNativeFixture } from "./native-fixture.ts";

export interface CodebuddyNativeQualificationOptions {
  readonly executable: string;
  readonly sdkModuleId: string;
  readonly mode: CodebuddyNativeWriteMode;
  readonly isolationKey: string;
  readonly protectedSourceRoots?: readonly string[];
  readonly configFiles?: readonly string[];
}

export interface CodebuddyNativeQualificationEvidence {
  readonly mode: CodebuddyNativeWriteMode;
  readonly toolMode: "cli";
  readonly executable: string;
  readonly sdkModuleId: string;
  readonly cliVersion: string;
  readonly sdkVersion: string;
  readonly cliSha256: string;
  readonly sdkSha256: string;
  readonly implementationSha256: string;
  readonly isolationSha256: string;
  readonly verifiedAt: string;
  readonly evidenceRef: string;
}

export interface CodebuddyNativeQualificationReport {
  readonly qualified: boolean;
  readonly mode: CodebuddyNativeWriteMode;
  readonly toolMode: "cli";
  readonly cases: readonly CodebuddyNativeProbeCase[];
  readonly blocker: string | null;
  readonly cliVersionObserved: string | null;
  readonly cliVersion: string | null;
  readonly sdkVersion: string | null;
  readonly cliSha256: string | null;
  readonly sdkSha256: string | null;
  readonly implementationSha256: string | null;
  readonly isolationSha256: string;
  readonly verifiedAt: string | null;
  readonly evidenceRef: string | null;
}

const implementationFiles = [
  "./native-qualification.ts", "./native-probe.ts", "./native-fixture.ts", "./native-write.ts",
  "./worker-main.ts", "./native-turn.ts", "./adapter.ts", "./protocol.ts", "./mapping.ts", "./system-sdk.ts",
  "../sdk-approval.ts", "../sdk-env.ts", "../native-write.ts", "../registry.ts",
  "../../core/seatbelt.ts", "../../core/checked-file.ts", "../../core/workspace-patch.ts", "../../core/patch-apply.ts",
  "../../contracts/backend.ts", "../../contracts/config.ts", "../../contracts/execution-policy.ts",
  "../../contracts/native-write.ts", "../../contracts/operation.ts", "../../contracts/workspace.ts", "../../daemon/daemon.ts",
  "../../daemon/scheduler.ts", "../../daemon/approvals.ts", "../../daemon/protocol.ts",
  "../../daemon/approval-rules.ts", "../../daemon/automatic-approval.ts", "../../daemon/file-approval-review.ts",
  "../../core/config-fingerprint.ts",
  "../../daemon/workspacemgr.ts", "../../daemon/workspace-write-manifest.ts", "../../daemon/workspace-write-ledger.ts",
  "../../daemon/artifacts.ts", "../../daemon/operations.ts", "../../storage/repositories/workspace-write.ts",
  "../../storage/migrations.ts",
];

function implementationDigest(): string {
  const hash = createHash("sha256");
  for (const path of implementationFiles) hash.update(path).update("\0").update(readFileSync(new URL(path, import.meta.url)));
  return hash.digest("hex");
}

function stamp(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

interface PackageIdentity {
  readonly entry: string;
  readonly root: string;
  readonly version: string;
  readonly sha256: string;
  readonly stamps: ReadonlyMap<string, string>;
}

function packageRoot(entry: string, name: string): { root: string; version: string } {
  for (let path = dirname(entry); dirname(path) !== path; path = dirname(path)) {
    let source: string;
    try { source = readFileSync(join(path, "package.json"), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const manifest = JSON.parse(source) as { name?: unknown; version?: unknown };
    if (manifest.name !== name || typeof manifest.version !== "string" ||
        !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(manifest.version)) throw missingEvidence();
    return { root: path, version: manifest.version };
  }
  throw missingEvidence();
}

function packageIdentity(path: string, name: string): PackageIdentity {
  if (!isAbsolute(path)) throw missingEvidence();
  const entry = realpathSync(path);
  if (!lstatSync(entry).isFile()) throw missingEvidence();
  const { root, version } = packageRoot(entry, name);
  const paths = ["", ...readdirSync(root, { recursive: true, encoding: "utf8" }).sort()];
  const hash = createHash("sha256");
  const stamps = new Map<string, string>();
  for (const relativePath of paths) {
    const absolutePath = join(root, relativePath);
    const stat = lstatSync(absolutePath, { bigint: true });
    const state = stamp(stat);
    stamps.set(relativePath, state);
    hash.update(relativePath).update("\0");
    if (stat.isSymbolicLink()) {
      const target = relative(root, realpathSync(absolutePath));
      if (target === ".." || target.startsWith("../") || isAbsolute(target)) throw missingEvidence();
      hash.update("link\0").update(readlinkSync(absolutePath)).update("\0");
    } else if (stat.isFile()) {
      hash.update("file\0").update(createHash("sha256").update(readFileSync(absolutePath)).digest());
    } else if (!stat.isDirectory()) {
      throw missingEvidence();
    }
    if (stamp(lstatSync(absolutePath, { bigint: true })) !== state) throw missingEvidence();
  }
  return { entry, root, version, sha256: hash.digest("hex"), stamps };
}

/** Directory metadata detects additions and removals. File metadata detects rewrites, including restored mtime. */
function packageMatches(path: string, identity: PackageIdentity): boolean {
  if (realpathSync(path) !== identity.entry) return false;
  for (const [relativePath, state] of identity.stamps) {
    if (stamp(lstatSync(join(identity.root, relativePath), { bigint: true })) !== state) return false;
  }
  return true;
}

function runtimeIdentity(): string {
  return [process.platform, process.arch, process.version, realpathSync(process.execPath),
    stamp(lstatSync(realpathSync(process.execPath), { bigint: true })),
    stamp(lstatSync(realpathSync(SANDBOX_EXEC), { bigint: true }))].join(":");
}

function isolationDigest(options: CodebuddyNativeQualificationOptions): string {
  return payloadHash({ key: options.isolationKey, mode: options.mode, toolMode: "cli",
    sources: [...(options.protectedSourceRoots ?? [])].sort(), configs: [...(options.configFiles ?? [])].sort() });
}

function missingEvidence(): ZBridgeError {
  return new ZBridgeError("PROFILE_NOT_ALLOWED", "CodeBuddy 原生文件变更缺少当前 daemon 的有效隔离资格", {
    details: { reason: "codebuddy_native_qualification_missing" },
  });
}

interface VerifiedQualification {
  readonly cli: PackageIdentity;
  readonly sdk: PackageIdentity;
  readonly runtime: string;
  readonly evidence: CodebuddyNativeQualificationEvidence;
}

/** Only this daemon instance can retain verified evidence, and reports cannot repopulate it. */
export class CodebuddyNativeEvidence {
  readonly #implementation = (() => {
    try { return implementationDigest(); }
    catch { return null; }
  })();
  readonly #verified = new Map<CodebuddyNativeWriteMode, VerifiedQualification>();
  #checking = false;

  invalidate(mode?: CodebuddyNativeWriteMode): void {
    if (mode === undefined) this.#verified.clear();
    else this.#verified.delete(mode);
  }

  check(options: CodebuddyNativeQualificationOptions): CodebuddyNativeQualificationEvidence {
    const current = this.#verified.get(options.mode);
    if (current === undefined || this.#checking) throw missingEvidence();
    try {
      if (options.isolationKey && isolationDigest(options) === current.evidence.isolationSha256 &&
          current.runtime === runtimeIdentity() && current.evidence.implementationSha256 === implementationDigest() &&
          packageMatches(options.executable, current.cli) && packageMatches(options.sdkModuleId, current.sdk)) {
        return current.evidence;
      }
    } catch { /* Unreadable files also invalidate the observation. */ }
    this.#verified.clear();
    throw missingEvidence();
  }

  require(options: CodebuddyNativeQualificationOptions): CodebuddyNativeQualificationEvidence {
    return this.check(options);
  }

  async qualify(options: CodebuddyNativeQualificationOptions): Promise<CodebuddyNativeQualificationReport> {
    if (this.#checking || !options.isolationKey || !["write", "edit", "both"].includes(options.mode)) throw missingEvidence();
    this.#verified.delete(options.mode);
    const isolationSha256 = isolationDigest(options);
    const initial = { qualified: false, mode: options.mode, toolMode: "cli" as const, cases: [],
      cliVersion: null, sdkVersion: null, cliSha256: null, sdkSha256: null, cliVersionObserved: null,
      implementationSha256: this.#implementation, isolationSha256, verifiedAt: null, evidenceRef: null };
    this.#checking = true;
    try {
      if (!detectSeatbelt().available) return { ...initial, blocker: "SEATBELT_UNAVAILABLE" };
      if (this.#implementation !== implementationDigest()) {
        this.#verified.clear();
        return { ...initial, blocker: "IMPLEMENTATION_CHANGED" };
      }
      const runtime = runtimeIdentity();
      const cli = packageIdentity(options.executable, "@tencent-ai/codebuddy-code");
      const sdk = packageIdentity(options.sdkModuleId, "@tencent-ai/agent-sdk");
      const before = { ...initial, cliVersion: cli.version, sdkVersion: sdk.version, cliSha256: cli.sha256, sdkSha256: sdk.sha256 };
      // A recheck on a replaced executable cannot preserve a different mode's historical proof.
      for (const previous of this.#verified.values()) {
        if (previous.runtime !== runtime ||
            previous.evidence.isolationSha256 !== isolationDigest({ ...options, mode: previous.evidence.mode }) ||
            previous.cli.sha256 !== cli.sha256 || previous.sdk.sha256 !== sdk.sha256 ||
            !packageMatches(options.executable, previous.cli) || !packageMatches(options.sdkModuleId, previous.sdk)) {
          this.#verified.clear();
          break;
        }
      }
      const result = await probeCodebuddyNative({
        ...options, executable: cli.entry, sdkModuleId: sdk.entry, cliVersion: cli.version,
      });
      const report = { ...before, ...result };
      if (runtimeIdentity() !== runtime || this.#implementation !== implementationDigest() ||
          !packageMatches(options.executable, cli) || !packageMatches(options.sdkModuleId, sdk) ||
          isolationDigest(options) !== isolationSha256) {
        this.#verified.clear();
        return { ...report, blocker: "RUNTIME_IDENTITY_CHANGED" };
      }
      const expected = codebuddyQualificationTools(options.mode).flatMap((tool) =>
        ["deny", "cancel", "approve"].map((decision) => ({ tool, decision })));
      if (result.blocker !== null || result.cliVersionObserved !== cli.version || expected.length !== result.cases.length ||
          !expected.every(({ tool, decision }, index) => {
            const actual = result.cases[index];
            return actual?.tool === tool && actual.decision === decision && actual.pass && actual.catalogVerified;
          })) {
        return { ...report, blocker: report.blocker ?? "NATIVE_CASES_UNCONFIRMED" };
      }
      const evidence = Object.freeze({
        mode: options.mode, toolMode: "cli" as const, executable: cli.entry, sdkModuleId: sdk.entry,
        cliVersion: cli.version, sdkVersion: sdk.version, cliSha256: cli.sha256, sdkSha256: sdk.sha256,
        implementationSha256: this.#implementation, isolationSha256, verifiedAt: new Date().toISOString(),
        evidenceRef: "codebuddy-native:" + randomUUID(),
      });
      this.#verified.set(options.mode, { cli, sdk, runtime, evidence });
      return { ...report, qualified: true, verifiedAt: evidence.verifiedAt, evidenceRef: evidence.evidenceRef };
    } catch {
      this.#verified.clear();
      return { ...initial, blocker: "RUNTIME_IDENTITY_UNCONFIRMED" };
    } finally {
      this.#checking = false;
    }
  }
}
