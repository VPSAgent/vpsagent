import { useEffect, useSyncExternalStore } from "react";
import type { Poller, PollState } from "./poller";

/** Shows what a poller has, and keeps it up to date while `active`. */
export function usePoller<T>(poller: Poller<T>, active: boolean): PollState<T> {
  useEffect(() => (active ? poller.activate() : undefined), [poller, active]);
  return useSyncExternalStore(poller.subscribe, poller.getState);
}
