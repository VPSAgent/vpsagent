/**
 * What a server found out about the web addresses of an app. The answer can come from a
 * managed server, so nothing in it is taken for granted.
 */

export interface AddressStatus {
  label: string;
  tone: "ok" | "warn" | "bad" | "muted";
  message: string;
}

const STATES: Record<string, Pick<AddressStatus, "label" | "tone">> = {
  working: { label: "Working", tone: "ok" },
  not_pointing: { label: "Not pointing here yet", tone: "warn" },
  tls_failed: { label: "Secure connection failed", tone: "bad" },
  unprotected: { label: "Open without a password", tone: "bad" },
};
/** The address itself is fine, but visitors only see an error. */
const APP_DOWN = { label: "App does not answer", tone: "warn" } as const;
const COULD_NOT_CHECK = { label: "Could not check", tone: "muted" } as const;
const MAX_MESSAGE_LENGTH = 400;

/** One status for each address, with the address as the key. */
export function readAddressChecks(answer: unknown): Map<string, AddressStatus> {
  const rows = (answer as { addresses?: unknown } | null)?.addresses;
  if (!Array.isArray(rows)) throw new Error("The server sent an answer that cannot be read.");
  const statuses = new Map<string, AddressStatus>();
  for (const row of rows as (Record<string, unknown> | null)[]) {
    if (typeof row?.["domain"] !== "string") continue;
    const { domain, state, reason, message } = row;
    const known = typeof state === "string" && Object.hasOwn(STATES, state) ? STATES[state] : null;
    const { label, tone } = known && reason === "app_down" ? APP_DOWN : (known ?? COULD_NOT_CHECK);
    statuses.set(domain as string, {
      label,
      tone,
      message: typeof message === "string" ? message.slice(0, MAX_MESSAGE_LENGTH) : "",
    });
  }
  return statuses;
}

/** After a save, DNS and the secure connection need a moment. Then it is up to the owner. */
export const AFTER_SAVE_MS: readonly number[] = [3_000, 15_000, 30_000, 60_000];
export const ONCE: readonly number[] = [0];

export const allWorking = (statuses: ReadonlyMap<string, AddressStatus>): boolean =>
  [...statuses.values()].every((status) => status.tone === "ok");
