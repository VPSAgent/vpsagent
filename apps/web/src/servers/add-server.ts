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
  | "gone";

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
    return server?.connection === "connected" ? "connected" : "finishing";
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

/** "59:07", or "0:00" when the time is over. */
export function formatCountdown(untilIso: string, nowMs: number): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(untilIso) - nowMs) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
