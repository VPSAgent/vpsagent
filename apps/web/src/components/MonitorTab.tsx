import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  api,
  type ContainerResourceStat,
  type PerformanceInsight,
  type PerformanceResponse,
  type TelemetryRange,
} from "../api";
import {
  TELEMETRY_RANGE_MS,
  buildTimeSeriesChartGeometry,
  clampPercent,
  findNearestChartPoint,
  resolveCpuPercent,
} from "../resource-display";
import {
  PageHeader,
  SectionHeading,
  buttonPrimary,
  buttonSecondary,
} from "./PageHeader";

interface MonitorTabProps {
  onOpenApp?: (slug: string) => void;
}

const RANGES: Array<{ id: TelemetryRange; label: string }> = [
  { id: "15m", label: "15m" },
  { id: "1h", label: "1h" },
  { id: "6h", label: "6h" },
  { id: "24h", label: "24h" },
];

/**
 * Freshness window shared across MonitorTab remounts: re-entering the tab
 * within this window reuses the last payload instead of firing a duplicate
 * request. Explicit range switches and Refresh clicks null/reset it.
 */
const PERFORMANCE_FRESH_MS = 4_000;
let lastPerformanceLoad: {
  range: TelemetryRange;
  at: number;
  data: PerformanceResponse;
} | null = null;

const ROLE_LABELS: Record<ContainerResourceStat["role"], string> = {
  app: "App",
  companion: "Database",
  core: "VPSAgent",
  other: "Other",
};

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function formatMb(mb: number): string {
  if (!Number.isFinite(mb)) return "0 MB";
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

function formatRateKb(kbps: number | null | undefined): string {
  if (kbps === null || kbps === undefined || !Number.isFinite(kbps)) return "—";
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(1)} MB/s`;
  if (kbps >= 10) return `${Math.round(kbps)} KB/s`;
  return `${kbps.toFixed(1)} KB/s`;
}

// Hoisted so per-point hover labels don't construct a formatter per call.
const timeShortFormatter = new Intl.DateTimeFormat([], {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function formatTimeShort(iso: string): string {
  try {
    return timeShortFormatter.format(new Date(iso));
  } catch {
    return iso;
  }
}

const InteractiveAreaChart = memo(function InteractiveAreaChart({
  values,
  secondaryValues,
  timestamps,
  range,
  windowEndMs,
  maxY,
  unit,
  label,
  secondaryLabel,
  tight = false,
  formatValue,
  emptyMessage,
}: {
  values: Array<number | null>;
  secondaryValues?: Array<number | null>;
  timestamps: string[];
  range: TelemetryRange;
  windowEndMs: number;
  maxY?: number;
  unit: string;
  label: string;
  secondaryLabel?: string;
  tight?: boolean;
  formatValue?: (v: number) => string;
  emptyMessage?: string;
}) {
  const gradientId = useId();
  const [hoverSourceIdx, setHoverSourceIdx] = useState<number | null>(null);
  // rAF throttle for pointer hover: latest pointer position is stored here and
  // the hover index is updated at most once per animation frame.
  const svgRef = useRef<SVGSVGElement | null>(null);
  const pendingPointerRef = useRef<{ x: number; y: number } | null>(null);
  const hoverRafRef = useRef<number | null>(null);

  const width = 440;
  const height = 112;
  const padding = 8;

  // Geometry is memoized on the data props only, so pointermove hover state
  // never invalidates (or recomputes) the chart geometry.
  const primary = useMemo(
    () =>
      buildTimeSeriesChartGeometry(
        timestamps.map((timestamp, idx) => ({
          timestamp,
          value: values[idx] ?? null,
        })),
        width,
        height,
        {
          windowDurationMs: TELEMETRY_RANGE_MS[range],
          windowEndMs,
          padding,
          ...(maxY !== undefined ? { maxY } : { minMaxY: 10 }),
        },
      ),
    [values, timestamps, range, windowEndMs, maxY],
  );

  const secondary = useMemo(() => {
    if (
      !secondaryValues ||
      !secondaryValues.some((v) => v !== null && v > 0)
    ) {
      return null;
    }
    return buildTimeSeriesChartGeometry(
      timestamps.map((timestamp, idx) => ({
        timestamp,
        value: secondaryValues[idx] ?? null,
      })),
      width,
      height,
      {
        windowDurationMs: TELEMETRY_RANGE_MS[range],
        windowEndMs,
        padding,
        maxY: primary.maxY,
      },
    );
  }, [secondaryValues, timestamps, range, windowEndMs, primary.maxY]);

  const hasSecondary = secondary !== null;

  const fmt =
    formatValue ?? ((v: number) => `${Math.round(v * 10) / 10}${unit}`);

  const cancelPendingHoverRaf = useCallback(() => {
    if (hoverRafRef.current !== null) {
      cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = null;
    }
    pendingPointerRef.current = null;
  }, []);

  // Cancel any pending hover rAF on unmount. Must stay above any early return
  // so hook order never changes when a mounted chart switches between empty and
  // populated series.
  useEffect(() => cancelPendingHoverRaf, [cancelPendingHoverRaf]);

  if (primary.points.length === 0) {
    return (
      <div className="flex h-[132px] items-center justify-center rounded-md border border-dashed border-line bg-well px-4 text-center text-xs text-subtle">
        {emptyMessage ?? "No measurements available for this time range yet."}
      </div>
    );
  }

  const hoveredPoint =
    hoverSourceIdx !== null
      ? primary.points.find((p) => p.sourceIndex === hoverSourceIdx) ?? null
      : null;
  const activePoint = hoveredPoint ?? primary.points[primary.points.length - 1]!;
  const activePos = Math.max(
    0,
    primary.points.findIndex((p) => p.sourceIndex === activePoint.sourceIndex),
  );
  const activeSecondaryVal = secondaryValues
    ? secondaryValues[activePoint.sourceIndex] ?? null
    : null;
  const activeAnnouncement = `${label}: ${fmt(activePoint.value)}${
    hasSecondary && secondaryLabel && activeSecondaryVal !== null
      ? `, ${secondaryLabel} ${fmt(activeSecondaryVal)}`
      : ""
  } at ${formatTimeShort(activePoint.timestamp)}`;

  const stepSample = (delta: number) => {
    if (primary.points.length === 0) return;
    const nextPos = Math.min(
      primary.points.length - 1,
      Math.max(0, activePos + delta),
    );
    const target = primary.points[nextPos];
    if (target) {
      setHoverSourceIdx(target.sourceIndex);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<SVGSVGElement>) => {
    if (primary.points.length === 0) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepSample(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      stepSample(1);
    } else if (e.key === "Home") {
      e.preventDefault();
      const first = primary.points[0];
      if (first) setHoverSourceIdx(first.sourceIndex);
    } else if (e.key === "End") {
      e.preventDefault();
      const last = primary.points[primary.points.length - 1];
      if (last) setHoverSourceIdx(last.sourceIndex);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setHoverSourceIdx(null);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    // Store the latest pointer position and schedule at most one hover update
    // per animation frame, no matter how many pointermove events fire.
    pendingPointerRef.current = { x: e.clientX, y: e.clientY };
    if (hoverRafRef.current !== null) return;
    hoverRafRef.current = requestAnimationFrame(() => {
      hoverRafRef.current = null;
      const pointer = pendingPointerRef.current;
      const svg = svgRef.current;
      if (!pointer || !svg || primary.points.length === 0) return;
      let svgX: number | null = null;
      const ctm = svg.getScreenCTM?.();
      if (ctm && typeof svg.createSVGPoint === "function") {
        try {
          const pt = svg.createSVGPoint();
          pt.x = pointer.x;
          pt.y = pointer.y;
          svgX = pt.matrixTransform(ctm.inverse()).x;
        } catch {
          svgX = null;
        }
      }
      if (svgX === null) {
        const rect = svg.getBoundingClientRect();
        const relX = Math.max(
          0,
          Math.min(1, (pointer.x - rect.left) / Math.max(1, rect.width)),
        );
        svgX = relX * width;
      }
      const nearest = findNearestChartPoint(primary.points, svgX);
      if (nearest) {
        setHoverSourceIdx(nearest.sourceIndex);
      }
    });
  };

  return (
    <div
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setHoverSourceIdx(null);
        }
      }}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-subtle tabular-nums min-h-[16px]">
        <span aria-live="polite" aria-atomic="true">
          {hoveredPoint ? (
            <>
              <span className="text-fg-2 font-medium">
                {fmt(hoveredPoint.value)}
              </span>
              {hasSecondary &&
                secondaryLabel &&
                activeSecondaryVal !== null && (
                  <span>
                    {" "}· {secondaryLabel} {fmt(activeSecondaryVal)}
                  </span>
                )}
              <span> · {formatTimeShort(hoveredPoint.timestamp)}</span>
            </>
          ) : (
            <>
              {primary.points.length === 1
                ? "1 sample recorded"
                : `${primary.points.length} samples`}
            </>
          )}
        </span>
        <div className="flex items-center gap-2">
          {primary.points.length > 1 && (
            <span className="sr-only focus-within:not-sr-only inline-flex items-center gap-1">
              <button
                type="button"
                onClick={() => stepSample(-1)}
                disabled={activePos <= 0}
                aria-label={`Previous ${label} sample`}
                className="rounded border border-line-strong bg-surface-2 px-1.5 py-0.5 text-[10px] text-fg disabled:opacity-40 cursor-pointer"
              >
                Prev
              </button>
              <button
                type="button"
                onClick={() => stepSample(1)}
                disabled={activePos >= primary.points.length - 1}
                aria-label={`Next ${label} sample`}
                className="rounded border border-line-strong bg-surface-2 px-1.5 py-0.5 text-[10px] text-fg disabled:opacity-40 cursor-pointer"
              >
                Next
              </button>
            </span>
          )}
          <span>top {fmt(primary.maxY)}</span>
        </div>
      </div>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${width} ${height}`}
        className="block h-28 w-full overflow-visible select-none touch-none cursor-crosshair rounded focus-visible:outline-2 focus-visible:outline-fg-2 focus-visible:outline-offset-2"
        role="slider"
        tabIndex={0}
        aria-label={`${label} history`}
        aria-valuemin={1}
        aria-valuemax={primary.points.length}
        aria-valuenow={activePos + 1}
        aria-valuetext={activeAnnouncement}
        onPointerMove={handlePointerMove}
        onPointerLeave={() => {
          cancelPendingHoverRaf();
          setHoverSourceIdx(null);
        }}
        onFocus={() => {
          if (hoverSourceIdx === null) {
            setHoverSourceIdx(activePoint.sourceIndex);
          }
        }}
        onKeyDown={handleKeyDown}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop
              offset="0%"
              stopColor="var(--color-fg)"
              stopOpacity={tight ? 0.24 : 0.14}
            />
            <stop offset="100%" stopColor="var(--color-fg)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <line
          x1={padding}
          y1={padding}
          x2={width - padding}
          y2={padding}
          stroke="var(--color-line)"
          strokeDasharray="2 3"
          strokeWidth="1"
        />
        <line
          x1={padding}
          y1={height / 2}
          x2={width - padding}
          y2={height / 2}
          stroke="var(--color-line)"
          strokeDasharray="2 3"
          strokeWidth="1"
        />
        <line
          x1={padding}
          y1={height - padding}
          x2={width - padding}
          y2={height - padding}
          stroke="var(--color-line)"
          strokeWidth="1"
        />
        {primary.segments.map((seg, idx) =>
          seg.areaPath ? (
            <path
              key={`area-${idx}`}
              d={seg.areaPath}
              fill={`url(#${gradientId})`}
            />
          ) : null,
        )}
        {secondary &&
          secondary.segments.map((seg, idx) =>
            seg.linePath ? (
              <path
                key={`sec-${idx}`}
                d={seg.linePath}
                fill="none"
                stroke="var(--color-subtle)"
                strokeWidth="1.25"
                strokeDasharray="3 3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : seg.points[0] ? (
              <circle
                key={`sec-dot-${idx}`}
                cx={seg.points[0].x}
                cy={seg.points[0].y}
                r="2.25"
                fill="var(--color-subtle)"
              />
            ) : null,
          )}
        {primary.segments.map((seg, idx) =>
          seg.linePath ? (
            <path
              key={`line-${idx}`}
              d={seg.linePath}
              fill="none"
              stroke={tight ? "var(--color-fg)" : "var(--color-fg-2)"}
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ) : seg.points[0] ? (
            <circle
              key={`dot-${idx}`}
              cx={seg.points[0].x}
              cy={seg.points[0].y}
              r="2.5"
              fill={tight ? "var(--color-fg)" : "var(--color-fg-2)"}
            />
          ) : null,
        )}
        {hoveredPoint && (
          <line
            x1={hoveredPoint.x}
            y1={padding}
            x2={hoveredPoint.x}
            y2={height - padding}
            stroke="var(--color-line-strong)"
            strokeWidth="1"
          />
        )}
        <circle
          cx={activePoint.x}
          cy={activePoint.y}
          r={hoveredPoint ? 3.75 : 3}
          fill={tight || hoveredPoint ? "var(--color-fg)" : "var(--color-fg-2)"}
        />
      </svg>
    </div>
  );
});

function InsightBanner({
  insights,
  onOpenApp,
}: {
  insights: PerformanceInsight[];
  onOpenApp?: (slug: string) => void;
}) {
  const alerts = insights.filter((i) => i.severity !== "ok");
  if (alerts.length === 0) {
    const ok = insights[0];
    return (
      <div className="rounded-lg border border-line bg-surface px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="h-2 w-2 shrink-0 rounded-full bg-ok" />
          <p className="text-sm text-fg-2">
            <span className="font-medium text-fg">
              {ok?.title ?? "No active bottlenecks detected"}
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
            className={`rounded-lg border px-5 py-4 flex flex-wrap items-start justify-between gap-4 ${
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
                      ? "rounded-sm bg-fg px-1.5 py-0.5 text-[11px] font-semibold text-canvas uppercase tracking-wide"
                      : "rounded-sm border border-warn-line px-1.5 py-0.5 text-[11px] font-medium text-warn uppercase tracking-wide"
                  }
                >
                  {isHigh ? "Bottleneck" : "Watch"}
                </span>
                <p className="text-sm font-medium text-fg">{insight.title}</p>
              </div>
              <p className="text-xs text-fg-2 leading-relaxed">{insight.detail}</p>
            </div>
            {insight.appSlug && onOpenApp && (
              <button
                type="button"
                onClick={() => onOpenApp(insight.appSlug!)}
                className={buttonSecondary}
              >
                Inspect {insight.appSlug}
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
    <div aria-busy="true" aria-label="Loading server performance">
      <div className="mb-8 space-y-2">
        <div className="h-7 w-44 rounded skeleton-bar" />
        <div className="h-4 w-80 rounded skeleton-bar" />
      </div>
      <div className="space-y-6">
        <div className="h-14 rounded-lg skeleton-bar" />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-56 rounded-lg skeleton-bar" />
          ))}
        </div>
      </div>
    </div>
  );
}

export function MonitorTab({ onOpenApp }: MonitorTabProps) {
  const [range, setRange] = useState<TelemetryRange>("1h");
  const [live, setLive] = useState(true);
  const [ioView, setIoView] = useState<"disk" | "network">("disk");
  const [containerSort, setContainerSort] = useState<"cpu" | "memory">("cpu");
  const [data, setData] = useState<PerformanceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const loadPerformance = useCallback(
    async (selectedRange: TelemetryRange, silent = false) => {
      const requestId = ++requestSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await api.getPerformance(selectedRange);
        if (requestId !== requestSeqRef.current) return;
        lastPerformanceLoad = {
          range: selectedRange,
          at: Date.now(),
          data: res,
        };
        setData(res);
        setError(null);
      } catch (err) {
        if (requestId !== requestSeqRef.current) return;
        setError(
          err instanceof Error
            ? err.message
            : "Could not load performance telemetry.",
        );
      } finally {
        if (requestId === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    // Reuse the cached payload when re-entering the tab within the freshness
    // window; explicit range switches and Refresh clicks reset it.
    const cached = lastPerformanceLoad;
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
      // Invalidate any in-flight request when switching ranges or unmounting
      requestSeqRef.current += 1;
    };
  }, [range, loadPerformance]);

  useEffect(() => {
    if (!live) return;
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
    // True pause: while hidden the interval is cleared entirely (zero
    // background timer wakeups); returning restarts it and refreshes at once.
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
  }, [live, range, loadPerformance]);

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

  // All telemetry chart series are derived once per data payload. The window
  // end is anchored to the server's own timestamps (never Date.now()) so hover
  // re-renders and memoized chart geometry stay stable.
  const chartSeries = useMemo(() => {
    if (!data) return null;
    const { metrics, history } = data;
    const cpuPct = resolveCpuPercent(metrics);
    const breakdown = metrics.cpuBreakdown;
    const swapTotal = metrics.swapTotalMb ?? 0;
    const swapPct = clampPercent(metrics.swapUsagePercent ?? 0);
    const timestamps =
      history.length > 0 ? history.map((h) => h.collectedAt) : [metrics.collectedAt];
    const collectedMs = Date.parse(data.collectedAt);
    const metricsMs = Date.parse(metrics.collectedAt);
    const lastHistoryMs =
      history.length > 0
        ? Date.parse(history[history.length - 1]!.collectedAt)
        : Number.NaN;
    const effectiveWindowEndMs = Number.isFinite(collectedMs)
      ? collectedMs
      : Number.isFinite(metricsMs)
        ? metricsMs
        : Number.isFinite(lastHistoryMs)
          ? lastHistoryMs
          : 0;

    const cpuSeries: Array<number | null> =
      history.length > 0 ? history.map((h) => h.cpuPercent) : [cpuPct];
    const cpuWaitStealSeries: Array<number | null> =
      history.length > 0
        ? history.map((h) => {
            if (h.cpuIowaitPercent === null && h.cpuStealPercent === null) return null;
            return (h.cpuIowaitPercent ?? 0) + (h.cpuStealPercent ?? 0);
          })
        : [breakdown ? breakdown.iowaitPercent + breakdown.stealPercent : null];
    const memSeries: Array<number | null> =
      history.length > 0
        ? history.map((h) => h.memoryPercent)
        : [metrics.memoryUsagePercent];
    const swapSeries: Array<number | null> =
      history.length > 0
        ? history.map((h) => h.swapPercent)
        : [swapTotal > 0 ? swapPct : null];
    const diskThroughputSeries: Array<number | null> =
      history.length > 0
        ? history.map((h) =>
            h.diskReadKbPerSec === null && h.diskWriteKbPerSec === null
              ? null
              : (h.diskReadKbPerSec ?? 0) + (h.diskWriteKbPerSec ?? 0),
          )
        : [
            metrics.io
              ? metrics.io.diskReadKbPerSec + metrics.io.diskWriteKbPerSec
              : null,
          ];
    const netThroughputSeries: Array<number | null> =
      history.length > 0
        ? history.map((h) =>
            h.netRxKbPerSec === null && h.netTxKbPerSec === null
              ? null
              : (h.netRxKbPerSec ?? 0) + (h.netTxKbPerSec ?? 0),
          )
        : [
            metrics.io
              ? metrics.io.netRxKbPerSec + metrics.io.netTxKbPerSec
              : null,
          ];

    return {
      cpuPct,
      swapTotal,
      swapPct,
      timestamps,
      effectiveWindowEndMs,
      cpuSeries,
      cpuWaitStealSeries,
      memSeries,
      swapSeries,
      diskThroughputSeries,
      netThroughputSeries,
    };
  }, [data]);

  const formatRateValue = useCallback((v: number) => formatRateKb(v), []);

  if (!data || !chartSeries) {
    if (loading) return <MonitorSkeleton />;
    return (
      <div className="rounded-lg border border-line bg-surface p-8 text-center space-y-3">
        <p className="text-sm font-medium">Couldn’t load performance data.</p>
        <p className="text-xs text-muted">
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

  const { metrics, disk, summary, insights, topProcesses } = data;
  const {
    cpuPct,
    swapTotal,
    swapPct,
    timestamps,
    effectiveWindowEndMs: windowEndMs,
    cpuSeries,
    cpuWaitStealSeries,
    memSeries,
    swapSeries,
    diskThroughputSeries,
    netThroughputSeries,
  } = chartSeries;
  const breakdown = metrics.cpuBreakdown;
  const swapUsed = metrics.swapUsedMb ?? 0;

  const totalContainerCpu = data.containers.reduce((acc, c) => acc + c.cpuPercent, 0);
  const totalContainerMemMb = data.containers.reduce((acc, c) => acc + c.memoryUsedMb, 0);

  return (
    <div>
      <PageHeader
        title="Performance"
        description={
          <>
            <span className="font-mono text-fg-2">{metrics.hostname}</span> ·{" "}
            {metrics.cpuCount} CPU{metrics.cpuCount === 1 ? "" : "s"} ·{" "}
            {formatMb(metrics.memoryTotalMb)} RAM · up{" "}
            {formatUptime(metrics.uptimeSeconds)}
          </>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Telemetry time range"
              className="inline-flex rounded-md border border-line bg-well p-0.5"
            >
              {RANGES.map((item) => {
                const active = range === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      // Explicit range switch always bypasses the freshness window.
                      lastPerformanceLoad = null;
                      setRange(item.id);
                    }}
                    className={`btn-press rounded px-2.5 py-1 text-xs cursor-pointer tabular-nums ${
                      active
                        ? "bg-surface-2 text-fg font-medium"
                        : "text-muted hover:text-fg"
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => setLive((v) => !v)}
              aria-pressed={live}
              className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs cursor-pointer ${
                live
                  ? "border-line-strong bg-surface-2 text-fg"
                  : "border-line bg-surface text-muted hover:text-fg"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${live ? "bg-fg" : "bg-faint"}`}
              />
              {live ? "Live · 10s" : "Paused"}
            </button>
            <button
              type="button"
              onClick={() => void loadPerformance(range, false)}
              disabled={loading}
              className={buttonSecondary}
            >
              {loading ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        }
      />

      {error && (
        <div
          role="alert"
          className="mb-6 rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-xs text-warn"
        >
          Couldn’t refresh live metrics: {error}
        </div>
      )}

      <div className="space-y-10">
        <section>
          <SectionHeading
            title="Health diagnosis"
            action={
              <span className="text-[11px] text-subtle tabular-nums">
                Updated {formatTimeShort(data.collectedAt)}
              </span>
            }
          />
          <InsightBanner insights={insights} onOpenApp={onOpenApp} />
        </section>

        <section>
          <SectionHeading
            title={`Server telemetry · last ${data.range}`}
            action={
              <span className="text-[11px] text-subtle tabular-nums">
                {range !== data.range
                  ? loading
                    ? `Loading ${range}… · `
                    : `Showing ${data.range} (${range} unavailable) · `
                  : ""}
                {summary.sampleCount}{" "}
                {summary.sampleCount === 1 ? "sample" : "samples"} stored
              </span>
            }
          />

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Card 1: CPU & Breakdown */}
            <div className="rounded-lg border border-line bg-surface p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs text-muted">CPU usage</p>
                  <p className="mt-1 flex items-baseline gap-2.5">
                    <span className="text-2xl font-semibold tabular-nums tracking-[-0.02em]">
                      {cpuPct}%
                    </span>
                    <span className="text-xs text-subtle tabular-nums">
                      load {metrics.loadAverage1m.toFixed(2)}
                      {metrics.loadAverage5m !== undefined &&
                      metrics.loadAverage15m !== undefined
                        ? ` / ${metrics.loadAverage5m.toFixed(2)} / ${metrics.loadAverage15m.toFixed(2)}`
                        : ""}{" "}
                      ({metrics.cpuCount} CPUs)
                    </span>
                  </p>
                </div>
                {summary.cpuPercent && (
                  <div className="text-right text-[11px] text-subtle tabular-nums">
                    <p>avg {summary.cpuPercent.avg}%</p>
                    <p>peak {summary.cpuPercent.max}%</p>
                  </div>
                )}
              </div>

              <InteractiveAreaChart
                values={cpuSeries}
                secondaryValues={cpuWaitStealSeries}
                timestamps={timestamps}
                range={data.range}
                windowEndMs={windowEndMs}
                maxY={100}
                unit="%"
                label="CPU usage"
                secondaryLabel="wait+steal"
                tight={cpuPct >= 80}
              />

              {breakdown && (
                <div className="space-y-2.5 pt-1 border-t border-line">
                  <div
                    className="flex h-1.5 w-full overflow-hidden rounded-full bg-fill"
                    title="CPU breakdown: Apps, System, Disk wait, Shared host steal"
                  >
                    <div
                      className="bg-fg-2"
                      style={{ width: `${Math.min(100, breakdown.userPercent)}%` }}
                    />
                    <div
                      className="bg-muted"
                      style={{ width: `${Math.min(100, breakdown.systemPercent)}%` }}
                    />
                    <div
                      className="bg-warn"
                      style={{ width: `${Math.min(100, breakdown.iowaitPercent)}%` }}
                    />
                    <div
                      className="bg-fg"
                      style={{ width: `${Math.min(100, breakdown.stealPercent)}%` }}
                    />
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] tabular-nums">
                    <div>
                      <span className="text-subtle block">Apps (user)</span>
                      <span className="text-fg-2 font-medium">
                        {breakdown.userPercent.toFixed(1)}%
                      </span>
                    </div>
                    <div>
                      <span className="text-subtle block">System</span>
                      <span className="text-fg-2 font-medium">
                        {breakdown.systemPercent.toFixed(1)}%
                      </span>
                    </div>
                    <div>
                      <span className="text-subtle block">Disk wait</span>
                      <span
                        className={
                          breakdown.iowaitPercent >= 15
                            ? "text-fg font-semibold"
                            : "text-fg-2 font-medium"
                        }
                      >
                        {breakdown.iowaitPercent.toFixed(1)}%
                      </span>
                    </div>
                    <div>
                      <span className="text-subtle block">Host steal</span>
                      <span
                        className={
                          breakdown.stealPercent >= 10
                            ? "text-fg font-semibold"
                            : "text-fg-2 font-medium"
                        }
                      >
                        {breakdown.stealPercent.toFixed(1)}%
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Card 2: Memory & Swap */}
            <div className="rounded-lg border border-line bg-surface p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs text-muted">Memory & swap</p>
                  <p className="mt-1 flex items-baseline gap-2.5">
                    <span className="text-2xl font-semibold tabular-nums tracking-[-0.02em]">
                      {clampPercent(metrics.memoryUsagePercent)}%
                    </span>
                    <span className="text-xs text-subtle tabular-nums">
                      {formatMb(metrics.memoryUsedMb)} /{" "}
                      {formatMb(metrics.memoryTotalMb)}
                    </span>
                  </p>
                </div>
                {summary.memoryPercent && (
                  <div className="text-right text-[11px] text-subtle tabular-nums">
                    <p>avg {summary.memoryPercent.avg}%</p>
                    <p>peak {summary.memoryPercent.max}%</p>
                  </div>
                )}
              </div>

              <InteractiveAreaChart
                values={memSeries}
                secondaryValues={swapTotal > 0 ? swapSeries : undefined}
                timestamps={timestamps}
                range={data.range}
                windowEndMs={windowEndMs}
                maxY={100}
                unit="%"
                label="Memory usage"
                secondaryLabel="swap"
                tight={metrics.memoryUsagePercent >= 85}
              />

              <div className="space-y-2.5 pt-1 border-t border-line text-[11px] tabular-nums">
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <span className="text-subtle block">Available</span>
                    <span className="text-fg-2 font-medium">
                      {metrics.memoryAvailableMb !== undefined
                        ? formatMb(metrics.memoryAvailableMb)
                        : formatMb(Math.max(0, metrics.memoryTotalMb - metrics.memoryUsedMb))}
                    </span>
                  </div>
                  <div>
                    <span className="text-subtle block">File cache</span>
                    <span className="text-fg-2 font-medium">
                      {metrics.memoryCachedMb !== undefined
                        ? formatMb(metrics.memoryCachedMb)
                        : "—"}
                    </span>
                  </div>
                  <div>
                    <span className="text-subtle block">Disk swap</span>
                    <span
                      className={
                        swapPct >= 25
                          ? "text-fg font-semibold"
                          : "text-fg-2 font-medium"
                      }
                    >
                      {swapTotal > 0
                        ? `${formatMb(swapUsed)} / ${formatMb(swapTotal)}`
                        : "Not configured"}
                    </span>
                  </div>
                </div>
                {swapTotal > 0 && (
                  <div className="h-1 w-full rounded-full bg-fill overflow-hidden">
                    <div
                      className={`h-full w-full rounded-full meter-fill ${
                        swapPct >= 25 ? "bg-fg" : "bg-muted"
                      }`}
                      style={{ transform: `scaleX(${swapPct / 100})` }}
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Card 3: Disk & Network Throughput */}
            <div className="rounded-lg border border-line bg-surface p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs text-muted">
                    {ioView === "disk" ? "Disk activity" : "Network traffic"}
                  </p>
                  <p className="mt-1 flex items-baseline gap-2.5">
                    <span className="text-2xl font-semibold tabular-nums tracking-[-0.02em]">
                      {!metrics.io
                        ? "Unavailable"
                        : ioView === "disk"
                          ? formatRateKb(
                              metrics.io.diskReadKbPerSec +
                                metrics.io.diskWriteKbPerSec,
                            )
                          : formatRateKb(
                              metrics.io.netRxKbPerSec +
                                metrics.io.netTxKbPerSec,
                            )}
                    </span>
                    <span className="text-xs text-subtle tabular-nums">
                      {!metrics.io
                        ? "Update host Runtime Bridge"
                        : ioView === "disk"
                          ? `R ${formatRateKb(metrics.io.diskReadKbPerSec)} · W ${formatRateKb(metrics.io.diskWriteKbPerSec)}`
                          : `In ${formatRateKb(metrics.io.netRxKbPerSec)} · Out ${formatRateKb(metrics.io.netTxKbPerSec)}`}
                    </span>
                  </p>
                </div>
                <div className="inline-flex rounded-md border border-line bg-well p-0.5">
                  <button
                    type="button"
                    onClick={() => setIoView("disk")}
                    className={`btn-press rounded px-2 py-0.5 text-[11px] cursor-pointer ${
                      ioView === "disk"
                        ? "bg-surface-2 text-fg font-medium"
                        : "text-muted hover:text-fg"
                    }`}
                  >
                    Disk I/O
                  </button>
                  <button
                    type="button"
                    onClick={() => setIoView("network")}
                    className={`btn-press rounded px-2 py-0.5 text-[11px] cursor-pointer ${
                      ioView === "network"
                        ? "bg-surface-2 text-fg font-medium"
                        : "text-muted hover:text-fg"
                    }`}
                  >
                    Network
                  </button>
                </div>
              </div>

              <InteractiveAreaChart
                values={ioView === "disk" ? diskThroughputSeries : netThroughputSeries}
                timestamps={timestamps}
                range={data.range}
                windowEndMs={windowEndMs}
                unit=" KB/s"
                label={ioView === "disk" ? "Disk throughput" : "Network throughput"}
                formatValue={formatRateValue}
                emptyMessage="Throughput metrics require an updated host Runtime Bridge."
              />

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-line text-[11px] text-subtle tabular-nums">
                <span>
                  Disk space: <span className="text-fg-2">{disk.usedGb} / {disk.totalGb} GB</span> ({disk.usedPercent}%)
                </span>
                <span>{disk.freeGb} GB free</span>
              </div>
            </div>

            {/* Card 4: Wait Pressure (Linux PSI) & Range Peaks */}
            <div className="rounded-lg border border-line bg-surface p-5 flex flex-col justify-between gap-4">
              <div className="space-y-3">
                <div>
                  <p className="text-xs text-muted">System wait pressure (PSI)</p>
                  <p className="mt-1 text-xs text-subtle">
                    How often tasks had to pause waiting for CPU, memory, or disk.
                    Near 0% means no queuing.
                  </p>
                </div>

                {metrics.pressure &&
                (metrics.pressure.cpu ||
                  metrics.pressure.memory ||
                  metrics.pressure.io) ? (
                  <div className="divide-y divide-line rounded-md border border-line bg-well text-xs tabular-nums">
                    {(
                      [
                        { label: "CPU wait", metric: metrics.pressure.cpu },
                        { label: "Memory wait", metric: metrics.pressure.memory },
                        { label: "Disk wait", metric: metrics.pressure.io },
                      ] as const
                    ).map((row) => {
                      const avg10 = row.metric?.someAvg10 ?? 0;
                      const elevated = avg10 >= 15;
                      return (
                        <div
                          key={row.label}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                        >
                          <span className="text-fg-2">{row.label}</span>
                          {row.metric ? (
                            <div className="flex items-center gap-3">
                              <span
                                className={
                                  elevated
                                    ? "font-semibold text-fg"
                                    : "text-fg-2"
                                }
                              >
                                10s: {row.metric.someAvg10.toFixed(1)}%
                              </span>
                              <span className="text-subtle">
                                1m: {row.metric.someAvg60.toFixed(1)}%
                              </span>
                              <span className="text-subtle hidden sm:inline">
                                5m: {row.metric.someAvg300.toFixed(1)}%
                              </span>
                            </div>
                          ) : (
                            <span className="text-subtle">Unavailable</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="rounded-md border border-line bg-well px-3.5 py-3 text-xs text-subtle">
                    Wait pressure counters are not exposed by this server’s kernel.
                  </p>
                )}
              </div>

              <div className="grid grid-cols-3 gap-2 pt-2 border-t border-line text-[11px] tabular-nums">
                <div>
                  <span className="text-subtle block">CPU p95 ({data.range})</span>
                  <span className="text-fg-2 font-medium">
                    {summary.cpuPercent ? `${summary.cpuPercent.p95}%` : "—"}
                  </span>
                </div>
                <div>
                  <span className="text-subtle block">RAM p95 ({data.range})</span>
                  <span className="text-fg-2 font-medium">
                    {summary.memoryPercent ? `${summary.memoryPercent.p95}%` : "—"}
                  </span>
                </div>
                <div>
                  <span className="text-subtle block">Peak steal ({data.range})</span>
                  <span
                    className={
                      (summary.cpuStealPercent?.max ?? 0) >= 10
                        ? "text-fg font-semibold"
                        : "text-fg-2 font-medium"
                    }
                  >
                    {summary.cpuStealPercent
                      ? `${summary.cpuStealPercent.max}%`
                      : "—"}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Section 3: Per-container / Per-app resource breakdown */}
        <section>
          <SectionHeading
            title={`Apps & containers · ${data.containers.length} running`}
            action={
              <div className="flex items-center gap-3">
                <span className="hidden sm:inline text-[11px] text-subtle tabular-nums">
                  Total: {totalContainerCpu.toFixed(1)}% CPU ·{" "}
                  {formatMb(totalContainerMemMb)} RAM
                </span>
                <div className="inline-flex rounded-md border border-line bg-well p-0.5">
                  <button
                    type="button"
                    onClick={() => setContainerSort("cpu")}
                    className={`btn-press rounded px-2 py-0.5 text-[11px] cursor-pointer ${
                      containerSort === "cpu"
                        ? "bg-surface-2 text-fg font-medium"
                        : "text-muted hover:text-fg"
                    }`}
                  >
                    Sort by CPU
                  </button>
                  <button
                    type="button"
                    onClick={() => setContainerSort("memory")}
                    className={`btn-press rounded px-2 py-0.5 text-[11px] cursor-pointer ${
                      containerSort === "memory"
                        ? "bg-surface-2 text-fg font-medium"
                        : "text-muted hover:text-fg"
                    }`}
                  >
                    Sort by RAM
                  </button>
                </div>
              </div>
            }
          />

          {!data.dockerStatsAvailable ? (
            <div className="rounded-lg border border-line bg-surface px-5 py-6 text-xs text-muted">
              Live per-container resource stats aren’t available yet. Update the
              host Runtime Bridge or check that Docker is responding.
            </div>
          ) : sortedContainers.length === 0 ? (
            <div className="rounded-lg border border-line bg-surface px-5 py-6 text-xs text-muted">
              No running containers detected right now.
            </div>
          ) : (
            <div className="rounded-lg border border-line bg-surface overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-line text-[11px] text-subtle">
                    <th className="py-2.5 pl-5 pr-3 font-medium">Container</th>
                    <th className="py-2.5 px-3 font-medium text-right">CPU</th>
                    <th className="py-2.5 px-3 font-medium">Memory</th>
                    <th className="py-2.5 px-3 font-medium text-right hidden md:table-cell">
                      Disk R / W
                    </th>
                    <th className="py-2.5 px-3 font-medium text-right hidden md:table-cell">
                      Net In / Out
                    </th>
                    <th className="py-2.5 pl-3 pr-5 font-medium text-right hidden sm:table-cell">
                      Tasks
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line tabular-nums">
                  {sortedContainers.map((container) => {
                    const memTight = container.memoryPercent >= 85;
                    const cpuTight = container.cpuPercent >= 80;
                    return (
                      <tr key={container.id} className="cv-auto row-interactive">
                        <td className="py-3 pl-5 pr-3">
                          <div className="flex items-center gap-2 min-w-0">
                            {container.appSlug && onOpenApp ? (
                              <button
                                type="button"
                                onClick={() => onOpenApp(container.appSlug!)}
                                className="link font-medium text-fg truncate cursor-pointer text-left"
                              >
                                {container.appSlug}
                              </button>
                            ) : (
                              <span className="font-mono text-fg-2 truncate">
                                {container.name}
                              </span>
                            )}
                            <span className="shrink-0 rounded border border-line px-1.5 py-0.5 text-[10px] text-subtle">
                              {ROLE_LABELS[container.role]}
                            </span>
                          </div>
                          {container.appSlug && (
                            <p className="mt-0.5 font-mono text-[11px] text-subtle truncate">
                              {container.name}
                            </p>
                          )}
                        </td>
                        <td className="py-3 px-3 text-right whitespace-nowrap">
                          <span
                            className={
                              cpuTight
                                ? "rounded-sm bg-fg px-1.5 py-0.5 font-semibold text-canvas"
                                : "text-fg-2"
                            }
                          >
                            {container.cpuPercent.toFixed(1)}%
                          </span>
                        </td>
                        <td className="py-3 px-3 min-w-[160px]">
                          <div className="flex items-baseline justify-between gap-2">
                            <span
                              className={
                                memTight ? "font-semibold text-fg" : "text-fg-2"
                              }
                            >
                              {formatMb(container.memoryUsedMb)}
                              {container.memoryLimitMb
                                ? ` / ${formatMb(container.memoryLimitMb)}`
                                : ""}
                            </span>
                            <span className="text-[11px] text-subtle">
                              {Math.round(container.memoryPercent)}%
                            </span>
                          </div>
                          <div className="mt-1.5 h-1 w-full rounded-full bg-fill overflow-hidden">
                            <div
                              className={`h-full w-full rounded-full meter-fill ${
                                memTight ? "bg-fg" : "bg-muted"
                              }`}
                              style={{
                                transform: `scaleX(${Math.min(1, container.memoryPercent / 100)})`,
                              }}
                            />
                          </div>
                        </td>
                        <td className="py-3 px-3 text-right text-subtle whitespace-nowrap hidden md:table-cell">
                          {formatMb(container.blockReadMb)} /{" "}
                          {formatMb(container.blockWriteMb)}
                        </td>
                        <td className="py-3 px-3 text-right text-subtle whitespace-nowrap hidden md:table-cell">
                          {formatMb(container.netRxMb)} /{" "}
                          {formatMb(container.netTxMb)}
                        </td>
                        <td className="py-3 pl-3 pr-5 text-right text-subtle whitespace-nowrap hidden sm:table-cell">
                          {container.pids}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Section 4: Top Host Processes */}
        <section>
          <SectionHeading
            title="Busiest system processes"
            action={
              <span className="text-[11px] text-subtle">
                Includes Docker, databases, and background tasks
              </span>
            }
          />
          {topProcesses.length === 0 ? (
            <div className="rounded-lg border border-line bg-surface px-5 py-6 text-xs text-muted">
              No active process data available.
            </div>
          ) : (
            <div className="rounded-lg border border-line bg-surface overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-line text-[11px] text-subtle">
                    <th className="py-2.5 pl-5 pr-3 font-medium">Process</th>
                    <th className="py-2.5 px-3 font-medium text-right">PID</th>
                    <th className="py-2.5 px-3 font-medium text-right">CPU</th>
                    <th className="py-2.5 px-3 font-medium text-right">Memory</th>
                    <th className="py-2.5 px-3 font-medium text-right hidden sm:table-cell">
                      % RAM
                    </th>
                    <th className="py-2.5 pl-3 pr-5 font-medium text-right hidden sm:table-cell">
                      State
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line tabular-nums">
                  {topProcesses.map((proc) => (
                    <tr key={proc.pid} className="cv-auto row-interactive">
                      <td className="py-2.5 pl-5 pr-3 font-mono text-fg-2">
                        {proc.name}
                      </td>
                      <td className="py-2.5 px-3 text-right text-subtle font-mono">
                        {proc.pid}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <span
                          className={
                            proc.cpuPercent >= 50
                              ? "font-semibold text-fg"
                              : "text-fg-2"
                          }
                        >
                          {proc.cpuPercent.toFixed(1)}%
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right text-fg-2">
                        {formatMb(proc.memoryMb)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-subtle hidden sm:table-cell">
                        {proc.memoryPercent.toFixed(1)}%
                      </td>
                      <td className="py-2.5 pl-3 pr-5 text-right font-mono text-subtle hidden sm:table-cell">
                        {proc.state || "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
