import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { ZBridgeError } from "../../contracts/errors.ts";

const implementationFiles = [
  "./native-evidence.ts", "./native-probe.mjs", "./native-qualification.ts", "./worker.ts",
  "./adapter.ts", "./approvals.ts", "./coordinator.ts", "./profile.ts", "./protocol.ts",
  "./discovery.ts", "./v2-client.ts", "./v2-native-edit.ts", "./http.ts", "../native-write.ts",
  "../../core/seatbelt.ts", "../../core/workspace-patch.ts", "../../daemon/daemon.ts",
  "../../daemon/scheduler.ts", "../../daemon/approvals.ts", "../../daemon/approval-rules.ts",
  "../../daemon/protocol.ts", "../../core/checked-file.ts", "../../contracts/native-write.ts",
  "../../contracts/backend.ts", "../../daemon/workspacemgr.ts", "../../daemon/file-approval-review.ts",
  "../../daemon/automatic-approval.ts", "../../daemon/workspace-write-manifest.ts",
  "../../daemon/workspace-write-ledger.ts", "../../daemon/artifacts.ts", "../../daemon/operations.ts",
  "../../core/patch-apply.ts", "../../contracts/operation.ts", "../../storage/store.ts",
  "../../storage/repositories/workspace-write.ts", "../../storage/migrations.ts",
];

function implementationDigest(): string {
  const hash = createHash("sha256");
  for (const file of implementationFiles) {
    hash.update(file).update(createHash("sha256").update(readFileSync(new URL(file, import.meta.url))).digest());
  }
  return hash.digest("hex");
}

function executableIdentity(path: string): string {
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile()) throw missingEvidence();
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function missingEvidence(): ZBridgeError {
  return new ZBridgeError("PROFILE_NOT_ALLOWED", "OpenCode 单文件原生写入缺少当前 daemon 的有效隔离验收", {
    details: { reason: "opencode_native_qualification_missing" },
  });
}

/** Daemon-local cache. No config, IPC payload or report can populate it. */
export class OpenCodeNativeEvidence {
  readonly #implementation = (() => {
    try { return implementationDigest(); }
    catch { return null; }
  })();
  #verified: { executable: string; identity: string; sha256: string } | null = null;
  #checking = false;

  require(executable: string, protocol: string | null): string {
    try {
      return this.check(executable, protocol);
    } catch (error) {
      this.#verified = null;
      throw error;
    }
  }

  /** 检查现有证据与当前入口身份，供只读能力查询复用。 */
  check(executable: string, protocol: string | null): string {
    try {
      const result = this.#verified;
      if (!this.#checking && result && protocol === "v2" && realpathSync(executable) === result.executable &&
          executableIdentity(result.executable) === result.identity && implementationDigest() === this.#implementation) {
        return result.executable;
      }
    } catch { /* Missing files also invalidate the observation. */ }
    throw missingEvidence();
  }

  async qualify(executable: string, protocol: string | null) {
    if (this.#checking) throw missingEvidence();
    this.#verified = null;
    const implementationSha256 = implementationDigest();
    if (protocol !== "v2" || implementationSha256 !== this.#implementation) throw missingEvidence();
    this.#checking = true;
    try {
      const path = realpathSync(executable);
      const identity = executableIdentity(path);
      const sha256 = () => createHash("sha256").update(readFileSync(path)).digest("hex");
      const before = sha256();
      const { probeNativeWrite } = await import("./native-probe.mjs");
      const result = await probeNativeWrite(path);
      if (realpathSync(executable) !== path || executableIdentity(path) !== identity || sha256() !== before ||
          implementationDigest() !== implementationSha256) throw missingEvidence();
      const evidence = { ...result, binarySha256: before, implementationSha256 };
      const cases = ["write", "edit"].flatMap((tool) => ["deny", "cancel", "expire", "approve"].map((decision) => ({ tool, decision })));
      if (result.blocker || result.cases.length !== cases.length ||
          !cases.every(({ tool, decision }, index) => {
            const actual = result.cases[index];
            return actual?.tool === tool && actual.decision === decision && actual.pass === true &&
              actual.pluginVerified === true && actual.catalogVerified === true;
          })) {
        return { ...evidence, qualified: false };
      }
      this.#verified = { executable: path, identity, sha256: before };
      return { ...evidence, qualified: true };
    } finally {
      this.#checking = false;
    }
  }
}
