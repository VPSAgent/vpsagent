import type { SetupState } from "../api/types";

/** Other servers and AI tools need a secure address to reach this server. */
export function hasWebAddress(setup: SetupState): boolean {
  return Boolean(
    (setup.domain && setup.httpsActive && setup.tlsStatus === "active") ||
      (setup.tailscaleDomain && setup.tailscaleServeEnabled),
  );
}
