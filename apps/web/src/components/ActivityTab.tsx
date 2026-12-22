import { memo, useMemo, useRef, useState } from "react";
import type { AuditEvent } from "../api";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import { formatFullTime, formatRelativeTime } from "../format";
import {
  CircleStop,
  DatabaseBackup,
  KeyRound,
  Rocket,
  Settings2,
  ShieldCheck,
  type IconComponent,
} from "./Icons";
import { buttonSecondary } from "./PageHeader";
import { FilterBar, FilterSelect } from "./FilterBar";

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

export function describeActor(actor: AuditEvent["actor"]): string {
  if (actor === "agent") return "Your AI";
  return actor === "user" ? "You" : "VPSAgent";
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

const CATEGORIES: ReadonlyArray<readonly [ActivityCategory, string]> = [
  ["All", "Everything"],
  ["Deploys", "New versions"],
  ["Approvals", "Approvals"],
  ["Backups", "Backups"],
  ["Access", "Sign-in and keys"],
  ["Other", "Other"],
];

/** `events` are the newest; older ones can be searched on the server. */
export function ActivityTab({ events }: { events: AuditEvent[] }) {
  const { api, nav, reachable } = useServerScope();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<ActivityCategory>("All");

  const [search, setSearch] = useState<{
    query: string;
    /** Null while the server is still looking. */
    events: AuditEvent[] | null;
    error?: string;
  } | null>(null);
  const searchSeqRef = useRef(0);

  const wanted = query.trim();
  const current = search?.query === wanted ? search : null;
  const searchOlder = async () => {
    if (!wanted || !reachable || current?.events) return;
    const seq = ++searchSeqRef.current;
    setSearch({ query: wanted, events: null });
    let result: { events: AuditEvent[] | null; error?: string };
    try {
      result = { events: (await api.listAudit(wanted)).events };
    } catch (err) {
      result = { events: null, error: errorMessage(err, "The search did not work.") };
    }
    if (seq === searchSeqRef.current) setSearch({ query: wanted, ...result });
  };

  const found = current?.events ?? null;
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (found ?? events).filter((ev) => {
      const meta = classifyAuditEvent(ev.action);
      if (category !== "All" && meta.category !== category) return false;
      if (!needle || found) return true;
      const haystack = `${ev.summary} ${ev.action} ${ev.actor} ${ev.targetSlug ?? ""}`.toLowerCase();
      return haystack.includes(needle);
    });
  }, [events, found, query, category]);

  return (
    <div className="space-y-5">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void searchOlder();
        }}
      >
        <FilterBar label="Search activity" query={query} onQueryChange={setQuery}>
          <FilterSelect
            label="Kind of activity"
            value={category}
            onChange={(value) => setCategory(value as ActivityCategory)}
            options={CATEGORIES}
          />
        </FilterBar>
      </form>

      <p role="status" className="sr-only">
        {wanted && `${filtered.length} ${filtered.length === 1 ? "match" : "matches"}`}
      </p>
      <section className="surface-panel overflow-hidden" aria-label="Activity">
        {filtered.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <h2 className="text-[16px] font-semibold text-fg">
              {events.length === 0 ? "Nothing has happened yet" : "No matches"}
            </h2>
            {events.length > 0 && (
              <p className="mt-1.5 text-[13px] text-muted">
                Try another search or clear the filter.
              </p>
            )}
          </div>
        ) : (
          <ol className="divide-y divide-rule">
            {filtered.map((ev) => {
              const meta = classifyAuditEvent(ev.action);
              const actorLabel = describeActor(ev.actor);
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
                          <button
                            type="button"
                            onClick={() => nav.openApp(ev.targetSlug!)}
                            className="font-mono text-fg-2 hover:text-fg hover:underline cursor-pointer"
                          >
                            {ev.targetSlug}
                          </button>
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
      {wanted && !found && events.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 text-[13px] text-muted">
          <button
            type="button"
            disabled={!reachable || (current !== null && !current.error)}
            onClick={() => void searchOlder()}
            className={buttonSecondary}
          >
            {current && !current.error ? "Searching…" : "Search older activity too"}
          </button>
          {current?.error && (
            <span role="alert" className="text-bad">
              {current.error}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
