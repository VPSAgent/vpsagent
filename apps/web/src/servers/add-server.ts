import type { FleetInviteSafeRecord } from "../api/types";
import type { DashboardServer } from "../server/server-list";

export type AddServerStep =
  | "name"
  /** The one-time command waits to be used. */
  | "command"
  | "compare"
  /** Codes matched; the new server still has to finish. */
  | "finishing"
  | "connected"
  | "expired"
  | "locked"
  | "gone"
  /** It was connected, and disconnected again later. */
  | "removed";

/** Where adding a server is now, read from what the main server knows. Survives a reload. */
export function addServerStep({
  inviteId,
  invites,
  servers,
  nowMs,
}: {
  /** Null when nothing was started. */
  inviteId: string | null;
  invites: readonly FleetInviteSafeRecord[];
  servers: readonly DashboardServer[];
  nowMs: number;
}): AddServerStep {
  if (!inviteId) return "name";
  const invite = invites.find((i) => i.id === inviteId);
  if (!invite) return "gone";
  if (invite.status === "consumed") {
    const server = servers.find((s) => s.id === invite.memberServerId);
    if (server) return server.connection === "connected" ? "connected" : "finishing";
    // Right after the codes matched it may not be in the list yet.
    return Date.parse(invite.expiresAt) <= nowMs ? "removed" : "finishing";
  }
  if (invite.status === "locked") return "locked";
  if (invite.status === "expired" || Date.parse(invite.expiresAt) <= nowMs) return "expired";
  return invite.status === "pending_confirmation" ? "compare" : "command";
}

/** Servers that were started but not finished, the most advanced first. */
export function unfinishedInvites(
  invites: readonly FleetInviteSafeRecord[],
  nowMs: number,
): FleetInviteSafeRecord[] {
  return invites
    .filter(
      (i) =>
        (i.status === "open" || i.status === "pending_confirmation") &&
        Date.parse(i.expiresAt) > nowMs,
    )
    .sort(
      (a, b) =>
        Number(b.status === "pending_confirmation") -
          Number(a.status === "pending_confirmation") || b.createdAt.localeCompare(a.createdAt),
    );
}

export interface JoinRequest {
  invite: FleetInviteSafeRecord;
  step: "compare" | "command" | "finishing" | "expired" | "locked";
}

/** How long a request that ran out is still shown, so that you learn why nothing happened. */
const SHOW_ENDED_MS = 24 * 60 * 60_000;
const ORDER: readonly AddServerStep[] = ["compare", "command", "finishing", "expired", "locked"];

/** Everything about adding servers worth showing outside the "Add server" page. */
export function joinRequests(
  invites: readonly FleetInviteSafeRecord[],
  servers: readonly DashboardServer[],
  nowMs: number,
): JoinRequest[] {
  const newestFirst = [...invites].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const joined = new Set<string>();
  return newestFirst
    .flatMap((invite): JoinRequest[] => {
      const step = addServerStep({ inviteId: invite.id, invites, servers, nowMs });
      switch (step) {
        case "compare":
        case "command":
          return [{ invite, step }];
        case "finishing": {
          const server = servers.find((s) => s.id === invite.memberServerId);
          // After its first contact the server's own card says how it is.
          if (!server || joined.has(server.id) || server.lastContactAgeSeconds !== null) return [];
          joined.add(server.id);
          return server.connection === "watch-only" ? [{ invite, step }] : [];
        }
        case "expired":
        case "locked":
          return Date.parse(invite.expiresAt) + SHOW_ENDED_MS > nowMs ? [{ invite, step }] : [];
        default:
          return [];
      }
    })
    .sort((a, b) => ORDER.indexOf(a.step) - ORDER.indexOf(b.step));
}

/** "59:07", or "0:00" when the time is over. */
export function formatCountdown(untilIso: string, nowMs: number): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(untilIso) - nowMs) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
