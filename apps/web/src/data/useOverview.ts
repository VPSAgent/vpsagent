import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppRecord, InspectResult, OverviewResponse } from "../api";
import { errorMessage } from "../errors";
import { applyInspectStatusToApps } from "../health-display";
import {
  appendResourceSample,
  mapServerTelemetryToResourceSamples,
  resolveCpuPercent,
  type ResourceSample,
} from "../resource-display";
import { useServerScope } from "../server/ServerScope";
import { useMainApi, useServers } from "../server/ServersProvider";
import { reuseUnchanged } from "./poller";

const APPS_FRESH_MS = 4_000;
const LIVE_POLL_MS = 15_000;

/** Overview and apps of the current server, kept up to date by one place. */
export function useOverview({ live, showApps }: { live: boolean; showApps: boolean }) {
  const { api, server, reachable } = useServerScope();
  const mainApi = useMainApi();
  const { getLastKnown, remember, refresh: refreshServers } = useServers();
  const serverId = server.id;

  const [base, setBase] = useState<OverviewResponse | null>(null);
  const [apps, setApps] = useState<AppRecord[]>([]);
  const [appsLoaded, setAppsLoaded] = useState(false);
  const [resourceHistory, setResourceHistory] = useState<ResourceSample[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** Goes up with every newer app list, so an older answer cannot replace it. */
  const appsVersionRef = useRef(0);
  const appsFreshAtRef = useRef(0);
  /** The same for the overview, which has its own faster updates. */
  const baseVersionRef = useRef(0);

  const recordSample = useCallback(
    (sample: Pick<OverviewResponse, "metrics" | "disk" | "telemetryHistory">) => {
      const history = sample.telemetryHistory;
      if (history && history.length > 0) {
        setResourceHistory(mapServerTelemetryToResourceSamples(history));
        return;
      }
      setResourceHistory((prev) =>
        appendResourceSample(prev, {
          timestamp: sample.metrics.collectedAt,
          cpu: resolveCpuPercent(sample.metrics),
          memory: sample.metrics.memoryUsagePercent,
          disk: sample.disk.usedPercent,
        }),
      );
    },
    [],
  );

  const applyApps = useCallback((next: AppRecord[], version: number) => {
    if (appsVersionRef.current !== version) return;
    appsFreshAtRef.current = Date.now();
    setApps((prev) => reuseUnchanged(prev, next));
    setAppsLoaded(true);
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    const version = ++appsVersionRef.current;
    const baseVersion = ++baseVersionRef.current;
    const isNewest = () => baseVersionRef.current === baseVersion;
    try {
      const res = await api.getOverview();
      if (!isNewest()) return;
      setBase(res);
      recordSample(res);
      applyApps(res.apps, version);
    } catch (err) {
      if (!isNewest()) return;
      setError(errorMessage(err, "Could not reach your server."));
      // It may just have gone away: find out now instead of at the next check.
      if (!server.isMain) void refreshServers();
    } finally {
      if (isNewest()) setLoading(false);
    }
  }, [api, applyApps, recordSample, refreshServers, server.isMain]);

  const refreshApps = useCallback(async () => {
    const version = ++appsVersionRef.current;
    try {
      applyApps((await api.listApps()).apps, version);
    } catch {
      // The next refresh tries again.
    }
  }, [api, applyApps]);

  const loadLastKnown = useCallback(async () => {
    const known = getLastKnown(serverId);
    if (known.overview) {
      setBase(known.overview);
      recordSample(known.overview);
    }
    const version = ++appsVersionRef.current;
    try {
      const rows =
        known.apps ??
        (await mainApi.getAllApps()).apps.filter((a) => a.serverId === serverId);
      applyApps(rows, version);
    } catch {
      // Nothing saved; the page says so.
    } finally {
      setLoading(false);
    }
  }, [applyApps, getLastKnown, mainApi, recordSample, serverId]);

  // First load, and again when a server that was away comes back.
  const hasDataRef = useRef(false);
  hasDataRef.current = base !== null || appsLoaded;
  useEffect(() => {
    if (reachable) void refresh();
    else if (!hasDataRef.current) void loadLastKnown();
  }, [reachable, refresh, loadLastKnown]);

  useEffect(() => {
    if (!showApps || !reachable) return;
    if (Date.now() - appsFreshAtRef.current < APPS_FRESH_MS) return;
    // The first load is already fetching the apps.
    if (appsVersionRef.current <= 1 && appsFreshAtRef.current === 0) return;
    void refreshApps();
  }, [showApps, reachable, refreshApps]);

  useEffect(() => {
    if (!live || !reachable) return;
    let timer: number | null = null;
    let pollCount = 0;
    const poll = () => {
      pollCount += 1;
      const baseVersion = baseVersionRef.current;
      void api
        .getMetrics({ light: true, history: false })
        .then((sample) => {
          if (baseVersionRef.current !== baseVersion) return;
          setBase((prev) =>
            prev
              ? {
                  ...prev,
                  metrics: sample.metrics,
                  disk: sample.disk,
                  ...(sample.telemetryHistory && sample.telemetryHistory.length > 0
                    ? { telemetryHistory: sample.telemetryHistory }
                    : {}),
                  insights: sample.insights,
                  pendingApprovals: sample.pendingApprovals,
                }
              : prev,
          );
          recordSample(sample);
        })
        .catch(() => {});
      if (pollCount % 3 === 0) void refreshApps();
    };
    const start = () => {
      if (timer !== null || document.hidden) return;
      timer = window.setInterval(poll, LIVE_POLL_MS);
    };
    const stop = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        start();
        poll();
      }
    };
    start();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [api, live, reachable, recordSample, refreshApps]);

  const syncInspect = useCallback((inspect: InspectResult) => {
    appsVersionRef.current += 1;
    setApps((prev) => applyInspectStatusToApps(prev, inspect));
  }, []);

  const updateApp = useCallback((app: AppRecord) => {
    appsVersionRef.current += 1;
    setApps((prev) =>
      prev.some((a) => a.slug === app.slug)
        ? prev.map((a) => (a.slug === app.slug ? app : a))
        : [app, ...prev],
    );
  }, []);

  const setPendingApprovals = useCallback((pendingApprovals: number) => {
    setBase((prev) => (prev ? { ...prev, pendingApprovals } : prev));
  }, []);

  const overview = useMemo(() => (base ? { ...base, apps } : null), [base, apps]);

  useEffect(() => {
    if (!reachable) return;
    if (overview) remember(serverId, { overview, apps });
  }, [overview, apps, reachable, remember, serverId]);

  return {
    overview,
    apps,
    appsLoaded,
    resourceHistory,
    loading,
    error,
    refresh,
    refreshApps,
    syncInspect,
    updateApp,
    setPendingApprovals,
  };
}
