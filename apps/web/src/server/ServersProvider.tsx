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
import { errorMessage } from "../errors";
import { keepUnchanged, toDashboardServers, type DashboardServer } from "./server-list";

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
  error: string | null;
  /** The full answer, for the Servers page. */
  overview: FleetServersOverviewResponse | null;
  refresh: () => Promise<void>;
  getLastKnown: (serverId: string) => LastKnownData;
  remember: (serverId: string, data: LastKnownData) => void;
}

const ServersContext = createContext<ServersContextValue | null>(null);

const POLL_MS = 30_000;
/** Look more often while a server is away, so its page recovers quickly. */
const POLL_WHILE_OFFLINE_MS = 10_000;

export function ServersProvider({ children }: { children: ReactNode }) {
  const [overview, setOverview] = useState<FleetServersOverviewResponse | null>(null);
  const [servers, setServers] = useState<DashboardServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const lastKnownRef = useRef(new Map<string, LastKnownData>());

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const res = await mainApi.getFleetServers({ fresh: true });
      if (seqRef.current !== seq) return;
      setOverview(res);
      setServers((prev) => keepUnchanged(prev, toDashboardServers(res.servers ?? [])));
      setError(null);
    } catch (err) {
      if (seqRef.current !== seq) return;
      setError(errorMessage(err, "Could not load your servers."));
    } finally {
      if (seqRef.current === seq) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const several = servers.length > 1;
  const anyOffline = servers.some((s) => s.connection === "offline");

  useEffect(() => {
    if (!several) return;
    const timer = window.setInterval(
      () => {
        if (!document.hidden) void refresh();
      },
      anyOffline ? POLL_WHILE_OFFLINE_MS : POLL_MS,
    );
    const onVisibilityChange = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [several, anyOffline, refresh]);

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
      error,
      overview,
      refresh,
      getLastKnown,
      remember,
    }),
    [servers, several, loading, error, overview, refresh, getLastKnown, remember],
  );
  return <ServersContext.Provider value={value}>{children}</ServersContext.Provider>;
}

export function useServers(): ServersContextValue {
  const value = useContext(ServersContext);
  if (!value) throw new Error("useServers needs <ServersProvider>.");
  return value;
}
