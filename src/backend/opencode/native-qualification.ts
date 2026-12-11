import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { OpenCodeNativeEvidence } from "./native-evidence.ts";
import { ZBridgeError } from "../../contracts/errors.ts";
import { checkedDirectoryIdentity } from "../../core/checked-file.ts";
import { buildWorkerIsolationPolicy, detectSeatbelt, writeIsolationProfile } from "../../core/seatbelt.ts";

const qualificationToken = Symbol("OpenCode native qualification");

/** Contains a disposable filesystem and loopback model. This object is never read from config or IPC. */
export class OpenCodeNativeQualification {
  readonly root: string;
  readonly workspace: string;
  readonly state: string;
  readonly source: string;
  readonly target: string;
  readonly profile: string;
  readonly modelPort: number;
  readonly #profileText: string;
  readonly #workspaceIdentity: string;
  readonly #stateIdentity: string;
  readonly #executable: string | null;
  readonly #evidence: OpenCodeNativeEvidence | null;

  private constructor(token: symbol, root: string, workspace: string, state: string, source: string,
    target: string, profile: string, modelPort: number, executable: string | null = null, evidence: OpenCodeNativeEvidence | null = null) {
    if (token !== qualificationToken) throw new ZBridgeError("PROFILE_NOT_ALLOWED", "无效的原生验收上下文");
    this.root = root;
    this.workspace = workspace;
    this.state = state;
    this.source = source;
    this.target = target;
    this.profile = profile;
    this.modelPort = modelPort;
    this.#executable = executable;
    this.#evidence = evidence;
    this.#profileText = readFileSync(profile, "utf8");
    this.#workspaceIdentity = checkedDirectoryIdentity(workspace);
    this.#stateIdentity = checkedDirectoryIdentity(state);
    Object.freeze(this);
  }

  static create(modelPort: number): OpenCodeNativeQualification {
    if (!Number.isInteger(modelPort) || modelPort < 1024 || modelPort > 65535 || !detectSeatbelt().available) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "原生验收需要临时 loopback 模型及实际可用的 Seatbelt");
    }
    const root = realpathSync(mkdtempSync("/private/tmp/ocbridge-native-write."));
    const workspace = join(root, "copy");
    const state = join(root, "worker");
    const source = join(root, "source");
    const target = join(workspace, "sentinel.txt");
    for (const dir of [workspace, state, source]) mkdirSync(dir, { mode: 0o700 });
    const profile = join(root, "native.sb");
    const policy = buildWorkerIsolationPolicy({ dataRoot: root, workspaceRoot: workspace, stateRoot: state,
      denyLoopbackOutbound: true, canonicalRoot: source });
    writeIsolationProfile(profile, {
      ...policy, writableRoots: [state, target],
      denyWriteRoots: [...(policy.denyWriteRoots ?? policy.denyReadRoots), profile, join(state, "opencode.json")],
    });
    appendFileSync(profile, `(deny network-outbound)\n(allow network-outbound (remote ip "localhost:${modelPort}"))\n`);
    return new OpenCodeNativeQualification(qualificationToken, root, workspace, state, source, target, profile, modelPort);
  }

  static forRuntime(executable: string, workspace: string, state: string, profile: string, evidence: OpenCodeNativeEvidence): OpenCodeNativeQualification {
    if (!detectSeatbelt().available) throw new ZBridgeError("PROFILE_NOT_ALLOWED", "OpenCode 原生写入需要 Seatbelt");
    const path = evidence.require(executable, "v2");
    return new OpenCodeNativeQualification(qualificationToken, state, workspace, state, "", "", profile, 0, path, evidence);
  }

  assertBound(workspace: string, state: string, profile: string | null | undefined, model: string,
    providers: Readonly<Record<string, unknown>>, executable: string): void {
    if (checkedDirectoryIdentity(workspace) !== this.#workspaceIdentity || checkedDirectoryIdentity(state) !== this.#stateIdentity ||
        readFileSync(this.profile, "utf8") !== this.#profileText) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "OpenCode 原生写入的副本、状态目录或沙箱配置已变更");
    }
    if (this.#executable !== null) {
      if (workspace !== this.workspace || state !== this.state || profile !== this.profile ||
          this.#evidence?.require(executable, "v2") !== this.#executable) {
        throw new ZBridgeError("PROFILE_NOT_ALLOWED", "OpenCode 原生写入的绑定已变更");
      }
      return;
    }
    const expected = this.providerConfigs();
    if (workspace !== this.workspace || state !== this.state || profile !== this.profile || model !== "fixture/local-write" ||
        JSON.stringify(providers) !== JSON.stringify(expected)) {
      throw new ZBridgeError("PROFILE_NOT_ALLOWED", "原生验收须绑定合成文件、沙箱与 loopback 模型");
    }
  }

  providerConfigs(): Readonly<Record<string, unknown>> {
    return { fixture: { name: "Synthetic fixture", npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${this.modelPort}/v1`, apiKey: "fixture-only" },
      models: { "local-write": { name: "Synthetic write", tool_call: true, limit: { context: 32768, output: 2048 } } } } };
  }
}
