import { describe, expect, it, vi } from "vitest";
import {
  RegistryStore,
  type RuntimeBridge,
  type RuntimeHostStatsResult,
} from "@vpsagent/shared";
import {
  TelemetryCollector,
  getCoalescedHostPerformance,
} from "./telemetry.js";

function hostStatsAt(collectedAt: string): RuntimeHostStatsResult {
  return {
    metrics: {
      hostname: "test-host",
      platform: "linux",
      uptimeSeconds: 1000,
      cpuCount: 2,
      loadAverage1m: 0.3,
      memoryTotalMb: 2048,
      memoryUsedMb: 1024,
      memoryUsagePercent: 50,
      collectedAt,
    },
    disk: {
      totalGb: 40,
      usedGb: 10,
      freeGb: 30,
      usedPercent: 25,
      mount: "/",
    },
  };
}

describe("TelemetryCollector history cache & host performance coalescing", () => {
  it("caches getHistory and invalidates instantly on collector or direct store writes", () => {
    const store = new RegistryStore(":memory:");
    try {
      const collector = new TelemetryCollector({
        store,
        bridge: {} as unknown as RuntimeBridge,
        minRecordGapMs: 0,
      });
      const listSpy = vi.spyOn(store, "listTelemetrySamples");
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
        const base = {
          cpuPercent: 10,
          load1m: 0.2,
          memoryUsedMb: 512,
          memoryTotalMb: 2048,
          memoryPercent: 25,
          diskUsedGb: 10,
          diskTotalGb: 40,
          diskPercent: 25,
        };
        store.recordTelemetrySample({
          ...base,
          collectedAt: "2026-12-07T11:59:00.000Z",
        });

        // First read computes and caches.
        const first = collector.getHistory("15m", 60);
        expect(first.history).toHaveLength(1);
        expect(first.summary.sampleCount).toBe(1);
        expect(listSpy).toHaveBeenCalledTimes(1);

        // Second read with no writes is served from cache.
        const second = collector.getHistory("15m", 60);
        expect(listSpy).toHaveBeenCalledTimes(1);
        expect(second.summary.sampleCount).toBe(1);

        // A direct store.recordTelemetrySample call (like tests do) must
        // invalidate the cache immediately via the telemetry write version.
        store.recordTelemetrySample({
          ...base,
          cpuPercent: 20,
          collectedAt: "2026-12-07T12:00:00.000Z",
        });
        const third = collector.getHistory("15m", 60);
        expect(listSpy).toHaveBeenCalledTimes(2);
        expect(third.history).toHaveLength(2);
        expect(third.summary.sampleCount).toBe(2);
        expect(third.summary.cpuPercent?.max).toBe(20);

        // A collector write through recordFromStats invalidates too.
        collector.recordFromStats(
          hostStatsAt("2026-12-07T12:00:01.000Z"),
          { force: true },
        );
        const fourth = collector.getHistory("15m", 60);
        expect(listSpy).toHaveBeenCalledTimes(3);
        expect(fourth.history).toHaveLength(3);
        expect(fourth.summary.sampleCount).toBe(3);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      store.close();
    }
  });

  it("coalesces concurrent host performance fetches without caching results or errors", async () => {
    let calls = 0;
    const bridge = {
      async getHostPerformance() {
        calls += 1;
        return {
          ...hostStatsAt(new Date().toISOString()),
          containers: [],
          topProcesses: [],
          dockerStatsAvailable: true,
        };
      },
    } as unknown as RuntimeBridge;

    // Concurrent callers share one in-flight fetch.
    const [a, b] = await Promise.all([
      getCoalescedHostPerformance(bridge),
      getCoalescedHostPerformance(bridge),
    ]);
    expect(calls).toBe(1);
    expect(a).toBe(b);

    // 0ms TTL: once settled, the next caller triggers a fresh fetch.
    await getCoalescedHostPerformance(bridge);
    expect(calls).toBe(2);

    // Errors are never cached.
    const failingBridge = {
      async getHostPerformance() {
        calls += 1;
        throw new Error("bridge down");
      },
      async getHostStats() {
        throw new Error("bridge down");
      },
    } as unknown as RuntimeBridge;
    await expect(getCoalescedHostPerformance(failingBridge)).rejects.toThrow(
      "bridge down",
    );
    await expect(getCoalescedHostPerformance(failingBridge)).rejects.toThrow(
      "bridge down",
    );
  });
});
