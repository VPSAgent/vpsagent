import { useCallback, useEffect, useState } from "react";
import type { AppAccess, AppRecord } from "../api";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import { readAppAccess } from "./app-access";

export interface AppAccessState {
  /** Null while loading, after an error, and for servers with an older version. */
  access: AppAccess | null;
  problem: string | null;
  reload: () => void;
}

/** The password of an app and the IP address of the server it runs on. */
export function useAppAccess(app: AppRecord): AppAccessState {
  const { api, reachable } = useServerScope();
  const [access, setAccess] = useState<AppAccess | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const { slug, passwordProtected } = app;

  useEffect(() => {
    if (!reachable || passwordProtected === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    api
      .getAppAccess(slug, signal)
      .then((answer) => {
        if (signal.aborted) return;
        setAccess(readAppAccess(answer));
        setProblem(null);
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        setAccess(null);
        setProblem(errorMessage(err, "Could not load the password setting."));
      });
    return () => controller.abort();
  }, [api, slug, reachable, passwordProtected, round]);

  return { access, problem, reload: useCallback(() => setRound((n) => n + 1), []) };
}
