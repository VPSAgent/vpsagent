import type { FleetServerOverviewEntry } from "../api";
import { Layers } from "../components/Icons";
import { buttonGhost, buttonSecondary } from "../components/PageHeader";
import {
  formatLastContactAge,
  formatMbRoom,
  formatMcpuRoom,
  getPressureBadges,
  getServerHealthBadge,
} from "../fleet-display";
import type { DashboardServer } from "../server/server-list";
import { Badge } from "./Badge";
import { OpenServerLink } from "./OpenServerLink";

export function ServerCard({
  entry,
  server,
  several,
  selected,
  onToggleDetails,
}: {
  entry: FleetServerOverviewEntry;
  server: DashboardServer | null;
  several: boolean;
  selected: boolean;
  onToggleDetails: () => void;
}) {
  const health = getServerHealthBadge(entry);

  return (
    <article
      className={`surface-panel p-4 transition-colors ${
        selected ? "border-ram" : "hover:border-line-strong"
      }`}
    >
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Layers className="h-4 w-4 text-muted shrink-0" />
            <h3 className="text-[15px] font-semibold text-fg truncate">{entry.label}</h3>
            <Badge tone={health.tone} label={health.label} />
            {several && entry.isLocal && <Badge tone="muted" label="Main server" />}
            {server?.connection === "watch-only" && <Badge tone="muted" label="Watch only" />}
            <span className="rounded-[5px] border border-line bg-well px-1.5 py-0.5 font-mono text-[11px] text-muted">
              {entry.arch}
            </span>
            {getPressureBadges(entry.pressureWarnings).map((badge) => (
              <Badge key={badge.label} tone={badge.tone} label={badge.label} />
            ))}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
            <span>Last contact: {formatLastContactAge(entry.lastContactAgeSeconds)}</span>
            {entry.sampleAgeSeconds !== null && (
              <span>Measured: {formatLastContactAge(entry.sampleAgeSeconds)}</span>
            )}
            <span>Apps: {entry.counts ? entry.counts.appsTotal : "—"}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {several && server && <OpenServerLink server={server} className={buttonSecondary} />}
          <button
            type="button"
            aria-expanded={selected}
            onClick={onToggleDetails}
            className={buttonGhost}
          >
            {selected ? "Hide details" : "Details"}
          </button>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="surface-well rounded-[8px] p-3">
          <p className="text-[11px] font-medium uppercase tracking-wide text-subtle">
            Current availability
          </p>
          <div className="mt-2 grid grid-cols-3 gap-2 text-xs">
            <div>
              <span className="text-muted block">RAM free</span>
              <span className="font-medium text-fg tabular-nums">
                {formatMbRoom(entry.snapshot.memory.availableMb)}
              </span>
            </div>
            <div>
              <span className="text-muted block">CPU usage</span>
              <span className="font-medium text-fg tabular-nums">
                {entry.snapshot.cpu.avgUtilization1mPercent !== null
                  ? `${entry.snapshot.cpu.avgUtilization1mPercent}%`
                  : "—"}
              </span>
            </div>
            <div>
              <span className="text-muted block">Cores</span>
              <span className="font-medium text-fg tabular-nums">
                {entry.operationalState === "metrics_unavailable"
                  ? "—"
                  : entry.snapshot.cpu.cores}
              </span>
            </div>
          </div>
        </div>

        <div className="surface-well rounded-[8px] p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] font-medium uppercase tracking-wide text-subtle">
              Room for new apps (after a safety margin)
            </p>
            <span
              className={`text-[11px] font-medium ${
                entry.baselineFit.verdict === "fit"
                  ? "text-ok"
                  : entry.baselineFit.verdict === "needs_local_review"
                    ? "text-warn"
                    : "text-muted"
              }`}
            >
              {entry.baselineFit.verdict === "fit"
                ? "Ready for default app"
                : entry.baselineFit.verdict === "needs_local_review"
                  ? "Check that server"
                  : "Not now"}
            </span>
          </div>
          <div className="mt-2 grid grid-cols-3 gap-2 text-xs">
            <div>
              <span className="text-muted block">RAM room</span>
              <span className="font-medium text-ram tabular-nums">
                {formatMbRoom(entry.room.ramRoomMb)}
              </span>
            </div>
            <div>
              <span className="text-muted block">CPU room</span>
              <span className="font-medium text-cpu tabular-nums">
                {formatMcpuRoom(entry.room.cpuRoomMcpu)}
              </span>
            </div>
            <div>
              <span className="text-muted block">Disk room</span>
              <span className="font-medium text-disk tabular-nums">
                {formatMbRoom(entry.room.minDiskRoomMb)}
              </span>
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}
