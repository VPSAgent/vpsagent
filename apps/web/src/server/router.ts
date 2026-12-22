import { useMemo, useSyncExternalStore } from "react";
import { DEFAULT_ROUTE, formatRoute, parseRoute, type Route } from "./routes";

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

const readHash = () => window.location.hash;

/** The page currently in the address bar. Re-renders on link clicks and back/forward. */
export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, readHash);
  return useMemo(() => parseRoute(hash) ?? DEFAULT_ROUTE, [hash]);
}

export function navigate(route: Route, options?: { replace?: boolean }): void {
  const hash = formatRoute(route);
  if (hash === window.location.hash) return;
  if (options?.replace) {
    window.history.replaceState(null, "", hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  } else {
    window.location.hash = hash;
  }
}
