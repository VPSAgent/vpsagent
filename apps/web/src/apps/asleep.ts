import type { AppRecord } from "../api/types";

/** Stopped by VPSAgent for lack of visitors, not by a person. The next visit wakes it. */
export function isAsleep(app: Pick<AppRecord, "status" | "sleep">): boolean {
  return app.status === "stopped" && Boolean(app.sleep?.asleepSince);
}
