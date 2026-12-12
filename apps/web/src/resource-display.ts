export type ResourceDisplayMode = "bar" | "chart";

export interface ResourceSample {
  timestamp: string;
  cpu: number;
  memory: number;
  disk: number;
}

export const RESOURCE_DISPLAY_STORAGE_KEY = "vpsagent.resourceDisplay";
export const MAX_RESOURCE_SAMPLES = 60;

export function loadResourceDisplayMode(): ResourceDisplayMode {
  try {
    if (typeof window === "undefined") return "chart";
    const stored = window.localStorage.getItem(RESOURCE_DISPLAY_STORAGE_KEY);
    return stored === "bar" ? "bar" : "chart";
  } catch {
    return "chart";
  }
}

export function saveResourceDisplayMode(mode: ResourceDisplayMode): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(RESOURCE_DISPLAY_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors (e.g. private browsing restrictions).
  }
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

export function resolveCpuPercent(metrics: {
  cpuUsagePercent?: number;
  loadAverage1m: number;
  cpuCount: number;
}): number {
  if (
    typeof metrics.cpuUsagePercent === "number" &&
    Number.isFinite(metrics.cpuUsagePercent)
  ) {
    return clampPercent(metrics.cpuUsagePercent);
  }
  return clampPercent(
    (metrics.loadAverage1m / Math.max(1, metrics.cpuCount)) * 100,
  );
}

export function appendResourceSample(
  history: ResourceSample[],
  sample: ResourceSample,
  maxSamples = MAX_RESOURCE_SAMPLES,
): ResourceSample[] {
  const normalized: ResourceSample = {
    timestamp: sample.timestamp,
    cpu: clampPercent(sample.cpu),
    memory: clampPercent(sample.memory),
    disk: clampPercent(sample.disk),
  };

  const last = history[history.length - 1];
  if (last && last.timestamp === normalized.timestamp) {
    return [...history.slice(0, -1), normalized];
  }

  const next = [...history, normalized];
  return next.length > maxSamples ? next.slice(next.length - maxSamples) : next;
}

export function mapServerTelemetryToResourceSamples(
  samples: Array<{
    collectedAt: string;
    cpuPercent: number;
    memoryPercent: number;
    diskPercent: number;
  }>,
  maxSamples = MAX_RESOURCE_SAMPLES,
): ResourceSample[] {
  let out: ResourceSample[] = [];
  for (const s of samples) {
    out = appendResourceSample(
      out,
      {
        timestamp: s.collectedAt,
        cpu: s.cpuPercent,
        memory: s.memoryPercent,
        disk: s.diskPercent,
      },
      maxSamples,
    );
  }
  return out;
}

export interface ChartPoint {
  x: number;
  y: number;
  value: number;
}

export interface ChartGeometry {
  linePath: string;
  areaPath: string;
  points: ChartPoint[];
  maxY: number;
}

export function buildScaledChartGeometry(
  values: number[],
  width: number,
  height: number,
  options?: {
    padding?: number;
    maxY?: number;
    minMaxY?: number;
  },
): ChartGeometry {
  const padding = options?.padding ?? 6;
  const innerWidth = Math.max(1, width - padding * 2);
  const innerHeight = Math.max(1, height - padding * 2);
  const bottomY = padding + innerHeight;

  const safeValues =
    values.length > 0
      ? values.map((v) => (Number.isFinite(v) ? Math.max(0, v) : 0))
      : [0];
  const peak = Math.max(...safeValues, 0);
  const resolvedMax =
    options?.maxY !== undefined
      ? Math.max(1, options.maxY)
      : Math.max(options?.minMaxY ?? 10, peak * 1.15);

  const valueToY = (v: number) => {
    const ratio = Math.min(1, Math.max(0, v / resolvedMax));
    return Number((padding + innerHeight * (1 - ratio)).toFixed(2));
  };

  if (safeValues.length === 1) {
    const val = safeValues[0]!;
    const y = valueToY(val);
    const startX = Number(padding.toFixed(2));
    const endX = Number((padding + innerWidth).toFixed(2));
    return {
      linePath: `M ${startX} ${y} L ${endX} ${y}`,
      areaPath: `M ${startX} ${y} L ${endX} ${y} L ${endX} ${bottomY} L ${startX} ${bottomY} Z`,
      points: [{ x: endX, y, value: val }],
      maxY: resolvedMax,
    };
  }

  const stepX = innerWidth / (safeValues.length - 1);
  const points: ChartPoint[] = safeValues.map((value, idx) => ({
    x: Number((padding + idx * stepX).toFixed(2)),
    y: valueToY(value),
    value,
  }));

  const linePath = points
    .map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.x} ${pt.y}`)
    .join(" ");
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const areaPath = `${linePath} L ${last.x} ${bottomY} L ${first.x} ${bottomY} Z`;

  return { linePath, areaPath, points, maxY: resolvedMax };
}

export function buildChartGeometry(
  values: number[],
  width: number,
  height: number,
  padding = 6,
): ChartGeometry {
  return buildScaledChartGeometry(values.map(clampPercent), width, height, {
    padding,
    maxY: 100,
  });
}

export const TELEMETRY_RANGE_MS: Record<"15m" | "1h" | "6h" | "24h", number> = {
  "15m": 15 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
};

export interface TimeSeriesInputPoint {
  timestamp: string;
  value: number | null;
}

export interface TimeSeriesPlotPoint {
  x: number;
  y: number;
  value: number;
  timestamp: string;
  timestampMs: number;
  sourceIndex: number;
}

export interface TimeSeriesSegment {
  linePath: string;
  areaPath: string;
  points: TimeSeriesPlotPoint[];
}

export interface TimeSeriesChartGeometry {
  segments: TimeSeriesSegment[];
  points: TimeSeriesPlotPoint[];
  maxY: number;
  windowStartMs: number;
  windowEndMs: number;
}

/**
 * Builds timestamp-positioned SVG chart segments over a fixed time window.
 * Preserves missing (`null`) values and collection gaps as visual breaks
 * instead of distorting elapsed time or flattening nulls to zero.
 */
export function buildTimeSeriesChartGeometry(
  samples: TimeSeriesInputPoint[],
  width: number,
  height: number,
  options: {
    windowDurationMs: number;
    windowEndMs?: number;
    padding?: number;
    maxY?: number;
    minMaxY?: number;
    gapThresholdMs?: number;
  },
): TimeSeriesChartGeometry {
  const padding = options.padding ?? 8;
  const innerWidth = Math.max(1, width - padding * 2);
  const innerHeight = Math.max(1, height - padding * 2);
  const bottomY = Number((padding + innerHeight).toFixed(2));
  const durationMs = Math.max(1_000, options.windowDurationMs);

  const parsedSamples = samples
    .map((s, sourceIndex) => ({
      sourceIndex,
      timestamp: s.timestamp,
      timestampMs: Date.parse(s.timestamp),
      value:
        s.value !== null && Number.isFinite(s.value) ? Math.max(0, s.value) : null,
    }))
    .filter((s) => Number.isFinite(s.timestampMs))
    .sort((a, b) => a.timestampMs - b.timestampMs);

  const latestTs =
    parsedSamples.length > 0
      ? parsedSamples[parsedSamples.length - 1]!.timestampMs
      : Date.now();
  const windowEndMs =
    options.windowEndMs !== undefined
      ? Math.max(options.windowEndMs, latestTs)
      : latestTs;
  const windowStartMs = windowEndMs - durationMs;
  const gapThresholdMs =
    options.gapThresholdMs ?? Math.max(120_000, Math.round(durationMs * 0.08));

  const validValues = parsedSamples
    .map((s) => s.value)
    .filter((v): v is number => v !== null);
  const peak = validValues.length > 0 ? Math.max(...validValues) : 0;
  const resolvedMax =
    options.maxY !== undefined
      ? Math.max(1, options.maxY)
      : Math.max(options.minMaxY ?? 10, peak * 1.15);

  const valueToY = (v: number) => {
    const ratio = Math.min(1, Math.max(0, v / resolvedMax));
    return Number((padding + innerHeight * (1 - ratio)).toFixed(2));
  };
  const tsToX = (ts: number) => {
    const ratio = Math.min(1, Math.max(0, (ts - windowStartMs) / durationMs));
    return Number((padding + ratio * innerWidth).toFixed(2));
  };

  const segments: TimeSeriesSegment[] = [];
  const allPoints: TimeSeriesPlotPoint[] = [];
  let current: TimeSeriesPlotPoint[] = [];

  const flush = () => {
    if (current.length === 0) return;
    if (current.length === 1) {
      const pt = current[0]!;
      segments.push({
        linePath: "",
        areaPath: "",
        points: [pt],
      });
    } else {
      const linePath = current
        .map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.x} ${pt.y}`)
        .join(" ");
      const first = current[0]!;
      const last = current[current.length - 1]!;
      const areaPath = `${linePath} L ${last.x} ${bottomY} L ${first.x} ${bottomY} Z`;
      segments.push({ linePath, areaPath, points: current });
    }
    current = [];
  };

  for (const s of parsedSamples) {
    if (s.timestampMs < windowStartMs) continue;
    if (s.value === null) {
      flush();
      continue;
    }
    const prev = current[current.length - 1];
    if (prev && s.timestampMs - prev.timestampMs > gapThresholdMs) {
      flush();
    }
    const pt: TimeSeriesPlotPoint = {
      x: tsToX(s.timestampMs),
      y: valueToY(s.value),
      value: s.value,
      timestamp: s.timestamp,
      timestampMs: s.timestampMs,
      sourceIndex: s.sourceIndex,
    };
    current.push(pt);
    allPoints.push(pt);
  }
  flush();

  return {
    segments,
    points: allPoints,
    maxY: resolvedMax,
    windowStartMs,
    windowEndMs,
  };
}

/**
 * Selects the plotted point whose X coordinate in SVG viewBox space is closest to `svgX`.
 */
export function findNearestChartPoint(
  points: TimeSeriesPlotPoint[],
  svgX: number,
): TimeSeriesPlotPoint | null {
  if (points.length === 0 || !Number.isFinite(svgX)) return null;
  let best = points[0]!;
  let bestDist = Math.abs(best.x - svgX);
  for (let i = 1; i < points.length; i++) {
    const pt = points[i]!;
    const dist = Math.abs(pt.x - svgX);
    if (dist < bestDist) {
      best = pt;
      bestDist = dist;
    }
  }
  return best;
}
