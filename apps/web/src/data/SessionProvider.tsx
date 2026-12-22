import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  computeServerTimeOffsetMs,
  isMcpTokenActive,
  msUntilNextTokenExpiry,
  type McpSnippets,
  type McpTokenRecord,
  type SessionInfo,
} from "../api";
import { useMainApi } from "../server/ServersProvider";

interface SessionContextValue {
  session: SessionInfo;
  refreshSession: () => Promise<void>;
  signOut: () => Promise<void>;
  /** Starts again from the sign-in check, for example after "Sign out all devices". */
  reload: () => Promise<void>;
  keys: AccessKeys;
}

/** AI access keys. They live on the main server only. */
export interface AccessKeys {
  tokens: McpTokenRecord[];
  snippets: McpSnippets | null;
  serverTimeOffsetMs: number;
  hostAdminEnabled: boolean;
  activeCount: number;
  loaded: boolean;
  refresh: () => Promise<void>;
  /** The overview answer already contains the number of active keys. */
  reportActiveCount: (count: number) => void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

function useAccessKeysState(): AccessKeys {
  const api = useMainApi();
  const [tokens, setTokens] = useState<McpTokenRecord[]>([]);
  const [snippets, setSnippets] = useState<McpSnippets | null>(null);
  const [serverTimeOffsetMs, setServerTimeOffsetMs] = useState(0);
  const [hostAdminEnabled, setHostAdminEnabled] = useState(false);
  const [activeCount, setActiveCount] = useState(0);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    const [toks, snips] = await Promise.all([api.listTokens(), api.getSnippets()]);
    const offsetMs = computeServerTimeOffsetMs(toks.serverNow);
    setServerTimeOffsetMs(offsetMs);
    setTokens(toks.tokens);
    setHostAdminEnabled(toks.hostAdminEnabled === true);
    setActiveCount(toks.tokens.filter((t) => isMcpTokenActive(t, offsetMs)).length);
    setSnippets(snips);
    setLoaded(true);
  }, [api]);

  // Count again at the moment the next temporary key expires.
  useEffect(() => {
    let timer: number | undefined;
    const scheduleExpiry = () => {
      const waitMs = msUntilNextTokenExpiry(tokens, serverTimeOffsetMs);
      if (waitMs === null) return;
      timer = window.setTimeout(() => {
        setActiveCount(
          tokens.filter((t) => isMcpTokenActive(t, serverTimeOffsetMs)).length,
        );
        scheduleExpiry();
      }, waitMs);
    };
    scheduleExpiry();
    return () => window.clearTimeout(timer);
  }, [tokens, serverTimeOffsetMs]);

  return useMemo(
    () => ({
      tokens,
      snippets,
      serverTimeOffsetMs,
      hostAdminEnabled,
      activeCount,
      loaded,
      refresh,
      reportActiveCount: setActiveCount,
    }),
    [tokens, snippets, serverTimeOffsetMs, hostAdminEnabled, activeCount, loaded, refresh],
  );
}

export function SessionProvider({
  session,
  onSession,
  onReload,
  children,
}: {
  session: SessionInfo;
  onSession: (session: SessionInfo) => void;
  onReload: () => Promise<void>;
  children: ReactNode;
}) {
  const api = useMainApi();
  const keys = useAccessKeysState();

  const refreshSession = useCallback(async () => {
    onSession(await api.getSession());
  }, [api, onSession]);

  const signOut = useCallback(async () => {
    await api.logout();
    await onReload();
  }, [api, onReload]);

  const value = useMemo(
    () => ({ session, refreshSession, signOut, reload: onReload, keys }),
    [session, refreshSession, signOut, onReload, keys],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession needs <SessionProvider>.");
  return value;
}
