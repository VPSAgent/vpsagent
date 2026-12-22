import type { RegistryStore } from "@vpsagent/shared";
import { RESERVED_WIRE_ID } from "./mcp-context.js";
import type { McpToolRunner } from "./mcp-dispatch.js";
import { isServerTool } from "./mcp-tools.js";
import { type RelayHooks, relayJson } from "./relay-executor.js";

const passInactive = () =>
  relayJson(401, { code: "pass_inactive", error: "This AI pass has expired or been revoked." });

/** Managed-server side of AI access: runs tools for passes held by the main server. */
export function createMirroredPassHooks(
  store: RegistryStore,
  runTool: McpToolRunner,
): RelayHooks {
  return {
    async handleMcp({ pass, tool, args }) {
      if (!isServerTool(tool)) {
        return relayJson(404, { code: "unknown_tool", error: "This server does not know this tool." });
      }
      const token = store.upsertMirroredPass(pass);
      if (!store.isMcpTokenActive(token.id)) return passInactive();
      const outcome = await runTool({
        token,
        toolName: tool,
        rawArgs: args,
        wireId: RESERVED_WIRE_ID,
      });
      return outcome.kind === "result" ? relayJson(200, outcome.result) : passInactive();
    },
    async syncPasses({ activePassIds }) {
      return relayJson(200, { revoked: store.revokeMirroredPassesExcept(activePassIds) });
    },
  };
}
