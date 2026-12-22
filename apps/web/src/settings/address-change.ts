import type { DashboardServer } from "../server/server-list";

/** Servers that would lose contact because this address stops working. */
export interface CutOff {
  /** The address that goes away, without `https://`. */
  host: string;
  names: string[];
  /** False when they probably joined with another address, but older ones may not have. */
  certain: boolean;
}

const plain = (host: string | null) => host?.trim().toLowerCase().replace(/\.$/, "") ?? "";

/**
 * Managed servers only remember the address they joined with, so taking it away cuts them
 * off. Null when nothing goes away or no other server is connected.
 */
export function findCutOff({
  oldHost,
  newHost,
  hubOrigin,
  servers,
}: {
  oldHost: string | null;
  newHost: string | null;
  /** The address in the newest join code. */
  hubOrigin: string | null;
  servers: readonly DashboardServer[];
}): CutOff | null {
  const host = plain(oldHost);
  const names = servers.filter((s) => !s.isMain).map((s) => s.name);
  if (!host || host === plain(newHost) || names.length === 0) return null;
  return { host, names, certain: hubOrigin?.toLowerCase() === `https://${host}` };
}

const MAX_NAMES = 5;

export function describeCutOff({ host, names, certain }: CutOff): string {
  const one = names.length === 1;
  const count = one ? "1 server" : `${names.length} servers`;
  const listed = names.slice(0, MAX_NAMES).join(", ");
  const more = names.length > MAX_NAMES ? ` and ${names.length - MAX_NAMES} more` : "";
  return certain
    ? `${count} will lose contact with this main server: ${listed}${more}. ${one ? "It" : "They"} joined with ${host} and cannot follow you to another address.`
    : `Up to ${count} may lose contact with this main server: ${listed}${more}. Every server that joined with ${host} cannot follow you to another address.`;
}

/** What to do about it. A server with its own password only joins again after it was let go there. */
export function afterCutOff({ names }: CutOff): string {
  return names.length === 1
    ? "Afterwards, disconnect it under “Servers” and add it again. If it has its own password, disconnect it in its own dashboard too. Its apps keep running."
    : "Afterwards, disconnect each one under “Servers” and add it again. If one has its own password, disconnect it in its own dashboard too. Their apps keep running.";
}
