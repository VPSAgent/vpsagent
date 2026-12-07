import { describe, expect, it } from "vitest";
import {
  analyzePerformanceInsights,
  downsampleTelemetrySamples,
  resolveEffectiveCpuPercent,
  summarizeTelemetryHistory,
  telemetrySampleFromHostStats,
} from "./performance.js";
import type { ContainerResourceStat, DiskMetrics, SystemMetrics } from "./types.js";

function makeMetrics(overrides: Partial<SystemMetrics> = {}): SystemMetrics {
  return {
    hostname: "vps-4cpu-8gb",
    platform: "linux-x86_64",
    uptimeSeconds: 86400,
    cpuCount: 4,
    loadAverage1m: 0.8,
    loadAverage5m: 0.6,
    loadAverage15m: 0.5,
    cpuUsagePercent: 24.5,
    cpuBreakdown: {
      userPercent: 18.2,
      systemPercent: 4.1,
      iowaitPercent: 1.7,
      stealPercent: 0.5,
      idlePercent: 75.5,
    },
    memoryTotalMb: 8192,
    memoryUsedMb: 3200,
    memoryAvailableMb: 4992,
    memoryCachedMb: 1200,
    memoryUsagePercent: 39.1,
    swapTotalMb: 2048,
    swapUsedMb: 128,
    swapUsagePercent: 6.3,
    io: {
      diskReadKbPerSec: 120,
      diskWriteKbPerSec: 450,
      netRxKbPerSec: 85,
      netTxKbPerSec: 110,
    },
    pressure: {
      cpu: {
        someAvg10: 1.2,
        someAvg60: 0.8,
        someAvg300: 0.5,
        fullAvg10: null,
        fullAvg60: null,
        fullAvg300: null,
      },
      memory: {
        someAvg10: 0,
        someAvg60: 0,
        someAvg300: 0,
        fullAvg10: 0,
        fullAvg60: 0,
        fullAvg300: 0,
      },
      io: {
        someAvg10: 0.4,
        someAvg60: 0.2,
        someAvg300: 0.1,
        fullAvg10: 0.1,
        fullAvg60: 0.1,
        fullAvg300: 0,
      },
    },
    collectedAt: "2026-12-07T12:00:00.000Z",
    ...overrides,
  };
}

function makeDisk(overrides: Partial<DiskMetrics> = {}): DiskMetrics {
  return {
    totalGb: 80,
    usedGb: 24,
    freeGb: 56,
    usedPercent: 30,
    mount: "/",
    ...overrides,
  };
}

describe("performance helpers", () => {
  it("prefers real cpuUsagePercent and falls back to loadAverage1m / cpuCount", () => {
    expect(
      resolveEffectiveCpuPercent({
        cpuUsagePercent: 62.4,
        loadAverage1m: 0.5,
        cpuCount: 4,
      }),
    ).toBe(62.4);

    expect(
      resolveEffectiveCpuPercent({
        loadAverage1m: 2.0,
        cpuCount: 4,
      }),
    ).toBe(50);
  });

  it("converts host stats into compact telemetry samples and summarizes ranges", () => {
    const samples = [10, 20, 40, 80, 100].map((cpu, idx) =>
      telemetrySampleFromHostStats({
        metrics: makeMetrics({
          cpuUsagePercent: cpu,
          memoryUsagePercent: 40 + idx * 5,
          collectedAt: new Date(Date.UTC(2026, 11, 7, 12, idx, 0)).toISOString(),
        }),
        disk: makeDisk(),
      }),
    );

    const summary = summarizeTelemetryHistory(samples);
    expect(summary.sampleCount).toBe(5);
    expect(summary.cpuPercent).toEqual({ min: 10, avg: 50, p95: 100, max: 100 });
    expect(summary.memoryPercent).toEqual({ min: 40, avg: 50, p95: 60, max: 60 });

    const downsampled = downsampleTelemetrySamples(samples, 3);
    expect(downsampled).toHaveLength(3);
    expect(downsampled[2]?.cpuPercent).toBe(100);
    expect(downsampled[2]?.collectedAt).toBe(samples[4]?.collectedAt);

    // 123 samples downsampled to 120 must include prefix index 121 in the final bucket
    const many = Array.from({ length: 123 }, (_, idx) =>
      telemetrySampleFromHostStats({
        metrics: makeMetrics({
          cpuUsagePercent: idx === 121 ? 99 : 10,
          collectedAt: new Date(Date.UTC(2026, 11, 7, 10, 0, idx * 10)).toISOString(),
        }),
        disk: makeDisk(),
      }),
    );
    const ds120 = downsampleTelemetrySamples(many, 120);
    expect(ds120).toHaveLength(120);
    expect(ds120[118]?.cpuPercent).toBeGreaterThan(10);
    expect(ds120[119]?.collectedAt).toBe(many[122]?.collectedAt);
  });

  it("flags CPU steal, disk iowait, swap pressure, and container RAM caps in plain English", () => {
    const containers: ContainerResourceStat[] = [
      {
        id: "abc123456789",
        name: "vpsagent-blog-app-1",
        appSlug: "blog",
        role: "app",
        cpuPercent: 185,
        memoryUsedMb: 480,
        memoryLimitMb: 512,
        memoryPercent: 93.8,
        netRxMb: 12,
        netTxMb: 20,
        blockReadMb: 5,
        blockWriteMb: 9,
        pids: 24,
      },
    ];

    const insights = analyzePerformanceInsights({
      metrics: makeMetrics({
        cpuUsagePercent: 92,
        cpuBreakdown: {
          userPercent: 52,
          systemPercent: 8,
          iowaitPercent: 18,
          stealPercent: 14,
          idlePercent: 8,
        },
        swapTotalMb: 2048,
        swapUsedMb: 900,
        swapUsagePercent: 43.9,
      }),
      disk: makeDisk(),
      containers,
    });

    const ids = insights.map((i) => i.id);
    expect(ids).toContain("cpu-steal");
    expect(ids).toContain("disk-iowait");
    expect(ids).toContain("cpu-high");
    expect(ids).toContain("swap-pressure");
    expect(ids).toContain("container-mem-abc123456789");
  });

  it("returns an ok insight when no bottlenecks are active", () => {
    const insights = analyzePerformanceInsights({
      metrics: makeMetrics(),
      disk: makeDisk(),
      containers: [],
    });
    expect(insights).toHaveLength(1);
    expect(insights[0]?.severity).toBe("ok");
  });
});
