import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  createMainApi,
  type AppRecord,
  type ApprovalRequest,
  type AuditEvent,
  type FleetServersOverviewResponse,
  type MainApi,
  type OverviewResponse,
} from "../api";
import { Poller, reuseUnchanged } from "../data/poller";
import { usePoller } from "../data/usePoller";
import { serverErrorMessage } from "../errors";
import { toDashboardServers, type DashboardServer } from "./server-list";

const mainApi: MainApi = createMainApi();

/**
 * Client for the main server. Use it for signing in, access keys, linking servers
 * and combined lists. Pages about one server use `useApi()` instead.
 */
export function useMainApi(): MainApi {
  return mainApi;
}

/** What was last loaded from a server, shown again while it cannot be reached. */
export interface LastKnownData {
  overview?: OverviewResponse;
  apps?: AppRecord[];
  approvals?: ApprovalRequest[];
  events?: AuditEvent[];
}

interface ServersContextValue {
  servers: DashboardServer[];
  /** True when there is more than one server. With one, nothing about servers is shown. */
  several: boolean;
  loading: boolean;
  /** Nothing is known yet: which dashboard to show depends on the first answer. */
  firstVisit: boolean;
  error: string | null;
  /** The full answer, for the Servers page. */
  overview: FleetServersOverviewResponse | null;
  refresh: () => Promise<void>;
  refreshIfOlderThan: (ageMs: number) => Promise<void>;
  getLastKnown: (serverId: string) => LastKnownData;
  remember: (serverId: string, data: LastKnownData) => void;
}

const ServersContext = createContext<ServersContextValue | null>(null);

const POLL_MS = 30_000;
/** Look more often while a server is away, so its page recovers quickly. */
const POLL_WHILE_OFFLINE_MS = 10_000;
const NO_SERVERS: FleetServersOverviewResponse["servers"] = [];

const SEVERAL_KEY = "vpsagent.several-servers";
/** Null on the first visit with this browser. */
const readSeveral = (): boolean | null => {
  try {
    const saved = window.localStorage.getItem(SEVERAL_KEY);
    return saved === null ? null : saved === "1";
  } catch {
    return null;
  }
};

/** With one server there is nothing to keep an eye on here. */
function pollInterval(data: FleetServersOverviewResponse | null): number | null {
  if (!data || data.servers.length < 2) return null;
  return toDashboardServers(data.servers).some((s) => s.connection === "offline")
    ? POLL_WHILE_OFFLINE_MS
    : POLL_MS;
}

export function ServersProvider({ children }: { children: ReactNode }) {
  const [poller] = useState(
    () =>
      new Poller<FleetServersOverviewResponse>({
        load: () => mainApi.getFleetServers({ fresh: true }),
        intervalMs: pollInterval,
        describeError: (err) => serverErrorMessage(err, "Could not load your servers."),
      }),
  );
  const { data: overview, error } = usePoller(poller, true);
  const { refresh, refreshIfOlderThan } = poller;
  const lastKnownRef = useRef(new Map<string, LastKnownData>());
  const serversRef = useRef<DashboardServer[]>([]);

  const entries = overview?.servers ?? NO_SERVERS;
  const servers = useMemo(() => {
    serversRef.current = reuseUnchanged(serversRef.current, toDashboardServers(entries));
    return serversRef.current;
  }, [entries]);

  // Until the list is here, expect what it was last time, so the right page opens at once.
  const [expectSeveral] = useState(readSeveral);
  const loaded = overview !== null;
  const several = loaded ? servers.length > 1 : expectSeveral === true;
  useEffect(() => {
    if (!loaded) return;
    try {
      window.localStorage.setItem(SEVERAL_KEY, several ? "1" : "0");
    } catch {
      // Private browsing: every visit waits for the list first.
    }
  }, [loaded, several]);
  const loading = !loaded && error === null;
  const firstVisit = loading && expectSeveral === null;

  const getLastKnown = useCallback(
    (serverId: string) => lastKnownRef.current.get(serverId) ?? {},
    [],
  );
  const remember = useCallback((serverId: string, data: LastKnownData) => {
    const known = lastKnownRef.current;
    known.set(serverId, { ...known.get(serverId), ...data });
  }, []);

  const value = useMemo(
    () => ({
      servers,
      several,
      loading,
      firstVisit,
      error,
      overview,
      refresh,
      refreshIfOlderThan,
      getLastKnown,
      remember,
    }),
    [
      servers,
      several,
      loading,
      firstVisit,
      error,
      overview,
      refresh,
      refreshIfOlderThan,
      getLastKnown,
      remember,
    ],
  );
  return <ServersContext.Provider value={value}>{children}</ServersContext.Provider>;
}

export function useServers(): ServersContextValue {
  const value = useContext(ServersContext);
  if (!value) throw new Error("useServers needs <ServersProvider>.");
  return value;
}
