import type { DatabaseSync, StatementSync } from "node:sqlite";

export type CapacityHoldAction =
  | "deploy"
  | "rebuild"
  | "settings_increase"
  | "preview"
  | "restore"
  | "backup";

export type CapacityHoldStatus =
  | "held"
  | "dispatched"
  | "settled"
  | "released"
  | "expired"
  | "uncertain";

export interface DiskHoldDelta {
  growthMb: number;
  inodes: number;
}

export interface CapacityHoldRecord {
  id: string;
  operationId: string;
  slug: string | null;
  action: CapacityHoldAction;
  planRevision: string;
  status: CapacityHoldStatus;
  cpuMcpu: number;
  memoryMb: number;
  diskByDevice: Record<string, DiskHoldDelta>;
  requiresHeavyWork: boolean;
  committedInRegistry: boolean;
  committedCpuMcpu: number | null;
  committedMemoryMb: number | null;
  deploymentId: string | null;
  ownerProcessId: string;
  expiresAt: string;
  detail: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ActivePendingCapacitySummary {
  pendingCpuMcpu: number;
  pendingMemoryMb: number;
  /** Portion of active dispatched holds already reflected in `apps` committed limits (avoid double-counting). */
  alreadyCommittedCpuMcpu: number;
  alreadyCommittedMemoryMb: number;
  diskByDevice: Record<string, DiskHoldDelta>;
  heavyWorkActive: boolean;
  uncertainHoldCount: number;
  activeHoldCount: number;
}

export type AcquireHoldAtomicResult<TReject = unknown> =
  | { outcome: "acquired"; hold: CapacityHoldRecord; capacityRevision: number }
  | { outcome: "idempotent"; hold: CapacityHoldRecord; capacityRevision: number }
  | { outcome: "revision_changed"; currentRevision: number }
  | { outcome: "conflict"; code: "operation_conflict" | "uncertain_hold_blocking"; message: string }
  | { outcome: "rejected"; reason: TReject; capacityRevision: number };

/**
 * Atomic SQLite store for target-local capacity reservations (`capacity_holds`)
 * and monotonic `capacity_revision` tracking (PR 5).
 *
 * All admission decisions serialize inside short `BEGIN IMMEDIATE` transactions;
 * transactions are NEVER held across network, Docker, or build operations.
 */
export class AdmissionStore {
  private readonly stmts = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS capacity_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        capacity_revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      INSERT OR IGNORE INTO capacity_meta (id, capacity_revision, updated_at)
      VALUES (1, 1, '1970-01-01T00:00:00.000Z');

      CREATE TABLE IF NOT EXISTS capacity_holds (
        id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL UNIQUE,
        slug TEXT,
        action TEXT NOT NULL CHECK (action IN ('deploy', 'rebuild', 'settings_increase', 'preview', 'restore', 'backup')),
        plan_revision TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('held', 'dispatched', 'settled', 'released', 'expired', 'uncertain')),
        cpu_mcpu INTEGER NOT NULL DEFAULT 0,
        memory_mb INTEGER NOT NULL DEFAULT 0,
        disk_growth_json TEXT NOT NULL DEFAULT '{}',
        requires_heavy_work INTEGER NOT NULL DEFAULT 0,
        committed_in_registry INTEGER NOT NULL DEFAULT 0,
        committed_cpu_mcpu INTEGER,
        committed_memory_mb INTEGER,
        deployment_id TEXT,
        owner_process_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_capacity_holds_status
        ON capacity_holds (status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_capacity_holds_created
        ON capacity_holds (created_at DESC);
    `);

    const cols = this.db
      .prepare("PRAGMA table_info(capacity_holds)")
      .all() as Array<{ name?: string }>;
    const colNames = new Set(cols.map((c) => String(c.name ?? "")));
    if (!colNames.has("committed_cpu_mcpu")) {
      this.db.exec("ALTER TABLE capacity_holds ADD COLUMN committed_cpu_mcpu INTEGER;");
    }
    if (!colNames.has("committed_memory_mb")) {
      this.db.exec("ALTER TABLE capacity_holds ADD COLUMN committed_memory_mb INTEGER;");
    }
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmts.set(sql, cached);
    }
    return cached;
  }

  runInImmediateTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private mapHold(row: Record<string, unknown>): CapacityHoldRecord {
    let diskByDevice: Record<string, DiskHoldDelta> = {};
    try {
      const parsed = JSON.parse(String(row.disk_growth_json ?? "{}")) as Record<
        string,
        DiskHoldDelta
      >;
      if (parsed && typeof parsed === "object") diskByDevice = parsed;
    } catch {
      diskByDevice = {};
    }
    return {
      id: String(row.id),
      operationId: String(row.operation_id),
      slug: row.slug === null ? null : String(row.slug),
      action: String(row.action) as CapacityHoldAction,
      planRevision: String(row.plan_revision),
      status: String(row.status) as CapacityHoldStatus,
      cpuMcpu: Number(row.cpu_mcpu),
      memoryMb: Number(row.memory_mb),
      diskByDevice,
      requiresHeavyWork: Number(row.requires_heavy_work) === 1,
      committedInRegistry: Number(row.committed_in_registry) === 1,
      committedCpuMcpu:
        row.committed_cpu_mcpu === null || row.committed_cpu_mcpu === undefined
          ? null
          : Number(row.committed_cpu_mcpu),
      committedMemoryMb:
        row.committed_memory_mb === null || row.committed_memory_mb === undefined
          ? null
          : Number(row.committed_memory_mb),
      deploymentId:
        row.deployment_id === null ? null : String(row.deployment_id),
      ownerProcessId: String(row.owner_process_id),
      expiresAt: String(row.expires_at),
      detail: row.detail === null ? null : String(row.detail),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getCapacityRevision(): number {
    const row = this.stmt(
      "SELECT capacity_revision FROM capacity_meta WHERE id = 1",
    ).get() as { capacity_revision?: number } | undefined;
    return Number(row?.capacity_revision ?? 1);
  }

  private incrementRevisionLocked(nowIso: string): number {
    this.stmt(
      `UPDATE capacity_meta
       SET capacity_revision = capacity_revision + 1, updated_at = ?
       WHERE id = 1`,
    ).run(nowIso);
    return this.getCapacityRevision();
  }

  bumpCapacityRevision(nowIso = new Date().toISOString()): number {
    return this.runInImmediateTransaction(() =>
      this.incrementRevisionLocked(nowIso),
    );
  }

  getHold(id: string): CapacityHoldRecord | null {
    const row = this.stmt("SELECT * FROM capacity_holds WHERE id = ?").get(
      id,
    ) as Record<string, unknown> | undefined;
    return row ? this.mapHold(row) : null;
  }

  getHoldByOperationId(operationId: string): CapacityHoldRecord | null {
    const row = this.stmt(
      "SELECT * FROM capacity_holds WHERE operation_id = ?",
    ).get(operationId) as Record<string, unknown> | undefined;
    return row ? this.mapHold(row) : null;
  }

  private expireStaleHoldsLocked(nowIso: string): number {
    const res = this.stmt(
      `UPDATE capacity_holds
       SET status = 'expired', detail = COALESCE(detail, 'Unstarted hold expired after deadline.'), updated_at = ?
       WHERE status = 'held' AND expires_at <= ?`,
    ).run(nowIso, nowIso);
    const changes = Number(res.changes ?? 0);
    if (changes > 0) {
      this.incrementRevisionLocked(nowIso);
    }
    return changes;
  }

  expireUnstartedHolds(nowIso = new Date().toISOString()): number {
    return this.runInImmediateTransaction(() =>
      this.expireStaleHoldsLocked(nowIso),
    );
  }

  private listActiveHoldsLocked(): CapacityHoldRecord[] {
    const rows = this.stmt(
      `SELECT * FROM capacity_holds
       WHERE status IN ('held', 'dispatched', 'uncertain')
       ORDER BY created_at ASC`,
    ).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHold(r));
  }

  listActiveHolds(nowIso = new Date().toISOString()): CapacityHoldRecord[] {
    return this.runInImmediateTransaction(() => {
      this.expireStaleHoldsLocked(nowIso);
      return this.listActiveHoldsLocked();
    });
  }

  listRecentHolds(limit = 50): CapacityHoldRecord[] {
    const rows = this.stmt(
      "SELECT * FROM capacity_holds ORDER BY created_at DESC LIMIT ?",
    ).all(Math.max(1, Math.min(limit, 200))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHold(r));
  }

  private aggregatePendingLocked(
    holds: readonly CapacityHoldRecord[],
  ): ActivePendingCapacitySummary {
    let pendingCpuMcpu = 0;
    let pendingMemoryMb = 0;
    let alreadyCommittedCpuMcpu = 0;
    let alreadyCommittedMemoryMb = 0;
    let heavyWorkActive = false;
    let uncertainHoldCount = 0;
    const diskByDevice: Record<string, DiskHoldDelta> = {};

    for (const h of holds) {
      pendingCpuMcpu += h.cpuMcpu;
      pendingMemoryMb += h.memoryMb;
      if (h.committedInRegistry) {
        alreadyCommittedCpuMcpu += Math.min(
          h.cpuMcpu,
          h.committedCpuMcpu ?? h.cpuMcpu,
        );
        alreadyCommittedMemoryMb += Math.min(
          h.memoryMb,
          h.committedMemoryMb ?? h.memoryMb,
        );
      }
      if (h.requiresHeavyWork) heavyWorkActive = true;
      if (h.status === "uncertain") uncertainHoldCount += 1;
      for (const [deviceId, delta] of Object.entries(h.diskByDevice)) {
        const prev = diskByDevice[deviceId];
        if (prev) {
          prev.growthMb += delta.growthMb;
          prev.inodes += delta.inodes;
        } else {
          diskByDevice[deviceId] = {
            growthMb: delta.growthMb,
            inodes: delta.inodes,
          };
        }
      }
    }

    return {
      pendingCpuMcpu,
      pendingMemoryMb,
      alreadyCommittedCpuMcpu,
      alreadyCommittedMemoryMb,
      diskByDevice,
      heavyWorkActive,
      uncertainHoldCount,
      activeHoldCount: holds.length,
    };
  }

  /**
   * Read-only view of currently active holds (filtering out expired unstarted `held`
   * rows without acquiring SQLite's writer lock or incrementing `capacityRevision`).
   */
  listActiveHoldsReadOnly(
    nowIso = new Date().toISOString(),
  ): CapacityHoldRecord[] {
    const rows = this.stmt(
      `SELECT * FROM capacity_holds
       WHERE status IN ('dispatched', 'uncertain')
          OR (status = 'held' AND expires_at > ?)
       ORDER BY created_at ASC`,
    ).all(nowIso) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHold(r));
  }

  summarizeActivePending(
    nowIso = new Date().toISOString(),
  ): ActivePendingCapacitySummary {
    const active = this.listActiveHoldsReadOnly(nowIso);
    return this.aggregatePendingLocked(active);
  }

  /**
   * Step 2 of the target-local admission protocol:
   * Runs inside a short SQLite `BEGIN IMMEDIATE` transaction, rechecks `capacityRevision`,
   * operation idempotency, uncertain holds, and pure in-memory capacity eligibility, then
   * atomically records the hold and increments `capacityRevision`.
   */
  tryAcquireHoldAtomic<TReject>(params: {
    id: string;
    operationId: string;
    slug: string | null;
    action: CapacityHoldAction;
    planRevision: string;
    expectedRevision: number;
    cpuMcpu: number;
    memoryMb: number;
    diskByDevice: Record<string, DiskHoldDelta>;
    requiresHeavyWork: boolean;
    ownerProcessId: string;
    nowIso: string;
    expiresAt: string;
    checkEligible: (
      activePending: ActivePendingCapacitySummary,
      activeHolds: readonly CapacityHoldRecord[],
    ) => { ok: true } | { ok: false; reason: TReject };
  }): AcquireHoldAtomicResult<TReject> {
    return this.runInImmediateTransaction(() => {
      // First expire any unstarted holds past their 60s deadline
      this.expireStaleHoldsLocked(params.nowIso);

      // Idempotent operationId check
      const existingOp = this.getHoldByOperationId(params.operationId);
      if (existingOp) {
        if (existingOp.planRevision !== params.planRevision) {
          return {
            outcome: "conflict" as const,
            code: "operation_conflict" as const,
            message: `Operation "${params.operationId}" was already registered with a different plan.`,
          };
        }
        if (
          existingOp.status === "held" ||
          existingOp.status === "dispatched"
        ) {
          return {
            outcome: "idempotent" as const,
            hold: existingOp,
            capacityRevision: this.getCapacityRevision(),
          };
        }
        return {
          outcome: "conflict" as const,
          code: "operation_conflict" as const,
          message: `Operation "${params.operationId}" already ended with status "${existingOp.status}".`,
        };
      }

      // Check capacityRevision: if another job settled/acquired/expired a hold during
      // our fresh host stats read, force a fresh sample retry!
      const currentRevision = this.getCapacityRevision();
      if (currentRevision !== params.expectedRevision) {
        return {
          outcome: "revision_changed" as const,
          currentRevision,
        };
      }

      const activeHolds = this.listActiveHoldsLocked();
      // Block conflicting work if an uncertain hold remains unresolved for this slug
      // or for a heavy-work operation
      const blockingUncertain = activeHolds.find(
        (h) =>
          h.status === "uncertain" &&
          ((params.slug !== null && h.slug === params.slug) ||
            (params.requiresHeavyWork && h.requiresHeavyWork)),
      );
      if (blockingUncertain) {
        return {
          outcome: "conflict" as const,
          code: "uncertain_hold_blocking" as const,
          message: `Blocked by unresolved hold "${blockingUncertain.id}" from an interrupted operation. Reconcile holds before retrying.`,
        };
      }

      const pending = this.aggregatePendingLocked(activeHolds);
      const check = params.checkEligible(pending, activeHolds);
      if (!check.ok) {
        return {
          outcome: "rejected" as const,
          reason: check.reason,
          capacityRevision: currentRevision,
        };
      }

      this.stmt(
        `INSERT INTO capacity_holds (
          id, operation_id, slug, action, plan_revision, status,
          cpu_mcpu, memory_mb, disk_growth_json, requires_heavy_work,
          deployment_id, owner_process_id, expires_at, detail, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'held', ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?)`,
      ).run(
        params.id,
        params.operationId,
        params.slug,
        params.action,
        params.planRevision,
        Math.max(0, Math.ceil(params.cpuMcpu)),
        Math.max(0, Math.ceil(params.memoryMb)),
        JSON.stringify(params.diskByDevice),
        params.requiresHeavyWork ? 1 : 0,
        params.ownerProcessId,
        params.expiresAt,
        params.nowIso,
        params.nowIso,
      );

      const nextRevision = this.incrementRevisionLocked(params.nowIso);
      return {
        outcome: "acquired" as const,
        hold: this.getHold(params.id)!,
        capacityRevision: nextRevision,
      };
    });
  }

  /**
   * Step 3 conditional state transition: atomically binds the hold to a local deploymentId
   * ONLY if the hold is still `'held'` and before its 60s start deadline.
   * A worker whose hold expired or was released receives `false` and CANNOT start.
   */
  transitionHeldToDispatched(params: {
    holdId: string;
    deploymentId: string | null;
    /** Set true when the caller has already written the app's new CPU/RAM limits into `apps`. */
    committedInRegistry?: boolean;
    /** Exact runtime CPU mCPU now represented in `apps` (defaults to full hold cpuMcpu). */
    committedCpuMcpu?: number | null;
    /** Exact runtime RAM MiB now represented in `apps` (defaults to full hold memoryMb; excludes temporary build-only RAM). */
    committedMemoryMb?: number | null;
    nowIso?: string;
  }): boolean {
    const nowIso = params.nowIso ?? new Date().toISOString();
    return this.runInImmediateTransaction(() => {
      this.expireStaleHoldsLocked(nowIso);
      const res = this.stmt(
        `UPDATE capacity_holds
         SET status = 'dispatched',
             deployment_id = ?,
             committed_in_registry = ?,
             committed_cpu_mcpu = ?,
             committed_memory_mb = ?,
             updated_at = ?
         WHERE id = ? AND status = 'held' AND expires_at > ?`,
      ).run(
        params.deploymentId,
        params.committedInRegistry ? 1 : 0,
        params.committedInRegistry &&
          typeof params.committedCpuMcpu === "number"
          ? Math.max(0, Math.ceil(params.committedCpuMcpu))
          : null,
        params.committedInRegistry &&
          typeof params.committedMemoryMb === "number"
          ? Math.max(0, Math.ceil(params.committedMemoryMb))
          : null,
        nowIso,
        params.holdId,
        nowIso,
      );
      if (Number(res.changes ?? 0) === 1) {
        this.incrementRevisionLocked(nowIso);
        return true;
      }
      return false;
    });
  }

  refreshUnstartedHoldExpiry(params: {
    holdId: string;
    ownerProcessId: string;
    expiresAt: string;
    nowIso?: string;
  }): boolean {
    const nowIso = params.nowIso ?? new Date().toISOString();
    return this.runInImmediateTransaction(() => {
      const res = this.stmt(
        `UPDATE capacity_holds
         SET expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'held' AND owner_process_id = ? AND expires_at > ?`,
      ).run(
        params.expiresAt,
        nowIso,
        params.holdId,
        params.ownerProcessId,
        nowIso,
      );
      return Number(res.changes ?? 0) === 1;
    });
  }

  settleHold(
    holdId: string,
    detail?: string | null,
    nowIso = new Date().toISOString(),
  ): CapacityHoldRecord | null {
    return this.runInImmediateTransaction(() => {
      const res = this.stmt(
        `UPDATE capacity_holds
         SET status = 'settled', detail = COALESCE(?, detail), updated_at = ?
         WHERE id = ? AND status IN ('held', 'dispatched', 'uncertain')`,
      ).run(detail ?? null, nowIso, holdId);
      if (Number(res.changes ?? 0) === 1) {
        this.incrementRevisionLocked(nowIso);
      }
      return this.getHold(holdId);
    });
  }

  releaseHold(
    holdId: string,
    detail?: string | null,
    nowIso = new Date().toISOString(),
  ): CapacityHoldRecord | null {
    return this.runInImmediateTransaction(() => {
      const res = this.stmt(
        `UPDATE capacity_holds
         SET status = 'released', detail = COALESCE(?, detail), updated_at = ?
         WHERE id = ? AND status IN ('held', 'dispatched', 'uncertain')`,
      ).run(detail ?? null, nowIso, holdId);
      if (Number(res.changes ?? 0) === 1) {
        this.incrementRevisionLocked(nowIso);
      }
      return this.getHold(holdId);
    });
  }

  markHoldUncertain(
    holdId: string,
    detail: string,
    nowIso = new Date().toISOString(),
  ): CapacityHoldRecord | null {
    return this.runInImmediateTransaction(() => {
      const res = this.stmt(
        `UPDATE capacity_holds
         SET status = 'uncertain', detail = ?, updated_at = ?
         WHERE id = ? AND status IN ('held', 'dispatched')`,
      ).run(detail.slice(0, 240), nowIso, holdId);
      if (Number(res.changes ?? 0) === 1) {
        this.incrementRevisionLocked(nowIso);
      }
      return this.getHold(holdId);
    });
  }

  expireHold(
    holdId: string,
    detail: string,
    nowIso = new Date().toISOString(),
  ): CapacityHoldRecord | null {
    return this.runInImmediateTransaction(() => {
      const res = this.stmt(
        `UPDATE capacity_holds
         SET status = 'expired', detail = ?, updated_at = ?
         WHERE id = ? AND status = 'held'`,
      ).run(detail.slice(0, 240), nowIso, holdId);
      if (Number(res.changes ?? 0) === 1) {
        this.incrementRevisionLocked(nowIso);
      }
      return this.getHold(holdId);
    });
  }
}
