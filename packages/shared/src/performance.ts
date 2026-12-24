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
  const prefixLen = samples.length - 1;
  const newest = samples[prefixLen]!;
  const bucketSize = prefixLen / bucketCount;
  const out: TelemetrySample[] = [];

  for (let i = 0; i < bucketCount; i++) {
    const start = Math.floor(i * bucketSize);
    const end =
      i === bucketCount - 1
        ? prefixLen
        : Math.max(start + 1, Math.floor((i + 1) * bucketSize));
    const count = end - start;
    if (count <= 0) continue;

    let cpuSum = 0;
    let cpuUserSum = 0;
    let cpuUserCount = 0;
    let cpuSystemSum = 0;
    let cpuSystemCount = 0;
    let cpuIowaitSum = 0;
    let cpuIowaitCount = 0;
    let cpuStealSum = 0;
    let cpuStealCount = 0;
    let load1mSum = 0;
    let load5mSum = 0;
    let load5mCount = 0;
    let load15mSum = 0;
    let load15mCount = 0;
    let memUsedSum = 0;
    let memPctSum = 0;
    let swapUsedSum = 0;
    let swapUsedCount = 0;
    let swapPctSum = 0;
    let swapPctCount = 0;
    let diskUsedSum = 0;
    let diskPctSum = 0;
    let diskReadSum = 0;
    let diskReadCount = 0;
    let diskWriteSum = 0;
    let diskWriteCount = 0;
    let netRxSum = 0;
    let netRxCount = 0;
    let netTxSum = 0;
    let netTxCount = 0;
    let psiCpuSum = 0;
    let psiCpuCount = 0;
    let psiMemSum = 0;
    let psiMemCount = 0;
    let psiIoSum = 0;
    let psiIoCount = 0;

    for (let j = start; j < end; j++) {
      const s = samples[j]!;
      cpuSum += s.cpuPercent;
      if (s.cpuUserPercent !== null && Number.isFinite(s.cpuUserPercent)) {
        cpuUserSum += s.cpuUserPercent;
        cpuUserCount++;
      }
      if (s.cpuSystemPercent !== null && Number.isFinite(s.cpuSystemPercent)) {
        cpuSystemSum += s.cpuSystemPercent;
        cpuSystemCount++;
      }
      if (s.cpuIowaitPercent !== null && Number.isFinite(s.cpuIowaitPercent)) {
        cpuIowaitSum += s.cpuIowaitPercent;
        cpuIowaitCount++;
      }
      if (s.cpuStealPercent !== null && Number.isFinite(s.cpuStealPercent)) {
        cpuStealSum += s.cpuStealPercent;
        cpuStealCount++;
      }
      load1mSum += s.load1m;
      if (s.load5m !== null && Number.isFinite(s.load5m)) {
        load5mSum += s.load5m;
        load5mCount++;
      }
      if (s.load15m !== null && Number.isFinite(s.load15m)) {
        load15mSum += s.load15m;
        load15mCount++;
      }
      memUsedSum += s.memoryUsedMb;
      memPctSum += s.memoryPercent;
      if (s.swapUsedMb !== null && Number.isFinite(s.swapUsedMb)) {
        swapUsedSum += s.swapUsedMb;
        swapUsedCount++;
      }
      if (s.swapPercent !== null && Number.isFinite(s.swapPercent)) {
        swapPctSum += s.swapPercent;
        swapPctCount++;
      }
      diskUsedSum += s.diskUsedGb;
      diskPctSum += s.diskPercent;
      if (s.diskReadKbPerSec !== null && Number.isFinite(s.diskReadKbPerSec)) {
        diskReadSum += s.diskReadKbPerSec;
        diskReadCount++;
      }
      if (s.diskWriteKbPerSec !== null && Number.isFinite(s.diskWriteKbPerSec)) {
        diskWriteSum += s.diskWriteKbPerSec;
        diskWriteCount++;
      }
      if (s.netRxKbPerSec !== null && Number.isFinite(s.netRxKbPerSec)) {
        netRxSum += s.netRxKbPerSec;
        netRxCount++;
      }
      if (s.netTxKbPerSec !== null && Number.isFinite(s.netTxKbPerSec)) {
        netTxSum += s.netTxKbPerSec;
        netTxCount++;
      }
      if (s.psiCpuSome10 !== null && Number.isFinite(s.psiCpuSome10)) {
        psiCpuSum += s.psiCpuSome10;
        psiCpuCount++;
      }
      if (s.psiMemorySome10 !== null && Number.isFinite(s.psiMemorySome10)) {
        psiMemSum += s.psiMemorySome10;
        psiMemCount++;
      }
      if (s.psiIoSome10 !== null && Number.isFinite(s.psiIoSome10)) {
        psiIoSum += s.psiIoSome10;
        psiIoCount++;
      }
    }

    const anchor = samples[end - 1]!;
    out.push({
      collectedAt: anchor.collectedAt,
      cpuPercent: clampPct(cpuSum / count),
      cpuUserPercent: cpuUserCount > 0 ? round1(cpuUserSum / cpuUserCount) : null,
      cpuSystemPercent: cpuSystemCount > 0 ? round1(cpuSystemSum / cpuSystemCount) : null,
      cpuIowaitPercent: cpuIowaitCount > 0 ? round1(cpuIowaitSum / cpuIowaitCount) : null,
      cpuStealPercent: cpuStealCount > 0 ? round1(cpuStealSum / cpuStealCount) : null,
      load1m: round2(load1mSum / count),
      load5m: load5mCount > 0 ? round2(load5mSum / load5mCount) : null,
      load15m: load15mCount > 0 ? round2(load15mSum / load15mCount) : null,
      memoryUsedMb: round1(memUsedSum / count),
      memoryTotalMb: anchor.memoryTotalMb,
      memoryPercent: clampPct(memPctSum / count),
      swapUsedMb: swapUsedCount > 0 ? round1(swapUsedSum / swapUsedCount) : null,
      swapTotalMb: anchor.swapTotalMb,
      swapPercent: swapPctCount > 0 ? round1(swapPctSum / swapPctCount) : null,
      diskUsedGb: round2(diskUsedSum / count),
      diskTotalGb: anchor.diskTotalGb,
      diskPercent: clampPct(diskPctSum / count),
      diskReadKbPerSec: diskReadCount > 0 ? round1(diskReadSum / diskReadCount) : null,
      diskWriteKbPerSec: diskWriteCount > 0 ? round1(diskWriteSum / diskWriteCount) : null,
      netRxKbPerSec: netRxCount > 0 ? round1(netRxSum / netRxCount) : null,
      netTxKbPerSec: netTxCount > 0 ? round1(netTxSum / netTxCount) : null,
      psiCpuSome10: psiCpuCount > 0 ? round2(psiCpuSum / psiCpuCount) : null,
      psiMemorySome10: psiMemCount > 0 ? round2(psiMemSum / psiMemCount) : null,
      psiIoSome10: psiIoCount > 0 ? round2(psiIoSum / psiIoCount) : null,
    });
  }

  out.push(newest);
  return out;
}

function summarizeFiniteNumbers(
  valid: number[],
  roundFn = round1,
): TelemetrySeriesSummary | null {
  const len = valid.length;
  if (len === 0) return null;
  let total = 0;
  for (let i = 0; i < len; i++) {
    total += valid[i]!;
  }
  valid.sort((a, b) => a - b);
  const p95Idx = Math.min(len - 1, Math.max(0, Math.ceil(len * 0.95) - 1));
  return {
    min: roundFn(valid[0]!),
    avg: roundFn(total / len),
    p95: roundFn(valid[p95Idx]!),
    max: roundFn(valid[len - 1]!),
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
    cpuPercent: summarizeFiniteNumbers(cpuPercent),
    cpuStealPercent: summarizeFiniteNumbers(cpuStealPercent),
    cpuIowaitPercent: summarizeFiniteNumbers(cpuIowaitPercent),
    load1m: summarizeFiniteNumbers(load1m, round2),
    memoryPercent: summarizeFiniteNumbers(memoryPercent),
    swapPercent: summarizeFiniteNumbers(swapPercent),
    diskPercent: summarizeFiniteNumbers(diskPercent),
    diskWriteKbPerSec: summarizeFiniteNumbers(diskWriteKbPerSec),
    netRxKbPerSec: summarizeFiniteNumbers(netRxKbPerSec),
    netTxKbPerSec: summarizeFiniteNumbers(netTxKbPerSec),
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
