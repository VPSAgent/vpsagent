import { z } from "zod";
import {
  type AggregatedServerState,
  MAIN_SERVER_ID,
  type OnServer,
  type RegistryStore,
} from "@vpsagent/shared";
import { MAIN_SERVER_NAME } from "./pass-coverage.js";
import type { RelayHub } from "./relay-hub.js";

const FRESH_MS = 5_000;
const SERVER_TIMEOUT_MS = 4_000;
/** Last known answers are kept in memory only, up to this much JSON in total. */
const MAX_CACHED_BYTES = 8 * 1024 * 1024;

const Row = z.record(z.string(), z.unknown());
const LISTS = {
  apps: {
    path: "/api/apps",
    schema: z
      .object({ apps: z.array(Row).max(1_000) })
      .transform((v) => ({ rows: v.apps, pendingApprovals: 0 })),
  },
  approvals: {
    path: "/api/approvals",
    schema: z
      .object({
        approvals: z.array(Row).max(1_000),
        pendingApprovals: z.number().int().min(0).max(100_000),
      })
      .transform((v) => ({ rows: v.approvals, pendingApprovals: v.pendingApprovals })),
  },
} as const;

type ListKind = keyof typeof LISTS;
interface ListData {
  rows: Array<Record<string, unknown>>;
  pendingApprovals: number;
}

interface CacheEntry {
  data: ListData | null;
  bytes: number;
  asOf: string | null;
  /** When the last attempt finished; 0 forces a new one. */
  checkedAtMs: number;
  lastAttemptOk: boolean;
  inFlight: Promise<void> | null;
  startedAttempts: number;
  /** Newest attempt whose result is shown, so a slow old answer never replaces it. */
  shownAttempt: number;
}

/** One list for all servers, shared by every open dashboard tab. */
export class ServerDirectory {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly store: RegistryStore,
    private readonly hub: RelayHub,
  ) {
    hub.onEvent((serverId) => this.invalidate(serverId));
    hub.onConnectionChange((serverId) => this.invalidate(serverId));
  }

  /** `only` limits the answer, and the servers asked, to these server ids. */
  async listApps(local: () => Promise<object[]>, only?: ReadonlySet<string>) {
    const { rows, servers } = await this.collect(
      "apps",
      async () => ({
        rows: (await local()) as ListData["rows"],
        pendingApprovals: 0,
      }),
      only,
    );
    return { apps: rows, servers };
  }

  async listApprovals(
    local: () => { approvals: object[]; pendingApprovals: number },
  ) {
    const { rows, servers, pendingApprovals } = await this.collect(
      "approvals",
      async () => {
        const { approvals, pendingApprovals: pending } = local();
        return { rows: approvals as ListData["rows"], pendingApprovals: pending };
      },
    );
    return { approvals: rows, pendingApprovals, servers };
  }

  invalidate(serverId: string): void {
    for (const kind of Object.keys(LISTS)) {
      const entry = this.cache.get(`${kind}:${serverId}`);
      if (!entry) continue;
      entry.checkedAtMs = 0;
      entry.inFlight = null;
    }
  }

  private async collect(
    kind: ListKind,
    local: () => Promise<ListData>,
    only?: ReadonlySet<string>,
  ) {
    const managed = this.store.fleet
      .listMembers()
      .filter((m) => m.status !== "revoked" && m.relayOpenedAt !== null);
    this.forgetExcept(new Set(managed.map((m) => m.serverId)));
    const members = only ? managed.filter((m) => only.has(m.serverId)) : managed;
    const includeMain = !only || only.has(MAIN_SERVER_ID);

    const parts = await Promise.all([
      ...(includeMain
        ? [
            local().then(
              (data) => ({ state: "ok" as const, asOf: new Date().toISOString(), data }),
              () => ({ state: "unavailable" as const, asOf: null, data: null }),
            ),
          ]
        : []),
      ...members.map((m) => this.fromMember(kind, m.serverId)),
    ]);
    const names: OnServer[] = [
      ...(includeMain ? [{ serverId: MAIN_SERVER_ID, serverName: MAIN_SERVER_NAME }] : []),
      ...members.map((m) => ({ serverId: m.serverId, serverName: m.label })),
    ];
    const servers: AggregatedServerState[] = parts.map((part, i) => ({
      ...names[i]!,
      state: part.state,
      asOf: part.asOf,
    }));
    return {
      servers,
      // The server's own identity goes last so a row can never claim to be elsewhere.
      rows: parts.flatMap((part, i) =>
        (part.data?.rows ?? []).map(
          (row): Record<string, unknown> & OnServer => ({ ...row, ...names[i]! }),
        ),
      ),
      pendingApprovals: parts.reduce((sum, p) => sum + (p.data?.pendingApprovals ?? 0), 0),
    };
  }

  private async fromMember(kind: ListKind, serverId: string) {
    const key = `${kind}:${serverId}`;
    let entry = this.cache.get(key);
    if (!entry) {
      entry = {
        data: null,
        bytes: 0,
        asOf: null,
        checkedAtMs: 0,
        lastAttemptOk: false,
        inFlight: null,
        startedAttempts: 0,
        shownAttempt: 0,
      };
      this.cache.set(key, entry);
    }
    const connected = this.hub.isConnected(serverId);
    if (connected && Date.now() - entry.checkedAtMs >= FRESH_MS) {
      entry.inFlight ??= this.refresh(kind, serverId, entry);
      await entry.inFlight;
    }
    const isCurrent = connected && entry.lastAttemptOk && entry.data;
    return {
      state: isCurrent ? ("ok" as const) : entry.data ? ("stale" as const) : ("unavailable" as const),
      asOf: entry.asOf,
      data: entry.data,
    };
  }

  private refresh(kind: ListKind, serverId: string, entry: CacheEntry): Promise<void> {
    const number = (entry.startedAttempts += 1);
    const attempt: Promise<void> = this.fetchList(kind, serverId).then((result) => {
      if (number < entry.shownAttempt) return;
      entry.shownAttempt = number;
      entry.lastAttemptOk = result !== null;
      if (result) {
        entry.data = result.data;
        entry.bytes = result.bytes;
        entry.asOf = new Date().toISOString();
        this.trim(entry);
      }
      if (entry.inFlight === attempt) {
        entry.inFlight = null;
        entry.checkedAtMs = Date.now();
      }
    });
    return attempt;
  }

  private async fetchList(
    kind: ListKind,
    serverId: string,
  ): Promise<{ data: ListData; bytes: number } | null> {
    const outcome = await this.hub.send(
      serverId,
      {
        kind: "http",
        method: "GET",
        path: LISTS[kind].path,
        body: null,
        ownerConfirmed: false,
      },
      SERVER_TIMEOUT_MS,
    );
    if (outcome.kind !== "answered" || outcome.response.status !== 200) return null;
    try {
      const data = LISTS[kind].schema.parse(JSON.parse(outcome.response.body));
      return { data, bytes: outcome.response.body.length };
    } catch {
      return null;
    }
  }

  private trim(keep: CacheEntry): void {
    const byAge = [...this.cache.values()]
      .filter((e) => e.data && e !== keep)
      .sort((a, b) => (a.asOf! < b.asOf! ? -1 : 1));
    let total = keep.bytes + byAge.reduce((sum, e) => sum + e.bytes, 0);
    for (const entry of byAge) {
      if (total <= MAX_CACHED_BYTES) return;
      total -= entry.bytes;
      Object.assign(entry, { data: null, bytes: 0, asOf: null, checkedAtMs: 0 });
    }
  }

  private forgetExcept(serverIds: Set<string>): void {
    for (const key of this.cache.keys()) {
      if (!serverIds.has(key.slice(key.indexOf(":") + 1))) this.cache.delete(key);
    }
  }
}
