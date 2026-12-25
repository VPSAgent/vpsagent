import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { TelemetryRange } from "../api";
import { isStreamerMode, madeUpPercent } from "../streamer/mode";
import {
  clampPercent,
  type ResourceDisplayMode,
  type ResourceSample,
} from "../resource-display";

const RANGES: ReadonlyArray<TelemetryRange> = ["15m", "1h", "6h", "24h"];

const timeAxisFormatter = new Intl.DateTimeFormat([], {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const timeTooltipFormatter = new Intl.DateTimeFormat([], {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatAxisTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return timeAxisFormatter.format(d);
}

function formatTooltipTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return timeTooltipFormatter.format(d);
}

type SeriesKey = "cpu" | "memory" | "disk";

interface SeriesMeta {
  id: SeriesKey;
  label: string;
  current: number;
  detail: string;
  colorVar: string;
  dashed?: boolean;
}

export interface ResourceChartPanelProps {
  cpuPercent: number;
  cpuDetail: string;
  memoryPercent: number;
  memoryDetail: string;
  diskPercent: number;
  diskDetail: string;
  samples: ResourceSample[];
  displayMode?: ResourceDisplayMode;
  range?: TelemetryRange;
  onRangeChange?: (range: TelemetryRange) => void;
  rangeLoading?: boolean;
  headerExtra?: ReactNode;
}

/**
 * Unified interactive Server Resources panel (CPU, Memory, Disk) modeled after
 * the redesigned dashboard. Supports both interactive multi-series chart mode
 * and compact progress-bar mode.
 */
export const ResourceChartPanel = memo(function ResourceChartPanel({
  cpuPercent,
  cpuDetail,
  memoryPercent,
  memoryDetail,
  diskPercent,
  diskDetail,
  samples,
  displayMode = "chart",
  range = "1h",
  onRangeChange,
  rangeLoading = false,
  headerExtra,
}: ResourceChartPanelProps) {
  const uid = useId().replace(/:/g, "");
  const cpuGradId = `cpu-shade-${uid}`;
  const ramGradId = `ram-shade-${uid}`;

  const [hiddenSeries, setHiddenSeries] = useState<Record<SeriesKey, boolean>>({
    cpu: false,
    memory: false,
    disk: false,
  });
  const [inspectIdx, setInspectIdx] = useState<number | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  /** Where the chart is, so moving the pointer does not measure the page every time. */
  const plotBoxRef = useRef<{ left: number; width: number } | null>(null);

  const isBarMode = displayMode === "bar";

  const seriesList: SeriesMeta[] = useMemo(
    () => [
      {
        id: "cpu",
        label: "CPU",
        current: clampPercent(cpuPercent),
        detail: cpuDetail,
        colorVar: "var(--color-cpu)",
      },
      {
        id: "memory",
        label: "Memory",
        current: clampPercent(memoryPercent),
        detail: memoryDetail,
        colorVar: "var(--color-ram)",
      },
      {
        id: "disk",
        label: "Disk",
        current: clampPercent(diskPercent),
        detail: diskDetail,
        colorVar: "var(--color-disk)",
        dashed: true,
      },
    ],
    [cpuPercent, cpuDetail, memoryPercent, memoryDetail, diskPercent, diskDetail],
  );

  // Ensure at least 2 points so the SVG renders a clean horizontal line on first sample
  const plottedSamples = useMemo<ResourceSample[]>(() => {
    if (isStreamerMode()) {
      return Array.from({ length: Math.max(2, samples.length) }, (_, i) => ({
        timestamp: samples[i]?.timestamp ?? new Date().toISOString(),
        cpu: madeUpPercent(i, 0),
        memory: madeUpPercent(i, 2),
        disk: madeUpPercent(0, 1),
      }));
    }
    if (samples.length >= 2) return samples;
    const single: ResourceSample =
      samples[0] ?? {
        timestamp: new Date().toISOString(),
        cpu: clampPercent(cpuPercent),
        memory: clampPercent(memoryPercent),
        disk: clampPercent(diskPercent),
      };
    return [single, single];
  }, [samples, cpuPercent, memoryPercent, diskPercent]);

  const count = plottedSamples.length;
  const maxIdx = count - 1;

  const toggleSeries = useCallback((id: SeriesKey) => {
    setHiddenSeries((prev) => {
      const visibleCount = (["cpu", "memory", "disk"] as SeriesKey[]).filter(
        (k) => !prev[k],
      ).length;
      if (!prev[id] && visibleCount === 1) {
        return { cpu: false, memory: false, disk: false };
      }
      return { ...prev, [id]: !prev[id] };
    });
  }, []);

  const svgPaths = useMemo(() => {
    const build = (key: SeriesKey) => {
      const d = plottedSamples
        .map((s, i) => {
          const x = (i / Math.max(1, maxIdx)) * 960;
          const y = 240 - clampPercent(s[key]) * 2.4;
          return `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
        })
        .join(" ");
      return {
        line: d,
        area: `${d} V240 H0 Z`,
      };
    };
    return {
      cpu: build("cpu"),
      memory: build("memory"),
      disk: build("disk"),
    };
  }, [plottedSamples, maxIdx]);

  const xLabels = useMemo(() => {
    const slots = 5;
    if (samples.length < 2) {
      const ts = plottedSamples[0]?.timestamp;
      return ts ? [formatAxisTime(ts), "Now"] : ["Now"];
    }
    return Array.from({ length: slots + 1 }, (_, i) => {
      const idx = Math.round((i / slots) * maxIdx);
      const sample = plottedSamples[idx];
      return sample ? formatAxisTime(sample.timestamp) : "";
    });
  }, [plottedSamples, samples.length, maxIdx]);

  const updatePointerIndex = useCallback(
    (clientX: number) => {
      const box = (plotBoxRef.current ??= plotRef.current?.getBoundingClientRect() ?? null);
      if (!box) return;
      const ratio = Math.max(0, Math.min(1, (clientX - box.left) / Math.max(1, box.width)));
      setInspectIdx(Math.round(ratio * maxIdx));
    },
    [maxIdx],
  );
  const measureAgain = useCallback(() => {
    plotBoxRef.current = null;
  }, []);
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    const observer = new ResizeObserver(measureAgain);
    observer.observe(plot);
    return () => observer.disconnect();
  }, [isBarMode, measureAgain]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        setInspectIdx(null);
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        setInspectIdx((prev) => {
          const base = prev ?? maxIdx;
          const delta = e.key === "ArrowLeft" ? -1 : 1;
          return Math.max(0, Math.min(maxIdx, base + delta));
        });
      }
    },
    [maxIdx],
  );

  const activeIdx =
    inspectIdx !== null ? Math.min(maxIdx, Math.max(0, inspectIdx)) : null;
  const activeSample = activeIdx !== null ? plottedSamples[activeIdx] : null;
  const activeRatio =
    activeIdx !== null ? activeIdx / Math.max(1, maxIdx) : 1;

  const visibleSeries = seriesList.filter((s) => !hiddenSeries[s.id]);

  return (
    <section
      className="surface-panel min-w-0"
      aria-label="Server resources"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-6 min-h-[64px] py-3">
        <div className="flex items-center gap-2.5">
          <h2 className="section-title">
            <span className="hidden sm:inline">Server resources</span>
            <span className="sm:hidden">Resources</span>
          </h2>
          {rangeLoading && (
            <span className="text-[13px] text-muted">Loading…</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {headerExtra}
          {!isBarMode && onRangeChange && (
            <div
              role="group"
              aria-label="Time range"
              className="inline-flex items-center gap-0.5 rounded-[8px] border border-line bg-well p-[3px]"
            >
              {RANGES.map((r) => {
                const pressed = range === r;
                return (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={pressed}
                    onClick={() => onRangeChange(r)}
                    className={`btn-press min-w-[42px] min-h-[28px] rounded-[5px] px-2 text-[13px] font-medium cursor-pointer tabular-nums ${
                      pressed
                        ? "bg-[#2c2e33] text-fg shadow-[0_1px_3px_rgba(0,0,0,0.2)]"
                        : "text-muted hover:bg-surface-2 hover:text-fg"
                    }`}
                  >
                    {r}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Body */}
      <div
        className={
          isBarMode
            ? "px-4 sm:px-6 pb-6 pt-1"
            : "grid grid-cols-1 md:grid-cols-[186px_minmax(0,1fr)] gap-5 md:gap-8 px-4 sm:px-6 pb-6 pt-1"
        }
      >
        {/* Left stats column (or 3-column bar grid in barMode) */}
        <div
          role="group"
          aria-label="Toggle chart lines"
          className={
            isBarMode
              ? "grid grid-cols-1 sm:grid-cols-3 gap-6"
              : "grid grid-cols-3 md:grid-cols-1 content-between gap-3 md:border-r md:border-line md:pr-5"
          }
        >
          {seriesList.map((metric) => {
            const visible = !hiddenSeries[metric.id];
            return (
              <button
                key={metric.id}
                type="button"
                disabled={isBarMode}
                aria-pressed={isBarMode ? undefined : visible}
                onClick={() => toggleSeries(metric.id)}
                className={`group flex flex-col items-start justify-start md:justify-center gap-1 text-left min-w-0 transition-opacity ${
                  isBarMode
                    ? "cursor-default opacity-100"
                    : visible
                      ? "cursor-pointer opacity-100"
                      : "cursor-pointer opacity-80 hover:opacity-100"
                }`}
              >
                <span className="flex items-center gap-2 text-[13px] sm:text-[14px] text-fg-2 group-hover:text-fg transition-colors">
                  <span
                    className="inline-block h-2.5 w-2.5 rounded-[3px] shrink-0"
                    style={
                      visible || isBarMode
                        ? { backgroundColor: metric.colorVar }
                        : {
                            backgroundColor: "transparent",
                            boxShadow: "inset 0 0 0 1px var(--color-muted)",
                          }
                    }
                  />
                  {metric.label}
                </span>

                <span className={`flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 leading-tight ${isBarMode ? "" : "max-md:flex-col"}`}>
                  <b className="text-[22px] sm:text-[28px] font-medium tracking-[-0.04em] text-fg tabular-nums">
                    {metric.current}%
                  </b>
                  <span className="text-[12px] sm:text-[13px] text-muted truncate">
                    {metric.detail}
                  </span>
                </span>

                {isBarMode && (
                  <span className="mt-1.5 block h-[5px] w-full rounded-[2px] bg-line overflow-hidden">
                    <span
                      className="block h-full rounded-[inherit] meter-fill"
                      style={{
                        width: "100%",
                        transform: `scaleX(${metric.current / 100})`,
                        backgroundColor: metric.colorVar,
                      }}
                    />
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Right multi-series interactive chart */}
        {!isBarMode && (
          <figure className="flex flex-col pt-2.5 pr-2 pl-10 sm:pl-11 min-h-[200px] sm:min-h-[230px] min-w-0 m-0">
            <div
              ref={plotRef}
              tabIndex={0}
              role="slider"
              aria-label="Resource history. Use left and right arrows to explore."
              aria-valuemin={0}
              aria-valuemax={maxIdx}
              aria-valuenow={activeIdx ?? maxIdx}
              aria-valuetext={
                activeSample
                  ? `${formatTooltipTime(activeSample.timestamp)}, ${visibleSeries
                      .map((m) => `${m.label} ${clampPercent(activeSample[m.id])}%`)
                      .join(", ")}`
                  : `CPU ${clampPercent(cpuPercent)}%, Memory ${clampPercent(memoryPercent)}%, Disk ${clampPercent(diskPercent)}%`
              }
              onPointerEnter={measureAgain}
              onPointerMove={(e) => updatePointerIndex(e.clientX)}
              onPointerDown={(e) => updatePointerIndex(e.clientX)}
              onPointerLeave={() => setInspectIdx(null)}
              onBlur={() => setInspectIdx(null)}
              onKeyDown={handleKeyDown}
              className="relative flex-1 cursor-crosshair touch-pan-y select-none"
            >
              {/* Y-axis gridlines */}
              <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                {[100, 75, 50, 25, 0].map((v) => (
                  <div
                    key={v}
                    className={`absolute w-full border-t ${
                      v === 0
                        ? "border-solid border-[#33353a]"
                        : "border-dashed border-[#33353a]"
                    }`}
                    style={{ top: `${100 - v}%` }}
                  >
                    <span className="absolute right-[calc(100%+10px)] -translate-y-1/2 text-[12px] sm:text-[13px] text-muted tabular-nums">
                      {v}%
                    </span>
                  </div>
                ))}
              </div>

              {/* SVG curves */}
              <svg
                viewBox="0 0 960 240"
                preserveAspectRatio="none"
                className="absolute inset-0 h-full w-full overflow-visible"
                aria-hidden="true"
              >
                <defs>
                  <linearGradient id={cpuGradId} x2="0" y2="1">
                    <stop stopColor="var(--color-cpu)" stopOpacity="0.26" />
                    <stop offset="1" stopColor="var(--color-cpu)" stopOpacity="0.02" />
                  </linearGradient>
                  <linearGradient id={ramGradId} x2="0" y2="1">
                    <stop stopColor="var(--color-ram)" stopOpacity="0.14" />
                    <stop offset="1" stopColor="var(--color-ram)" stopOpacity="0.01" />
                  </linearGradient>
                </defs>

                {!hiddenSeries.disk && (
                  <path
                    d={svgPaths.disk.line}
                    fill="none"
                    stroke="var(--color-disk)"
                    strokeWidth="1.5"
                    strokeDasharray="5 5"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
                {!hiddenSeries.memory && (
                  <>
                    <path d={svgPaths.memory.area} fill={`url(#${ramGradId})`} />
                    <path
                      d={svgPaths.memory.line}
                      fill="none"
                      stroke="var(--color-ram)"
                      strokeWidth="2"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  </>
                )}
                {!hiddenSeries.cpu && (
                  <>
                    <path d={svgPaths.cpu.area} fill={`url(#${cpuGradId})`} />
                    <path
                      d={svgPaths.cpu.line}
                      fill="none"
                      stroke="var(--color-cpu)"
                      strokeWidth="2"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  </>
                )}
              </svg>

              {/* Hairline, pins, and floating tooltip */}
              {activeSample && (
                <>
                  <div
                    className="pointer-events-none absolute inset-y-0 w-px bg-[#858991]"
                    style={{ left: `${activeRatio * 100}%` }}
                  />
                  {visibleSeries.map((m) => (
                    <span
                      key={m.id}
                      className="pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-surface"
                      style={{
                        left: `${activeRatio * 100}%`,
                        top: `${100 - clampPercent(activeSample[m.id])}%`,
                        backgroundColor: m.colorVar,
                      }}
                    />
                  ))}
                  <div
                    className="pointer-events-none absolute top-2 z-10 w-[148px] rounded-[8px] border border-[#3c3e43] bg-[#212327] px-3.5 py-2.5 text-[13px] leading-[1.65] shadow-[0_8px_20px_rgba(0,0,0,0.3)]"
                    style={{
                      left:
                        activeRatio > 0.55
                          ? `calc(${activeRatio * 100}% - 160px)`
                          : `calc(${activeRatio * 100}% + 12px)`,
                    }}
                  >
                    <div className="text-[12px] text-muted tabular-nums">
                      {formatTooltipTime(activeSample.timestamp)}
                    </div>
                    {visibleSeries.map((m) => (
                      <div
                        key={m.id}
                        className="flex items-center justify-between gap-2"
                      >
                        <span className="text-fg-2">{m.label}</span>
                        <b
                          className="font-medium tabular-nums"
                          style={{ color: m.colorVar }}
                        >
                          {clampPercent(activeSample[m.id])}%
                        </b>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>

            {/* X-axis timestamps */}
            <div
              className="mt-3 flex items-center justify-between gap-2 text-[12px] sm:text-[13px] text-muted tabular-nums"
              aria-hidden="true"
            >
              {xLabels.map((lbl, idx) => (
                <span key={`${idx}-${lbl}`} className={idx % 2 === 1 ? "hidden sm:inline" : ""}>
                  {lbl}
                </span>
              ))}
            </div>
          </figure>
        )}
      </div>
    </section>
  );
});
