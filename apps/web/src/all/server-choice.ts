import type { FleetPlacementEvaluation, FleetRecommendResponse } from "../api/types";
import { formatMb } from "../format.ts";
import { MAIN_SERVER_ID } from "../server/routes.ts";
import type { DashboardServer } from "../server/server-list";

export interface ServerChoice {
  server: DashboardServer;
  /** `no` cannot be chosen; `unsure` can, but the app may not fit. */
  fit: "best" | "good" | "unsure" | "no";
  reason: string;
}

const REASONS: Readonly<Record<string, string>> = {
  server_paused: "New apps are paused on this server.",
  server_quarantined: "This server is blocked for safety.",
  metrics_stale: "Its latest figures are too old to be sure.",
  metrics_unavailable: "Its free room is not known yet.",
  cpu_warmup_incomplete: "It just started. Its free room is known in about a minute.",
  server_rebooting: "It is restarting.",
  server_recovering: "It is still starting its apps after a restart.",
  server_self_updating: "It is installing an update.",
  heavy_work_in_progress: "It is busy with a build or backup.",
  ram_insufficient: "Not enough free memory for this app.",
  cpu_insufficient: "Not enough free processor time for this app.",
  cpu_utilization_high: "Its processor is very busy right now.",
  disk_insufficient: "Not enough free disk space for this app.",
  inodes_insufficient: "Its disk holds too many files.",
  memory_pressure_high: "It is short on memory right now.",
  swap_thrashing: "It is short on memory right now.",
  cpu_steal_high: "Your hosting company is slowing it down right now.",
  io_pressure_high: "Its disk is too busy right now.",
};

const roomLeft = ({ room }: FleetPlacementEvaluation) =>
  room.ramAfterMb === null
    ? ""
    : `About ${formatMb(room.ramAfterMb)} memory${
        room.minDiskAfterMb === null ? "" : ` and ${formatMb(room.minDiskAfterMb)} disk`
      } would still be free.`;

function explain(entry: FleetPlacementEvaluation | undefined): Omit<ServerChoice, "server"> {
  if (!entry) return { fit: "unsure", reason: "Its free room is not known yet." };
  if (entry.verdict === "fit") {
    const busy = entry.pressureTier === 1 ? " It is fairly busy right now." : "";
    return { fit: "good", reason: `${roomLeft(entry)}${busy}`.trim() || "Has enough room." };
  }
  // The first thing that blocks it says the most.
  const blocker = entry.reasons.find((r) => r.severity !== "warn" && REASONS[r.code]);
  return {
    fit: "unsure",
    reason: blocker ? REASONS[blocker.code]! : "We cannot confirm that the app fits.",
  };
}

/** Every server with a plain reason, the suggested one first. */
export function buildServerChoices(
  servers: readonly DashboardServer[],
  answer: FleetRecommendResponse | null,
): ServerChoice[] {
  const byServer = new Map<string, FleetPlacementEvaluation>();
  for (const entry of answer?.shortlist.all ?? []) {
    const isMain = answer!.serverMeta[entry.serverId]?.isLocal;
    byServer.set(isMain ? MAIN_SERVER_ID : entry.serverId, entry);
  }
  // `fits` is ranked, but it can start with a server that only can be watched.
  const bestId = (answer?.shortlist.fits ?? [])
    .map((e) => (answer!.serverMeta[e.serverId]?.isLocal ? MAIN_SERVER_ID : e.serverId))
    .find((id) => servers.some((s) => s.id === id && s.connection === "connected"));

  const rank = { best: 0, good: 1, unsure: 2, no: 3 };
  return servers
    .map((server): ServerChoice => {
      if (server.connection === "offline") {
        return { server, fit: "no", reason: "Not reachable right now." };
      }
      if (server.connection === "watch-only") {
        return { server, fit: "no", reason: "Can only be watched from here." };
      }
      if (!answer) return { server, fit: "good", reason: "" };
      const choice = explain(byServer.get(server.id));
      return { server, ...choice, fit: server.id === bestId ? "best" : choice.fit };
    })
    .sort((a, b) => rank[a.fit] - rank[b.fit]);
}
