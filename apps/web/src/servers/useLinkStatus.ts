import { useState } from "react";
import type { FleetStatusOverviewResponse } from "../api";
import { Poller } from "../data/poller";
import { usePoller } from "../data/usePoller";
import { serverErrorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";

const POLL_MS = 3_000;

/** Servers being added and the link to a main server. Repeats only while `waiting`. */
export function useLinkStatus(waiting: (data: FleetStatusOverviewResponse) => boolean) {
  const api = useMainApi();
  const [poller] = useState(
    () =>
      new Poller<FleetStatusOverviewResponse>({
        load: () => api.getFleetStatus({ fresh: true }),
        intervalMs: POLL_MS,
        describeError: (err) => serverErrorMessage(err, "Could not check the connection."),
      }),
  );
  const { data } = poller.getState();
  // Also active before the first answer, which loads it.
  const state = usePoller(poller, data === null || waiting(data));
  return { ...state, refresh: poller.refresh };
}
