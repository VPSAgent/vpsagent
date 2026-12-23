import { createChangeTools } from "./mcp-change-tools.js";
import { type McpContext, type McpToolCall, passExpiresAtMs } from "./mcp-context.js";
import { createReadTools } from "./mcp-read-tools.js";
import { type McpToolResult, toolErr } from "./mcp-results.js";
import { createTaskTools } from "./mcp-task-tools.js";
import { isReadOnlyTool } from "./mcp-tools.js";

export type ToolOutcome =
  | { kind: "result"; result: McpToolResult }
  | { kind: "unknown_tool" }
  /** The pass ended while a read was running, so its answer is withheld. */
  | { kind: "pass_expired" };

export type McpToolRunner = (call: McpToolCall) => Promise<ToolOutcome>;

/** Runs a tool on this server, for its own `/mcp` address and for its main server alike. */
export function createMcpToolRunner(context: McpContext): McpToolRunner {
  const readTools = createReadTools(context);
  const changeTools = createChangeTools(context);
  const taskTools = createTaskTools(context);
  return async (call) => {
    try {
      const result = (await readTools(call)) ?? (await changeTools(call)) ?? (await taskTools(call));
      if (!result) return { kind: "unknown_tool" };
      if (isReadOnlyTool(call.toolName) && Date.now() >= passExpiresAtMs(call.token)) {
        return { kind: "pass_expired" };
      }
      return { kind: "result", result };
    } catch (err) {
      return {
        kind: "result",
        result: toolErr(err instanceof Error ? err.message : String(err)),
      };
    }
  };
}
