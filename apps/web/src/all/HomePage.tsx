import { useMemo } from "react";
import {
  ArrowRight,
  Boxes,
  CheckCircle2,
  ChevronRight,
  Layers,
  Activity,
  Bell,
  RefreshCw,
  ShieldAlert,
  type IconComponent,
} from "../components/Icons";
import { EmptyState } from "../components/EmptyState";
import { Notice } from "../components/Notice";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { useAlertSettings, useAllApprovals, useAllApps, useLatestVersion } from "../data/AllServersProvider";
import { ALL_SERVERS, formatRoute } from "../server/routes";
import { useServers } from "../server/ServersProvider";
import { newestVersion } from "../servers/server-facts";
import { ServerCard } from "../servers/ServerCard";
import { PageFallback } from "../shell/PageFallback";
import { ServersNotLoaded } from "../shell/ServerStatus";
import { AppRows } from "./AppRows";
import { appsNeedingLookFirst, buildAppRows } from "./app-rows";
import { buildAttention, entryServerId, type AttentionItem } from "./attention";
import { countApps } from "./app-counts";

const APPS_SHOWN = 6;

const ICONS: Record<AttentionItem["kind"], IconComponent> = {
  approval: ShieldAlert,
  server: Layers,
  app: Boxes,
  load: Activity,
  alerts: Bell,
  update: RefreshCw,
};
const TONES: Record<AttentionItem["tone"], string> = {
  warn: "text-warn bg-warn-soft border-warn-line",
  bad: "text-bad bg-bad-soft border-bad-line",
  info: "text-info bg-info-soft border-info-line",
};

/** First page with several servers: what needs you, then every server and its apps. */
export function HomePage() {
  const { servers, overview, error, refresh } = useServers();
  const { data: apps, error: appsError } = useAllApps();
  const { data: approvals } = useAllApprovals();
  const { settings: alerts } = useAlertSettings(servers.some((s) => !s.isMain && s.managed));
  const latest = useLatestVersion();

  const entries = overview?.servers;
  const newest = useMemo(
    () => newestVersion([latest, ...servers.map((s) => s.appVersion)]),
    [latest, servers],
  );
  const attention = useMemo(
    () =>
      buildAttention({
        servers,
        entries: entries ?? [],
        apps,
        approvals,
        alerts,
        newestVersion: newest,
      }),
    [servers, entries, apps, approvals, alerts, newest],
  );
  const rows = useMemo(
    () => appsNeedingLookFirst(buildAppRows(apps?.apps ?? [], apps?.servers ?? [])),
    [apps],
  );
  const entryById = useMemo(
    () => new Map((entries ?? []).map((e) => [entryServerId(e), e])),
    [entries],
  );
  const counts = useMemo(() => countApps(apps), [apps]);

  if (!entries) {
    return error ? (
      <ServersNotLoaded error={error} onRetry={() => void refresh()} />
    ) : (
      <PageFallback />
    );
  }
  const running = rows.filter((r) => r.current && r.app.status === "running").length;

  return (
    <div className="space-y-8">
      {error && (
        <Notice tone="warn">Could not refresh. You see what was last known. {error}</Notice>
      )}
      <section aria-label="Needs your attention">
        {attention.length === 0 ? (
          <div className="surface-panel flex items-center gap-3.5 px-4 py-4 sm:px-6">
            <CheckCircle2 className="h-6 w-6 shrink-0 text-ok" />
            <div>
              <p className="text-[16px] font-medium text-fg">Everything is running well</p>
              <p className="text-[14px] text-muted">Nothing needs your attention.</p>
            </div>
          </div>
        ) : (
          <>
            <h2 className="section-title mb-3">Needs your attention</h2>
            <ul className="surface-panel divide-y divide-rule overflow-hidden">
              {attention.map((item) => (
                <AttentionRow key={item.id} item={item} />
              ))}
            </ul>
          </>
        )}
      </section>

      <section aria-labelledby="home-servers">
        <SectionTitle id="home-servers" title="Servers" href="#servers" link="Manage servers" />
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-3">
          {servers.map((server) => {
            const entry = entryById.get(server.id);
            return entry ? (
              <ServerCard
                key={server.id}
                entry={entry}
                server={server}
                apps={counts.get(server.id) ?? null}
                newestVersion={null}
                compact
              />
            ) : null;
          })}
        </div>
      </section>

      <section aria-labelledby="home-apps">
        <SectionTitle
          id="home-apps"
          title="Apps"
          note={apps ? `${running} of ${rows.length} running` : undefined}
          href={formatRoute({ scope: ALL_SERVERS, page: "apps" })}
          link="All apps"
        />
        {!apps ? (
          appsError ? (
            <Notice tone="warn">{appsError}</Notice>
          ) : (
            <div aria-busy="true" className="h-64 rounded-[12px] skeleton-bar" />
          )
        ) : rows.length === 0 ? (
          <EmptyState
            title="No apps yet"
            actions={
              <>
                <a
                  href={formatRoute({ scope: ALL_SERVERS, page: "apps", newApp: true })}
                  className={buttonPrimary}
                >
                  Launch your first app
                </a>
                <a href="#access" className={buttonSecondary}>
                  Connect your AI
                </a>
              </>
            }
          >
            Launch one yourself, or connect your AI and ask it to do it.
          </EmptyState>
        ) : (
          <div className="surface-panel overflow-hidden">
            <AppRows rows={rows.slice(0, APPS_SHOWN)} />
          </div>
        )}
      </section>
    </div>
  );
}

function AttentionRow({ item }: { item: AttentionItem }) {
  const Icon = ICONS[item.kind];
  return (
    <li>
      <a
        href={item.href}
        className="row-interactive group flex min-h-[72px] items-center gap-3.5 px-4 py-3.5 sm:px-6"
      >
        <span
          className={`grid h-9 w-9 shrink-0 place-items-center rounded-full border ${TONES[item.tone]}`}
        >
          <Icon className="h-[18px] w-[18px]" strokeWidth={1.75} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-medium text-fg break-words">{item.title}</span>
          <span className="block text-[14px] text-muted break-words">{item.detail}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 text-[14px] font-medium text-fg-2 group-hover:text-fg">
          <span className="max-sm:sr-only">{item.action}</span>
          <ChevronRight className="h-4 w-4" />
        </span>
      </a>
    </li>
  );
}

function SectionTitle({
  id,
  title,
  note,
  href,
  link,
}: {
  id: string;
  title: string;
  note?: string;
  href: string;
  link: string;
}) {
  return (
    <div className="mb-2 flex min-h-[44px] items-center justify-between gap-3">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
        <h2 id={id} className="section-title">
          {title}
        </h2>
        {note && <span className="text-[13px] text-muted">{note}</span>}
      </div>
      <a
        href={href}
        className="btn-press inline-flex min-h-[44px] shrink-0 items-center gap-1.5 text-[14px] text-muted hover:text-fg"
      >
        {link}
        <ArrowRight className="h-4 w-4" />
      </a>
    </div>
  );
}
