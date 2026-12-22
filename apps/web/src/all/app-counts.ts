import type { AllAppsResponse } from "../api/types";

export interface AppCount {
  total: number;
  running: number;
}

/** Apps per server. A server whose list could not be loaded is left out. */
export function countApps(
  data: Pick<AllAppsResponse, "apps" | "servers"> | null,
): ReadonlyMap<string, AppCount> {
  const counts = new Map<string, AppCount>();
  for (const server of data?.servers ?? []) {
    if (server.state !== "unavailable") counts.set(server.serverId, { total: 0, running: 0 });
  }
  for (const app of data?.apps ?? []) {
    const count = counts.get(app.serverId);
    if (!count) continue;
    count.total += 1;
    if (app.status === "running") count.running += 1;
  }
  return counts;
}
