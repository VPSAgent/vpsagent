import type { ReactNode } from "react";
import type { FleetServerOverviewEntry } from "../api";
import type { AppCount } from "../all/app-counts";
import { formatLastContactAge } from "../fleet-display";
import { formatRoute } from "../server/routes";
import type { DashboardServer } from "../server/server-list";
import { Badge } from "./Badge";
import { describeServer, isOlder } from "./server-facts";
import { ServerMeters } from "./ServerMeters";

function describeApps(apps: AppCount | null, old: boolean): string {
  if (!apps) return "Apps not known";
  if (apps.total === 0) return "No apps";
  const total = `${apps.total} ${apps.total === 1 ? "app" : "apps"}`;
  if (old) return total;
  return apps.running === apps.total
    ? `${total} running`
    : `${apps.running} of ${total} running`;
}

/** One server at a glance. `children` are its buttons. */
export function ServerCard({
  entry,
  server,
  apps,
  newestVersion,
  compact = false,
  children,
}: {
  entry: FleetServerOverviewEntry;
  server: DashboardServer;
  apps: AppCount | null;
  /** Null when the version is not of interest here. */
  newestVersion: string | null;
  /** Leaves out the details that only matter when managing servers. */
  compact?: boolean;
  children?: ReactNode;
}) {
  const facts = describeServer(entry, server.connection);
  const watchOnly = server.connection === "watch-only";
  const away = facts.state.tone === "bad";
  const canUpdate =
    server.connection === "connected" && isOlder(server.appVersion, newestVersion);
  const name = <span className="truncate">{server.name}</span>;

  return (
    <article className="surface-panel flex min-w-0 flex-col gap-4 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex text-[17px] font-semibold tracking-[-0.02em] text-fg">
            {watchOnly ? (
              name
            ) : (
              <a
                href={formatRoute({ scope: server.id, page: "overview" })}
                className="flex min-w-0 hover:underline underline-offset-4 decoration-line-strong"
              >
                {name}
              </a>
            )}
          </h3>
          <p className="mt-0.5 text-[13px] text-muted">
            {describeApps(apps ?? totalOnly(entry), away || watchOnly)}
            {!compact && server.appVersion && ` · Version ${server.appVersion}`}
          </p>
        </div>
        <Badge tone={facts.state.tone} label={facts.state.label} />
      </div>

      <ServerMeters facts={facts} old={away} />

      {away && (
        <p className="text-[13px] text-muted">
          Last contact {formatLastContactAge(entry.lastContactAgeSeconds).toLowerCase()}. Its
          apps may still be running.
        </p>
      )}
      {!compact && facts.problems.length > 0 && (
        <p className="text-[13px] text-warn">{facts.problems.join(" ")}</p>
      )}
      {!compact && facts.paused && (
        <p className="text-[13px] text-fg-2">
          New apps are paused. Running apps are not affected.
        </p>
      )}
      {!compact && watchOnly && (
        <p className="text-[13px] text-fg-2">
          {entry.lastContactAgeSeconds === null
            ? "It has not reported yet. If you pasted the code in its own dashboard, choose “Confirm and connect” there."
            : "You can only see its health here. To manage it too, open its own dashboard and turn on “Let the main server manage this server”."}
        </p>
      )}
      {canUpdate && (
        <p className="text-[13px] text-fg-2">
          An older version than {newestVersion}.{" "}
          <a
            href={formatRoute({ scope: server.id, page: "keys", settings: "updates" })}
            className="link font-medium"
          >
            Update this server
          </a>
        </p>
      )}
      {children && <div className="mt-auto grid grid-cols-2 gap-2 pt-1 sm:flex sm:flex-wrap">{children}</div>}
    </article>
  );
}

/** Watch-only servers report how many apps they have, not how they are. */
const totalOnly = (entry: FleetServerOverviewEntry): AppCount | null =>
  entry.counts ? { total: entry.counts.appsTotal, running: 0 } : null;
