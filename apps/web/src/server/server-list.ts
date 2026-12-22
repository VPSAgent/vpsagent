import type { FleetServerOverviewEntry, ServerConnection } from "../api/types";
import { MAIN_SERVER_ID } from "./routes.ts";

/** One server as the dashboard uses it. The main server always has the id "main". */
export interface DashboardServer {
  id: string;
  name: string;
  isMain: boolean;
  connection: ServerConnection;
  /** False when this dashboard may only look at the server's health. */
  managed: boolean;
  hostAdminEnabled: boolean | null;
  appVersion: string | null;
  lastContactAgeSeconds: number | null;
  dashboardOrigin: string | null;
}

/** Main server first, then by name. Fills in fields older versions do not send. */
export function toDashboardServers(
  entries: readonly FleetServerOverviewEntry[],
): DashboardServer[] {
  return entries
    .map((entry): DashboardServer => {
      const isMain = entry.isLocal || entry.serverId === MAIN_SERVER_ID;
      const connection: ServerConnection = isMain
        ? "connected"
        : entry.managed === false
          ? "watch-only"
          : (entry.connection ?? "watch-only");
      return {
        id: isMain ? MAIN_SERVER_ID : entry.serverId,
        name: entry.label || (isMain ? "Main server" : entry.serverId),
        isMain,
        connection,
        managed: isMain || connection !== "watch-only",
        hostAdminEnabled: entry.hostAdminEnabled ?? null,
        appVersion: entry.appVersion ?? null,
        // Only shown for a server that is away; a ticking number would re-render every page.
        lastContactAgeSeconds:
          connection === "connected" ? null : (entry.lastContactAgeSeconds ?? null),
        dashboardOrigin: entry.dashboardOrigin ?? null,
      };
    })
    .sort((a, b) =>
      a.isMain !== b.isMain ? (a.isMain ? -1 : 1) : a.name.localeCompare(b.name),
    );
}

/** Keeps the objects that did not change, so a refresh does not redraw every page. */
export function keepUnchanged(
  previous: readonly DashboardServer[],
  next: DashboardServer[],
): DashboardServer[] {
  return next.map((server) => {
    const old = previous.find((s) => s.id === server.id);
    return old && JSON.stringify(old) === JSON.stringify(server) ? old : server;
  });
}
