import { memo, useMemo, useState } from "react";
import type { AuditEvent } from "../api";
import { formatFullTime, formatRelativeTime } from "../format";
import {
  CircleStop,
  DatabaseBackup,
  KeyRound,
  Rocket,
  Search,
  Settings2,
  ShieldCheck,
  type IconComponent,
} from "./Icons";
import { PageHeader } from "./PageHeader";

export type ActivityCategory =
  | "All"
  | "Deploys"
  | "Approvals"
  | "Backups"
  | "Access"
  | "Other";

export function classifyAuditEvent(action: string): {
  category: Exclude<ActivityCategory, "All">;
  kind: "deploy" | "request" | "backup" | "stop" | "change";
  icon: IconComponent;
} {
  const lower = action.toLowerCase();
  if (lower.includes("deploy") || lower.includes("rebuild") || lower.includes("rollback") || lower.includes("preview")) {
    return { category: "Deploys", kind: "deploy", icon: Rocket };
  }
  if (lower.includes("approval") || lower.includes("approve") || lower.includes("reject")) {
    return { category: "Approvals", kind: "request", icon: ShieldCheck };
  }
  if (lower.includes("backup")) {
    return { category: "Backups", kind: "backup", icon: DatabaseBackup };
  }
  if (lower.includes("stop") || lower.includes("delete") || lower.includes("remove")) {
    return { category: "Other", kind: "stop", icon: CircleStop };
  }
  if (lower.includes("token") || lower.includes("login") || lower.includes("2fa") || lower.includes("password") || lower.includes("auth")) {
    return { category: "Access", kind: "change", icon: KeyRound };
  }
  return { category: "Other", kind: "change", icon: Settings2 };
}

export function humanizeAuditAction(action: string): string {
  const words = action.replace(/[._-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : action;
}

export const EventStamp = memo(function EventStamp({
  kind,
  icon: Icon,
}: {
  kind: "deploy" | "request" | "backup" | "stop" | "change";
  icon: IconComponent;
}) {
  const tone =
    kind === "deploy"
      ? "text-ok bg-ok-soft border-ok-line"
      : kind === "request"
        ? "text-warn bg-[#29241d] border-[#453827]"
        : "text-fg-2 bg-[#1e2024] border-[#34373c]";
  return (
    <span
      className={`grid h-8 w-8 shrink-0 place-items-center rounded-full border ${tone}`}
    >
      <Icon className="h-4 w-4" strokeWidth={1.75} />
    </span>
  );
});

interface ActivityTabProps {
  events: AuditEvent[];
  onSearchAudit: (query?: string) => Promise<void>;
  onOpenApp?: (slug: string) => void;
}

const CATEGORIES: ActivityCategory[] = [
  "All",
  "Deploys",
  "Approvals",
  "Backups",
  "Access",
  "Other",
];

export function ActivityTab({
  events,
  onSearchAudit,
  onOpenApp,
}: ActivityTabProps) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<ActivityCategory>("All");

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return events.filter((ev) => {
      const meta = classifyAuditEvent(ev.action);
      if (category !== "All" && meta.category !== category) return false;
      if (!needle) return true;
      const haystack = `${ev.summary} ${ev.action} ${ev.actor} ${ev.targetSlug ?? ""}`.toLowerCase();
      return haystack.includes(needle);
    });
  }, [events, query, category]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Server history"
        description="Changes made by you and your agents."
      />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void onSearchAudit(query.trim() || undefined);
        }}
        className="flex flex-wrap items-center justify-between gap-3"
      >
        <label className="relative flex-1 min-w-[200px] max-w-[380px]">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search activity"
            aria-label="Search activity"
            className="w-full min-h-[42px] rounded-[7px] border border-line bg-surface pl-10 pr-3.5 text-[14px] text-fg placeholder:text-muted focus:border-ram focus:outline-none"
          />
        </label>

        <div className="flex items-center gap-2.5">
          <select
            aria-label="Filter activity"
            value={category}
            onChange={(e) => setCategory(e.target.value as ActivityCategory)}
            className="min-h-[42px] rounded-[7px] border border-line bg-surface px-3 text-[13px] text-fg focus:border-ram focus:outline-none cursor-pointer"
          >
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
      </form>

      <section className="surface-panel overflow-hidden" aria-live="polite">
        {filtered.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <h3 className="text-[16px] font-semibold text-fg">No matches</h3>
            <p className="mt-1.5 text-[13px] text-muted">
              {events.length === 0
                ? "No server activity recorded yet."
                : "Try another search or clear the filter."}
            </p>
          </div>
        ) : (
          <ol className="divide-y divide-rule">
            {filtered.map((ev) => {
              const meta = classifyAuditEvent(ev.action);
              const actorLabel =
                ev.actor === "agent"
                  ? "AI agent"
                  : ev.actor === "user"
                    ? "Admin"
                    : "System";
              return (
                <li
                  key={ev.id}
                  className="cv-auto timeline-row flex items-center gap-3.5 px-5 py-3.5 min-h-[70px] hover:bg-surface-2/60 transition-colors"
                >
                  <EventStamp kind={meta.kind} icon={meta.icon} />
                  <div className="min-w-0 flex-1 grid grid-cols-1 md:grid-cols-[minmax(180px,1.2fr)_minmax(140px,1fr)] gap-1 md:gap-3 items-center">
                    <p className="truncate text-[14px] font-medium text-fg">
                      {ev.summary}
                    </p>
                    <p className="truncate text-[13px] text-muted">
                      <span>{actorLabel}</span>
                      <span> &middot; {humanizeAuditAction(ev.action)}</span>
                      {ev.targetSlug && (
                        <>
                          <span> &middot; </span>
                          {onOpenApp ? (
                            <button
                              type="button"
                              onClick={() => onOpenApp(ev.targetSlug!)}
                              className="font-mono text-fg-2 hover:text-fg hover:underline cursor-pointer"
                            >
                              {ev.targetSlug}
                            </button>
                          ) : (
                            <span className="font-mono text-fg-2">
                              {ev.targetSlug}
                            </span>
                          )}
                        </>
                      )}
                    </p>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    {ev.riskLevel !== "low" && (
                      <span
                        className={`hidden sm:inline text-[12px] font-medium ${
                          ev.riskLevel === "high" ? "text-bad" : "text-warn"
                        }`}
                      >
                        {ev.riskLevel === "high" ? "High risk" : "Medium risk"}
                      </span>
                    )}
                    <time
                      dateTime={ev.createdAt}
                      title={formatFullTime(ev.createdAt)}
                      className="text-[13px] text-muted tabular-nums whitespace-nowrap"
                    >
                      {formatRelativeTime(ev.createdAt)}
                    </time>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
