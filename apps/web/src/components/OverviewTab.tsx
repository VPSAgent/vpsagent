import { useCallback, useMemo, useRef, useState } from "react";
import type {
  AppRecord,
  AuditEvent,
  OverviewResponse,
  TelemetryRange,
} from "../api";
import { formatFullTime, formatMb, formatRelativeTime } from "../format";
import { formatGpuDevices } from "../apps/gpu";
import {
  mapServerTelemetryToResourceSamples,
  resolveCpuPercent,
  type ResourceDisplayMode,
  type ResourceSample,
} from "../resource-display";
import { ActionGate, useServerScope } from "../server/ServerScope";
import { useServers } from "../server/ServersProvider";
import { AppStatus } from "./AppStatus";
import { AppIcon } from "./AppIcon";
import {
  classifyAuditEvent,
  describeActor,
  EventStamp,
  humanizeAuditAction,
} from "./ActivityTab";
import {
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Plus,
  ShieldAlert,
} from "./Icons";
import { buttonPrimary, buttonSecondary } from "./PageHeader";
import { ResourceChartPanel } from "./ResourceChartPanel";
import { ServerTower } from "./ServerTower";

interface OverviewTabProps {
  data: OverviewResponse | null;
  loading: boolean;
  resourceDisplay: ResourceDisplayMode;
  resourceHistory: ResourceSample[];
  recentEvents: AuditEvent[];
  onRefresh: () => void;
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

const ATTENTION_ORDER: Record<AppRecord["status"], number> = {
  error: 0,
  building: 1,
  provisioning: 1,
  running: 2,
  stopped: 3,
};

function OverviewSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading server overview" className="py-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-5">
          <div className="h-24 w-24 rounded-xl skeleton-bar" />
          <div className="space-y-2.5">
            <div className="h-8 w-44 rounded skeleton-bar" />
            <div className="h-4 w-72 rounded skeleton-bar" />
          </div>
        </div>
        <div className="h-[72px] w-72 rounded-[10px] skeleton-bar" />
      </div>
      <div className="h-[320px] rounded-[12px] skeleton-bar" />
      <div className="grid grid-cols-1 lg:grid-cols-[1.48fr_1fr] gap-5">
        <div className="h-[320px] rounded-[12px] skeleton-bar" />
        <div className="h-[320px] rounded-[12px] skeleton-bar" />
      </div>
    </div>
  );
}

export function OverviewTab({
  data,
  loading,
  resourceDisplay,
  resourceHistory,
  recentEvents,
  onRefresh,
}: OverviewTabProps) {
  const { api, nav, reachable } = useServerScope();
  const { several } = useServers();
  const [range, setRange] = useState<TelemetryRange>("1h");
  const [rangeSamples, setRangeSamples] = useState<ResourceSample[] | null>(
    null,
  );
  const [rangeLoading, setRangeLoading] = useState(false);

  const rangeSeqRef = useRef(0);

  const handleRangeChange = useCallback(async (nextRange: TelemetryRange) => {
    const seq = ++rangeSeqRef.current;
    setRange(nextRange);
    // Never show the numbers of another period under this one's name.
    setRangeSamples(nextRange === "1h" ? null : []);
    setRangeLoading(nextRange !== "1h");
    if (nextRange === "1h") return;
    try {
      const perf = await api.getPerformance(nextRange);
      if (seq !== rangeSeqRef.current) return;
      setRangeSamples(mapServerTelemetryToResourceSamples(perf.history, 120));
    } catch {
      // The last hour is always there; go back to it instead of showing an empty chart.
      if (seq !== rangeSeqRef.current) return;
      setRange("1h");
      setRangeSamples(null);
    } finally {
      if (seq === rangeSeqRef.current) setRangeLoading(false);
    }
  }, [api]);

  const rawApps = data?.apps;
  const { running, apps } = useMemo(() => {
    const list = rawApps ?? [];
    let runningCount = 0;
    for (const app of list) {
      if (app.status === "running") runningCount += 1;
    }
    const sorted = [...list].sort(
      (a, b) => (ATTENTION_ORDER[a.status] ?? 2) - (ATTENTION_ORDER[b.status] ?? 2),
    );
    return { running: runningCount, apps: sorted };
  }, [rawApps]);

  if (!data) {
    if (loading) return <OverviewSkeleton />;
    // The message above the page already says the server is away.
    if (!reachable) return null;
    return (
      <div className="mt-6 surface-panel p-8 text-center space-y-3">
        <p className="text-sm font-medium text-fg">
          Couldn’t load the server overview.
        </p>
        <p className="text-[13px] text-muted">
          Check that VPSAgent is running, then try again.
        </p>
        <button type="button" onClick={onRefresh} className={buttonPrimary}>
          Try again
        </button>
      </div>
    );
  }

  const { metrics, disk, setup } = data;
  const cpuPercent = resolveCpuPercent(metrics);
  const activeBottlenecks = (data.insights ?? []).filter(
    (i) => i.severity !== "ok",
  );
  const domainLive = Boolean(
    setup.domain && setup.httpsActive && setup.tlsStatus === "active",
  );
  const tailscaleLive = Boolean(
    setup.tailscaleDomain && setup.tailscaleServeEnabled,
  );
  const chartSamples = rangeSamples ?? resourceHistory;

  return (
    <div>
      {/* Hero host banner */}
      <section
        aria-label="Server status"
        className="flex flex-col md:flex-row md:items-center justify-between gap-5 py-6 min-h-[140px]"
      >
        <div className="flex items-center gap-4 sm:gap-5 min-w-0 flex-1">
          <ServerTower />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="truncate text-[26px] sm:text-[32px] font-medium tracking-[-0.04em] leading-[1.2] text-fg">
                {!several ? metrics.hostname : reachable ? "Online" : "Not reachable"}
              </h2>
              {!several && (
                <span
                  className={`inline-flex items-center gap-[7px] rounded-[6px] px-2.5 py-[3px] text-[13px] font-medium whitespace-nowrap ${
                    reachable ? "bg-ok-soft text-cpu" : "bg-bad-soft text-bad"
                  }`}
                >
                  <span
                    className={`h-[7px] w-[7px] rounded-full ${reachable ? "bg-cpu" : "bg-bad"}`}
                  />
                  {reachable ? "Online" : "Not reachable"}
                </span>
              )}
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] sm:text-[14px] text-muted">
              {several && (
                <>
                  <span title="The name of the computer itself">{metrics.hostname}</span>
                  <span className="h-[3px] w-[3px] rounded-full bg-[#666a72]" aria-hidden="true" />
                </>
              )}
              <span>
                {metrics.cpuCount} processor {metrics.cpuCount === 1 ? "core" : "cores"}
              </span>
              <span className="h-[3px] w-[3px] rounded-full bg-[#666a72]" aria-hidden="true" />
              <span>{formatMb(metrics.memoryTotalMb)} memory</span>
              <span className="max-sm:hidden h-[3px] w-[3px] rounded-full bg-[#666a72]" aria-hidden="true" />
              <span>{disk.totalGb} GB disk</span>
              {data.gpu?.available && data.gpu.devices.length > 0 && (
                <>
                  <span className="max-sm:hidden h-[3px] w-[3px] rounded-full bg-[#666a72]" aria-hidden="true" />
                  <span>{formatGpuDevices(data.gpu)}</span>
                </>
              )}
              <span className="max-sm:hidden h-[3px] w-[3px] rounded-full bg-[#666a72]" aria-hidden="true" />
              <span className="inline-flex items-center gap-1.5">
                <Clock3 className="h-4 w-4 text-muted" />
                Up {formatUptime(metrics.uptimeSeconds)}
              </span>
            </div>
          </div>
        </div>

        {/* Approval callout card */}
        <button
          type="button"
          onClick={() => nav.go("approvals")}
          className={`btn-press flex items-center gap-3 rounded-[10px] border px-4 py-3.5 text-left leading-[1.45] md:min-w-[276px] cursor-pointer ${
            data.pendingApprovals > 0
              ? "border-warn-line bg-warn-soft text-warn hover:border-warn"
              : "border-line bg-surface text-cpu hover:border-line-strong"
          }`}
        >
          {data.pendingApprovals > 0 ? (
            <ShieldAlert className="h-[22px] w-[22px] shrink-0" />
          ) : (
            <CheckCircle2 className="h-[22px] w-[22px] shrink-0" />
          )}
          <span className="min-w-0 flex-1">
            <strong className="block text-[15px] font-medium">
              {data.pendingApprovals > 0
                ? `${data.pendingApprovals} waiting ${
                    data.pendingApprovals === 1 ? "request" : "requests"
                  }`
                : "No requests waiting"}
            </strong>
            <small
              className={`mt-0.5 block text-[13px] ${
                data.pendingApprovals > 0 ? "text-[#d3cabd]" : "text-fg-2"
              }`}
            >
              {data.pendingApprovals > 0
                ? "Nothing runs until you approve"
                : "Your AI is not waiting for you"}
            </small>
          </span>
          <ChevronRight className="ml-auto h-4 w-4 shrink-0" />
        </button>
      </section>

      {/* Active performance bottleneck alert */}
      {activeBottlenecks.length > 0 && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-4 rounded-[10px] border border-warn-line bg-warn-soft px-5 py-3.5">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-fg">
              {activeBottlenecks[0]!.title}
              {activeBottlenecks.length > 1
                ? ` (+${activeBottlenecks.length - 1} more)`
                : ""}
            </p>
            <p className="mt-0.5 text-[13px] text-fg-2">
              {activeBottlenecks[0]!.detail}
            </p>
          </div>
          <button
            type="button"
            onClick={() => nav.go("monitor")}
            className={buttonSecondary}
          >
            See usage
          </button>
        </div>
      )}

      {/* TLS pending notice if a custom domain is configured but not yet active */}
      {setup.domain && !domainLive && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-line bg-surface px-5 py-3 text-[13px] text-fg-2">
          <span>
            The secure connection (HTTPS) for{" "}
            <span className="font-mono text-fg">{setup.domain}</span>{" "}
            <span className="font-medium text-warn">
              {setup.tlsError ? "does not work yet" : "is not ready yet"}
            </span>
            {setup.tlsError ? `: ${setup.tlsError}` : ""}.
            {!tailscaleLive &&
              " Check that the domain points to this server."}
          </span>
          <button
            type="button"
            onClick={() => nav.openSettings("network")}
            className="text-[13px] font-medium text-fg hover:underline cursor-pointer"
          >
            Check network settings
          </button>
        </div>
      )}

      {/* Unified Server Resources Chart / Bar Panel */}
      <ResourceChartPanel
        cpuPercent={cpuPercent}
        cpuDetail={`${metrics.cpuCount} ${metrics.cpuCount === 1 ? "core" : "cores"}`}
        memoryPercent={metrics.memoryUsagePercent}
        memoryDetail={`${formatMb(metrics.memoryUsedMb)} / ${formatMb(metrics.memoryTotalMb)}`}
        diskPercent={disk.usedPercent}
        diskDetail={`${disk.usedGb} / ${disk.totalGb} GB`}
        samples={chartSamples}
        displayMode={resourceDisplay}
        range={range}
        onRangeChange={handleRangeChange}
        rangeLoading={rangeLoading}
      />

      {/* Bottom 2-column grid: Apps + Recent Activity */}
      <div className="mt-5 grid grid-cols-1 lg:grid-cols-[minmax(0,1.48fr)_minmax(330px,1fr)] gap-5">
        {/* Apps panel */}
        <section className="surface-panel overflow-hidden" aria-label="Apps">
          <div className="flex items-center justify-between gap-3 px-4 sm:px-6 min-h-[64px]">
            <div className="flex items-baseline gap-2.5 min-w-0">
              <h2 className="section-title">
                Apps
              </h2>
              <span className="text-[13px] text-muted tabular-nums">
                {running} of {data.apps.length} running
              </span>
            </div>
            <button
              type="button"
              onClick={() => nav.go("apps")}
              className="btn-press inline-flex items-center gap-1.5 text-[13px] text-muted hover:text-fg cursor-pointer"
            >
              <span>View all</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>

          {data.apps.length === 0 ? (
            <div className="border-t border-rule px-6 py-10 text-center">
              <p className="text-[15px] font-medium text-fg">No apps yet</p>
              <p className="mt-1 text-[13px] text-muted">
                Launch one yourself, or connect your AI and ask it to do it.
              </p>
              <ActionGate>
                <button
                  type="button"
                  onClick={nav.newApp}
                  className={`${buttonPrimary} mt-4`}
                >
                  <Plus className="h-4 w-4" />
                  Launch your first app
                </button>
              </ActionGate>
            </div>
          ) : (
            <div>
              {apps.slice(0, 4).map((app) => (
                <button
                  key={app.slug}
                  type="button"
                  onClick={() => nav.openApp(app.slug)}
                  className="btn-press grid w-full grid-cols-[minmax(0,1fr)_auto_16px] sm:grid-cols-[minmax(0,1fr)_96px_78px_16px] items-center gap-3 sm:gap-4 min-h-[72px] border-t border-rule px-4 sm:px-6 py-2.5 text-left hover:bg-surface-2 cursor-pointer"
                >
                  <span className="flex items-center gap-3 min-w-0">
                    <AppIcon slug={app.slug} size="md" />
                    <span className="min-w-0 leading-[1.45]">
                      <span className="flex items-center gap-2">
                        <span className="block truncate text-[14px] font-medium text-fg">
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

                  <span className="hidden sm:block text-right text-[13px] text-fg-2 tabular-nums">
                    {app.status === "running"
                      ? `${app.memoryLimitMb} MB`
                      : "–"}
                  </span>

                  <ChevronRight className="h-4 w-4 text-muted" />
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Recent activity panel */}
        <section
          className="surface-panel overflow-hidden"
          aria-label="Recent activity"
        >
          <div className="flex items-center justify-between gap-3 px-4 sm:px-6 min-h-[64px]">
            <h2 className="section-title">
              Recent activity
            </h2>
            <button
              type="button"
              onClick={() => nav.go("activity")}
              className="btn-press inline-flex items-center gap-1.5 text-[13px] text-muted hover:text-fg cursor-pointer"
            >
              <span>View all</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>

          {recentEvents.length === 0 ? (
            <div className="border-t border-rule px-6 py-10 text-center">
              <p className="text-[14px] text-muted">No recent activity yet.</p>
            </div>
          ) : (
            <div className="border-t border-rule">
              {recentEvents.slice(0, 4).map((ev) => {
                const meta = classifyAuditEvent(ev.action);
                const actorLabel = describeActor(ev.actor);
                return (
                  <button
                    key={ev.id}
                    type="button"
                    onClick={() =>
                      ev.targetSlug
                        ? nav.openApp(ev.targetSlug)
                        : nav.go("activity")
                    }
                    className="btn-press timeline-row flex w-full items-center gap-3 min-h-[72px] px-4 sm:px-6 py-2.5 text-left hover:bg-surface-2 cursor-pointer"
                  >
                    <EventStamp kind={meta.kind} icon={meta.icon} />
                    <span className="min-w-0 flex-1 leading-[1.45]">
                      <span className="block truncate text-[14px] font-medium text-fg">
                        {ev.summary}
                      </span>
                      <span className="block truncate text-[13px] text-muted">
                        {actorLabel} &middot;{" "}
                        {ev.targetSlug ?? humanizeAuditAction(ev.action)}
                      </span>
                    </span>
                    <time
                      dateTime={ev.createdAt}
                      title={formatFullTime(ev.createdAt)}
                      className="ml-auto shrink-0 text-[13px] text-muted tabular-nums whitespace-nowrap"
                    >
                      {formatRelativeTime(ev.createdAt)}
                    </time>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
