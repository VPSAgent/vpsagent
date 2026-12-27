import type { AggregatedServerState, AppRecord, OnServer } from "../api/types";
import { appAddresses } from "../apps/addresses.ts";
import { isAsleep } from "../apps/asleep.ts";

export type ServerApp = AppRecord & OnServer;
export type AppStateFilter = "all" | "running" | "asleep" | "stopped" | "problem" | "unreachable";

export interface AllAppsFilter {
  query: string;
  /** "" shows every server. */
  serverId: string;
  state: AppStateFilter;
}

export interface AppRow {
  app: ServerApp;
  /** False: the server is away and this is what was last known. */
  current: boolean;
  /** Another server has an app with the same name. */
  sameNameElsewhere: boolean;
}

const nameOf = (app: AppRecord) => app.name.trim().toLowerCase();

/** One row per app, sorted by name so that equal names are next to each other. */
export function buildAppRows(
  apps: readonly ServerApp[],
  servers: readonly AggregatedServerState[],
): AppRow[] {
  const current = new Set(servers.filter((s) => s.state === "ok").map((s) => s.serverId));
  const serversByName = new Map<string, Set<string>>();
  for (const app of apps) {
    for (const key of new Set([nameOf(app), app.slug])) {
      const ids = serversByName.get(key) ?? new Set<string>();
      ids.add(app.serverId);
      serversByName.set(key, ids);
    }
  }
  return apps
    .map((app) => ({
      app,
      current: current.has(app.serverId),
      sameNameElsewhere:
        serversByName.get(nameOf(app))!.size > 1 || serversByName.get(app.slug)!.size > 1,
    }))
    .sort(
      (a, b) =>
        a.app.name.localeCompare(b.app.name) ||
        a.app.serverName.localeCompare(b.app.serverName) ||
        a.app.slug.localeCompare(b.app.slug),
    );
}

function matchesState(row: AppRow, state: AppStateFilter): boolean {
  if (state === "all") return true;
  if (state === "unreachable") return !row.current;
  if (!row.current) return false;
  if (state === "problem") return row.app.status === "error";
  if (isAsleep(row.app)) return state === "asleep";
  return row.app.status === state;
}

export function filterAppRows(rows: readonly AppRow[], filter: AllAppsFilter): AppRow[] {
  const words = filter.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => {
    if (filter.serverId && row.app.serverId !== filter.serverId) return false;
    if (!matchesState(row, filter.state)) return false;
    if (words.length === 0) return true;
    const { name, slug, serverName } = row.app;
    const text = `${name} ${slug} ${appAddresses(row.app).join(" ")} ${serverName}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Apps that need a look come first, then the ones that changed last. */
export function appsNeedingLookFirst(rows: readonly AppRow[]): AppRow[] {
  const rank = (row: AppRow) =>
    !row.current
      ? 3
      : row.app.status === "error"
        ? 0
        : row.app.status === "building" || row.app.status === "provisioning"
          ? 1
          : row.app.status === "running"
            ? 2
            : 4;
  return [...rows].sort(
    (a, b) => rank(a) - rank(b) || b.app.updatedAt.localeCompare(a.app.updatedAt),
  );
}
