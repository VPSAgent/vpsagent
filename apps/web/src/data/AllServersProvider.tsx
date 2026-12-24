import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type {
  ApprovalRequest,
  FleetInviteSafeRecord,
  FleetMemberLinkSafeRecord,
  NotificationSettings,
} from "../api";
import { serverErrorMessage } from "../errors";
import { joinRequests, unfinishedInvites, type JoinRequest } from "../servers/add-server";
import { linkForMenu } from "../servers/main-link";
import { useMainApi, useServers } from "../server/ServersProvider";
import { Poller, type PollState } from "./poller";
import {
  readableApps,
  readableApprovals,
  withDecision,
  type AllApprovals,
  type AllApps,
} from "./readable-rows";
import { usePoller } from "./usePoller";

const APPS_POLL_MS = 20_000;
const APPROVALS_POLL_MS = 15_000;
const SERVERS_FRESH_MS = 2_000;
const ALERTS_FRESH_MS = 60_000;
const VERSION_FRESH_MS = 10 * 60_000;
const MAIN_LINK_POLL_MS = 60_000;
/** While a server is being added, on this or on another device. */
const JOINING_POLL_MS = 10_000;

interface Links {
  /** To a main server above this one. */
  main: FleetMemberLinkSafeRecord | null;
  invites: FleetInviteSafeRecord[];
}

function linksPollInterval(data: Links | null): number | null {
  if (!data) return null;
  if (unfinishedInvites(data.invites, Date.now()).length > 0) return JOINING_POLL_MS;
  // The main server can block or end the connection at any time.
  return data.main ? MAIN_LINK_POLL_MS : null;
}

interface AllServersContextValue {
  apps: Poller<AllApps>;
  approvals: Poller<AllApprovals>;
  alerts: Poller<NotificationSettings>;
  latestVersion: Poller<string | null>;
  links: Poller<Links>;
}

const AllServersContext = createContext<AllServersContextValue | null>(null);

/** The combined lists, loaded once and shared by the menu and every page. */
export function AllServersProvider({ children }: { children: ReactNode }) {
  const api = useMainApi();
  const { several, refreshIfOlderThan: refreshServers } = useServers();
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
    links: new Poller<Links>({
      load: async () => {
        const { memberLink, invites } = await api.getFleetStatus({ fresh: true });
        return { main: linkForMenu(memberLink, Date.now()), invites };
      },
      intervalMs: linksPollInterval,
      describeError: (err) => serverErrorMessage(err, "Could not check the connection."),
    }),
    latestVersion: new Poller({
      load: async () => (await api.getSystemUpdateStatus()).status.latestVersion,
      intervalMs: null,
      describeError: (err) => serverErrorMessage(err, "Could not check for a new version."),
    }),
  }));

  // The number of waiting requests is always in the menu.
  usePoller(value.approvals, several);
  const { data: links } = usePoller(value.links, true);

  // A request whose codes matched is a server from then on.
  const added = links?.invites.filter((i) => i.status === "consumed").length ?? 0;
  useEffect(() => {
    if (added > 0) void refreshServers(SERVERS_FRESH_MS);
  }, [added, refreshServers]);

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
        approvals.update((data) => withDecision(data, serverId, decided)),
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

/** The connection of this very server to a main server above it. Null when there is none. */
export function useMainServerLink() {
  const { links } = useAllServers();
  const { data } = usePoller(links, false);
  const show = useCallback(
    (link: FleetMemberLinkSafeRecord | null) =>
      links.update((old) => ({ ...old, main: linkForMenu(link, Date.now()) })),
    [links],
  );
  return { link: data?.main ?? null, show };
}

const NO_INVITES: FleetInviteSafeRecord[] = [];

/** Servers that are being added, whoever started it and on whatever device. */
export function useJoinRequests(): {
  requests: JoinRequest[];
  /** Hands over a newer answer, so the menu and other pages show it at once. */
  show: (invites: FleetInviteSafeRecord[]) => void;
  refresh: () => Promise<void>;
  refreshIfOlderThan: (ageMs: number) => Promise<void>;
} {
  const { links } = useAllServers();
  const { servers } = useServers();
  const { data } = usePoller(links, false);
  const invites = data?.invites ?? NO_INVITES;
  // Redraws when the next one runs out of time.
  const [ended, setEnded] = useState(0);
  useEffect(() => {
    const ends = unfinishedInvites(invites, Date.now()).map((i) => Date.parse(i.expiresAt));
    if (ends.length === 0) return;
    const timer = window.setTimeout(
      () => setEnded((n) => n + 1),
      Math.min(...ends) - Date.now() + 50,
    );
    return () => window.clearTimeout(timer);
  }, [invites, ended]);
  const requests = useMemo(
    () => joinRequests(invites, servers, Date.now()),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `ended` asks for a fresh look at the time
    [invites, servers, ended],
  );
  const show = useCallback(
    (next: FleetInviteSafeRecord[]) => links.update((old) => ({ ...old, invites: next })),
    [links],
  );
  const { refresh, refreshIfOlderThan } = links;
  return { requests, show, refresh, refreshIfOlderThan };
}

/** The newest VPSAgent version the main server knows about. */
export function useLatestVersion(): string | null {
  const { latestVersion } = useAllServers();
  useEffect(() => {
    void latestVersion.refreshIfOlderThan(VERSION_FRESH_MS);
  }, [latestVersion]);
  return usePoller(latestVersion, false).data;
}
