import { type McpTokenRecord, isHostAdminEnabled } from "@vpsagent/shared";
import { type McpContext, withSleepStatus } from "./mcp-context.js";

export const MCP_RESOURCES = [
  {
    uri: "vpsagent://server/overview",
    name: "Server Overview",
    description:
      "Live VPS CPU, memory, disk space, uptime, domain/HTTPS status, and running app counts.",
    mimeType: "application/json",
  },
  {
    uri: "vpsagent://server/performance",
    name: "Server Performance & Telemetry",
    description:
      "Detailed VPS CPU breakdown (user/system/iowait/steal), swap, PSI pressure, disk & network I/O, per-container resource usage, top processes, and bottleneck insights.",
    mimeType: "application/json",
  },
  {
    uri: "vpsagent://apps/list",
    name: "Managed Apps",
    description: "Live list of all apps managed by VPSAgent and their current status.",
    mimeType: "application/json",
  },
  {
    uri: "vpsagent://audit/recent",
    name: "Recent Activity History",
    description: "The 30 most recent actions recorded on this VPS.",
    mimeType: "application/json",
  },
] as const;

/** Reads one resource of this server. Null for an unknown address. */
export async function readMcpResource(
  context: McpContext,
  token: McpTokenRecord,
  uri: string,
): Promise<unknown> {
  switch (uri) {
    case "vpsagent://server/overview": {
      const [healthSummary, hostAdminEnabled] = await Promise.all([
        context.buildHostHealthSummary(token),
        isHostAdminEnabled(context.bridge),
      ]);
      return {
        ...healthSummary,
        hostAdminEnabled,
        setup: context.buildScopedSetupView(token),
        pendingApprovals:
          token.allowedSlugs.length === 0
            ? context.store.countPendingApprovals()
            : context.listVisibleApprovals(token, { status: "pending", limit: 50 }).length,
      };
    }
    case "vpsagent://server/performance":
      return context.buildHostPerformanceSummary(token, "1h");
    case "vpsagent://apps/list":
      return { apps: (await context.listVisibleApps(token)).map(withSleepStatus) };
    case "vpsagent://audit/recent":
      return { events: context.listVisibleAuditEvents(token, { limit: 30 }) };
    default:
      return null;
  }
}
