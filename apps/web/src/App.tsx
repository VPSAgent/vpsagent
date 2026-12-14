import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  computeServerTimeOffsetMs,
  isMcpTokenActive,
  msUntilNextTokenExpiry,
  type AppRecord,
  type ApprovalRequest,
  type AuditEvent,
  type GitCredentialRecord,
  type InspectResult,
  type McpSnippets,
  type McpTokenRecord,
  type OverviewResponse,
  type SessionInfo,
  type SystemUpdateStatus,
} from "./api";
import { applyInspectStatusToApps } from "./health-display";
import {
  Activity,
  Boxes,
  ChevronRight,
  History,
  KeyRound,
  Layers,
  LayoutGrid,
  LogOut,
  Menu,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  X,
  type IconComponent,
} from "./components/Icons";
import { Logo, LogoMark } from "./brand/Logo";
import {
  appendResourceSample,
  loadResourceDisplayMode,
  mapServerTelemetryToResourceSamples,
  resolveCpuPercent,
  saveResourceDisplayMode,
  type ResourceDisplayMode,
  type ResourceSample,
} from "./resource-display";

const loadSetupAndAuth = () => import("./components/SetupAndAuth");
const loadOverviewTab = () => import("./components/OverviewTab");
const loadMonitorTab = () => import("./components/MonitorTab");
const loadAppsTab = () => import("./components/AppsTab");
const loadServersTab = () => import("./components/ServersTab");
const loadApprovalsTab = () => import("./components/ApprovalsTab");
const loadActivityTab = () => import("./components/ActivityTab");
const loadKeysSettingsTab = () => import("./components/KeysSettingsTab");

const SetupAndAuth = lazy(() =>
  loadSetupAndAuth().then((m) => ({ default: m.SetupAndAuth })),
);
const OverviewTab = lazy(() =>
  loadOverviewTab().then((m) => ({ default: m.OverviewTab })),
);
const MonitorTab = lazy(() =>
  loadMonitorTab().then((m) => ({ default: m.MonitorTab })),
);
const AppsTab = lazy(() =>
  loadAppsTab().then((m) => ({ default: m.AppsTab })),
);
const ServersTab = lazy(() =>
  loadServersTab().then((m) => ({ default: m.ServersTab })),
);
const ApprovalsTab = lazy(() =>
  loadApprovalsTab().then((m) => ({ default: m.ApprovalsTab })),
);
const ActivityTab = lazy(() =>
  loadActivityTab().then((m) => ({ default: m.ActivityTab })),
);
const KeysSettingsTab = lazy(() =>
  loadKeysSettingsTab().then((m) => ({ default: m.KeysSettingsTab })),
);

export type TabId =
  | "overview"
  | "monitor"
  | "apps"
  | "servers"
  | "approvals"
  | "access"
  | "activity"
  | "keys";

const TAB_PRELOADERS: Record<TabId, () => Promise<unknown>> = {
  overview: loadOverviewTab,
  monitor: loadMonitorTab,
  apps: loadAppsTab,
  servers: loadServersTab,
  approvals: loadApprovalsTab,
  access: loadKeysSettingsTab,
  activity: loadActivityTab,
  keys: loadKeysSettingsTab,
};

const PAGE_TITLES: Record<TabId, string> = {
  overview: "Overview",
  monitor: "Monitor",
  apps: "Apps",
  servers: "Servers",
  approvals: "Approvals",
  access: "Access keys",
  activity: "Activity",
  keys: "Settings",
};

function TabFallback() {
  return (
    <div aria-busy="true" className="space-y-4 pt-2">
      <div className="h-7 w-40 rounded skeleton-bar" />
      <div className="h-4 w-72 rounded skeleton-bar" />
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4">
        <div className="h-28 rounded-xl skeleton-bar" />
        <div className="h-28 rounded-xl skeleton-bar" />
        <div className="h-28 rounded-xl skeleton-bar" />
      </div>
    </div>
  );
}

type AppDrawerSection =
  | "deployments"
  | "pairing"
  | "logs"
  | "domain"
  | "env"
  | "security"
  | "settings";
type KeysFocusSection =
  | "general"
  | "access"
  | "github"
  | "updates"
  | "alerts"
  | "backups"
  | "account";

interface AppDeepLink {
  slug: string;
  section: AppDrawerSection;
  deploymentId?: string;
}

function parseAppDeepLink(hash: string): AppDeepLink | null {
  const match = hash.match(
    /^#?\/?apps\/([a-z0-9][a-z0-9-]{0,46}[a-z0-9])\/(deployments|pairing|logs|domain|env|security|settings)$/i,
  );
  if (!match) return null;
  return {
    slug: match[1]!.toLowerCase(),
    section: match[2]!.toLowerCase() as AppDrawerSection,
  };
}

function parseKeysDeepLink(hash: string): KeysFocusSection | null {
  const match = hash
    .trim()
    .match(/^#?\/?keys\/(general|access|github|updates|alerts|backups|account)$/i);
  return match ? (match[1]!.toLowerCase() as KeysFocusSection) : null;
}

function isApprovalsDeepLink(hash: string): boolean {
  return /^#?\/?approvals$/i.test(hash.trim());
}

function isActivityDeepLink(hash: string): boolean {
  return /^#?\/?activity$/i.test(hash.trim());
}

function isAccessDeepLink(hash: string): boolean {
  return /^#?\/?access$/i.test(hash.trim());
}

function isMonitorDeepLink(hash: string): boolean {
  return /^#?\/?(monitor|performance)$/i.test(hash.trim());
}

/** Runs `task` when the browser is idle (falling back to a short timeout). */
function scheduleIdleTask(task: () => void, timeoutMs = 150): void {
  if (typeof window === "undefined") return;
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(() => task(), { timeout: timeoutMs });
    return;
  }
  window.setTimeout(task, timeoutMs);
}

export function App() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>(() => {
    if (typeof window !== "undefined") {
      if (isMonitorDeepLink(window.location.hash)) return "monitor";
      if (isApprovalsDeepLink(window.location.hash)) return "approvals";
      if (isActivityDeepLink(window.location.hash)) return "activity";
      if (isAccessDeepLink(window.location.hash)) return "access";
      const keySection = parseKeysDeepLink(window.location.hash);
      if (keySection) return keySection === "access" ? "access" : "keys";
      if (parseAppDeepLink(window.location.hash)) return "apps";
    }
    return "overview";
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [openCreateSignal, setOpenCreateSignal] = useState(0);
  const [deepLink, setDeepLink] = useState<AppDeepLink | null>(() =>
    typeof window !== "undefined" ? parseAppDeepLink(window.location.hash) : null,
  );
  const [keysFocusSection, setKeysFocusSection] =
    useState<KeysFocusSection | null>(() =>
      typeof window !== "undefined"
        ? parseKeysDeepLink(window.location.hash)
        : null,
    );
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [apps, setApps] = useState<AppRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [tokens, setTokens] = useState<McpTokenRecord[]>([]);
  const [tokenServerOffsetMs, setTokenServerOffsetMs] = useState(0);
  const [hostAdminEnabled, setHostAdminEnabled] = useState(false);
  const [gitCredentials, setGitCredentials] = useState<GitCredentialRecord[]>([]);
  const [snippets, setSnippets] = useState<McpSnippets | null>(null);
  const [systemUpdate, setSystemUpdate] = useState<SystemUpdateStatus | null>(
    null,
  );
  const [resourceDisplay, setResourceDisplay] = useState<ResourceDisplayMode>(
    () => loadResourceDisplayMode(),
  );
  const [resourceHistory, setResourceHistory] = useState<ResourceSample[]>([]);
  const [loading, setLoading] = useState(true);
  const [lastUpdatedLabel, setLastUpdatedLabel] = useState("Updated just now");
  const loadedTabsRef = useRef<{
    gitCredentials: boolean;
    keys: boolean;
    audit: boolean;
  }>({ gitCredentials: false, keys: false, audit: false });
  const approvalsFreshAtRef = useRef(0);
  const appsFreshAtRef = useRef(0);
  const appsGenerationRef = useRef(0);

  const handleResourceDisplayChange = useCallback(
    (mode: ResourceDisplayMode) => {
      setResourceDisplay(mode);
      saveResourceDisplayMode(mode);
    },
    [],
  );

  const recordOverviewSample = useCallback(
    (sample: Pick<OverviewResponse, "metrics" | "disk" | "telemetryHistory">) => {
      if (sample.telemetryHistory && sample.telemetryHistory.length > 0) {
        setResourceHistory(
          mapServerTelemetryToResourceSamples(sample.telemetryHistory),
        );
        return;
      }
      const cpuPercent = resolveCpuPercent(sample.metrics);
      setResourceHistory((prev) =>
        appendResourceSample(prev, {
          timestamp: sample.metrics.collectedAt,
          cpu: cpuPercent,
          memory: sample.metrics.memoryUsagePercent,
          disk: sample.disk.usedPercent,
        }),
      );
    },
    [],
  );

  useEffect(() => {
    const syncFromHash = () => {
      if (isMonitorDeepLink(window.location.hash)) {
        setTab("monitor");
        return;
      }
      if (isApprovalsDeepLink(window.location.hash)) {
        setTab("approvals");
        return;
      }
      if (isActivityDeepLink(window.location.hash)) {
        setTab("activity");
        return;
      }
      if (isAccessDeepLink(window.location.hash)) {
        setTab("access");
        return;
      }
      const parsed = parseAppDeepLink(window.location.hash);
      if (parsed) {
        setTab("apps");
        setDeepLink(parsed);
        return;
      }
      const keySection = parseKeysDeepLink(window.location.hash);
      if (keySection) {
        setTab(keySection === "access" ? "access" : "keys");
        setKeysFocusSection(keySection);
      }
    };
    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, []);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileMenuOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileMenuOpen]);

  const refreshOverview = useCallback(async () => {
    setLoading(true);
    setConnectError(null);
    const gen = ++appsGenerationRef.current;
    try {
      const ov = await api.getOverview();
      setOverview(ov);
      recordOverviewSample(ov);
      if (appsGenerationRef.current === gen) {
        setApps(ov.apps);
        appsFreshAtRef.current = Date.now();
      }
      setLastUpdatedLabel("Updated just now");
    } catch (err) {
      setConnectError(
        err instanceof Error ? err.message : "Could not reach your server.",
      );
    } finally {
      setLoading(false);
    }
  }, [recordOverviewSample]);

  const refreshAuditOnly = useCallback(async (auditQuery?: string) => {
    setConnectError(null);
    approvalsFreshAtRef.current = 0;
    try {
      const aud = await api.listAudit(auditQuery);
      setAuditEvents(aud.events);
      loadedTabsRef.current.audit = true;
    } catch (err) {
      setConnectError(
        err instanceof Error ? err.message : "Could not reach your server.",
      );
    }
  }, []);

  const refreshApprovals = useCallback(async (auditQuery?: string) => {
    setConnectError(null);
    approvalsFreshAtRef.current = 0;
    try {
      const [appr, aud] = await Promise.all([
        api.listApprovals(),
        api.listAudit(auditQuery),
      ]);
      setApprovals(appr.approvals);
      setAuditEvents(aud.events);
      loadedTabsRef.current.audit = true;
      const pending =
        typeof appr.pendingApprovals === "number"
          ? appr.pendingApprovals
          : appr.approvals.filter((a) => a.status === "pending").length;
      setOverview((prev) =>
        prev ? { ...prev, pendingApprovals: pending } : prev,
      );
    } catch (err) {
      setConnectError(
        err instanceof Error ? err.message : "Could not reach your server.",
      );
    }
  }, []);

  const refreshSettings = useCallback(async () => {
    setConnectError(null);
    try {
      const [sess, toks, snips, gitCreds] = await Promise.all([
        api.getSession(),
        api.listTokens(),
        api.getSnippets(),
        api.listGitCredentials(),
      ]);
      const offsetMs = computeServerTimeOffsetMs(toks.serverNow);
      setTokenServerOffsetMs(offsetMs);
      setSession(sess);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              setup: sess.setup,
              activeMcpTokens: toks.tokens.filter((t) =>
                isMcpTokenActive(t, offsetMs),
              ).length,
            }
          : prev,
      );
      setTokens(toks.tokens);
      setHostAdminEnabled(toks.hostAdminEnabled === true);
      setSnippets(snips);
      setGitCredentials(gitCreds.credentials);
      loadedTabsRef.current.keys = true;
      loadedTabsRef.current.gitCredentials = true;
    } catch (err) {
      setConnectError(
        err instanceof Error ? err.message : "Could not reach your server.",
      );
    }
  }, []);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setConnectError(null);
    try {
      const sess = await api.getSession();
      setSession(sess);
      if (sess.claimed && sess.authenticated) {
        const gen = ++appsGenerationRef.current;
        try {
          const ov = await api.getOverview();
          setOverview(ov);
          recordOverviewSample(ov);
          if (appsGenerationRef.current === gen) {
            setApps(ov.apps);
            appsFreshAtRef.current = Date.now();
          }
          setLastUpdatedLabel("Updated just now");
        } catch (ovErr) {
          setConnectError(
            ovErr instanceof Error ? ovErr.message : "Could not reach your server.",
          );
        }
        // Keep update status and recent activity off the critical first-paint path.
        scheduleIdleTask(() => {
          void api
            .getSystemUpdateStatus()
            .then((res) => setSystemUpdate(res.status))
            .catch(() => {});
          void api
            .listAudit()
            .then((res) => {
              setAuditEvents(res.events);
              loadedTabsRef.current.audit = true;
            })
            .catch(() => {});
        }, 150);
      } else {
        appsGenerationRef.current += 1;
        appsFreshAtRef.current = 0;
        setApps([]);
        setAuditEvents([]);
        loadedTabsRef.current = {
          gitCredentials: false,
          keys: false,
          audit: false,
        };
      }
    } catch (err) {
      setConnectError(
        err instanceof Error ? err.message : "Could not reach your server.",
      );
    } finally {
      setLoading(false);
    }
  }, [recordOverviewSample]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // Lazily fetch tab-specific data
  useEffect(() => {
    if (!session?.claimed || !session.authenticated) return;
    if (tab === "apps") {
      if (!loadedTabsRef.current.gitCredentials) {
        loadedTabsRef.current.gitCredentials = true;
        void api
          .listGitCredentials()
          .then((res) => setGitCredentials(res.credentials))
          .catch(() => {
            loadedTabsRef.current.gitCredentials = false;
          });
      }
      if (Date.now() - appsFreshAtRef.current >= 4_000) {
        const gen = ++appsGenerationRef.current;
        void api
          .listApps()
          .then((res) => {
            if (appsGenerationRef.current !== gen) return;
            appsFreshAtRef.current = Date.now();
            setApps(res.apps);
            setOverview((prev) => (prev ? { ...prev, apps: res.apps } : prev));
          })
          .catch(() => {});
      }
    } else if ((tab === "keys" || tab === "access") && !loadedTabsRef.current.keys) {
      loadedTabsRef.current.keys = true;
      const needGitCredentials = !loadedTabsRef.current.gitCredentials;
      loadedTabsRef.current.gitCredentials = true;
      const gitCredsPromise = needGitCredentials
        ? api.listGitCredentials()
        : Promise.resolve(null);
      void Promise.all([api.listTokens(), api.getSnippets(), gitCredsPromise])
        .then(([toks, snips, gitCreds]) => {
          const offsetMs = computeServerTimeOffsetMs(toks.serverNow);
          setTokenServerOffsetMs(offsetMs);
          setTokens(toks.tokens);
          setHostAdminEnabled(toks.hostAdminEnabled === true);
          setOverview((prev) =>
            prev
              ? {
                  ...prev,
                  activeMcpTokens: toks.tokens.filter((t) =>
                    isMcpTokenActive(t, offsetMs),
                  ).length,
                }
              : prev,
          );
          setSnippets(snips);
          if (gitCreds) setGitCredentials(gitCreds.credentials);
        })
        .catch(() => {
          loadedTabsRef.current.keys = false;
          if (needGitCredentials) loadedTabsRef.current.gitCredentials = false;
        });
    } else if (tab === "activity" && !loadedTabsRef.current.audit) {
      loadedTabsRef.current.audit = true;
      void api
        .listAudit()
        .then((res) => setAuditEvents(res.events))
        .catch(() => {
          loadedTabsRef.current.audit = false;
        });
    }
  }, [session?.authenticated, session?.claimed, tab]);

  // Smart visibility-paused light metrics poll on Overview in chart mode
  useEffect(() => {
    if (
      !session?.claimed ||
      !session?.authenticated ||
      tab !== "overview" ||
      resourceDisplay !== "chart"
    ) {
      return;
    }
    let timer: number | null = null;
    let pollCount = 0;
    const poll = () => {
      pollCount += 1;
      void api
        .getMetrics({ light: true })
        .then((sample) => {
          setOverview((prev) =>
            prev
              ? {
                  ...prev,
                  metrics: sample.metrics,
                  disk: sample.disk,
                  telemetryHistory: sample.telemetryHistory,
                  insights: sample.insights,
                  pendingApprovals: sample.pendingApprovals,
                }
              : prev,
          );
          recordOverviewSample(sample);
          setLastUpdatedLabel("Updated just now");
        })
        .catch(() => {});
      if (pollCount % 3 === 0) {
        const gen = ++appsGenerationRef.current;
        void api
          .listApps()
          .then((res) => {
            if (appsGenerationRef.current !== gen) return;
            appsFreshAtRef.current = Date.now();
            setApps(res.apps);
            setOverview((prev) => (prev ? { ...prev, apps: res.apps } : prev));
          })
          .catch(() => {});
      }
    };
    const start = () => {
      if (timer !== null || document.hidden) return;
      timer = window.setInterval(poll, 10000);
    };
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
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
  }, [
    session?.claimed,
    session?.authenticated,
    tab,
    resourceDisplay,
    recordOverviewSample,
  ]);

  // Freshness-windowed approvals load
  useEffect(() => {
    if (!session?.claimed || !session?.authenticated || tab !== "approvals") {
      return;
    }
    if (Date.now() - approvalsFreshAtRef.current < 4_000) {
      return;
    }
    approvalsFreshAtRef.current = Date.now();
    let cancelled = false;
    void Promise.all([api.listApprovals(), api.listAudit()])
      .then(([appr, aud]) => {
        if (cancelled) return;
        setApprovals(appr.approvals);
        setAuditEvents(aud.events);
        loadedTabsRef.current.audit = true;
        const pending =
          typeof appr.pendingApprovals === "number"
            ? appr.pendingApprovals
            : appr.approvals.filter((a) => a.status === "pending").length;
        setOverview((prev) =>
          prev ? { ...prev, pendingApprovals: pending } : prev,
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session?.claimed, session?.authenticated, tab]);

  const handleInspectSync = useCallback((inspect: InspectResult) => {
    appsGenerationRef.current += 1;
    setApps((prev) => applyInspectStatusToApps(prev, inspect));
    setOverview((prev) =>
      prev
        ? { ...prev, apps: applyInspectStatusToApps(prev.apps, inspect) }
        : prev,
    );
  }, []);

  const handleAppUpdated = useCallback((app: AppRecord) => {
    appsGenerationRef.current += 1;
    setApps((prev) =>
      prev.some((a) => a.slug === app.slug)
        ? prev.map((a) => (a.slug === app.slug ? app : a))
        : [app, ...prev],
    );
    setOverview((prev) =>
      prev
        ? {
            ...prev,
            apps: prev.apps.map((a) => (a.slug === app.slug ? app : a)),
          }
        : prev,
    );
  }, []);

  const approvalsRef = useRef(approvals);
  approvalsRef.current = approvals;

  const handleApprovalDecided = useCallback((approval: ApprovalRequest) => {
    const prev = approvalsRef.current;
    const next = prev.some((a) => a.id === approval.id)
      ? prev.map((a) => (a.id === approval.id ? approval : a))
      : [approval, ...prev];
    approvalsRef.current = next;
    setApprovals(next);
    const pendingCount = next.filter((a) => a.status === "pending").length;
    setOverview((prev) =>
      prev ? { ...prev, pendingApprovals: pendingCount } : prev,
    );
  }, []);

  const handleLogout = useCallback(async () => {
    await api.logout();
    await loadInitial();
  }, [loadInitial]);

  const navigateTo = useCallback((nextTab: TabId) => {
    setTab(nextTab);
    setMobileMenuOpen(false);
    window.scrollTo({ top: 0 });
  }, []);

  const openUpdatesSection = useCallback(() => {
    setKeysFocusSection("updates");
    navigateTo("keys");
  }, [navigateTo]);

  const handleOpenApp = useCallback(
    (slug: string) => {
      setDeepLink({ slug, section: "deployments" });
      navigateTo("apps");
    },
    [navigateTo],
  );

  const handleNewApp = useCallback(() => {
    setDeepLink(null);
    setOpenCreateSignal((n) => n + 1);
    navigateTo("apps");
  }, [navigateTo]);

  const handleOpenAppFromMonitor = useCallback(
    (slug: string) => {
      setDeepLink({ slug, section: "deployments" });
      navigateTo("apps");
      if (!apps.some((a) => a.slug === slug)) {
        const gen = ++appsGenerationRef.current;
        void api
          .listApps()
          .then((res) => {
            if (appsGenerationRef.current !== gen) return;
            appsFreshAtRef.current = Date.now();
            setApps(res.apps);
            setOverview((prev) => (prev ? { ...prev, apps: res.apps } : prev));
          })
          .catch(() => {});
      }
    },
    [apps, navigateTo],
  );

  const handleOpenAccessSettings = useCallback(() => {
    setKeysFocusSection("access");
    navigateTo("access");
  }, [navigateTo]);

  const handleConsumeDeepLink = useCallback(() => setDeepLink(null), []);
  const handleOpenGithubSettings = useCallback(() => {
    setKeysFocusSection("github");
    navigateTo("keys");
  }, [navigateTo]);

  const handleWatchDeployment = useCallback(
    (slug: string, deploymentId: string) => {
      setDeepLink({ slug, section: "deployments", deploymentId });
      navigateTo("apps");
    },
    [navigateTo],
  );

  const handleConsumeFocusSection = useCallback(
    () => setKeysFocusSection(null),
    [],
  );

  const handleHeaderRefresh = useCallback(() => {
    if (tab === "overview") {
      void refreshOverview();
      void refreshAuditOnly();
    } else if (tab === "approvals") {
      void refreshApprovals();
    } else if (tab === "activity") {
      void refreshAuditOnly();
    } else if (tab === "apps") {
      void refreshOverview();
    } else if (tab === "keys" || tab === "access") {
      void refreshSettings();
    }
  }, [tab, refreshOverview, refreshAuditOnly, refreshApprovals, refreshSettings]);

  const pendingCount = overview?.pendingApprovals ?? 0;
  useEffect(() => {
    let timer: number | undefined;
    const scheduleExpiry = () => {
      const waitMs = msUntilNextTokenExpiry(tokens, tokenServerOffsetMs);
      if (waitMs === null) return;
      timer = window.setTimeout(() => {
        setOverview((prev) =>
          prev
            ? {
                ...prev,
                activeMcpTokens: tokens.filter((t) =>
                  isMcpTokenActive(t, tokenServerOffsetMs),
                ).length,
              }
            : prev,
        );
        scheduleExpiry();
      }, waitMs);
    };
    scheduleExpiry();
    return () => window.clearTimeout(timer);
  }, [tokens, tokenServerOffsetMs]);

  const activeKeyCount =
    overview?.activeMcpTokens ??
    tokens.filter((t) => isMcpTokenActive(t, tokenServerOffsetMs)).length;
  const hasReadyUpdate = Boolean(
    systemUpdate?.updateAvailable && systemUpdate.canUpdate,
  );

  const serverNav = useMemo<
    Array<{ id: TabId; label: string; icon: IconComponent }>
  >(
    () => [
      { id: "overview", label: "Overview", icon: LayoutGrid },
      { id: "monitor", label: "Monitor", icon: Activity },
      { id: "apps", label: "Apps", icon: Boxes },
      { id: "servers", label: "Servers", icon: Layers },
    ],
    [],
  );

  const agentNav = useMemo<
    Array<{ id: TabId; label: string; icon: IconComponent; count?: number }>
  >(
    () => [
      {
        id: "approvals",
        label: "Approvals",
        icon: ShieldCheck,
        count: pendingCount > 0 ? pendingCount : undefined,
      },
      { id: "access", label: "Access keys", icon: KeyRound },
      { id: "activity", label: "Activity", icon: History },
    ],
    [pendingCount],
  );

  const quickNavItems = useMemo<Array<{ id: TabId; label: string; count?: number }>>(
    () => [
      { id: "overview", label: "Overview" },
      { id: "monitor", label: "Monitor" },
      { id: "apps", label: "Apps" },
      { id: "servers", label: "Servers" },
      { id: "approvals", label: "Approvals", count: pendingCount > 0 ? pendingCount : undefined },
      { id: "access", label: "Access keys" },
      { id: "activity", label: "Activity" },
      { id: "keys", label: "Settings" },
    ],
    [pendingCount],
  );

  if (!session) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas px-4">
        <div className="surface-panel px-6 py-6 max-w-sm w-full text-center space-y-3">
          {connectError ? (
            <>
              <Logo className="mb-2" />
              <p className="text-sm font-medium text-fg">
                Can’t reach this server
              </p>
              <p className="text-xs text-muted">{connectError}</p>
              <button
                type="button"
                onClick={() => void loadInitial()}
                className="btn-press inline-flex items-center gap-1.5 rounded-[7px] bg-primary px-4 py-2 text-xs font-semibold text-on-primary hover:bg-primary-hover cursor-pointer"
              >
                Try again
              </button>
            </>
          ) : (
            <p className="text-sm text-muted">Connecting…</p>
          )}
        </div>
      </div>
    );
  }

  if (!session.claimed || !session.authenticated) {
    return (
      <Suspense
        fallback={
          <div className="min-h-screen flex items-center justify-center bg-canvas px-4">
            <p className="text-sm text-muted">Loading…</p>
          </div>
        }
      >
        <SetupAndAuth session={session} onAuthenticated={loadInitial} />
      </Suspense>
    );
  }

  const hostname = overview?.metrics.hostname;
  const gatewayOnline = Boolean(
    (session.setup.domain &&
      session.setup.httpsActive &&
      session.setup.tlsStatus === "active") ||
      (session.setup.tailscaleDomain && session.setup.tailscaleServeEnabled),
  );

  const renderNavButton = (item: {
    id: TabId;
    label: string;
    icon: IconComponent;
    count?: number;
    dot?: boolean;
  }) => {
    const active = tab === item.id;
    const Icon = item.icon;
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => navigateTo(item.id)}
        onMouseEnter={() => void TAB_PRELOADERS[item.id]()}
        onFocus={() => void TAB_PRELOADERS[item.id]()}
        aria-current={active ? "page" : undefined}
        className={`btn-press w-full flex items-center justify-start gap-3 min-h-[42px] px-3 rounded-[7px] text-[14px] font-medium cursor-pointer ${
          active
            ? "nav-item-active"
            : "text-fg-2 hover:bg-surface-2 hover:text-fg"
        }`}
      >
        <Icon
          className={`h-[18px] w-[18px] shrink-0 ${
            active ? "text-cpu" : "text-muted"
          }`}
          strokeWidth={1.75}
        />
        <span className="truncate">{item.label}</span>
        {item.count !== undefined && (
          <span className="ml-auto min-w-[20px] rounded-[5px] bg-[#383024] px-1.5 text-center text-[13px] font-medium leading-[20px] text-warn tabular-nums">
            {item.count}
          </span>
        )}
        {item.dot && (
          <span
            title="An update is available"
            className="ml-auto h-2 w-2 rounded-full bg-cpu"
          />
        )}
      </button>
    );
  };

  const renderSidebarFoot = () => (
    <div className="mt-auto grid gap-3">
      {hasReadyUpdate && (
        <button
          type="button"
          onClick={openUpdatesSection}
          className="btn-press w-full rounded-[9px] border border-ok-line bg-ok-soft px-3 py-2.5 text-left text-xs hover:border-ok cursor-pointer"
        >
          <span className="block font-medium text-ok">Update available</span>
          <span className="mt-0.5 block text-fg-2 truncate">
            {systemUpdate?.latestReleaseTag ?? "New version"} ready to install
          </span>
        </button>
      )}

      {renderNavButton({
        id: "keys",
        label: "Settings",
        icon: Settings2,
        dot: hasReadyUpdate,
      })}

      <button
        type="button"
        onClick={handleOpenAccessSettings}
        className="btn-press flex items-center gap-3 border-t border-line pt-4 pb-1 px-3 text-left leading-[1.45] hover:text-fg cursor-pointer group"
      >
        <span
          className={`h-[7px] w-[7px] shrink-0 rounded-full mx-1 ${
            gatewayOnline ? "bg-cpu gateway-dot" : "bg-muted"
          }`}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-[14px] font-medium text-fg">
            MCP gateway
          </span>
          <span className="block truncate text-[13px] text-muted">
            {activeKeyCount} active {activeKeyCount === 1 ? "key" : "keys"}
          </span>
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted group-hover:text-fg" />
      </button>

      <div className="flex items-center justify-between gap-2 border-t border-line pt-3 px-3">
        <span
          className="truncate font-mono text-[12px] text-muted"
          title={hostname}
        >
          {hostname ?? "VPSAgent"}
        </span>
        <button
          type="button"
          onClick={() => void handleLogout()}
          title="Sign out"
          aria-label="Sign out"
          className="btn-press inline-flex items-center gap-1.5 rounded-[7px] px-2 py-1 text-[12px] text-muted hover:bg-surface-2 hover:text-fg cursor-pointer"
        >
          <LogOut className="h-3.5 w-3.5" />
          <span>Sign out</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-canvas text-fg lg:grid lg:grid-cols-[224px_minmax(0,1fr)]">
      {/* Desktop fixed left navigation rail */}
      <aside className="hidden lg:flex fixed inset-y-0 left-0 w-[224px] flex-col gap-7 overflow-y-auto border-r border-line bg-nav px-3.5 pb-4">
        <div className="flex h-[72px] shrink-0 items-center px-3">
          <Logo markSize={24} textClassName="text-[19px]" className="gap-2.5" />
        </div>

        <nav aria-label="Server" className="grid gap-1">
          <p className="mb-1.5 ml-3 text-[13px] text-muted">Server</p>
          {serverNav.map((item) => renderNavButton(item))}
        </nav>

        <nav aria-label="Agents" className="grid gap-1">
          <p className="mb-1.5 ml-3 text-[13px] text-muted">Agents</p>
          {agentNav.map((item) => renderNavButton(item))}
        </nav>

        {renderSidebarFoot()}
      </aside>

      {/* Main content area */}
      <div className="lg:col-start-2 min-w-0">
        <div
          className="mx-auto w-full max-w-[1496px] pb-12"
          style={{ paddingInline: "var(--gutter)" }}
        >
          {/* Top header bar */}
          <header className="flex h-[64px] sm:h-[72px] items-center justify-between gap-3 border-b border-line">
            <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                aria-label="Open navigation"
                aria-expanded={mobileMenuOpen}
                className="btn-press lg:hidden -ml-1.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[7px] text-muted hover:bg-surface-2 hover:text-fg cursor-pointer"
              >
                <Menu className="h-[18px] w-[18px]" />
              </button>
              <span className="hidden sm:inline-flex lg:hidden items-center text-fg">
                <LogoMark size={22} />
              </span>
              <h1 className="truncate text-[18px] sm:text-[21px] font-semibold tracking-[-0.025em] text-fg sm:border-l sm:border-line sm:pl-3.5 lg:border-none lg:pl-0">
                {PAGE_TITLES[tab]}
              </h1>
            </div>

            <div className="flex items-center gap-2.5 sm:gap-3 shrink-0">
              {tab !== "monitor" && tab !== "servers" && (
                <button
                  type="button"
                  onClick={handleHeaderRefresh}
                  disabled={loading}
                  aria-label="Refresh server data"
                  className="btn-press inline-flex min-h-[36px] items-center gap-1.5 rounded-[7px] px-2 text-[13px] text-muted hover:text-fg disabled:opacity-60 cursor-pointer"
                >
                  <RefreshCw
                    className={`h-4 w-4 ${loading ? "animate-spin" : ""}`}
                  />
                  <span className="hidden sm:inline">
                    {loading ? "Refreshing…" : lastUpdatedLabel}
                  </span>
                </button>
              )}

              {(tab === "overview" || tab === "apps") && (
                <button
                  type="button"
                  onClick={handleNewApp}
                  className="btn-press inline-flex min-h-[36px] items-center gap-1.5 rounded-[7px] bg-primary px-3 sm:px-3.5 text-[13px] sm:text-[14px] font-semibold text-on-primary hover:bg-primary-hover whitespace-nowrap cursor-pointer"
                >
                  <Plus className="h-4 w-4" strokeWidth={2.2} />
                  <span>New app</span>
                </button>
              )}
            </div>
          </header>

          {/* Tablet quick-nav tabbar (600px..1023px) */}
          <nav
            aria-label="Dashboard pages"
            className="hidden sm:flex lg:hidden items-center justify-between gap-4 overflow-x-auto border-b border-line"
          >
            {quickNavItems.map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTo(item.id)}
                  onMouseEnter={() => void TAB_PRELOADERS[item.id]()}
                  aria-current={active ? "page" : undefined}
                  className={`btn-press shrink-0 inline-flex items-center gap-1.5 border-b-2 py-3.5 text-[13px] font-medium whitespace-nowrap cursor-pointer ${
                    active
                      ? "border-cpu text-fg"
                      : "border-transparent text-muted hover:text-fg"
                  }`}
                >
                  <span>{item.label}</span>
                  {item.count !== undefined && (
                    <span className="rounded-[5px] bg-[#383024] px-1.5 text-[12px] leading-[18px] text-warn tabular-nums">
                      {item.count}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Main page body */}
          <main className="min-w-0">
            {connectError && (
              <div
                role="alert"
                className="mt-5 rounded-[10px] border border-warn-line bg-warn-soft px-4 py-3 text-xs text-warn flex flex-wrap items-center justify-between gap-3"
              >
                <span>
                  <strong className="font-semibold">
                    Could not refresh server data:
                  </strong>{" "}
                  {connectError}
                </span>
                <button
                  type="button"
                  onClick={() => void loadInitial()}
                  className="btn-press inline-flex items-center gap-1.5 rounded-[7px] bg-warn px-3 py-1.5 text-xs font-semibold text-on-warn hover:opacity-90 cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}

            <div className={tab === "overview" ? "" : "pt-6"}>
              <Suspense fallback={<TabFallback />}>
                {tab === "overview" && (
                  <OverviewTab
                    data={overview}
                    loading={loading}
                    resourceDisplay={resourceDisplay}
                    resourceHistory={resourceHistory}
                    recentEvents={auditEvents}
                    onRefresh={refreshOverview}
                    onNavigateTab={navigateTo}
                    onOpenAccessSettings={handleOpenAccessSettings}
                    onOpenApp={handleOpenApp}
                    onNewApp={handleNewApp}
                  />
                )}
                {tab === "monitor" && (
                  <MonitorTab onOpenApp={handleOpenAppFromMonitor} />
                )}
                {tab === "apps" && (
                  <AppsTab
                    apps={apps}
                    hostname={hostname}
                    appsBaseDomain={session.setup.appsBaseDomain}
                    gitCredentials={gitCredentials}
                    deepLink={deepLink}
                    openCreateSignal={openCreateSignal}
                    onConsumeDeepLink={handleConsumeDeepLink}
                    onOpenGithubSettings={handleOpenGithubSettings}
                    onNavigateMonitor={() => navigateTo("monitor")}
                    onRefresh={refreshOverview}
                    onInspectSync={handleInspectSync}
                    onAppUpdated={handleAppUpdated}
                  />
                )}
                {tab === "servers" && <ServersTab session={session} />}
                {tab === "approvals" && (
                  <ApprovalsTab
                    approvals={approvals}
                    events={auditEvents}
                    onRefresh={refreshApprovals}
                    onSearchAudit={refreshAuditOnly}
                    onWatchDeployment={handleWatchDeployment}
                    onApprovalDecided={handleApprovalDecided}
                    onOpenActivity={() => navigateTo("activity")}
                  />
                )}
                {tab === "activity" && (
                  <ActivityTab
                    events={auditEvents}
                    onSearchAudit={refreshAuditOnly}
                    onOpenApp={handleOpenApp}
                  />
                )}
                {(tab === "keys" || tab === "access") && (
                  <KeysSettingsTab
                    mode={tab === "access" ? "access" : "settings"}
                    hostname={hostname}
                    pendingApprovals={pendingCount}
                    tokens={tokens}
                    serverTimeOffsetMs={tokenServerOffsetMs}
                    hostAdminEnabled={hostAdminEnabled}
                    apps={apps}
                    gitCredentials={gitCredentials}
                    snippets={snippets}
                    setup={session.setup}
                    publicIp={session.publicIp}
                    resourceDisplay={resourceDisplay}
                    onResourceDisplayChange={handleResourceDisplayChange}
                    focusSection={tab === "access" ? "access" : keysFocusSection}
                    onConsumeFocusSection={handleConsumeFocusSection}
                    initialUpdateStatus={systemUpdate}
                    onUpdateStatusChange={setSystemUpdate}
                    onNavigateTab={navigateTo}
                    onRefresh={refreshSettings}
                    onSignedOut={loadInitial}
                  />
                )}
              </Suspense>
            </div>
          </main>
        </div>
      </div>

      {/* Mobile / Tablet Navigation Dialog */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileMenuOpen(false);
          }}
        >
          <div className="w-full max-w-[420px] max-h-[90vh] overflow-y-auto rounded-[14px] border border-[#3b3d42] bg-surface shadow-[0_24px_80px_rgba(0,0,0,0.6)]">
            <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
              <Logo markSize={22} textClassName="text-[18px]" />
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation"
                className="btn-press inline-flex h-9 w-9 items-center justify-center rounded-[7px] text-muted hover:bg-surface-2 hover:text-fg cursor-pointer"
              >
                <X className="h-[18px] w-[18px]" />
              </button>
            </div>
            <div className="p-5 space-y-5">
              <div className="grid gap-1">
                <p className="mb-1 ml-3 text-[13px] text-muted">Server</p>
                {serverNav.map((item) => renderNavButton(item))}
              </div>
              <div className="grid gap-1">
                <p className="mb-1 ml-3 text-[13px] text-muted">Agents</p>
                {agentNav.map((item) => renderNavButton(item))}
              </div>
              {renderSidebarFoot()}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
