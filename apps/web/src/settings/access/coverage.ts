import type { ServerAccess } from "../../api/types";
import { MAIN_SERVER_ID } from "../../server/routes.ts";
import type { DashboardServer } from "../../server/server-list";

/** The one server a key works on, or null when it can use more than one. */
export function onlyServerId(access: ServerAccess): string | null {
  if (access === "main") return MAIN_SERVER_ID;
  return Array.isArray(access) && access.length === 1 ? access[0]! : null;
}

export function covers(access: ServerAccess, serverId: string): boolean {
  if (Array.isArray(access)) return access.includes(serverId);
  return access === "all" || serverId === MAIN_SERVER_ID;
}

/** Where a key works, in words. */
export function describeAccess(
  access: ServerAccess,
  servers: readonly Pick<DashboardServer, "id" | "name">[],
): string {
  if (access === "all") return "All servers";
  if (access === "main") return "Main server only";
  const names = access.flatMap((id) => servers.find((s) => s.id === id)?.name ?? []);
  const removed = access.length - names.length;
  if (names.length === 0) return "No server any more";
  const listed = names.length === 1 ? `${names[0]} only` : names.join(", ");
  return removed > 0
    ? `${names.join(", ")} (and ${removed} removed)`
    : listed;
}
