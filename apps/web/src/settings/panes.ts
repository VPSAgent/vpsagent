import { lazy } from "react";

/** Settings that are shown both for the only server and for all servers together. */
export const GithubPane = lazy(() =>
  import("./GithubPane").then((m) => ({ default: m.GithubPane })),
);
export const AlertsPane = lazy(() =>
  import("./AlertsPane").then((m) => ({ default: m.AlertsPane })),
);
export const AccountPane = lazy(() =>
  import("./AccountPane").then((m) => ({ default: m.AccountPane })),
);
