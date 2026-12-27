import { memo } from "react";
import { AppIcon } from "../components/AppIcon";
import { AppStatus } from "../components/AppStatus";
import { ChevronRight } from "../components/Icons";
import { ServerTag } from "../components/ServerTag";
import { formatRelativeTime } from "../format";
import { formatRoute } from "../server/routes";
import { isAsleep } from "../apps/asleep";
import type { AppRow } from "./app-rows";

/** Apps of several servers. The server is always part of the row. */
export function AppRows({ rows }: { rows: readonly AppRow[] }) {
  return (
    <ul className="divide-y divide-rule">
      {rows.map((row) => (
        <Row key={`${row.app.serverId}:${row.app.slug}`} row={row} />
      ))}
    </ul>
  );
}

const Row = memo(function Row({ row }: { row: AppRow }) {
  const { app, current, sameNameElsewhere } = row;
  return (
    <li className="cv-auto">
      <a
        href={formatRoute({
          scope: app.serverId,
          page: "apps",
          app: { slug: app.slug, section: "deployments" },
        })}
        className="row-interactive grid min-h-[72px] grid-cols-[minmax(0,1fr)_auto_16px] items-center gap-3 px-4 py-3 sm:px-6 md:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_116px_96px_16px] md:gap-4"
      >
        <span className="flex min-w-0 items-center gap-3">
          <AppIcon slug={app.slug} size="md" />
          <span className="min-w-0 leading-[1.45]">
            <span className="flex items-center gap-2">
              <span className="truncate text-[15px] font-medium text-fg">{app.name}</span>
              {app.previewOfSlug && (
                <span className="shrink-0 rounded-full border border-line-strong px-1.5 text-[12px] text-muted">
                  Preview
                </span>
              )}
            </span>
            <span className="block truncate text-[13px] text-muted max-md:hidden">
              {app.domain ?? "No public address"}
            </span>
            <span className="mt-1 flex md:hidden">
              <ServerTag name={app.serverName} strong={sameNameElsewhere} />
            </span>
          </span>
        </span>
        <span className="hidden min-w-0 md:flex">
          <ServerTag name={app.serverName} strong={sameNameElsewhere} />
        </span>
        {current ? (
          <AppStatus app={app} />
        ) : (
          <span
            title={`${app.serverName} is not reachable. Last known: ${isAsleep(app) ? "asleep" : app.status}.`}
            className="text-[13px] text-muted"
          >
            Not known
          </span>
        )}
        <span className="hidden truncate text-[13px] text-muted md:block">
          {formatRelativeTime(app.updatedAt)}
        </span>
        <ChevronRight className="h-4 w-4 text-muted" />
      </a>
    </li>
  );
});
