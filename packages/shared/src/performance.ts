import type {
  ContainerResourceStat,
  DiskMetrics,
  PerformanceInsight,
  SystemMetrics,
  TelemetryHistorySummary,
  TelemetryRange,
  TelemetrySample,
  TelemetrySeriesSummary,
} from "./types.js";

const RANGE_MS: Record<TelemetryRange, number> = {
  "15m": 15 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
};

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, round1(value)));
}

/**
 * Resolves the best available CPU usage percentage:
 * uses real `/proc/stat` utilization when available, falling back to
 * normalized 1-minute load average for older Runtime Bridges.
 */
export function resolveEffectiveCpuPercent(
  metrics: Pick<SystemMetrics, "cpuUsagePercent" | "loadAverage1m" | "cpuCount">,
): number {
  if (
    typeof metrics.cpuUsagePercent === "number" &&
    Number.isFinite(metrics.cpuUsagePercent)
  ) {
    return clampPct(metrics.cpuUsagePercent);
  }
  return clampPct((metrics.loadAverage1m / Math.max(1, metrics.cpuCount)) * 100);
}

/**
 * Converts a live host stats snapshot into a compact persisted telemetry sample.
 */
export function telemetrySampleFromHostStats(stats: {
  metrics: SystemMetrics;
  disk: DiskMetrics;
}): TelemetrySample {
  const { metrics, disk } = stats;
  return {
    collectedAt: metrics.collectedAt,
    cpuPercent: resolveEffectiveCpuPercent(metrics),
    cpuUserPercent:
      metrics.cpuBreakdown !== undefined
        ? clampPct(metrics.cpuBreakdown.userPercent)
        : null,
    cpuSystemPercent:
      metrics.cpuBreakdown !== undefined
        ? clampPct(metrics.cpuBreakdown.systemPercent)
        : null,
    cpuIowaitPercent:
      metrics.cpuBreakdown !== undefined
        ? clampPct(metrics.cpuBreakdown.iowaitPercent)
        : null,
    cpuStealPercent:
      metrics.cpuBreakdown !== undefined
        ? clampPct(metrics.cpuBreakdown.stealPercent)
        : null,
    load1m: Math.max(0, round2(metrics.loadAverage1m)),
    load5m:
      typeof metrics.loadAverage5m === "number"
        ? Math.max(0, round2(metrics.loadAverage5m))
        : null,
    load15m:
      typeof metrics.loadAverage15m === "number"
        ? Math.max(0, round2(metrics.loadAverage15m))
        : null,
    memoryUsedMb: Math.max(0, round1(metrics.memoryUsedMb)),
    memoryTotalMb: Math.max(0, round1(metrics.memoryTotalMb)),
    memoryPercent: clampPct(metrics.memoryUsagePercent),
    swapUsedMb:
      typeof metrics.swapUsedMb === "number"
        ? Math.max(0, round1(metrics.swapUsedMb))
        : null,
    swapTotalMb:
      typeof metrics.swapTotalMb === "number"
        ? Math.max(0, round1(metrics.swapTotalMb))
        : null,
    swapPercent:
      typeof metrics.swapUsagePercent === "number"
        ? clampPct(metrics.swapUsagePercent)
        : null,
    diskUsedGb: Math.max(0, round2(disk.usedGb)),
    diskTotalGb: Math.max(0, round2(disk.totalGb)),
    diskPercent: clampPct(disk.usedPercent),
    diskReadKbPerSec:
      metrics.io !== undefined
        ? Math.max(0, round1(metrics.io.diskReadKbPerSec))
        : null,
    diskWriteKbPerSec:
      metrics.io !== undefined
        ? Math.max(0, round1(metrics.io.diskWriteKbPerSec))
        : null,
    netRxKbPerSec:
      metrics.io !== undefined
        ? Math.max(0, round1(metrics.io.netRxKbPerSec))
        : null,
    netTxKbPerSec:
      metrics.io !== undefined
        ? Math.max(0, round1(metrics.io.netTxKbPerSec))
        : null,
    psiCpuSome10:
      metrics.pressure?.cpu !== null && metrics.pressure?.cpu !== undefined
        ? Math.max(0, round2(metrics.pressure.cpu.someAvg10))
        : null,
    psiMemorySome10:
      metrics.pressure?.memory !== null && metrics.pressure?.memory !== undefined
        ? Math.max(0, round2(metrics.pressure.memory.someAvg10))
        : null,
    psiIoSome10:
      metrics.pressure?.io !== null && metrics.pressure?.io !== undefined
        ? Math.max(0, round2(metrics.pressure.io.someAvg10))
        : null,
  };
}

export function getTelemetryRangeMs(range: TelemetryRange): number {
  return RANGE_MS[range];
}

export function getTelemetrySinceIso(
  range: TelemetryRange,
  nowMs = Date.now(),
): string {
  return new Date(nowMs - RANGE_MS[range]).toISOString();
}

function avgOrNull(values: Array<number | null>, roundFn = round1): number | null {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (valid.length === 0) return null;
  const total = valid.reduce((acc, v) => acc + v, 0);
  return roundFn(total / valid.length);
}

/**
 * Downsamples chronological telemetry samples to at most `maxPoints` buckets
 * while preserving the newest point verbatim so live values always match.
 */
export function downsampleTelemetrySamples(
  samples: TelemetrySample[],
  maxPoints: number,
): TelemetrySample[] {
  const cap = Math.max(2, Math.trunc(maxPoints));
  if (samples.length <= cap) return samples;

  const bucketCount = cap - 1;
  const prefix = samples.slice(0, -1);
  const newest = samples[samples.length - 1]!;
  const bucketSize = prefix.length / bucketCount;
  const out: TelemetrySample[] = [];

  for (let i = 0; i < bucketCount; i++) {
    const start = Math.floor(i * bucketSize);
    const end =
      i === bucketCount - 1
        ? prefix.length
        : Math.max(start + 1, Math.floor((i + 1) * bucketSize));
    const slice = prefix.slice(start, end);
    if (slice.length === 0) continue;
    const anchor = slice[slice.length - 1]!;
    out.push({
      collectedAt: anchor.collectedAt,
      cpuPercent: clampPct(
        slice.reduce((sum, s) => sum + s.cpuPercent, 0) / slice.length,
      ),
      cpuUserPercent: avgOrNull(slice.map((s) => s.cpuUserPercent)),
      cpuSystemPercent: avgOrNull(slice.map((s) => s.cpuSystemPercent)),
      cpuIowaitPercent: avgOrNull(slice.map((s) => s.cpuIowaitPercent)),
      cpuStealPercent: avgOrNull(slice.map((s) => s.cpuStealPercent)),
      load1m: round2(slice.reduce((sum, s) => sum + s.load1m, 0) / slice.length),
      load5m: avgOrNull(slice.map((s) => s.load5m), round2),
      load15m: avgOrNull(slice.map((s) => s.load15m), round2),
      memoryUsedMb: round1(
        slice.reduce((sum, s) => sum + s.memoryUsedMb, 0) / slice.length,
      ),
      memoryTotalMb: anchor.memoryTotalMb,
      memoryPercent: clampPct(
        slice.reduce((sum, s) => sum + s.memoryPercent, 0) / slice.length,
      ),
      swapUsedMb: avgOrNull(slice.map((s) => s.swapUsedMb)),
      swapTotalMb: anchor.swapTotalMb,
      swapPercent: avgOrNull(slice.map((s) => s.swapPercent)),
      diskUsedGb: round2(
        slice.reduce((sum, s) => sum + s.diskUsedGb, 0) / slice.length,
      ),
      diskTotalGb: anchor.diskTotalGb,
      diskPercent: clampPct(
        slice.reduce((sum, s) => sum + s.diskPercent, 0) / slice.length,
      ),
      diskReadKbPerSec: avgOrNull(slice.map((s) => s.diskReadKbPerSec)),
      diskWriteKbPerSec: avgOrNull(slice.map((s) => s.diskWriteKbPerSec)),
      netRxKbPerSec: avgOrNull(slice.map((s) => s.netRxKbPerSec)),
      netTxKbPerSec: avgOrNull(slice.map((s) => s.netTxKbPerSec)),
      psiCpuSome10: avgOrNull(slice.map((s) => s.psiCpuSome10), round2),
      psiMemorySome10: avgOrNull(slice.map((s) => s.psiMemorySome10), round2),
      psiIoSome10: avgOrNull(slice.map((s) => s.psiIoSome10), round2),
    });
  }

  out.push(newest);
  return out;
}

function summarizeNumbers(
  values: Array<number | null>,
  roundFn = round1,
): TelemetrySeriesSummary | null {
  const valid = values
    .filter((v): v is number => v !== null && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const total = valid.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(
    valid.length - 1,
    Math.max(0, Math.ceil(valid.length * 0.95) - 1),
  );
  return {
    min: roundFn(valid[0]!),
    avg: roundFn(total / valid.length),
    p95: roundFn(valid[p95Idx]!),
    max: roundFn(valid[valid.length - 1]!),
  };
}

export function summarizeTelemetryHistory(
  samples: TelemetrySample[],
): TelemetryHistorySummary {
  if (samples.length === 0) {
    return {
      sampleCount: 0,
      oldestAt: null,
      newestAt: null,
      cpuPercent: null,
      cpuStealPercent: null,
      cpuIowaitPercent: null,
      load1m: null,
      memoryPercent: null,
      swapPercent: null,
      diskPercent: null,
      diskWriteKbPerSec: null,
      netRxKbPerSec: null,
      netTxKbPerSec: null,
    };
  }

  // Single pass over all rows collecting each series' finite values, instead of
  // one full .map() pass per series. Numeric/null semantics are identical to
  // feeding per-series arrays into summarizeNumbers.
  const cpuPercent: number[] = [];
  const cpuStealPercent: number[] = [];
  const cpuIowaitPercent: number[] = [];
  const load1m: number[] = [];
  const memoryPercent: number[] = [];
  const swapPercent: number[] = [];
  const diskPercent: number[] = [];
  const diskWriteKbPerSec: number[] = [];
  const netRxKbPerSec: number[] = [];
  const netTxKbPerSec: number[] = [];
  for (const s of samples) {
    if (Number.isFinite(s.cpuPercent)) {
      cpuPercent.push(s.cpuPercent);
    }
    if (s.cpuStealPercent !== null && Number.isFinite(s.cpuStealPercent)) {
      cpuStealPercent.push(s.cpuStealPercent);
    }
    if (s.cpuIowaitPercent !== null && Number.isFinite(s.cpuIowaitPercent)) {
      cpuIowaitPercent.push(s.cpuIowaitPercent);
    }
    if (Number.isFinite(s.load1m)) {
      load1m.push(s.load1m);
    }
    if (Number.isFinite(s.memoryPercent)) {
      memoryPercent.push(s.memoryPercent);
    }
    if (s.swapPercent !== null && Number.isFinite(s.swapPercent)) {
      swapPercent.push(s.swapPercent);
    }
    if (Number.isFinite(s.diskPercent)) {
      diskPercent.push(s.diskPercent);
    }
    if (
      s.diskWriteKbPerSec !== null &&
      Number.isFinite(s.diskWriteKbPerSec)
    ) {
      diskWriteKbPerSec.push(s.diskWriteKbPerSec);
    }
    if (s.netRxKbPerSec !== null && Number.isFinite(s.netRxKbPerSec)) {
      netRxKbPerSec.push(s.netRxKbPerSec);
    }
    if (s.netTxKbPerSec !== null && Number.isFinite(s.netTxKbPerSec)) {
      netTxKbPerSec.push(s.netTxKbPerSec);
    }
  }

  return {
    sampleCount: samples.length,
    oldestAt: samples[0]!.collectedAt,
    newestAt: samples[samples.length - 1]!.collectedAt,
    cpuPercent: summarizeNumbers(cpuPercent),
    cpuStealPercent: summarizeNumbers(cpuStealPercent),
    cpuIowaitPercent: summarizeNumbers(cpuIowaitPercent),
    load1m: summarizeNumbers(load1m, round2),
    memoryPercent: summarizeNumbers(memoryPercent),
    swapPercent: summarizeNumbers(swapPercent),
    diskPercent: summarizeNumbers(diskPercent),
    diskWriteKbPerSec: summarizeNumbers(diskWriteKbPerSec),
    netRxKbPerSec: summarizeNumbers(netRxKbPerSec),
    netTxKbPerSec: summarizeNumbers(netTxKbPerSec),
  };
}

/**
 * Deterministic, plain-English bottleneck diagnostics from live host + container telemetry.
 */
export function analyzePerformanceInsights(params: {
  metrics: SystemMetrics;
  disk: DiskMetrics;
  containers?: ContainerResourceStat[] | undefined;
}): PerformanceInsight[] {
  const { metrics, disk } = params;
  const containers = params.containers ?? [];
  const insights: PerformanceInsight[] = [];

  const cpuPct = resolveEffectiveCpuPercent(metrics);
  const stealPct = metrics.cpuBreakdown?.stealPercent ?? 0;
  const iowaitPct = metrics.cpuBreakdown?.iowaitPercent ?? 0;

  if (stealPct >= 10) {
    insights.push({
      id: "cpu-steal",
      severity: stealPct >= 20 ? "high" : "warn",
      category: "cpu",
      title: "Shared host CPU throttling detected",
      detail: `CPU steal is ${round1(stealPct)}%. Other customers sharing the same physical machine at your hosting provider are competing for your ${metrics.cpuCount} CPUs.`,
      appSlug: null,
    });
  }

  if (iowaitPct >= 15 || (metrics.pressure?.io?.someAvg10 ?? 0) >= 20) {
    const psiIo = metrics.pressure?.io?.someAvg10;
    const extra =
      psiIo !== undefined && psiIo >= 10
        ? ` (disk stall pressure ${round1(psiIo)}%)`
        : "";
    insights.push({
      id: "disk-iowait",
      severity: iowaitPct >= 30 || (psiIo ?? 0) >= 40 ? "high" : "warn",
      category: "io",
      title: "Server is waiting on slow disk activity",
      detail: `Your CPUs are spending ${round1(iowaitPct)}% of their time waiting for disk reads or writes${extra}. Heavy database writes, noisy logs, or swap usage often cause this.`,
      appSlug: null,
    });
  }

  if (cpuPct >= 85) {
    insights.push({
      id: "cpu-high",
      severity: cpuPct >= 95 ? "high" : "warn",
      category: "cpu",
      title: "CPU usage is very high",
      detail: `CPU is at ${round1(cpuPct)}% across ${metrics.cpuCount} CPU${metrics.cpuCount === 1 ? "" : "s"} (1m load ${metrics.loadAverage1m.toFixed(2)}). Check which app or system process is using the most CPU below.`,
      appSlug: null,
    });
  } else if (metrics.loadAverage1m > metrics.cpuCount * 1.5) {
    insights.push({
      id: "load-queue",
      severity: metrics.loadAverage1m > metrics.cpuCount * 2.5 ? "high" : "warn",
      category: "cpu",
      title: "Tasks are queuing up for CPU or disk",
      detail: `1-minute load is ${metrics.loadAverage1m.toFixed(2)} on a ${metrics.cpuCount}-CPU server, meaning more tasks want to run than your server can process at once.`,
      appSlug: null,
    });
  }

  if (metrics.memoryUsagePercent >= 85) {
    const availStr =
      typeof metrics.memoryAvailableMb === "number"
        ? ` (${Math.round(metrics.memoryAvailableMb)} MB available)`
        : "";
    insights.push({
      id: "memory-high",
      severity: metrics.memoryUsagePercent >= 93 ? "high" : "warn",
      category: "memory",
      title: "Memory is nearly full",
      detail: `RAM is ${round1(metrics.memoryUsagePercent)}% full${availStr}. When memory fills up, Linux slows down or stops apps to stay alive.`,
      appSlug: null,
    });
  }

  const swapTotal = metrics.swapTotalMb ?? 0;
  const swapUsed = metrics.swapUsedMb ?? 0;
  const swapPct = metrics.swapUsagePercent ?? 0;
  if (swapTotal > 0 && (swapPct >= 25 || swapUsed >= 512)) {
    insights.push({
      id: "swap-pressure",
      severity: swapPct >= 60 || swapUsed >= 1536 ? "high" : "warn",
      category: "swap",
      title: "Server is spilling memory onto disk swap",
      detail: `Swap usage is ${Math.round(swapUsed)} MB of ${Math.round(swapTotal)} MB (${round1(swapPct)}%). Disk swap is much slower than RAM and can make apps feel sluggish.`,
      appSlug: null,
    });
  }

  if (disk.usedPercent >= 85) {
    insights.push({
      id: "disk-full",
      severity: disk.usedPercent >= 93 ? "high" : "warn",
      category: "disk",
      title: "Disk space is running low",
      detail: `Disk is ${round1(disk.usedPercent)}% full with ${disk.freeGb} GB free. Cleaning unused Docker images or old logs can quickly free room.`,
      appSlug: null,
    });
  }

  for (const container of containers) {
    if (
      container.memoryLimitMb &&
      container.memoryLimitMb > 0 &&
      container.memoryPercent >= 85
    ) {
      const label = container.appSlug
        ? `App "${container.appSlug}"`
        : `Container "${container.name}"`;
      insights.push({
        id: `container-mem-${container.id.slice(0, 12)}`,
        severity: container.memoryPercent >= 94 ? "high" : "warn",
        category: "container",
        title: `${label} is close to its memory cap`,
        detail: `${label} is using ${Math.round(container.memoryUsedMb)} MB of its ${Math.round(container.memoryLimitMb)} MB limit (${round1(container.memoryPercent)}%). Raising its memory limit or restarting it can prevent sudden crashes.`,
        appSlug: container.appSlug,
      });
    }
  }

  if (insights.length === 0) {
    insights.push({
      id: "healthy",
      severity: "ok",
      category: "cpu",
      title: "No active bottlenecks detected",
      detail: `CPU (${round1(cpuPct)}%), memory (${round1(metrics.memoryUsagePercent)}%), and disk (${round1(disk.usedPercent)}%) look healthy right now.`,
      appSlug: null,
    });
  }

  const order = { high: 0, warn: 1, ok: 2 } as const;
  return insights.sort((a, b) => order[a.severity] - order[b.severity]);
}
