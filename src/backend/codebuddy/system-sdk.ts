import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { ZBridgeError } from "../../contracts/errors.ts";

const PACKAGE = "@tencent-ai/agent-sdk";

function readableModule(path: string): string {
  const real = realpathSync(path);
  if (!statSync(real).isFile()) throw new Error("entry is not a regular file");
  accessSync(real, constants.R_OK);
  return real;
}

/** Only explicit or system-wide package installations. Never search the app/repo or run npm. */
export function resolveCodebuddySystemSdk(executable: string, explicit?: string): string {
  if (explicit !== undefined) {
    try {
      if (!isAbsolute(explicit)) throw new Error("entry is not absolute");
      return readableModule(explicit);
    } catch {
      throw new ZBridgeError("BACKEND_UNAVAILABLE", "CodeBuddy SDK 指定入口不可读，请核对 backends.codebuddy.sdkFile", {
        details: { reason: "codebuddy_sdk_entry_unavailable", path: explicit },
      });
    }
  }
  const prefixes = new Set([dirname(dirname(executable)), dirname(dirname(process.execPath)), "/opt/homebrew", "/usr/local"]);
  for (const prefix of prefixes) {
    try {
      const require = createRequire(join(prefix, "lib", "ocbridge-system-loader.cjs"));
      const entry = readableModule(require.resolve(PACKAGE, { paths: [join(prefix, "lib")] }));
      const modules = realpathSync(join(prefix, "lib/node_modules", PACKAGE));
      if (entry.startsWith(modules + "/")) return entry;
    } catch {
      // Continue to the next system installation prefix.
    }
  }
  throw new ZBridgeError("BACKEND_UNAVAILABLE", "系统未发现 @tencent-ai/agent-sdk，请配置 backends.codebuddy.sdkFile 的绝对入口", {
    details: { reason: "codebuddy_system_sdk_missing", searchedPrefixes: [...prefixes] },
  });
}
