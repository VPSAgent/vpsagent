import { useCallback, useEffect, useRef, useState } from "react";
import type { AuditEvent, GitCredentialRecord, SystemUpdateStatus } from "../api";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import { useServers } from "../server/ServersProvider";

/** Runs `task` when the browser is idle, so it never slows down the first paint. */
function whenIdle(task: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(task, { timeout: 150 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(task, 150);
  return () => window.clearTimeout(id);
}

/** Recent activity of the current server. */
export function useActivity({ ready, visible }: { ready: boolean; visible: boolean }) {
  const { api, server, reachable } = useServerScope();
  const { getLastKnown, remember } = useServers();
  const [events, setEvents] = useState<AuditEvent[]>(() =>
    reachable ? [] : (getLastKnown(server.id).events ?? []),
  );
  const [error, setError] = useState<string | null>(null);
  const loadedRef = useRef(false);
  const seqRef = useRef(0);

  const refresh = useCallback(
    async (query?: string) => {
      const seq = ++seqRef.current;
      loadedRef.current = true;
      try {
        const res = await api.listAudit(query);
        if (seqRef.current !== seq) return;
        setEvents(res.events);
        setError(null);
        if (!query) remember(server.id, { events: res.events });
      } catch (err) {
        if (seqRef.current !== seq) return;
        loadedRef.current = false;
        setError(errorMessage(err, "Could not load the activity."));
      }
    },
    [api, remember, server.id],
  );

  useEffect(() => {
    if (!ready || !reachable || loadedRef.current) return;
    if (visible) {
      void refresh();
      return;
    }
    return whenIdle(() => void refresh());
  }, [ready, reachable, visible, refresh]);

  return { events, error, refresh };
}

/** Saved GitHub connections of the current server. */
export function useGitCredentials({ needed }: { needed: boolean }) {
  const { api, reachable } = useServerScope();
  const [credentials, setCredentials] = useState<GitCredentialRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const loadedRef = useRef(false);

  const refresh = useCallback(async () => {
    loadedRef.current = true;
    try {
      setCredentials((await api.listGitCredentials()).credentials);
      setLoaded(true);
    } catch (err) {
      loadedRef.current = false;
      throw err;
    }
  }, [api]);

  useEffect(() => {
    if (needed && reachable && !loadedRef.current) refresh().catch(() => {});
  }, [needed, reachable, refresh]);

  return { credentials, loaded, refresh };
}

/** Whether a new VPSAgent version is ready for the current server. */
export function useUpdateStatus({ ready }: { ready: boolean }) {
  const { api, reachable } = useServerScope();
  const [status, setStatus] = useState<SystemUpdateStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const loadedRef = useRef(false);

  const refresh = useCallback(async () => {
    try {
      setStatus((await api.getSystemUpdateStatus()).status);
      setError(null);
    } catch (err) {
      loadedRef.current = false;
      setError(errorMessage(err, "Could not load the update status."));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (!ready || !reachable || loadedRef.current) return;
    return whenIdle(() => {
      loadedRef.current = true;
      void refresh();
    });
  }, [ready, reachable, refresh]);

  return { status, setStatus, error, loading, refresh };
}
