import { useCallback, useEffect, useState } from "react";
import type { AppRecord } from "../api";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import {
  AFTER_SAVE_MS,
  type AddressStatus,
  allWorking,
  ONCE,
  readAddressChecks,
} from "./address-checks";
import { appAddresses } from "./addresses";

const NONE: ReadonlyMap<string, AddressStatus> = new Map();

export interface AddressChecks {
  statuses: ReadonlyMap<string, AddressStatus>;
  checking: boolean;
  /** Why the last check did not happen. */
  problem: string | null;
  checkAgain: () => void;
  /** Checks a few times, because a new address needs a moment. */
  checkAfterSave: () => void;
}

/** Whether the saved addresses work: checked when the page opens and after a change. */
export function useAddressChecks(app: AppRecord): AddressChecks {
  const { api, reachable } = useServerScope();
  const [plan, setPlan] = useState({ delays: ONCE });
  const [statuses, setStatuses] = useState(NONE);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const { slug } = app;
  // Servers with an older version cannot check.
  const canCheck = reachable && app.passwordProtected !== undefined;
  const saved = JSON.stringify([appAddresses(app), app.extraDomains, app.passwordProtected]);

  useEffect(() => {
    setStatuses(NONE);
    setProblem(null);
    if (!canCheck || !app.domain) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;

    const check = async (index: number) => {
      setChecking(true);
      let done = false;
      try {
        const seen = readAddressChecks(await api.checkAppAddresses(slug, signal));
        if (signal.aborted) return;
        setStatuses(seen);
        setProblem(null);
        done = allWorking(seen);
      } catch (err) {
        if (signal.aborted) return;
        setStatuses(NONE);
        setProblem(errorMessage(err, "The addresses could not be checked."));
      }
      setChecking(false);
      if (!done) waitFor(index + 1);
    };
    const waitFor = (index: number) => {
      const delay = plan.delays[index];
      if (delay !== undefined) timer = window.setTimeout(() => void check(index), delay);
    };
    // Shown right away, also while the first check still waits.
    setChecking(true);
    waitFor(0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      setChecking(false);
    };
    // `saved` stands for everything about the app that changes the outcome.
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `saved` includes the address
  }, [api, slug, canCheck, saved, plan]);

  return {
    statuses,
    checking,
    problem,
    checkAgain: useCallback(() => setPlan({ delays: ONCE }), []),
    checkAfterSave: useCallback(() => setPlan({ delays: AFTER_SAVE_MS }), []),
  };
}
