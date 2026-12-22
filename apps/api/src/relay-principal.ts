import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "hono";

/**
 * Identity of an owner request that arrived over the relay. It is an object handed to
 * `app.fetch` as `env`, which the HTTP server never fills from request data, and only
 * objects created here are recognised.
 */
export interface RelayPrincipal {
  readonly ownerConfirmed: boolean;
}

const issued = new WeakSet<object>();
const AUDIT_NOTE = "from the main server's owner";
const activeRequest = new AsyncLocalStorage<string>();

export function runAsMainServerOwner<T>(
  ownerConfirmed: boolean,
  run: (env: { relayPrincipal: RelayPrincipal }) => T,
): T {
  const principal: RelayPrincipal = Object.freeze({ ownerConfirmed });
  issued.add(principal);
  return activeRequest.run(AUDIT_NOTE, () => run({ relayPrincipal: principal }));
}

export function getRelayPrincipal(c: Context): RelayPrincipal | null {
  const candidate = (c.env as { relayPrincipal?: unknown } | undefined)?.relayPrincipal;
  return typeof candidate === "object" && candidate !== null && issued.has(candidate)
    ? (candidate as RelayPrincipal)
    : null;
}

/** Audit suffix for owner actions, including background work a relayed request started. */
export const currentAuditNote = (): string | null => activeRequest.getStore() ?? null;
