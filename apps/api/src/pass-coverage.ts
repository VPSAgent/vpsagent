import {
  type FleetMemberRecord,
  MAIN_SERVER_ID,
  type McpTokenRecord,
  type PassServerAccess,
  RELAY_MAX_SYNCED_PASSES,
  type RegistryStore,
} from "@vpsagent/shared";
import type { RelayHub } from "./relay-hub.js";

export const MAIN_SERVER_NAME = "Main server";
const SYNC_TIMEOUT_MS = 15_000;
const SYNC_RETRY_MS = 1_000;
const MAX_SYNC_RETRY_MS = 30_000;

export function passCovers(access: PassServerAccess, serverId: string): boolean {
  if (typeof access !== "string") return access.includes(serverId);
  return access === "all" || serverId === MAIN_SERVER_ID;
}

export interface CoveredServer {
  id: string;
  name: string;
  /** Null for the main server. */
  member: FleetMemberRecord | null;
}

/** The servers a pass can use right now, main server first. Removed servers never count. */
export function coveredServers(
  store: RegistryStore,
  token: Pick<McpTokenRecord, "serverAccess">,
): CoveredServer[] {
  const { serverAccess } = token;
  const main = passCovers(serverAccess, MAIN_SERVER_ID)
    ? [{ id: MAIN_SERVER_ID, name: MAIN_SERVER_NAME, member: null }]
    : [];
  if (serverAccess === "main") return main;
  const others = store.fleet
    .listMembers()
    .filter((m) => m.status !== "revoked" && passCovers(serverAccess, m.serverId))
    .map((member) => ({ id: member.serverId, name: member.label, member }));
  return [...main, ...others];
}

/** Why a new pass cannot have this coverage, or null when it can. */
export function checkNewPassCoverage(
  store: RegistryStore,
  input: { serverAccess: PassServerAccess; allowedSlugs: string[] },
): string | null {
  const { serverAccess } = input;
  if (store.countActiveMcpTokens() >= RELAY_MAX_SYNCED_PASSES) {
    return `You have ${RELAY_MAX_SYNCED_PASSES} active AI passes, which is the most possible. Revoke some you no longer use first.`;
  }
  if (typeof serverAccess !== "string") {
    if (serverAccess.length === 0) return "Choose at least one server for this pass.";
    const known = coveredServers(store, input);
    if (known.length !== serverAccess.length) {
      return "One of the chosen servers does not exist or was removed. Reload the page and choose again.";
    }
  }
  const coversOne =
    serverAccess === "main" || (Array.isArray(serverAccess) && serverAccess.length === 1);
  if (input.allowedSlugs.length > 0 && !coversOne) {
    return "A pass limited to certain apps must be for exactly one server, because two servers can have different apps with the same name.";
  }
  return null;
}

/**
 * Tells managed servers which passes are still valid. Losing one of these messages is safe:
 * main also checks a pass on every call, repeats the list until the server confirms it or
 * disconnects, sends it when a server connects and waits for it before every remote approval.
 * Expiry travels with the pass itself.
 */
export class PassSync {
  /** The latest round for each server that has not confirmed yet. */
  private readonly rounds = new Map<string, { timer: NodeJS.Timeout | null }>();

  constructor(
    private readonly store: RegistryStore,
    private readonly hub: RelayHub,
  ) {
    hub.onConnectionChange((serverId) => this.pushUntilConfirmed(serverId));
  }

  pushAll(): void {
    for (const { serverId } of this.store.fleet.listMembers()) {
      this.pushUntilConfirmed(serverId);
    }
  }

  private pushUntilConfirmed(serverId: string): void {
    clearTimeout(this.rounds.get(serverId)?.timer ?? undefined);
    this.rounds.delete(serverId);
    if (!this.hub.isConnected(serverId)) return;
    const round: { timer: NodeJS.Timeout | null } = { timer: null };
    this.rounds.set(serverId, round);
    const attempt = async (retryMs: number) => {
      const isConfirmed = await this.push(serverId).catch(() => false);
      // A newer round, or a lost connection, replaces this one.
      if (this.rounds.get(serverId) !== round) return;
      if (isConfirmed) {
        this.rounds.delete(serverId);
        return;
      }
      round.timer = setTimeout(
        () => void attempt(Math.min(retryMs * 2, MAX_SYNC_RETRY_MS)),
        retryMs,
      );
      round.timer.unref();
    };
    void attempt(SYNC_RETRY_MS);
  }

  /** True once the server has confirmed the list. Never sends a partial one: it would revoke the rest. */
  async push(serverId: string): Promise<boolean> {
    const activePassIds = this.store
      .listActiveMcpTokens()
      .filter((token) => passCovers(token.serverAccess, serverId))
      .map((token) => token.id);
    if (activePassIds.length > RELAY_MAX_SYNCED_PASSES) return false;
    const outcome = await this.hub.send(
      serverId,
      { kind: "sync-passes", activePassIds },
      SYNC_TIMEOUT_MS,
    );
    return outcome.kind === "answered" && outcome.response.status === 200;
  }
}
