import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { createApi, type ServerApi } from "../api";
import { navigate } from "./router";
import type { AppSection, PageId, SettingsSection } from "./routes";
import type { DashboardServer } from "./server-list";

interface ServerNav {
  go: (page: PageId) => void;
  openApp: (slug: string, section?: AppSection, deploymentId?: string) => void;
  newApp: () => void;
  openSettings: (section: SettingsSection) => void;
}

interface ServerScopeValue {
  server: DashboardServer;
  api: ServerApi;
  nav: ServerNav;
  /** False while the server cannot be reached: show old data, allow no changes. */
  reachable: boolean;
}

const ServerScopeContext = createContext<ServerScopeValue | null>(null);

/**
 * Everything below this belongs to one server. Render it with `key={server.id}`:
 * switching server then starts fresh, and work still running keeps the client it
 * started with.
 */
export function ServerScope({
  server,
  children,
}: {
  server: DashboardServer;
  children: ReactNode;
}) {
  const api = useMemo(() => createApi(server.id), [server.id]);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  const nav = useMemo<ServerNav>(() => {
    const scope = server.id;
    // A slow action that ends after you moved to another server must not pull you back.
    const open = (route: Parameters<typeof navigate>[0]) => {
      if (!activeRef.current) return;
      navigate(route);
      window.scrollTo({ top: 0 });
    };
    return {
      go: (page) => open({ scope, page }),
      openApp: (slug, section = "deployments", deploymentId) =>
        open({ scope, page: "apps", app: { slug, section, deploymentId } }),
      newApp: () => open({ scope, page: "apps", newApp: true }),
      openSettings: (settings) => open({ scope, page: "keys", settings }),
    };
  }, [server.id]);

  const value = useMemo(
    () => ({ server, api, nav, reachable: server.connection === "connected" }),
    [server, api, nav],
  );
  return (
    <ServerScopeContext.Provider value={value}>
      {children}
    </ServerScopeContext.Provider>
  );
}

export function useServerScope(): ServerScopeValue {
  const value = useContext(ServerScopeContext);
  if (!value) throw new Error("This page needs <ServerScope>.");
  return value;
}

/** Client for the server this page belongs to. */
export function useApi(): ServerApi {
  return useServerScope().api;
}

/** Switches off every button and field inside while the server cannot be reached. */
export function ActionGate({ children }: { children: ReactNode }) {
  const { reachable } = useServerScope();
  return (
    <fieldset disabled={!reachable} className="action-gate contents">
      {children}
    </fieldset>
  );
}
