import { useMemo } from "react";
import type { AppRecord } from "../api";
import { AppIcon } from "../components/AppIcon";
import { AppStatus } from "../components/AppStatus";
import { ChevronRight, Search } from "../components/Icons";
import { formatRelativeTime } from "../format";
import { useServerScope } from "../server/ServerScope";

export interface AppFilter {
  query: string;
  status: "All" | "Running" | "Stopped" | "Error";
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
  const { nav } = useServerScope();

  const filteredApps = useMemo(() => {
    const needle = filter.query.trim().toLowerCase();
    return apps.filter((app) => {
      if (filter.status !== "All" && app.status !== filter.status.toLowerCase()) {
        return false;
      }
      if (!needle) return true;
      const hay =
        `${app.name} ${app.slug} ${app.domain ?? ""} ${app.detectedRuntime ?? ""}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [apps, filter]);

  return (
    <div className="space-y-4">
      {/* Search and status filter */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="relative flex-1 min-w-[200px] max-w-[380px]">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
          <input
            type="search"
            value={filter.query}
            onChange={(e) => onFilterChange({ ...filter, query: e.target.value })}
            placeholder="Search apps"
            aria-label="Search apps"
            className="w-full min-h-[42px] rounded-[7px] border border-line bg-surface pl-10 pr-3.5 text-[14px] text-fg placeholder:text-muted focus:border-ram focus:outline-none"
          />
        </label>
        <select
          aria-label="Filter apps"
          value={filter.status}
          onChange={(e) =>
            onFilterChange({
                ...filter,
                status: e.target.value as AppFilter["status"],
              })
          }
          className="min-h-[42px] rounded-[7px] border border-line bg-surface px-3 text-[13px] text-fg focus:border-ram focus:outline-none cursor-pointer"
        >
          <option value="All">All</option>
          <option value="Running">Running</option>
          <option value="Stopped">Stopped</option>
          <option value="Error">Error</option>
        </select>
      </div>

      {/* Full-width inventory table */}
      <section className="surface-panel overflow-hidden" aria-live="polite">
        {filteredApps.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <h3 className="text-[16px] font-semibold text-fg">
              No matches
            </h3>
            <p className="mt-1.5 text-[13px] text-muted">
              Try another search or clear the filter.
            </p>
          </div>
        ) : (
          <div>
            <div className="grid grid-cols-[minmax(0,1fr)_88px_16px] md:grid-cols-[minmax(0,1.55fr)_104px_minmax(96px,1fr)_92px_104px_18px] items-center gap-3 md:gap-4 px-4 sm:px-6 py-3 text-[13px] text-muted bg-white/[0.015]">
              <span>Application</span>
              <span>Status</span>
              <span className="hidden md:inline">Runtime</span>
              <span className="hidden md:inline">Memory</span>
              <span className="hidden md:inline">Updated</span>
              <span />
            </div>

            {filteredApps.map((app) => (
              <button
                key={app.slug}
                type="button"
                onClick={() => nav.openApp(app.slug)}
                className="btn-press grid w-full grid-cols-[minmax(0,1fr)_88px_16px] md:grid-cols-[minmax(0,1.55fr)_104px_minmax(96px,1fr)_92px_104px_18px] items-center gap-3 md:gap-4 border-t border-line px-4 sm:px-6 py-4 text-left text-fg-2 hover:bg-surface-2 cursor-pointer"
              >
                <span className="flex items-center gap-3 min-w-0">
                  <AppIcon slug={app.slug} size="lg" />
                  <span className="min-w-0 leading-[1.5]">
                    <span className="flex items-center gap-2">
                      <span className="block truncate text-[15px] font-medium text-fg">
                        {app.name}
                      </span>
                      {app.previewOfSlug && (
                        <span className="shrink-0 rounded-full border border-line-strong bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-muted">
                          Preview
                        </span>
                      )}
                    </span>
                    <span className="block truncate text-[13px] text-muted">
                      {app.domain ?? "Private network"}
                    </span>
                  </span>
                </span>

                <AppStatus status={app.status} />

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
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
