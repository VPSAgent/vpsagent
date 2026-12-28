import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  ContainerResourceStat,
  PerformanceInsight,
  PerformanceResponse,
  TelemetryRange,
} from "../api";
import { errorMessage } from "../errors";
import { formatMb } from "../format";
import {
  clampPercent,
  mapServerTelemetryToResourceSamples,
  resolveCpuPercent,
} from "../resource-display";
import { useServerScope } from "../server/ServerScope";
import { isStreamerMode, madeUpPercent } from "../streamer/mode";
import { AppIcon } from "./AppIcon";
import { RefreshCw } from "./Icons";
import { buttonPrimary, buttonSecondary } from "./PageHeader";
import { ResourceChartPanel } from "./ResourceChartPanel";

const PERFORMANCE_FRESH_MS = 4_000;
/** Last answer per server, so going back to this page shows it at once. */
const lastLoads = new Map<
  string,
  { range: TelemetryRange; at: number; data: PerformanceResponse }
>();

const ROLE_LABELS: Record<ContainerResourceStat["role"], string> = {
  app: "App",
  companion: "Database",
  core: "VPSAgent",
  other: "Other",
};

function formatRateKb(kbps: number | null | undefined): string {
  if (kbps === null || kbps === undefined || !Number.isFinite(kbps)) return "—";
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(1)} MB/s`;
  if (kbps >= 10) return `${Math.round(kbps)} KB/s`;
  return `${kbps.toFixed(1)} KB/s`;
}

const timeShortFormatter = new Intl.DateTimeFormat([], {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return timeShortFormatter.format(d);
}

const DualMiniChart = memo(function DualMiniChart({
  primary,
  secondary,
  ariaLabel,
  startLabel,
  endLabel,
}: {
  primary: Array<number | null>;
  secondary: Array<number | null>;
  ariaLabel: string;
  startLabel: string;
  endLabel: string;
}) {
  const { primaryPoints, secondaryPoints, hasData } = useMemo(() => {
    const len = Math.max(primary.length, secondary.length);
    const nums = [...primary, ...secondary].filter(
      (v): v is number => v !== null && Number.isFinite(v) && v >= 0,
    );
    if (len === 0 || nums.length === 0) {
      return { primaryPoints: "", secondaryPoints: "", hasData: false };
    }
    const streaming = isStreamerMode();
    const maxVal = streaming ? 100 : Math.max(10, ...nums) * 1.15;
    const toPoints = (real: Array<number | null>, line: number) => {
      const arr = streaming ? real.map((_, i) => madeUpPercent(i, line)) : real;
      const effective: Array<number | null> =
        arr.length === 1 ? [arr[0] ?? null, arr[0] ?? null] : arr;
      const denom = Math.max(1, effective.length - 1);
      return effective
        .map((v, i) => {
          const val = v !== null && Number.isFinite(v) ? Math.max(0, v) : 0;
          const x = (i / denom) * 445;
          const y = 90 - (val / maxVal) * 82;
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(" ");
    };
    return {
      primaryPoints: toPoints(primary, 0),
      secondaryPoints: toPoints(secondary, 2),
      hasData: true,
    };
  }, [primary, secondary]);

  if (!hasData) {
    return (
      <div className="mt-3 flex h-[96px] items-center justify-center rounded-[8px] border border-dashed border-line bg-well text-[13px] text-muted">
        Nothing measured yet.
      </div>
    );
  }

  return (
    <>
      <svg
        className="mt-3 block h-[96px] w-full border-b border-line"
        viewBox="0 0 445 96"
        preserveAspectRatio="none"
        role="img"
        aria-label={ariaLabel}
      >
        <polyline
          points={primaryPoints}
          fill="none"
          stroke="var(--color-cpu)"
          strokeWidth="1.75"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
        <polyline
          points={secondaryPoints}
          fill="none"
          stroke="var(--color-ram)"
          strokeWidth="1.75"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <div className="mt-2 flex items-center justify-between text-[12px] text-muted tabular-nums">
        <span>{startLabel}</span>
        <span>{endLabel}</span>
      </div>
    </>
  );
});

function InsightBanner({
  insights,
  onOpenApp,
}: {
  insights: PerformanceInsight[];
  onOpenApp: (slug: string) => void;
}) {
  const alerts = insights.filter((i) => i.severity !== "ok");
  if (alerts.length === 0) {
    const ok = insights[0];
    return (
      <div className="surface-panel px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="h-2 w-2 shrink-0 rounded-full bg-cpu" />
          <p className="text-[14px] text-fg-2">
            <span className="font-medium text-fg">
              {ok?.title ?? "Nothing is slowing the server down"}
            </span>
            {ok?.detail ? (
              <span className="text-muted"> — {ok.detail}</span>
            ) : null}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {alerts.map((insight) => {
        const isHigh = insight.severity === "high";
        return (
          <div
            key={insight.id}
            className={`rounded-[12px] border px-5 py-4 flex flex-wrap items-center justify-between gap-4 ${
              isHigh
                ? "border-bad-line bg-bad-soft"
                : "border-warn-line bg-warn-soft"
            }`}
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2">
                <span
                  className={
                    isHigh
                      ? "rounded-[5px] bg-bad/20 px-2 py-0.5 text-[12px] font-semibold text-bad uppercase tracking-wide"
                      : "rounded-[5px] bg-[#383024] px-2 py-0.5 text-[12px] font-medium text-warn uppercase tracking-wide"
                  }
                >
                  {isHigh ? "Slows down" : "Watch"}
                </span>
                <p className="text-[14px] font-medium text-fg">
                  {insight.title}
                </p>
              </div>
              <p className="text-[13px] text-fg-2 leading-relaxed">
                {insight.detail}
              </p>
            </div>
            {insight.appSlug && (
              <button
                type="button"
                onClick={() => onOpenApp(insight.appSlug!)}
                className={buttonSecondary}
              >
                Open {insight.appSlug}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function MonitorSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading server performance" className="space-y-5">
      <div className="h-[320px] rounded-[12px] skeleton-bar" />
      <div className="grid grid-cols-1 lg:grid-cols-[1.3fr_1fr] gap-5">
        <div className="h-[340px] rounded-[12px] skeleton-bar" />
        <div className="space-y-5">
          <div className="h-[200px] rounded-[12px] skeleton-bar" />
          <div className="h-[200px] rounded-[12px] skeleton-bar" />
        </div>
      </div>
    </div>
  );
}

export function MonitorTab() {
  const { api, server, nav, reachable } = useServerScope();
  const [range, setRange] = useState<TelemetryRange>("1h");
  const [live, setLive] = useState(true);
  const [ioView, setIoView] = useState<"network" | "disk">("network");
  const [containerSort, setContainerSort] = useState<"memory" | "cpu">("memory");
  const [data, setData] = useState<PerformanceResponse | null>(
    () => (reachable ? null : (lastLoads.get(server.id)?.data ?? null)),
  );
  const [loading, setLoading] = useState(reachable);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const loadPerformance = useCallback(
    async (selectedRange: TelemetryRange, silent = false) => {
      const requestId = ++requestSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const cached = lastLoads.get(server.id);
        const canIncremental =
          silent &&
          cached &&
          cached.range === selectedRange &&
          cached.data.history.length > 0;
        const lastTs = canIncremental
          ? cached.data.history[cached.data.history.length - 1]?.collectedAt
          : undefined;
        const res = await api.getPerformance(
          selectedRange,
          lastTs ? { since: lastTs } : undefined,
        );
        if (requestId !== requestSeqRef.current) return;
        const mergedHistory = canIncremental
          ? [...cached.data.history, ...res.history].slice(-120)
          : res.history;
        const nextData: PerformanceResponse = {
          ...res,
          history: mergedHistory,
        };
        lastLoads.set(server.id, { range: selectedRange, at: Date.now(), data: nextData });
        setData(nextData);
        setError(null);
      } catch (err) {
        if (requestId !== requestSeqRef.current) return;
        setError(errorMessage(err, "Could not load the usage."));
      } finally {
        if (requestId === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [api, server.id],
  );

  useEffect(() => {
    if (!reachable) return;
    const cached = lastLoads.get(server.id);
    if (
      cached &&
      cached.range === range &&
      Date.now() - cached.at < PERFORMANCE_FRESH_MS
    ) {
      requestSeqRef.current += 1;
      setData(cached.data);
      setError(null);
      setLoading(false);
      return () => {
        requestSeqRef.current += 1;
      };
    }
    void loadPerformance(range, false);
    return () => {
      requestSeqRef.current += 1;
    };
  }, [range, loadPerformance, reachable, server.id]);

  useEffect(() => {
    if (!live || !reachable) return;
    let timer: number | null = null;
    const start = () => {
      if (timer !== null || document.hidden) return;
      timer = window.setInterval(() => {
        void loadPerformance(range, true);
      }, 10000);
    };
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        start();
        void loadPerformance(range, true);
      }
    };
    start();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [live, range, loadPerformance, reachable]);

  const sortedContainers = useMemo(() => {
    if (!data) return [];
    const copy = [...data.containers];
    if (containerSort === "memory") {
      copy.sort(
        (a, b) => b.memoryUsedMb - a.memoryUsedMb || b.cpuPercent - a.cpuPercent,
      );
    } else {
      copy.sort(
        (a, b) => b.cpuPercent - a.cpuPercent || b.memoryUsedMb - a.memoryUsedMb,
      );
    }
    return copy;
  }, [data, containerSort]);

  const resourceSamples = useMemo(() => {
    if (!data) return [];
    if (data.history.length > 0) {
      return mapServerTelemetryToResourceSamples(data.history, 120);
    }
    return [
      {
        timestamp: data.metrics.collectedAt,
        cpu: resolveCpuPercent(data.metrics),
        memory: data.metrics.memoryUsagePercent,
        disk: data.disk.usedPercent,
      },
    ];
  }, [data]);

  const ioSeries = useMemo(() => {
    if (!data) {
      return {
        netRx: [] as Array<number | null>,
        netTx: [] as Array<number | null>,
        diskRead: [] as Array<number | null>,
        diskWrite: [] as Array<number | null>,
        startLabel: "",
        endLabel: "",
      };
    }
    const h = data.history;
    if (h.length > 0) {
      return {
        netRx: h.map((s) => s.netRxKbPerSec),
        netTx: h.map((s) => s.netTxKbPerSec),
        diskRead: h.map((s) => s.diskReadKbPerSec),
        diskWrite: h.map((s) => s.diskWriteKbPerSec),
        startLabel: formatTimeShort(h[0]!.collectedAt),
        endLabel: formatTimeShort(h[h.length - 1]!.collectedAt),
      };
    }
    return {
      netRx: [data.metrics.io?.netRxKbPerSec ?? null],
      netTx: [data.metrics.io?.netTxKbPerSec ?? null],
      diskRead: [data.metrics.io?.diskReadKbPerSec ?? null],
      diskWrite: [data.metrics.io?.diskWriteKbPerSec ?? null],
      startLabel: formatTimeShort(data.metrics.collectedAt),
      endLabel: "Now",
    };
  }, [data]);

  if (!data) {
    if (loading) return <MonitorSkeleton />;
    if (!reachable) return null;
    return (
      <div className="surface-panel p-8 text-center space-y-3">
        <p className="text-sm font-medium text-fg">
          Could not load the usage.
        </p>
        <p className="text-[13px] text-muted">
          {error ?? "Check that VPSAgent is running, then try again."}
        </p>
        <button
          type="button"
          onClick={() => void loadPerformance(range, false)}
          className={buttonPrimary}
        >
          Try again
        </button>
      </div>
    );
  }

  const { metrics, disk, insights, topProcesses } = data;
  const cpuPct = resolveCpuPercent(metrics);
  const breakdown = metrics.cpuBreakdown;
  const availableMem =
    metrics.memoryAvailableMb !== undefined
      ? formatMb(metrics.memoryAvailableMb)
      : formatMb(Math.max(0, metrics.memoryTotalMb - metrics.memoryUsedMb));
  const swapTotal = metrics.swapTotalMb ?? 0;
  const swapUsed = metrics.swapUsedMb ?? 0;

  return (
    <div className="space-y-5">
      {error && (
        <div
          role="alert"
          className="rounded-[10px] border border-warn-line bg-warn-soft px-4 py-3 text-[13px] text-warn"
        >
          Could not refresh: {error}
        </div>
      )}

      {/* Unified Server Resources Chart */}
      <ResourceChartPanel
        cpuPercent={cpuPct}
        cpuDetail={`${metrics.cpuCount} ${metrics.cpuCount === 1 ? "core" : "cores"}`}
        memoryPercent={metrics.memoryUsagePercent}
        memoryDetail={`${formatMb(metrics.memoryUsedMb)} / ${formatMb(metrics.memoryTotalMb)}`}
        diskPercent={disk.usedPercent}
        diskDetail={`${disk.usedGb} / ${disk.totalGb} GB`}
        samples={resourceSamples}
        displayMode="chart"
        range={range}
        onRangeChange={(next) => {
          lastLoads.delete(server.id);
          setRange(next);
        }}
        rangeLoading={loading}
        headerExtra={
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setLive((v) => !v)}
              aria-pressed={live}
              className={`btn-press inline-flex items-center gap-1.5 min-h-[34px] rounded-[7px] border px-2.5 text-[12px] font-medium cursor-pointer ${
                live
                  ? "border-ok-line bg-ok-soft text-cpu"
                  : "border-line bg-well text-muted hover:text-fg"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  live ? "bg-cpu" : "bg-faint"
                }`}
              />
              {live ? "Live" : "Paused"}
            </button>
            <button
              type="button"
              onClick={() => {
                lastLoads.delete(server.id);
                void loadPerformance(range, false);
              }}
              disabled={loading || !reachable}
              aria-label="Refresh performance data"
              className="btn-press inline-flex h-[34px] w-[34px] items-center justify-center rounded-[7px] border border-line bg-well text-muted hover:bg-surface-2 hover:text-fg disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`h-4 w-4 ${loading ? "animate-spin" : ""}`}
              />
            </button>
          </div>
        }
      />

      {/* Health Diagnosis */}
      <InsightBanner insights={insights} onOpenApp={nav.openApp} />

      {/* Split Grid: App Usage + (Network/Disk & Server Health) */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.3fr)_minmax(290px,1fr)] gap-5">
        {/* App & Container Usage */}
        <section className="surface-panel flex flex-col overflow-hidden">
          <div className="flex items-center justify-between gap-3 px-4 sm:px-6 min-h-[64px]">
            <h2 className="section-title">
              App usage
            </h2>
            <select
              aria-label="Rank apps by"
              value={containerSort}
              onChange={(e) =>
                setContainerSort(e.target.value as "memory" | "cpu")
              }
              className="min-h-[36px] rounded-[7px] border border-line-strong bg-nav px-3 text-[13px] text-fg focus:border-ram focus:outline-none cursor-pointer"
            >
              <option value="memory">Memory</option>
              <option value="cpu">CPU</option>
            </select>
          </div>

          {!data.dockerStatsAvailable ? (
            <div className="border-t border-rule px-6 py-10 text-center text-[13px] text-muted">
              Usage per app is not available right now.
            </div>
          ) : sortedContainers.length === 0 ? (
            <div className="border-t border-rule px-6 py-10 text-center">
              <h3 className="text-[15px] font-semibold text-fg">
                No app is running
              </h3>
              <p className="mt-1 text-[13px] text-muted">
                Start an app to see what it uses.
              </p>
            </div>
          ) : (
            <div className="px-4 sm:px-6 pt-2 pb-2 grid gap-4">
              {sortedContainers.map((c) => {
                const byMemory = containerSort === "memory";
                const percent = byMemory
                  ? c.memoryLimitMb && c.memoryLimitMb > 0
                    ? clampPercent((c.memoryUsedMb / c.memoryLimitMb) * 100)
                    : clampPercent(c.memoryPercent)
                  : clampPercent(c.cpuPercent);
                const readout = byMemory
                  ? c.memoryLimitMb
                    ? `${formatMb(c.memoryUsedMb)} / ${formatMb(c.memoryLimitMb)}`
                    : formatMb(c.memoryUsedMb)
                  : `${c.cpuPercent.toFixed(1)}%`;

                const inner = (
                  <>
                    <div className="flex items-center justify-between gap-2.5 min-w-0">
                      <span className="flex items-center gap-2.5 min-w-0">
                        <AppIcon slug={c.appSlug ?? c.name} size="xs" />
                        <span className="truncate text-[14px] font-medium text-fg">
                          {c.appSlug ?? c.name}
                        </span>
                        <span className="shrink-0 rounded-[4px] bg-surface-2 px-1.5 py-0.5 text-[12px] text-muted">
                          {ROLE_LABELS[c.role]}
                        </span>
                      </span>
                      <span className="shrink-0 text-[13px] text-fg-2 tabular-nums">
                        {readout}
                      </span>
                    </div>
                    <span className="block h-[5px] w-full rounded-[2px] bg-line overflow-hidden">
                      <span
                        className="block h-full rounded-[inherit] meter-fill"
                        style={{
                          width: "100%",
                          transform: `scaleX(${Math.max(0.01, percent / 100)})`,
                          backgroundColor: byMemory
                            ? "var(--color-ram)"
                            : "var(--color-cpu)",
                        }}
                      />
                    </span>
                  </>
                );

                if (c.appSlug) {
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => nav.openApp(c.appSlug!)}
                      className="btn-press grid gap-2 text-left rounded-[8px] -mx-2 px-2 py-1.5 hover:bg-surface-2/60 cursor-pointer"
                    >
                      {inner}
                    </button>
                  );
                }

                return (
                  <div key={c.id} className="grid gap-2 py-1.5">
                    {inner}
                  </div>
                );
              })}
            </div>
          )}

          <p className="mt-auto px-4 sm:px-6 py-4 text-[13px] text-muted">
            {containerSort === "memory"
              ? "Memory each part uses, compared to its limit."
              : "How much of the processor each part uses."}
          </p>
        </section>

        {/* Right Stack: Network/Disk Throughput + Server Health */}
        <div className="grid content-start gap-5 min-w-0">
          <section className="surface-panel p-5 sm:p-6">
            <div className="flex items-center justify-between gap-2">
              <h2 className="section-title">
                {ioView === "network" ? "Network traffic" : "Disk activity"}
              </h2>
              <div className="inline-flex rounded-[7px] border border-line bg-well p-0.5">
                <button
                  type="button"
                  aria-pressed={ioView === "network"}
                  onClick={() => setIoView("network")}
                  className={`btn-press rounded-[5px] px-2.5 py-1 text-[12px] font-medium cursor-pointer ${
                    ioView === "network"
                      ? "bg-[#2c2e33] text-fg"
                      : "text-muted hover:text-fg"
                  }`}
                >
                  Network
                </button>
                <button
                  type="button"
                  aria-pressed={ioView === "disk"}
                  onClick={() => setIoView("disk")}
                  className={`btn-press rounded-[5px] px-2.5 py-1 text-[12px] font-medium cursor-pointer ${
                    ioView === "disk"
                      ? "bg-[#2c2e33] text-fg"
                      : "text-muted hover:text-fg"
                  }`}
                >
                  Disk
                </button>
              </div>
            </div>

            <p className="mt-2 flex flex-wrap items-center gap-4 text-[14px] tabular-nums">
              {ioView === "network" ? (
                <>
                  <span className="text-cpu">
                    In &nbsp;{formatRateKb(metrics.io?.netRxKbPerSec)}
                  </span>
                  <span className="text-ram">
                    Out &nbsp;{formatRateKb(metrics.io?.netTxKbPerSec)}
                  </span>
                </>
              ) : (
                <>
                  <span className="text-cpu">
                    Read &nbsp;{formatRateKb(metrics.io?.diskReadKbPerSec)}
                  </span>
                  <span className="text-ram">
                    Write &nbsp;{formatRateKb(metrics.io?.diskWriteKbPerSec)}
                  </span>
                </>
              )}
            </p>

            <DualMiniChart
              primary={ioView === "network" ? ioSeries.netRx : ioSeries.diskRead}
              secondary={
                ioView === "network" ? ioSeries.netTx : ioSeries.diskWrite
              }
              ariaLabel={
                ioView === "network"
                  ? "Incoming and outgoing network traffic"
                  : "Disk read and write throughput"
              }
              startLabel={ioSeries.startLabel}
              endLabel={ioSeries.endLabel}
            />
          </section>

          <section className="surface-panel p-5 sm:p-6">
            <h2 className="section-title mb-2">
              Server health
            </h2>
            <div className="divide-y divide-line text-[14px]">
              <div className="flex items-center justify-between gap-3 py-3">
                <span className="text-muted">Work in line (load, 1 and 5 min)</span>
                <b className="font-medium text-fg tabular-nums">
                  {metrics.loadAverage1m.toFixed(2)}
                  {metrics.loadAverage5m !== undefined
                    ? ` / ${metrics.loadAverage5m.toFixed(2)}`
                    : ""}
                </b>
              </div>
              <div className="flex items-center justify-between gap-3 py-3">
                <span className="text-muted">Available memory</span>
                <b className="font-medium text-fg tabular-nums">
                  {availableMem}
                </b>
              </div>
              <div className="flex items-center justify-between gap-3 py-3">
                <span className="text-muted">Free disk</span>
                <b className="font-medium text-fg tabular-nums">
                  {disk.freeGb} GB
                </b>
              </div>
              {breakdown && (
                <>
                  <div className="flex items-center justify-between gap-3 py-3">
                    <span className="text-muted">Time spent waiting for the disk</span>
                    <b
                      className={`font-medium tabular-nums ${
                        breakdown.iowaitPercent >= 15
                          ? "text-warn"
                          : "text-fg"
                      }`}
                    >
                      {breakdown.iowaitPercent.toFixed(1)}%
                    </b>
                  </div>
                  {breakdown.stealPercent >= 0.5 && (
                    <div className="flex items-center justify-between gap-3 py-3">
                      <span className="text-muted">Processor time taken by other customers</span>
                      <b
                        className={`font-medium tabular-nums ${
                          breakdown.stealPercent >= 10
                            ? "text-warn"
                            : "text-fg"
                        }`}
                      >
                        {breakdown.stealPercent.toFixed(1)}%
                      </b>
                    </div>
                  )}
                </>
              )}
              {swapTotal > 0 && (
                <div className="flex items-center justify-between gap-3 py-3">
                  <span className="text-muted">Memory moved to disk (swap)</span>
                  <b className="font-medium text-fg tabular-nums">
                    {formatMb(swapUsed)} / {formatMb(swapTotal)}
                  </b>
                </div>
              )}
              {metrics.pressure?.cpu && (
                <div className="flex items-center justify-between gap-3 py-3">
                  <span className="text-muted">Time spent waiting for the processor</span>
                  <b className="font-medium text-fg tabular-nums">
                    {metrics.pressure.cpu.someAvg10.toFixed(1)}%
                  </b>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>

      {/* Busiest System Processes */}
      <section className="surface-panel overflow-hidden">
        <div className="flex items-center justify-between gap-3 px-4 sm:px-6 min-h-[64px]">
          <h2 className="section-title">
            Busiest programs on the server
          </h2>
          <span className="text-[12px] text-muted tabular-nums">
            Updated {formatTimeShort(data.collectedAt)}
          </span>
        </div>

        {topProcesses.length === 0 ? (
          <div className="border-t border-rule px-6 py-8 text-center text-[13px] text-muted">
            The list is not available.
          </div>
        ) : (
          <div className="divide-y divide-rule border-t border-rule">
            {topProcesses.slice(0, 8).map((proc) => (
              <div
                key={proc.pid}
                className="flex items-center justify-between gap-4 px-4 sm:px-6 py-3.5"
              >
                <div className="min-w-0">
                  <span className="block truncate font-medium text-fg">
                    {proc.name}
                  </span>
                  <p className="mt-0.5 text-[13px] text-muted tabular-nums">
                    CPU {proc.cpuPercent.toFixed(1)}% &middot; PID {proc.pid}
                  </p>
                </div>
                <span className="shrink-0 text-[14px] text-fg-2 tabular-nums">
                  {formatMb(proc.memoryMb)}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
