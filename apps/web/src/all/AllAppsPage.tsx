import { useMemo, useState } from "react";
import { EmptyState } from "../components/EmptyState";
import { FilterBar, FilterSelect } from "../components/FilterBar";
import { Notice } from "../components/Notice";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { UnreadableNotice } from "../components/UnreadableNotice";
import { useAllApps } from "../data/AllServersProvider";
import { formatRelativeTime } from "../format";
import { ALL_SERVERS, formatRoute } from "../server/routes";
import { useServers } from "../server/ServersProvider";
import { PageFallback } from "../shell/PageFallback";
import { AppRows } from "./AppRows";
import {
  buildAppRows,
  filterAppRows,
  type AllAppsFilter,
  type AppStateFilter,
} from "./app-rows";

const NO_FILTER: AllAppsFilter = { query: "", serverId: "", state: "all" };
const STATES: ReadonlyArray<readonly [AppStateFilter, string]> = [
  ["all", "Any state"],
  ["running", "Running"],
  ["asleep", "Asleep"],
  ["stopped", "Stopped"],
  ["problem", "With a problem"],
  ["unreachable", "Server not reachable"],
];

/** The apps of all servers in one list. */
export function AllAppsPage() {
  const { servers } = useServers();
  const { data, error, refresh } = useAllApps();
  const [filter, setFilter] = useState<AllAppsFilter>(NO_FILTER);

  const rows = useMemo(() => buildAppRows(data?.apps ?? [], data?.servers ?? []), [data]);
  const shown = useMemo(() => filterAppRows(rows, filter), [rows, filter]);

  if (!data) {
    if (!error) return <PageFallback />;
    return (
      <EmptyState
        title="Could not load your apps"
        actions={
          <button type="button" onClick={() => void refresh()} className={buttonPrimary}>
            Try again
          </button>
        }
      >
        {error}
      </EmptyState>
    );
  }

  const away = data.servers.filter((s) => s.state !== "ok");
  const watchOnly = servers.filter((s) => s.connection === "watch-only");
  const change = (part: Partial<AllAppsFilter>) => setFilter((prev) => ({ ...prev, ...part }));

  return (
    <div className="space-y-4">
      {error && <Notice tone="warn">Could not refresh the list. {error}</Notice>}
      <UnreadableNotice servers={data.unreadable} what="apps" />
      {away.map((s) => (
        <Notice key={s.serverId} tone="warn">
          <strong className="font-semibold">{s.serverName} is not reachable.</strong>{" "}
          {s.asOf
            ? `Its apps are shown as they were ${formatRelativeTime(s.asOf)}. They may still be running.`
            : "Its apps cannot be shown until it is back."}
        </Notice>
      ))}

      {rows.length === 0 ? (
        <EmptyState
          title="No apps yet"
          actions={
            <a
              href={formatRoute({ scope: ALL_SERVERS, page: "apps", newApp: true })}
              className={buttonPrimary}
            >
              Launch your first app
            </a>
          }
        >
          Launch one yourself, or connect your AI and ask it to do it.
        </EmptyState>
      ) : (
        <>
          <FilterBar
            label="Search apps"
            query={filter.query}
            onQueryChange={(query) => change({ query })}
          >
            <FilterSelect
              label="Server"
              value={filter.serverId}
              onChange={(serverId) => change({ serverId })}
              options={[
                ["", "Every server"],
                ...data.servers.map((s) => [s.serverId, s.serverName] as const),
              ]}
            />
            <FilterSelect
              label="State"
              value={filter.state}
              onChange={(state) => change({ state: state as AppStateFilter })}
              options={STATES}
            />
          </FilterBar>
          <p role="status" className="text-[13px] text-muted">
            {shown.length === rows.length
              ? `${rows.length} ${rows.length === 1 ? "app" : "apps"} on ${data.servers.length} servers`
              : `${shown.length} of ${rows.length} apps`}
          </p>
          {shown.length === 0 ? (
            <EmptyState
              title="No app matches"
              actions={
                <button
                  type="button"
                  onClick={() => setFilter(NO_FILTER)}
                  className={buttonSecondary}
                >
                  Show all apps
                </button>
              }
            />
          ) : (
            <section aria-label="Apps" className="surface-panel overflow-hidden">
              <AppRows rows={shown} />
            </section>
          )}
        </>
      )}
      {watchOnly.length > 0 && (
        <p className="text-[13px] text-muted">
          The apps of {watchOnly.map((s) => s.name).join(", ")} are not listed, because this
          dashboard can only watch {watchOnly.length === 1 ? "that server" : "those servers"}.{" "}
          <a href="#servers" className="link">
            How to change that
          </a>
        </p>
      )}
    </div>
  );
}
