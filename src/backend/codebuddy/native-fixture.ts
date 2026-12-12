import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ZBridgeError } from "../../contracts/errors.ts";
import { reserveLoopbackPort, sandboxTempDir } from "../sdk-env.ts";

export interface CodebuddyNativeFixture {
  readonly ipcPort: number;
}

/** Native turns use a fixed launcher environment instead of inheriting shell overrides. */
export function codebuddyNativeEnv(stateRoot: string): Record<string, string> {
  return {
    HOME: homedir(),
    TMPDIR: sandboxTempDir(stateRoot),
    PATH: dirname(process.execPath) + ":/usr/bin:/bin",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_GALILEO: "1",
    CODEBUDDY_REMOTE_CONFIG_DISABLED: "1",
    SERVER__HOST: "127.0.0.1",
  };
}

export function codebuddyNativeFixtureEnv(
  stateRoot: string,
  fixture: CodebuddyNativeFixture,
): Record<string, string> {
  return {
    ...codebuddyNativeEnv(stateRoot),
    HOME: join(stateRoot, "home"),
    SERVER__PORT: String(fixture.ipcPort),
  };
}

/** Programmatic local fixture only. Its home and model credentials are synthetic. */
export async function prepareCodebuddyNativeFixture(
  stateRoot: string,
  sandboxProfile: string,
  modelPort: number,
  model: string,
): Promise<CodebuddyNativeFixture> {
  if (!Number.isInteger(modelPort) || modelPort < 1024 || modelPort > 65535 || !model.trim()) {
    throw new ZBridgeError("PROFILE_NOT_ALLOWED", "CodeBuddy 合成模型需要有效的回环端口");
  }
  const ipcPort = await reserveLoopbackPort();
  if (ipcPort === null || ipcPort === modelPort) {
    throw new ZBridgeError("PROFILE_NOT_ALLOWED", "无法预留 CodeBuddy 合成 SDK 端口");
  }
  const config = join(stateRoot, "config");
  for (const path of [config, join(stateRoot, "home")]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const modelsPath = join(config, "models.json");
  writeFileSync(modelsPath, JSON.stringify({
    models: [{ id: model, name: model, vendor: "OpenAI", url: `http://127.0.0.1:${modelPort}/v1/chat/completions`,
      apiKey: "fixture-only", supportsToolCall: true, maxInputTokens: 32768, maxOutputTokens: 2048 }],
    availableModels: [model],
  }), { mode: 0o600 });
  // Keep the base worker policy and restrict this fixture to its synthetic model and SDK IPC.
  appendFileSync(sandboxProfile, [
    "(deny network*)",
    `(allow network-bind network-inbound (local ip "localhost:${ipcPort}"))`,
    `(allow network-outbound (remote ip "localhost:${ipcPort}") (remote ip "localhost:${modelPort}"))`,
    `(deny file-read* ${[".codebuddy", ".config/codebuddy", ".local/share/codebuddy"].map((root) =>
      `(subpath ${JSON.stringify(join(homedir(), root))})`).join(" ")})`,
    `(deny file-write* (literal ${JSON.stringify(modelsPath)}))`,
    "",
  ].join("\n") + "\n");
  return { ipcPort };
}
