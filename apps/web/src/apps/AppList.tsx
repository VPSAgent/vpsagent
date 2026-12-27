import { useMemo } from "react";
import type { AppRecord } from "../api";
import { AppIcon } from "../components/AppIcon";
import { AppStatus } from "../components/AppStatus";
import { EmptyState } from "../components/EmptyState";
import { FilterBar, FilterSelect } from "../components/FilterBar";
import { ChevronRight } from "../components/Icons";
import { buttonSecondary } from "../components/PageHeader";
import { formatRelativeTime } from "../format";
import { formatRoute } from "../server/routes";
import { useServerScope } from "../server/ServerScope";
import { appAddresses } from "./addresses";
import { isAsleep } from "./asleep";

export interface AppFilter {
  query: string;
  status: "All" | "Running" | "Asleep" | "Stopped" | "Error";
}

export function AppList({
  apps,
  filter,
  onFilterChange,
}: {
  apps: AppRecord[];
  filter: AppFilter;
  onFilterChange: (filter: AppFilter) => void;
}) {
  const { server } = useServerScope();

  const filteredApps = useMemo(() => {
    const needle = filter.query.trim().toLowerCase();
    return apps.filter((app) => {
      const state = isAsleep(app) ? "asleep" : app.status;
      if (filter.status !== "All" && state !== filter.status.toLowerCase()) {
        return false;
      }
      if (!needle) return true;
      const hay =
        `${app.name} ${app.slug} ${appAddresses(app).join(" ")} ${app.detectedRuntime ?? ""}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [apps, filter]);

  return (
    <div className="space-y-4">
      <FilterBar
        label="Search apps"
        query={filter.query}
        onQueryChange={(query) => onFilterChange({ ...filter, query })}
      >
        <FilterSelect
          label="State"
          value={filter.status}
          onChange={(status) =>
            onFilterChange({ ...filter, status: status as AppFilter["status"] })
          }
          options={[
            ["All", "Any state"],
            ["Running", "Running"],
            ["Asleep", "Asleep"],
            ["Stopped", "Stopped"],
            ["Error", "With a problem"],
          ]}
        />
      </FilterBar>

      {filteredApps.length === 0 ? (
        <EmptyState
          title="No app matches"
          actions={
            <button
              type="button"
              onClick={() => onFilterChange({ query: "", status: "All" })}
              className={buttonSecondary}
            >
              Show all apps
            </button>
          }
        />
      ) : (
        <section className="surface-panel overflow-hidden" aria-label="Apps">
          <div
            aria-hidden="true"
            className="grid grid-cols-[minmax(0,1fr)_88px_16px] md:grid-cols-[minmax(0,1.55fr)_104px_minmax(96px,1fr)_92px_104px_18px] items-center gap-3 md:gap-4 px-4 sm:px-6 py-3 text-[13px] text-muted bg-white/[0.015]"
          >
            <span>App</span>
            <span>State</span>
            <span className="hidden md:inline">Made with</span>
            <span className="hidden md:inline">Memory limit</span>
            <span className="hidden md:inline">Changed</span>
            <span />
          </div>
            {filteredApps.map((app) => (
              <a
                key={app.slug}
                href={formatRoute({
                  scope: server.id,
                  page: "apps",
                  app: { slug: app.slug, section: "deployments" },
                })}
                className="row-interactive grid w-full grid-cols-[minmax(0,1fr)_88px_16px] md:grid-cols-[minmax(0,1.55fr)_104px_minmax(96px,1fr)_92px_104px_18px] items-center gap-3 md:gap-4 border-t border-line px-4 sm:px-6 py-4 text-fg-2"
              >
                <span className="flex items-center gap-3 min-w-0">
                  <AppIcon slug={app.slug} size="lg" />
                  <span className="min-w-0 leading-[1.5]">
                    <span className="flex items-center gap-2">
                      <span className="block truncate text-[15px] font-medium text-fg">
                        {app.name}
                      </span>
                      {app.previewOfSlug && (
                        <span className="shrink-0 rounded-full border border-line-strong bg-surface-2 px-1.5 py-0.5 text-[12px] font-medium text-muted">
                          Preview
                        </span>
                      )}
                    </span>
                    <span className="block truncate text-[13px] text-muted">
                      {app.domain ?? "No public address"}
                    </span>
                  </span>
                </span>

                <AppStatus app={app} />

                <span className="hidden md:block truncate text-[13px] text-fg-2">
                  {app.detectedRuntime ??
                    (app.sourceType === "git" ? "GitHub" : "Docker")}
                </span>

                <span className="hidden md:block text-[13px] text-fg-2 tabular-nums">
                  {app.status === "running"
                    ? `${app.memoryLimitMb} MB`
                    : "–"}
                </span>

                <span className="hidden md:block truncate text-[13px] text-muted tabular-nums">
                  {formatRelativeTime(app.updatedAt)}
                </span>

                <ChevronRight className="h-4 w-4 text-muted" />
              </a>
            ))}
        </section>
      )}
    </div>
  );
}
