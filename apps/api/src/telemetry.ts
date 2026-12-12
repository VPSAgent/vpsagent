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
    options?: { force?: boolean | undefined },
  ): TelemetrySample {
    const sample = telemetrySampleFromHostStats(stats);
    const nowMs = Date.now();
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
        }
      } catch {
        // Non-fatal: live requests must never fail if telemetry history write fails.
      }
    }
    return sample;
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
