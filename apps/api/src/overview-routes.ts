import {
  analyzePerformanceInsights,
  type AppRecord,
  type RegistryStore,
  type RuntimeBridge,
  TelemetryRangeSchema,
} from "@vpsagent/shared";
import type { Hono } from "hono";
import { listOwnerApprovals } from "./approval-list.js";
import { buildLocalCapacitySummary } from "./capacity-summary.js";
import type { AppExecutor } from "./executor.js";
import { handleError } from "./route-helpers.js";
import { getCoalescedHostPerformance, type TelemetryCollector } from "./telemetry.js";

export interface OverviewRoutesDeps {
  getCoalescedHostStats: () => ReturnType<RuntimeBridge["getHostStats"]>;
  getCoalescedAppStatuses: () => Promise<AppRecord[]>;
  telemetryCollector: TelemetryCollector;
  store: RegistryStore;
  bridge: RuntimeBridge;
  executor: AppExecutor;
  isHeavyWorkActive: () => boolean;
  isSelfUpdating: () => boolean;
}

/** What the server and its apps are doing right now. */
export function registerOverviewRoutes(
  app: Hono,
  {
    getCoalescedHostStats,
    getCoalescedAppStatuses,
    telemetryCollector,
    store,
    bridge,
    executor,
    isHeavyWorkActive,
    isSelfUpdating,
  }: OverviewRoutesDeps,
): void {
  // Tab 1 — Overview
  app.get("/api/overview", async (c) => {
    try {
      const [hostStats, apps] = await Promise.all([
        getCoalescedHostStats(),
        getCoalescedAppStatuses(),
      ]);
      telemetryCollector.recordFromStats(hostStats);
      const { history: telemetryHistory } = telemetryCollector.getHistory(
        "1h",
        60,
      );
      const insights = analyzePerformanceInsights({
        metrics: hostStats.metrics,
        disk: hostStats.disk,
      });
      const pendingApprovals = store.countPendingApprovals();
      const activeMcpTokens = store.countActiveMcpTokens();
      return c.json({
        ...hostStats,
        telemetryHistory,
        insights,
        apps,
        pendingApprovals,
        activeMcpTokens,
        githubConnected: store.hasGitCredentials(),
        setup: store.getSetupState(),
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/metrics", async (c) => {
    try {
      const hostStats = await getCoalescedHostStats();
      telemetryCollector.recordFromStats(hostStats);
      const { history: telemetryHistory } = telemetryCollector.getHistory(
        "1h",
        60,
      );
      const insights = analyzePerformanceInsights({
        metrics: hostStats.metrics,
        disk: hostStats.disk,
      });
      // Light mode for Overview chart polls: same response shape, but skips
      // the full app list and the approval decrypt/execution-review pass
      // (~60% smaller payload, zero approval CPU per poll). When `history=0`
      // is passed (live incremental poll after initial load), skips resending
      // all 60 historical samples (~85% smaller payload).
      if (c.req.query("light") === "1") {
        const omitHistory = c.req.query("history") === "0";
        return c.json({
          ok: true,
          metrics: hostStats.metrics,
          disk: hostStats.disk,
          telemetryHistory: omitHistory ? [] : telemetryHistory,
          insights,
          pendingApprovals: store.countPendingApprovals(),
          apps: [],
          approvals: [],
        });
      }
      const apps = store.listApps();
      const { approvals, pendingApprovals } = listOwnerApprovals(store);
      return c.json({
        ...hostStats,
        telemetryHistory,
        insights,
        apps,
        approvals,
        pendingApprovals,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // Tab — Performance Monitor
  app.get("/api/performance", async (c) => {
    try {
      const rawRange = (c.req.query("range") ?? "1h").trim();
      const parsedRange = TelemetryRangeSchema.safeParse(rawRange);
      if (!parsedRange.success) {
        return c.json(
          { error: 'Invalid range. Use one of: "15m", "1h", "6h", "24h".' },
          400,
        );
      }
      const range = parsedRange.data;
      const perf = await getCoalescedHostPerformance(bridge);
      telemetryCollector.recordFromStats({
        metrics: perf.metrics,
        disk: perf.disk,
        ...(perf.filesystems ? { filesystems: perf.filesystems } : {}),
      });
      const { history, summary } = telemetryCollector.getHistory(range, 120);
      const sinceRaw = c.req.query("since")?.trim();
      const sinceMs = sinceRaw ? Date.parse(sinceRaw) : Number.NaN;
      const filteredHistory = Number.isFinite(sinceMs)
        ? history.filter((sample) => Date.parse(sample.collectedAt) > sinceMs)
        : history;
      const insights = analyzePerformanceInsights({
        metrics: perf.metrics,
        disk: perf.disk,
        containers: perf.containers,
      });
      return c.json({
        ...perf,
        range,
        history: filteredHistory,
        summary,
        insights,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // Read-only local capacity summary (served strictly from in-memory raw sampler + registry;
  // never spawns Docker commands or network fan-out)
  app.get("/api/capacity/summary", (c) => {
    const summary = buildLocalCapacitySummary({
      store,
      telemetryCollector,
      restartRecovery: executor.restartRecovery,
      isHeavyWorkActive,
      isSelfUpdating,
    });
    return c.json(summary);
  });
}
