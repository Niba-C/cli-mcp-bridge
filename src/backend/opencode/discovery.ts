import { ZBridgeError } from "../../contracts/errors.ts";

export type OpenCodeProtocol = "v1" | "v2";

/** A rejected candidate must already be stopped before another is attempted. */
export async function discoverOpenCodeProtocol(probe: (protocol: OpenCodeProtocol) => Promise<boolean>): Promise<OpenCodeProtocol> {
  for (const protocol of ["v2", "v1"] as const) {
    if (await probe(protocol)) return protocol;
  }
  throw new ZBridgeError("BACKEND_PROTOCOL_MISMATCH", "OpenCode 未通过 V2 或 V1 的独占启动与就绪探测");
}
