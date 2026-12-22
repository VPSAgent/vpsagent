import type {
  AllApprovalsResponse,
  AllAppsResponse,
  FleetServerOverviewEntry,
  NotificationSettings,
} from "../api/types";
import { formatLastContactAge } from "../fleet-display.ts";
import { ALL_SERVERS, MAIN_SERVER_ID, formatRoute } from "../server/routes.ts";
import type { DashboardServer } from "../server/server-list";
import { describeServer, isOlder } from "../servers/server-facts.ts";
import { alertState } from "../settings/alert-state.ts";
import { buildAppRows } from "./app-rows.ts";

export type AttentionKind = "approval" | "server" | "app" | "load" | "alerts" | "update";

export interface AttentionItem {
  id: string;
  kind: AttentionKind;
  tone: "warn" | "bad" | "info";
  title: string;
  detail: string;
  href: string;
  action: string;
}

const MAX_APPS_LISTED = 3;

const listNames = (names: readonly string[]) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

export const entryServerId = (entry: FleetServerOverviewEntry) =>
  entry.isLocal ? MAIN_SERVER_ID : entry.serverId;

/** What the owner should look at, most urgent first. Empty when all is well. */
export function buildAttention({
  servers,
  entries,
  apps,
  approvals,
  alerts,
  newestVersion,
}: {
  servers: readonly DashboardServer[];
  entries: readonly FleetServerOverviewEntry[];
  apps: AllAppsResponse | null;
  approvals: AllApprovalsResponse | null;
  /** Null until they are loaded: nothing is claimed before that. */
  alerts: NotificationSettings | null;
  newestVersion: string | null;
}): AttentionItem[] {
  const items: AttentionItem[] = [];

  const waiting = (approvals?.approvals ?? []).filter((a) => a.status === "pending");
  if (waiting.length > 0) {
    const perServer = new Map<string, number>();
    for (const row of waiting) {
      perServer.set(row.serverName, (perServer.get(row.serverName) ?? 0) + 1);
    }
    items.push({
      id: "approvals",
      kind: "approval",
      tone: "warn",
      title:
        waiting.length === 1
          ? "1 request is waiting for your approval"
          : `${waiting.length} requests are waiting for your approval`,
      detail:
        waiting.length === 1
          ? `${waiting[0]!.summary} · ${waiting[0]!.serverName}`
          : listNames([...perServer].map(([name, count]) => `${count} on ${name}`)),
      href: formatRoute({ scope: ALL_SERVERS, page: "approvals" }),
      action: "Review",
    });
  }

  const facts = entries.flatMap((entry) => {
    const server = servers.find((s) => s.id === entryServerId(entry));
    return server ? [{ entry, server, facts: describeServer(entry, server.connection) }] : [];
  });
  for (const { entry, server, facts: f } of facts) {
    if (f.state.tone !== "bad") continue;
    const blocked = entry.operationalState === "quarantined";
    items.push({
      id: `server:${server.id}`,
      kind: "server",
      tone: "bad",
      title: blocked ? `${server.name} is blocked for safety` : `${server.name} is not reachable`,
      detail: blocked
        ? "Two servers used the same identity, for example after copying a server."
        : `Last contact: ${formatLastContactAge(entry.lastContactAgeSeconds).toLowerCase()}. Its apps may still be running.`,
      href: "#servers",
      action: "See server",
    });
  }

  const down = buildAppRows(apps?.apps ?? [], apps?.servers ?? []).filter(
    (row) => row.current && row.app.status === "error",
  );
  for (const { app } of down.slice(0, MAX_APPS_LISTED)) {
    items.push({
      id: `app:${app.serverId}:${app.slug}`,
      kind: "app",
      tone: "bad",
      title: `${app.name} has a problem`,
      detail: `On ${app.serverName}. Look at its health to see what is wrong.`,
      href: formatRoute({
        scope: app.serverId,
        page: "apps",
        app: { slug: app.slug, section: "security" },
      }),
      action: "Open app",
    });
  }
  if (down.length > MAX_APPS_LISTED) {
    const more = down.length - MAX_APPS_LISTED;
    items.push({
      id: "apps:more",
      kind: "app",
      tone: "bad",
      title: `${more} more ${more === 1 ? "app has" : "apps have"} a problem`,
      detail: "See them all in the list of apps.",
      href: formatRoute({ scope: ALL_SERVERS, page: "apps" }),
      action: "Show apps",
    });
  }

  for (const { server, facts: f } of facts) {
    if (f.problems.length === 0) continue;
    items.push({
      id: `load:${server.id}`,
      kind: "load",
      tone: "warn",
      title: `${server.name} is running low`,
      detail: f.problems.join(" "),
      href:
        server.connection === "watch-only"
          ? "#servers"
          : formatRoute({ scope: server.id, page: "monitor" }),
      action: "See usage",
    });
  }

  const alertsNow = alerts && servers.some((s) => !s.isMain && s.managed) && alertState(alerts);
  if (alertsNow === "off" || alertsNow === "failing") {
    items.push({
      id: "alerts",
      kind: "alerts",
      tone: "warn",
      title: alertsNow === "off" ? "Alerts are not set up" : "Alerts do not arrive",
      detail:
        alertsNow === "off"
          ? "Nobody is told when a server or app has trouble."
          : "The last alert could not be delivered, so you may miss when a server or app has trouble.",
      href: formatRoute({ scope: ALL_SERVERS, page: "keys", settings: "alerts" }),
      action: alertsNow === "off" ? "Set up" : "Check",
    });
  }

  const old = servers.filter(
    (s) => s.connection === "connected" && isOlder(s.appVersion, newestVersion),
  );
  if (old.length > 0) {
    items.push({
      id: "updates",
      kind: "update",
      tone: "info",
      title: `VPSAgent ${newestVersion} is ready`,
      detail: `${listNames(old.map((s) => s.name))} can be updated. Your apps keep running.`,
      href:
        old.length === 1
          ? formatRoute({ scope: old[0]!.id, page: "keys", settings: "updates" })
          : "#servers",
      action: "Update",
    });
  }
  return items;
}
