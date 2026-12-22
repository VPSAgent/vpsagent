import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { ApprovalRequest, NotificationSettings } from "../api";
import { serverErrorMessage } from "../errors";
import { useMainApi, useServers } from "../server/ServersProvider";
import { Poller, type PollState } from "./poller";
import {
  readableApps,
  readableApprovals,
  type AllApprovals,
  type AllApps,
} from "./readable-rows";
import { usePoller } from "./usePoller";

const APPS_POLL_MS = 20_000;
const APPROVALS_POLL_MS = 15_000;
const ALERTS_FRESH_MS = 60_000;
const VERSION_FRESH_MS = 10 * 60_000;

interface AllServersContextValue {
  apps: Poller<AllApps>;
  approvals: Poller<AllApprovals>;
  alerts: Poller<NotificationSettings>;
  latestVersion: Poller<string | null>;
}

const AllServersContext = createContext<AllServersContextValue | null>(null);

/** The combined lists, loaded once and shared by the menu and every page. */
export function AllServersProvider({ children }: { children: ReactNode }) {
  const api = useMainApi();
  const { several } = useServers();
  const [value] = useState<AllServersContextValue>(() => ({
    apps: new Poller({
      load: async () => readableApps(await api.getAllApps()),
      intervalMs: APPS_POLL_MS,
      describeError: (err) => serverErrorMessage(err, "Could not load the apps."),
    }),
    approvals: new Poller({
      load: async () => readableApprovals(await api.getAllApprovals()),
      intervalMs: APPROVALS_POLL_MS,
      describeError: (err) => serverErrorMessage(err, "Could not load the requests."),
    }),
    alerts: new Poller({
      load: async () => (await api.getNotifications()).settings,
      intervalMs: null,
      describeError: (err) => serverErrorMessage(err, "Could not load the alert settings."),
    }),
    latestVersion: new Poller({
      load: async () => (await api.getSystemUpdateStatus()).status.latestVersion,
      intervalMs: null,
      describeError: (err) => serverErrorMessage(err, "Could not check for a new version."),
    }),
  }));

  // The number of waiting requests is always in the menu.
  usePoller(value.approvals, several);

  return <AllServersContext.Provider value={value}>{children}</AllServersContext.Provider>;
}

function useAllServers(): AllServersContextValue {
  const value = useContext(AllServersContext);
  if (!value) throw new Error("This page needs <AllServersProvider>.");
  return value;
}

/** Apps on all servers, kept up to date while the page is open. */
export function useAllApps(
  active = true,
): PollState<AllApps> & { refresh: () => Promise<void> } {
  const { apps } = useAllServers();
  const state = usePoller(apps, active);
  return { ...state, refresh: apps.refresh };
}

export type ServerApproval = AllApprovals["approvals"][number];

export function useAllApprovals() {
  const { several } = useServers();
  const { approvals } = useAllServers();
  const state = usePoller(approvals, several);
  const actions = useMemo(
    () => ({
      refresh: approvals.refresh,
      /** Shows a decision at once, before the list is loaded again. */
      applyDecision: (serverId: string, decided: ApprovalRequest) =>
        approvals.update((data) => {
          const rows = data.approvals.map((row) =>
            row.serverId === serverId && row.id === decided.id ? { ...row, ...decided } : row,
          );
          return {
            ...data,
            approvals: rows,
            pendingApprovals: rows.filter((r) => r.status === "pending").length,
          };
        }),
    }),
    [approvals],
  );
  return { ...state, ...actions };
}

/** How many requests wait for the owner on all servers together. */
export function usePendingApprovals(): number {
  return useAllApprovals().data?.pendingApprovals ?? 0;
}

/** Where the main server sends alerts for all servers. */
export function useAlertSettings(needed: boolean) {
  const { alerts } = useAllServers();
  useEffect(() => {
    if (needed) void alerts.refreshIfOlderThan(ALERTS_FRESH_MS);
  }, [alerts, needed]);
  const { data, error } = usePoller(alerts, false);
  const show = useCallback(
    (settings: NotificationSettings) => alerts.update(() => settings),
    [alerts],
  );
  return { settings: data, error, refresh: alerts.refresh, show };
}

/** The newest VPSAgent version the main server knows about. */
export function useLatestVersion(): string | null {
  const { latestVersion } = useAllServers();
  useEffect(() => {
    void latestVersion.refreshIfOlderThan(VERSION_FRESH_MS);
  }, [latestVersion]);
  return usePoller(latestVersion, false).data;
}
