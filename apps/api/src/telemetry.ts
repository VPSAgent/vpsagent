import {
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  type RuntimeHostPerformanceResult,
  type RuntimeHostStatsResult,
  type TelemetryHistorySummary,
  type TelemetryRange,
  type TelemetrySample,
  downsampleTelemetrySamples,
  getTelemetrySinceIso,
  summarizeTelemetryHistory,
  telemetrySampleFromHostStats,
} from "@vpsagent/shared";

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MIN_RECORD_GAP_MS = 15_000;
const MAX_WINDOW_READ_LIMIT = 25_000;
const CPU_WARMUP_REQUIRED_SPAN_MS = 60_000;
const CPU_WINDOW_RETENTION_MS = 90_000;
const MAX_CPU_WINDOW_SAMPLES = 120;

export interface RawCapacityTelemetryState {
  latestStats: RuntimeHostStatsResult | null;
  sampleAgeSeconds: number | null;
  receivedAgeSeconds: number | null;
  cpuWarmupComplete: boolean;
  avgCpu1mPercent: number | null;
}

export interface TelemetryCollectorOptions {
  store: RegistryStore;
  bridge: RuntimeBridge;
  pollIntervalMs?: number | undefined;
  retentionMs?: number | undefined;
  minRecordGapMs?: number | undefined;
}

/**
 * Lightweight background host telemetry sampler & history reader backed by SQLite.
 * Calls only the fast `/proc`-based `/v1/host/stats` endpoint (no Docker subprocesses)
 * so monitoring adds negligible overhead on small VPS plans.
 */
export class TelemetryCollector {
  private readonly store: RegistryStore;
  private readonly bridge: RuntimeBridge;
  private readonly pollIntervalMs: number;
  private readonly retentionMs: number;
  private readonly minRecordGapMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastRecordedMs = 0;
  private writesSincePrune = 0;
  private inFlight = false;
  private latestRawStats: {
    stats: RuntimeHostStatsResult;
    receivedAtMs: number;
    collectedAtMs: number | null;
  } | null = null;
  private measuredCpuWindow: Array<{
    timestampMs: number;
    cpuUsagePercent: number;
  }> = [];
  private cpuWarmupEstablished = false;
  private lastMeasuredCpuTsMs: number | null = null;
  private readonly historyCache = new Map<
    string,
    {
      writeVersion: number;
      timeBucket: number;
      result: {
        range: TelemetryRange;
        history: TelemetrySample[];
        summary: TelemetryHistorySummary;
      };
    }
  >();

  constructor(options: TelemetryCollectorOptions) {
    this.store = options.store;
    this.bridge = options.bridge;
    this.pollIntervalMs = Math.max(
      1_000,
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    );
    this.retentionMs = Math.max(
      60_000,
      options.retentionMs ?? DEFAULT_RETENTION_MS,
    );
    this.minRecordGapMs = Math.max(
      0,
      options.minRecordGapMs ?? DEFAULT_MIN_RECORD_GAP_MS,
    );
  }

  recordFromStats(
    stats: RuntimeHostStatsResult,
    options?: { force?: boolean | undefined; nowMs?: number | undefined },
  ): TelemetrySample {
    const sample = telemetrySampleFromHostStats(stats);
    const nowMs = options?.nowMs ?? Date.now();
    const parsedCollectedMs = Date.parse(stats.metrics.collectedAt);
    const collectedAtMs = Number.isFinite(parsedCollectedMs)
      ? parsedCollectedMs
      : null;

    const retainedCollectedMs = this.latestRawStats?.collectedAtMs ?? null;
    const shouldReplaceRaw =
      !this.latestRawStats ||
      (collectedAtMs !== null &&
        (retainedCollectedMs === null ||
          collectedAtMs >= retainedCollectedMs)) ||
      (collectedAtMs === null && retainedCollectedMs === null);
    if (shouldReplaceRaw) {
      this.latestRawStats = {
        stats,
        receivedAtMs: nowMs,
        collectedAtMs,
      };
    }

    // Only record genuinely measured CPU utilization (never loadAverage1m fallback).
    if (
      typeof stats.metrics.cpuUsagePercent === "number" &&
      Number.isFinite(stats.metrics.cpuUsagePercent)
    ) {
      const clampedCpu = Math.min(100, Math.max(0, stats.metrics.cpuUsagePercent));
      const sampleTsMs = collectedAtMs ?? nowMs;
      if (
        this.lastMeasuredCpuTsMs !== null &&
        sampleTsMs - this.lastMeasuredCpuTsMs > CPU_WINDOW_RETENTION_MS
      ) {
        this.cpuWarmupEstablished = false;
      }
      if (
        this.lastMeasuredCpuTsMs === null ||
        sampleTsMs >= this.lastMeasuredCpuTsMs
      ) {
        this.lastMeasuredCpuTsMs = sampleTsMs;
      }
      const existingIdx = this.measuredCpuWindow.findIndex(
        (entry) => entry.timestampMs === sampleTsMs,
      );
      if (existingIdx >= 0) {
        this.measuredCpuWindow[existingIdx] = {
          timestampMs: sampleTsMs,
          cpuUsagePercent: clampedCpu,
        };
      } else {
        this.measuredCpuWindow.push({
          timestampMs: sampleTsMs,
          cpuUsagePercent: clampedCpu,
        });
        this.measuredCpuWindow.sort((a, b) => a.timestampMs - b.timestampMs);
      }
      const pruneBefore = sampleTsMs - CPU_WINDOW_RETENTION_MS;
      this.measuredCpuWindow = this.measuredCpuWindow
        .filter((entry) => entry.timestampMs >= pruneBefore)
        .slice(-MAX_CPU_WINDOW_SAMPLES);

      if (
        this.measuredCpuWindow.length >= 2 &&
        this.measuredCpuWindow[this.measuredCpuWindow.length - 1]!.timestampMs -
          this.measuredCpuWindow[0]!.timestampMs >=
          CPU_WARMUP_REQUIRED_SPAN_MS
      ) {
        this.cpuWarmupEstablished = true;
      }
    }

    if (options?.force || nowMs - this.lastRecordedMs >= this.minRecordGapMs) {
      try {
        this.store.recordTelemetrySample(sample);
        this.lastRecordedMs = nowMs;
        this.writesSincePrune += 1;
        // A new persisted sample (or prune) always invalidates cached history.
        this.historyCache.clear();
        if (this.writesSincePrune >= 20) {
          this.writesSincePrune = 0;
          const cutoff = new Date(nowMs - this.retentionMs).toISOString();
          this.store.pruneTelemetrySamples(cutoff);
          this.store.pruneOldHistory(nowMs);
        }
      } catch {
        // Non-fatal: live requests must never fail if telemetry history write fails.
      }
    }
    return sample;
  }

  /**
   * Returns the latest un-downsampled host telemetry reading and 1-minute measured CPU
   * warmup state for local capacity summaries (zero bridge or Docker calls).
   */
  getRawCapacityTelemetry(nowMs = Date.now()): RawCapacityTelemetryState {
    const latest = this.latestRawStats;
    if (!latest) {
      return {
        latestStats: null,
        sampleAgeSeconds: null,
        receivedAgeSeconds: null,
        cpuWarmupComplete: false,
        avgCpu1mPercent: null,
      };
    }

    const receivedAgeSeconds = Math.max(0, (nowMs - latest.receivedAtMs) / 1000);
    const sampleAgeSeconds =
      latest.collectedAtMs !== null
        ? Math.max(0, (nowMs - latest.collectedAtMs) / 1000)
        : null;

    const latestCpu = latest.stats.metrics.cpuUsagePercent;
    const latestHasMeasuredCpu =
      typeof latestCpu === "number" && Number.isFinite(latestCpu);

    const activeWindow = this.measuredCpuWindow.filter(
      (entry) =>
        entry.timestampMs >= nowMs - CPU_WINDOW_RETENTION_MS &&
        entry.timestampMs <= nowMs + 5_000,
    );

    if (!latestHasMeasuredCpu || activeWindow.length === 0) {
      return {
        latestStats: latest.stats,
        sampleAgeSeconds,
        receivedAgeSeconds,
        cpuWarmupComplete: false,
        avgCpu1mPercent: null,
      };
    }

    const newestTs = activeWindow[activeWindow.length - 1]!.timestampMs;
    const oldestTs = activeWindow[0]!.timestampMs;
    const spanMs = newestTs - oldestTs;
    const latestGapMs = Math.max(0, nowMs - newestTs);
    if (latestGapMs > CPU_WINDOW_RETENTION_MS) {
      this.cpuWarmupEstablished = false;
    }
    const cpuWarmupComplete =
      (activeWindow.length >= 2 && spanMs >= CPU_WARMUP_REQUIRED_SPAN_MS) ||
      (this.cpuWarmupEstablished && latestGapMs <= CPU_WINDOW_RETENTION_MS);

    // Interval-weighted 1-minute CPU average: each reading represents the delta since
    // the previous reading, weighted by its overlap with [newestTs - 60s, newestTs].
    const windowStart = newestTs - CPU_WARMUP_REQUIRED_SPAN_MS;
    let weightedSum = 0;
    let totalWeight = 0;
    if (activeWindow.length >= 2) {
      for (let i = 1; i < activeWindow.length; i += 1) {
        const prev = activeWindow[i - 1]!;
        const curr = activeWindow[i]!;
        const overlapStart = Math.max(windowStart, prev.timestampMs);
        const overlapEnd = Math.min(newestTs, curr.timestampMs);
        const weight = Math.max(0, overlapEnd - overlapStart);
        if (weight > 0) {
          weightedSum += curr.cpuUsagePercent * weight;
          totalWeight += weight;
        }
      }
    }
    const avgCpu1mPercent =
      totalWeight > 0
        ? Math.round((weightedSum / totalWeight) * 10) / 10
        : Math.round(activeWindow[activeWindow.length - 1]!.cpuUsagePercent * 10) / 10;

    return {
      latestStats: latest.stats,
      sampleAgeSeconds,
      receivedAgeSeconds,
      cpuWarmupComplete,
      avgCpu1mPercent,
    };
  }

  async sampleNow(): Promise<TelemetrySample | null> {
    if (this.inFlight) return null;
    this.inFlight = true;
    try {
      const stats = await this.bridge.getHostStats();
      return this.recordFromStats(stats, { force: true });
    } catch {
      return null;
    } finally {
      this.inFlight = false;
    }
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer) return;
    void this.sampleNow();
    this.timer = setInterval(() => {
      void this.sampleNow();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getHistory(
    range: TelemetryRange,
    maxPoints = 120,
  ): {
    range: TelemetryRange;
    history: TelemetrySample[];
    summary: TelemetryHistorySummary;
  } {
    // Short-TTL cache (~10s bucket) validated against the store's monotonic
    // telemetry write version, so direct store.recordTelemetrySample() /
    // pruneTelemetrySamples() calls (e.g. in tests) always invalidate instantly.
    const cacheKey = `${range}:${maxPoints}`;
    const writeVersion = this.store.getTelemetryWriteVersion();
    const timeBucket = Math.floor(Date.now() / 10_000);
    const cached = this.historyCache.get(cacheKey);
    if (
      cached &&
      cached.writeVersion === writeVersion &&
      cached.timeBucket === timeBucket
    ) {
      return cached.result;
    }
    const sinceIso = getTelemetrySinceIso(range);
    const raw = this.store.listTelemetrySamples({
      sinceIso,
      limit: MAX_WINDOW_READ_LIMIT,
    });
    const summary = summarizeTelemetryHistory(raw);
    const history = downsampleTelemetrySamples(raw, maxPoints);
    const result = { range, history, summary };
    this.historyCache.set(cacheKey, { writeVersion, timeBucket, result });
    return result;
  }
}

/**
 * Fetches rich host + container + process performance telemetry from the Runtime Bridge,
 * gracefully degrading to `/v1/host/stats` when connected to an older bridge version.
 */
export async function fetchHostPerformanceWithFallback(
  bridge: RuntimeBridge,
): Promise<RuntimeHostPerformanceResult> {
  if (bridge.getHostPerformance) {
    try {
      return await bridge.getHostPerformance();
    } catch (err) {
      if (!(err instanceof RuntimeBridgeError && err.statusCode === 404)) {
        throw err;
      }
    }
  }
  const stats = await bridge.getHostStats();
  return {
    metrics: stats.metrics,
    disk: stats.disk,
    ...(stats.filesystems ? { filesystems: stats.filesystems } : {}),
    containers: [],
    topProcesses: [],
    dockerStatsAvailable: false,
    collectedAt: stats.metrics.collectedAt,
  };
}

// 0ms in-flight singleflight keyed on the bridge so concurrent /api/performance
// polls and MCP get_host_performance calls share one host `docker stats`
// roundtrip. Never caches results or errors: the promise is dropped on settle.
const coalescedHostPerformanceByBridge = new WeakMap<
  RuntimeBridge,
  Promise<RuntimeHostPerformanceResult>
>();

/**
 * Coalesces concurrent host performance fetches (shared across the dashboard
 * /api/performance route and the MCP get_host_performance tool) so parallel
 * polls trigger only one bridge roundtrip while always returning live data.
 */
export function getCoalescedHostPerformance(
  bridge: RuntimeBridge,
): Promise<RuntimeHostPerformanceResult> {
  const inFlight = coalescedHostPerformanceByBridge.get(bridge);
  if (inFlight) {
    return inFlight;
  }
  const pending = fetchHostPerformanceWithFallback(bridge).finally(() => {
    coalescedHostPerformanceByBridge.delete(bridge);
  });
  coalescedHostPerformanceByBridge.set(bridge, pending);
  return pending;
}
