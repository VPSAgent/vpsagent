import crypto from "node:crypto";
import {
  type ActivePendingCapacitySummary,
  type CapacityHoldAction,
  type CapacityHoldRecord,
  type CapacityPolicy,
  DEFAULT_CAPACITY_POLICY,
  type DiskHoldDelta,
  type DiskPathRole,
  type LimitingResource,
  type RegistryStore,
  type ResolvedWorkloadRequirements,
  type RuntimeBridge,
  type RuntimeHostStatsResult,
  type ServerCapacitySnapshot,
  canonicalJson,
  evaluateServerCapacity,
  normalizeServerArch,
  sha256Base64Url,
  sumCommittedWorkloads,
} from "@vpsagent/shared";
import { FLEET_PLACEMENT_PAUSED_SETTING } from "./capacity-summary.js";
import type { RestartRecovery } from "./restart-recovery.js";
import type { TelemetryCollector } from "./telemetry.js";

export const CAPACITY_ADMISSION_ENFORCED_SETTING =
  "capacity_admission_enforced";
export const CAPACITY_HOLD_TTL_MS = 60_000;

export class CapacityAdmissionError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly limitingResource: LimitingResource | null;
  readonly reasonCodes: string[];

  constructor(
    statusCode: number,
    code: string,
    message: string,
    options?: {
      limitingResource?: LimitingResource | null;
      reasonCodes?: string[];
    },
  ) {
    super(message);
    this.name = "CapacityAdmissionError";
    this.statusCode = statusCode;
    this.code = code;
    this.limitingResource = options?.limitingResource ?? null;
    this.reasonCodes = options?.reasonCodes ?? [];
  }
}

export interface AdmissionPlanInput {
  operationId?: string | undefined;
  slug: string | null;
  action: CapacityHoldAction;
  /** Additional CPU millicores needed above already-committed limits. */
  additionalCpuMcpu: number;
  /** Additional RAM MiB needed above already-committed limits. */
  additionalMemoryMb: number;
  /** Peak disk & inode growth required per path role. */
  diskRequirements: Array<{
    role: DiskPathRole;
    peakGrowthMb: number;
    peakInodes?: number;
  }>;
  /** Whether this operation consumes the single per-VPS heavy-work slot (build/restore/backup). */
  requiresHeavyWork: boolean;
  /** Workload source type (when "git", admission verifies whether host builder enforces build limits). */
  sourceType?: "image" | "git" | undefined;
  /** Optional hook invoked right after reading fresh stats (useful in concurrency tests). */
  onAfterSampleForTest?: ((attempt: number) => void | Promise<void>) | undefined;
}

export interface AcquiredAdmissionResult {
  enforced: boolean;
  hold: CapacityHoldRecord | null;
  attempts: number;
}

export interface ReconcileSummary {
  expiredUnstarted: number;
  settledDispatched: number;
  releasedDispatched: number;
  markedUncertain: number;
}

export interface AdmissionControllerOptions {
  store: RegistryStore;
  bridge: RuntimeBridge;
  telemetryCollector?: TelemetryCollector | undefined;
  restartRecovery?: Pick<RestartRecovery, "status"> | undefined;
  policy?: Partial<CapacityPolicy> | undefined;
  processId?: string | undefined;
  nowFn?: (() => number) | undefined;
  holdTtlMs?: number | undefined;
}

function resolveDiskByDevice(
  stats: RuntimeHostStatsResult,
  reqs: AdmissionPlanInput["diskRequirements"],
): {
  diskByDevice: Record<string, DiskHoldDelta>;
  filesystems: NonNullable<ServerCapacitySnapshot["filesystems"]>;
  missingCoverage: boolean;
} {
  const filesystems: NonNullable<ServerCapacitySnapshot["filesystems"]> =
    stats.filesystems && stats.filesystems.length > 0
      ? stats.filesystems
          .filter((fs) => fs.totalMb > 0)
          .map((fs) => ({
            deviceId: fs.deviceId,
            coveredRoles: fs.coveredRoles,
            totalMb: Math.floor(fs.totalMb),
            freeMb: Math.floor(fs.freeMb),
            pendingGrowthMb: 0,
            totalInodes:
              fs.totalInodes !== null && fs.totalInodes > 0
                ? Math.floor(fs.totalInodes)
                : null,
            freeInodes:
              fs.freeInodes !== null &&
              fs.totalInodes !== null &&
              fs.totalInodes > 0
                ? Math.floor(fs.freeInodes)
                : null,
            pendingInodes: 0,
          }))
      : stats.disk.totalGb > 0
        ? [
            {
              deviceId: stats.disk.deviceId ?? "mount:root",
              // Legacy root-only stats establish only app_data; never assume docker/tmp/backup share `/`
              coveredRoles: ["app_data"],
              totalMb: Math.max(1, Math.floor(stats.disk.totalGb * 1024)),
              freeMb: Math.max(0, Math.floor(stats.disk.freeGb * 1024)),
              pendingGrowthMb: 0,
              totalInodes:
                typeof stats.disk.totalInodes === "number" &&
                stats.disk.totalInodes > 0
                  ? Math.floor(stats.disk.totalInodes)
                  : null,
              freeInodes:
                typeof stats.disk.freeInodes === "number" &&
                typeof stats.disk.totalInodes === "number" &&
                stats.disk.totalInodes > 0
                  ? Math.floor(stats.disk.freeInodes)
                  : null,
              pendingInodes: 0,
            },
          ]
        : [];

  const roleToDevice = new Map<DiskPathRole, string>();
  for (const fs of filesystems) {
    for (const role of fs.coveredRoles) {
      if (!roleToDevice.has(role)) {
        roleToDevice.set(role, fs.deviceId);
      }
    }
  }

  const diskByDevice: Record<string, DiskHoldDelta> = {};
  let missingCoverage = false;
  for (const req of reqs) {
    const dev = roleToDevice.get(req.role);
    if (!dev) {
      missingCoverage = true;
      continue;
    }
    const growthMb = Math.max(0, Math.ceil(req.peakGrowthMb));
    const inodes = Math.max(0, Math.ceil(req.peakInodes ?? 0));
    const prev = diskByDevice[dev];
    if (prev) {
      prev.growthMb += growthMb;
      prev.inodes += inodes;
    } else {
      diskByDevice[dev] = { growthMb, inodes };
    }
  }

  return { diskByDevice, filesystems, missingCoverage };
}

/**
 * Target-local capacity admission controller & startup crash reconciler (PR 5).
 *
 * Opt-in (OFF by default): when enabled, serializes capacity-increasing operations
 * across all local entry points inside short SQLite `BEGIN IMMEDIATE` transactions,
 * retries once if `capacityRevision` changed during fresh host stats sampling,
 * enforces conditional 60-second start deadlines, verifies cleanup on failure, and
 * reconciles orphaned holds cleanly on restart without blindly replaying crashed jobs.
 */
export class AdmissionController {
  private readonly store: RegistryStore;
  private readonly bridge: RuntimeBridge;
  private readonly telemetryCollector?: TelemetryCollector | undefined;
  private readonly restartRecovery?: Pick<RestartRecovery, "status"> | undefined;
  private readonly policy: CapacityPolicy;
  private readonly processId: string;
  private readonly nowFn: () => number;
  private readonly holdTtlMs: number;
  private startedTelemetryForAdmission = false;

  constructor(options: AdmissionControllerOptions) {
    this.store = options.store;
    this.bridge = options.bridge;
    this.telemetryCollector = options.telemetryCollector;
    this.restartRecovery = options.restartRecovery;
    this.policy = { ...DEFAULT_CAPACITY_POLICY, ...options.policy };
    this.processId =
      options.processId ?? `proc_${crypto.randomBytes(8).toString("hex")}`;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.holdTtlMs = Math.max(1_000, options.holdTtlMs ?? CAPACITY_HOLD_TTL_MS);
  }

  getProcessId(): string {
    return this.processId;
  }

  isEnforced(): boolean {
    return (
      this.store.getSetting<boolean>(CAPACITY_ADMISSION_ENFORCED_SETTING) === true
    );
  }

  /**
   * Enables or disables opt-in enforced local admission.
   * Refuses disabling while active/uncertain holds remain unsettled (release gate).
   */
  setEnforced(enabled: boolean): { enforced: boolean } {
    const result = this.store.admission.runInImmediateTransaction(() => {
      if (!enabled) {
        const nowIso = new Date(this.nowFn()).toISOString();
        const active = this.store.admission.listActiveHoldsReadOnly(nowIso);
        if (active.length > 0) {
          throw new CapacityAdmissionError(
            409,
            "active_holds_present",
            `Cannot disable admission while ${active.length} active or uncertain capacity hold(s) remain. Wait for running jobs or reconcile holds first.`,
          );
        }
      }
      this.store.setSetting(CAPACITY_ADMISSION_ENFORCED_SETTING, enabled);
      return { enforced: enabled };
    });
    if (enabled && this.telemetryCollector && !this.telemetryCollector.isRunning()) {
      // Keep the lightweight capacity sampler running whenever enforcement is enabled,
      // even if background telemetry polling was disabled via VPSAGENT_TELEMETRY_POLL_MS=0.
      this.telemetryCollector.start();
      this.startedTelemetryForAdmission = true;
    } else if (!enabled && this.startedTelemetryForAdmission) {
      this.telemetryCollector?.stop();
      this.startedTelemetryForAdmission = false;
    }
    return result;
  }

  ensureTelemetryRunningForEnforcement(): void {
    if (
      this.isEnforced() &&
      this.telemetryCollector &&
      !this.telemetryCollector.isRunning()
    ) {
      this.telemetryCollector.start();
      this.startedTelemetryForAdmission = true;
    }
  }

  markHoldUncertain(holdId: string | null | undefined, detail: string): void {
    if (!holdId) return;
    this.store.admission.markHoldUncertain(
      holdId,
      detail,
      new Date(this.nowFn()).toISOString(),
    );
  }

  getStatus() {
    const nowIso = new Date(this.nowFn()).toISOString();
    const activeHolds = this.store.admission.listActiveHolds(nowIso);
    const pending = this.store.admission.summarizeActivePending(nowIso);
    return {
      enforced: this.isEnforced(),
      capacityRevision: this.store.admission.getCapacityRevision(),
      activeHolds,
      pending,
    };
  }

  private buildSnapshotForAdmission(params: {
    stats: RuntimeHostStatsResult;
    filesystems: NonNullable<ServerCapacitySnapshot["filesystems"]>;
    pending: ActivePendingCapacitySummary;
    nowMs: number;
  }): ServerCapacitySnapshot {
    const { stats, filesystems, pending, nowMs } = params;
    const { metrics } = stats;
    const apps = this.store.listApps();
    const committed = sumCommittedWorkloads(apps);

    const restartPhase = this.restartRecovery?.status()?.phase ?? null;
    const placementPaused =
      this.store.getSetting<boolean>(FLEET_PLACEMENT_PAUSED_SETTING) === true;

    let operationalState: ServerCapacitySnapshot["operationalState"] = "active";
    if (restartPhase === "scheduled" || restartPhase === "uncertain") {
      operationalState = "rebooting";
    } else if (restartPhase === "checking") {
      operationalState = "recovering";
    } else if (placementPaused) {
      operationalState = "paused";
    }

    const collectedMs = Date.parse(metrics.collectedAt);
    const sampleAgeSeconds = Number.isFinite(collectedMs)
      ? Math.max(0, (nowMs - collectedMs) / 1000)
      : null;

    const hasMeasuredCpu =
      typeof metrics.cpuUsagePercent === "number" &&
      Number.isFinite(metrics.cpuUsagePercent);

    // When a TelemetryCollector is attached (all production servers), feed the fresh
    // reading into its 1-minute window and require real warmed-up CPU telemetry
    // instead of trusting a single instant CPU reading.
    let cpuWarmupComplete = hasMeasuredCpu;
    let avgUtilization1mPercent: number | null = hasMeasuredCpu
      ? metrics.cpuUsagePercent!
      : null;
    if (this.telemetryCollector) {
      this.telemetryCollector.recordFromStats(stats, { nowMs });
      const rawTelemetry = this.telemetryCollector.getRawCapacityTelemetry(nowMs);
      cpuWarmupComplete = rawTelemetry.cpuWarmupComplete;
      avgUtilization1mPercent = rawTelemetry.avgCpu1mPercent;
    }

    const filesystemsWithPending = filesystems.map((fs) => {
      const holdDelta = pending.diskByDevice[fs.deviceId];
      return {
        ...fs,
        pendingGrowthMb: holdDelta?.growthMb ?? 0,
        pendingInodes: holdDelta?.inodes ?? 0,
      };
    });

    return {
      serverId: "local-admission",
      operationalState,
      arch: normalizeServerArch(metrics.platform),
      sampleAgeSeconds,
      receivedAgeSeconds: 0,
      cpuWarmupComplete,
      heavyWorkActive: pending.heavyWorkActive,
      cpu: {
        cores: Math.max(1, Math.floor(metrics.cpuCount)),
        committedMcpu: Math.max(
          0,
          committed.cpuMcpu - pending.alreadyCommittedCpuMcpu,
        ),
        pendingMcpu: pending.pendingCpuMcpu,
        avgUtilization1mPercent,
      },
      memory: {
        totalMb: Math.max(1, Math.floor(metrics.memoryTotalMb)),
        availableMb:
          typeof metrics.memoryAvailableMb === "number" &&
          Number.isFinite(metrics.memoryAvailableMb)
            ? Math.max(0, Math.floor(metrics.memoryAvailableMb))
            : null,
        committedMb: Math.max(
          0,
          committed.memoryMb - pending.alreadyCommittedMemoryMb,
        ),
        pendingMb: pending.pendingMemoryMb,
      },
      filesystems: filesystemsWithPending,
      pressure: {
        swapTotalMb:
          typeof metrics.swapTotalMb === "number" ? metrics.swapTotalMb : null,
        swapUsedMb:
          typeof metrics.swapUsedMb === "number" ? metrics.swapUsedMb : null,
        swapUsagePercent:
          typeof metrics.swapUsagePercent === "number"
            ? metrics.swapUsagePercent
            : null,
        cpuStealPercent: metrics.cpuBreakdown?.stealPercent ?? null,
        cpuIowaitPercent: metrics.cpuBreakdown?.iowaitPercent ?? null,
        memoryPsiSomeAvg60: metrics.pressure?.memory?.someAvg60 ?? null,
        memoryPsiFullAvg60: metrics.pressure?.memory?.fullAvg60 ?? null,
        ioPsiSomeAvg60: metrics.pressure?.io?.someAvg60 ?? null,
      },
    };
  }

  private evaluatePlanAgainstSnapshot(
    snapshot: ServerCapacitySnapshot,
    plan: AdmissionPlanInput,
    buildResourceLimitsSupported?: boolean,
  ): {
    ok: true;
  } | {
    ok: false;
    message: string;
    limitingResource: LimitingResource | null;
    reasonCodes: string[];
  } {
    // Pass exact resolved totals directly to PR 1's evaluator without re-validating
    // per-app min/max bounds (allows +10 mCPU / +16 MiB settings increases AND
    // valid aggregate limits like 64-core app + Postgres).
    const checkCpuMcpu = Math.max(0, Math.ceil(plan.additionalCpuMcpu));
    const checkMemoryMb = Math.max(0, Math.ceil(plan.additionalMemoryMb));
    const isGitSource = plan.sourceType === "git";
    const resolvedWorkload: ResolvedWorkloadRequirements = {
      sourceType: isGitSource ? "git" : "image",
      template: null,
      appCpuMcpu: checkCpuMcpu,
      appMemoryMb: checkMemoryMb,
      companionCpuMcpu: 0,
      companionMemoryMb: 0,
      totalCpuMcpu: checkCpuMcpu,
      totalMemoryMb: checkMemoryMb,
      shmSizeMb: null,
      companions: [],
      requiredArch: null,
      requiresHeavyWork: plan.requiresHeavyWork,
      gitBuildBounded: isGitSource ? buildResourceLimitsSupported === true : true,
      diskRequirements: plan.diskRequirements.map((d) => ({
        role: d.role,
        peakGrowthMb: Math.max(0, Math.ceil(d.peakGrowthMb)),
        peakInodes: Math.max(0, Math.ceil(d.peakInodes ?? 0)),
      })),
      limitsUnknown: false,
    };

    const evalRes = evaluateServerCapacity(snapshot, resolvedWorkload, this.policy);
    const relevantReasons = evalRes.reasons.filter((r) => {
      if (r.severity === "warn") return false;
      if (checkCpuMcpu === 0 && r.code === "cpu_insufficient") return false;
      if (checkMemoryMb === 0 && r.code === "ram_insufficient") return false;
      return true;
    });
    if (relevantReasons.length === 0) {
      return { ok: true };
    }
    return {
      ok: false,
      message: relevantReasons.map((r) => r.message).join(" "),
      limitingResource:
        relevantReasons.find((r) => r.resource)?.resource ??
        evalRes.limitingResource,
      reasonCodes: relevantReasons.map((r) => r.code),
    };
  }

  /**
   * Steps 1 & 2 of target-local admission:
   * Notes `capacityRevision`, reads fresh local host stats, then atomically verifies
   * and records a 60s hold inside SQLite `BEGIN IMMEDIATE`. Retries once from step 1
   * if `capacityRevision` changed during sampling (e.g. a disk hold settled mid-sample).
   */
  async acquireAdmission(
    plan: AdmissionPlanInput,
  ): Promise<AcquiredAdmissionResult> {
    if (!this.isEnforced()) {
      return { enforced: false, hold: null, attempts: 0 };
    }

    const operationId = plan.operationId ?? `op_${crypto.randomUUID()}`;
    const planRevision = sha256Base64Url(
      canonicalJson({
        slug: plan.slug,
        action: plan.action,
        cpu: Math.ceil(plan.additionalCpuMcpu),
        mem: Math.ceil(plan.additionalMemoryMb),
        disk: plan.diskRequirements,
        heavy: plan.requiresHeavyWork,
      }),
    );

    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // Step 1: note capacityRevision BEFORE sampling fresh host stats
      const expectedRevision = this.store.admission.getCapacityRevision();

      let stats: RuntimeHostStatsResult;
      try {
        stats = await this.bridge.getHostStats();
      } catch {
        throw new CapacityAdmissionError(
          503,
          "stats_unavailable",
          "Could not read fresh host capacity metrics from the Runtime Bridge.",
          { reasonCodes: ["metrics_unavailable"] },
        );
      }
      this.telemetryCollector?.recordFromStats(stats, { nowMs: this.nowFn() });

      if (plan.onAfterSampleForTest) {
        await plan.onAfterSampleForTest(attempt);
      }

      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();

      // Auto-release any previously uncertain backup/restore holds that the host
      // Runtime Bridge now confirms are no longer running, so completed background
      // jobs never leave heavy work blocked after an API restart.
      let effectiveExpectedRevision = expectedRevision;
      if (Array.isArray(stats.activeHeavyJobs)) {
        let clearedCount = 0;
        for (const hold of this.store.admission.listActiveHoldsReadOnly(nowIso)) {
          if (
            hold.status === "uncertain" &&
            (hold.action === "backup" || hold.action === "restore")
          ) {
            const stillRunning = stats.activeHeavyJobs.some(
              (job) => job.action === hold.action && job.slug === hold.slug,
            );
            if (!stillRunning) {
              const released = this.store.admission.releaseHold(
                hold.id,
                `Auto-released ${hold.action} hold: host Runtime Bridge confirmed job is no longer running.`,
                nowIso,
              );
              if (released) {
                clearedCount += 1;
              }
            }
          }
        }
        // Only account for the revisions incremented by our own releases above so
        // any concurrent disk hold settling during sampling still triggers a fresh retry.
        effectiveExpectedRevision = expectedRevision + clearedCount;
      }

      const expiresAt = new Date(nowMs + this.holdTtlMs).toISOString();
      const { diskByDevice, filesystems, missingCoverage } =
        resolveDiskByDevice(stats, plan.diskRequirements);

      if (missingCoverage) {
        throw new CapacityAdmissionError(
          409,
          "mount_coverage_incomplete",
          "Host disk readings do not cover all required filesystem paths for this operation.",
          { limitingResource: "disk", reasonCodes: ["mount_coverage_incomplete"] },
        );
      }

      // Step 2: short SQLite BEGIN IMMEDIATE check + atomic hold insert
      const result = this.store.admission.tryAcquireHoldAtomic<{
        disabled?: boolean;
        message: string;
        limitingResource: LimitingResource | null;
        reasonCodes: string[];
      }>({
        id: `hold_${crypto.randomUUID()}`,
        operationId,
        slug: plan.slug,
        action: plan.action,
        planRevision,
        expectedRevision: effectiveExpectedRevision,
        cpuMcpu: plan.additionalCpuMcpu,
        memoryMb: plan.additionalMemoryMb,
        diskByDevice,
        requiresHeavyWork: plan.requiresHeavyWork,
        ownerProcessId: this.processId,
        nowIso,
        expiresAt,
        checkEligible: (activePending) => {
          // Recheck enforcement inside the BEGIN IMMEDIATE transaction so disabling
          // admission while sampling host stats cannot leave a stray hold behind.
          if (!this.isEnforced()) {
            return {
              ok: false,
              reason: {
                disabled: true,
                message: "Admission disabled.",
                limitingResource: null,
                reasonCodes: [],
              },
            };
          }
          const snapshot = this.buildSnapshotForAdmission({
            stats,
            filesystems,
            pending: activePending,
            nowMs,
          });
          const check = this.evaluatePlanAgainstSnapshot(
            snapshot,
            plan,
            stats.buildResourceLimitsSupported,
          );
          if (check.ok) return { ok: true };
          return {
            ok: false,
            reason: {
              message: check.message,
              limitingResource: check.limitingResource,
              reasonCodes: check.reasonCodes,
            },
          };
        },
      });

      if (result.outcome === "acquired" || result.outcome === "idempotent") {
        return { enforced: true, hold: result.hold, attempts: attempt };
      }
      if (result.outcome === "rejected" && result.reason.disabled) {
        return { enforced: false, hold: null, attempts: attempt };
      }
      if (result.outcome === "revision_changed") {
        if (attempt < maxAttempts) {
          continue; // Retry once from step 1 with fresh host stats!
        }
        throw new CapacityAdmissionError(
          409,
          "capacity_busy",
          "Another deployment or backup updated server capacity while checking headroom. Please retry shortly.",
        );
      }
      if (result.outcome === "conflict") {
        throw new CapacityAdmissionError(409, result.code, result.message);
      }
      throw new CapacityAdmissionError(
        409,
        "capacity_rejected",
        `Not enough server capacity: ${result.reason.message}`,
        {
          limitingResource: result.reason.limitingResource,
          reasonCodes: result.reason.reasonCodes,
        },
      );
    }

    throw new CapacityAdmissionError(
      409,
      "capacity_busy",
      "Server capacity is busy; retry shortly.",
    );
  }

  /**
   * Re-reads live host pressure outside any DB transaction for an already-acquired
   * unstarted hold BEFORE any files, registry rows, or env vars are mutated.
   * Releases the unstarted hold and throws `CapacityAdmissionError` if pressure/state
   * is no longer safe.
   */
  async recheckLivePressureForHold(holdId: string): Promise<void> {
    let stats: RuntimeHostStatsResult;
    try {
      stats = await this.bridge.getHostStats();
    } catch {
      this.store.admission.releaseHold(
        holdId,
        "Cancelled before start: could not recheck host pressure via Runtime Bridge.",
        new Date(this.nowFn()).toISOString(),
      );
      throw new CapacityAdmissionError(
        503,
        "metrics_unavailable",
        "Could not recheck host pressure before starting operation.",
      );
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const pending = this.store.admission.summarizeActivePending(nowIso);
    const { filesystems } = resolveDiskByDevice(stats, []);
    const snapshot = this.buildSnapshotForAdmission({
      stats,
      filesystems,
      pending,
      nowMs,
    });
    const pressureEval = this.evaluatePlanAgainstSnapshot(snapshot, {
      slug: null,
      action: "deploy",
      additionalCpuMcpu: 0,
      additionalMemoryMb: 0,
      diskRequirements: [],
      requiresHeavyWork: false,
    });
    if (!pressureEval.ok) {
      this.store.admission.releaseHold(
        holdId,
        `Cancelled before start due to host pressure/state: ${pressureEval.message}`,
        nowIso,
      );
      throw new CapacityAdmissionError(
        409,
        "host_pressure_high",
        `Host pressure/state changed before start: ${pressureEval.message}`,
        {
          limitingResource: pressureEval.limitingResource,
          reasonCodes: pressureEval.reasonCodes,
        },
      );
    }
  }

  refreshUnstartedHold(holdId: string): boolean {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.holdTtlMs).toISOString();
    return this.store.admission.refreshUnstartedHoldExpiry({
      holdId,
      ownerProcessId: this.processId,
      expiresAt,
      nowIso,
    });
  }

  /**
   * Step 3 (with live pressure recheck): Reads fresh host pressure outside any DB
   * transaction immediately before dispatching; if pressure is now critical, releases
   * the unstarted hold and refuses to start. Then performs the conditional
   * `'held' -> 'dispatched'` transition (still enforcing the 60s start deadline).
   */
  async dispatchHoldWithPressureRecheck(
    holdId: string,
    deploymentId: string | null,
    options?: {
      committedInRegistry?: boolean;
      committedCpuMcpu?: number | null;
      committedMemoryMb?: number | null;
    },
  ): Promise<void> {
    await this.recheckLivePressureForHold(holdId);
    this.dispatchHold(holdId, deploymentId, options);
  }

  /**
   * Step 3: Rechecks local operational state & start deadline immediately before starting,
   * atomically transitioning `'held' -> 'dispatched'` bound to `deploymentId`.
   * Throws `CapacityAdmissionError(409, 'hold_expired')` if the worker lost its hold.
   */
  dispatchHold(
    holdId: string,
    deploymentId: string | null,
    options?: {
      committedInRegistry?: boolean;
      committedCpuMcpu?: number | null;
      committedMemoryMb?: number | null;
    },
  ): void {
    const restartPhase = this.restartRecovery?.status()?.phase ?? null;
    if (
      restartPhase === "scheduled" ||
      restartPhase === "uncertain" ||
      restartPhase === "checking"
    ) {
      this.store.admission.releaseHold(
        holdId,
        "Cancelled before start because server is rebooting or recovering.",
        new Date(this.nowFn()).toISOString(),
      );
      throw new CapacityAdmissionError(
        409,
        "server_rebooting",
        "Server entered reboot/recovery before operation could start.",
      );
    }

    const transitioned = this.store.admission.transitionHeldToDispatched({
      holdId,
      deploymentId,
      ...(options?.committedInRegistry !== undefined
        ? { committedInRegistry: options.committedInRegistry }
        : {}),
      ...(options?.committedCpuMcpu !== undefined
        ? { committedCpuMcpu: options.committedCpuMcpu }
        : {}),
      ...(options?.committedMemoryMb !== undefined
        ? { committedMemoryMb: options.committedMemoryMb }
        : {}),
      nowIso: new Date(this.nowFn()).toISOString(),
    });
    if (!transitioned) {
      throw new CapacityAdmissionError(
        409,
        "hold_expired",
        "Capacity reservation expired or was lost before start; operation aborted safely.",
      );
    }
  }

  /**
   * Step 4 (success): Settles the hold against actual committed app records.
   */
  settleAfterSuccess(holdId: string | null | undefined, detail?: string): void {
    if (!holdId) return;
    this.store.admission.settleHold(
      holdId,
      detail ?? "Settled after successful completion.",
      new Date(this.nowFn()).toISOString(),
    );
  }

  /**
   * Step 4 (failure): Verifies cleanup before releasing a failed hold.
   * For a brand-new failed deploy (`existedBefore === false`), checks live container status;
   * if a container is still running or cleanup cannot be verified, retains hold as `'uncertain'`
   * to block conflicting work until reconciled.
   */
  async releaseAfterFailure(
    holdId: string | null | undefined,
    options?: {
      slug?: string | null;
      existedBefore?: boolean;
      detail?: string;
    },
  ): Promise<void> {
    if (!holdId) return;
    const nowIso = new Date(this.nowFn()).toISOString();
    const slug = options?.slug ?? null;

    if (slug && options?.existedBefore === false) {
      try {
        const statuses = await this.bridge.getStatuses([slug]);
        const liveStatus = statuses[slug];
        if (liveStatus === "running" || liveStatus === "error") {
          this.store.admission.markHoldUncertain(
            holdId,
            liveStatus === "running"
              ? `Failed new deploy for "${slug}" still reports a running container; blocking conflicting work until reconciled.`
              : `Docker status for failed deploy "${slug}" is indeterminate ("error"); blocking conflicting work until cleanup is confirmed.`,
            nowIso,
          );
          return;
        }
      } catch {
        this.store.admission.markHoldUncertain(
          holdId,
          `Could not verify cleanup for failed deploy "${slug}" (bridge unreachable).`,
          nowIso,
        );
        return;
      }
    }

    this.store.admission.releaseHold(
      holdId,
      options?.detail ?? "Released after verified failure cleanup.",
      nowIso,
    );
  }

  /**
   * Startup crash reconciliation: resolves holds left behind by a previous crashed process
   * against local deployment records and live Runtime Bridge state without ever blindly
   * replaying an interrupted operation.
   */
  async reconcileOnStartup(): Promise<ReconcileSummary> {
    const nowIso = new Date(this.nowFn()).toISOString();
    const summary: ReconcileSummary = {
      expiredUnstarted: 0,
      settledDispatched: 0,
      releasedDispatched: 0,
      markedUncertain: 0,
    };

    summary.expiredUnstarted += this.store.admission.expireUnstartedHolds(nowIso);
    const activeHolds = this.store.admission.listActiveHolds(nowIso);

    // Query host active heavy jobs once when any backup/restore hold needs reconciliation.
    const needsHostHeavyJobCheck = activeHolds.some(
      (h) =>
        (h.ownerProcessId !== this.processId || h.status === "uncertain") &&
        h.status !== "held" &&
        (!h.slug || h.action === "backup" || h.action === "restore"),
    );
    const hostStatsForReconcile = needsHostHeavyJobCheck
      ? await this.bridge.getHostStats().catch(() => null)
      : null;

    for (const hold of activeHolds) {
      // Skip holds owned by the currently running live process (unless already uncertain)
      if (
        hold.ownerProcessId === this.processId &&
        hold.status !== "uncertain"
      ) {
        continue;
      }

      // 1. Crash BEFORE dispatch: unstarted hold left by dead process -> expire cleanly
      if (hold.status === "held") {
        this.store.admission.expireHold(
          hold.id,
          "Expired unstarted reservation after server restart.",
          nowIso,
        );
        summary.expiredUnstarted += 1;
        continue;
      }

      // 2. Crash AFTER dispatch (or previously uncertain): reconcile with deployment + runtime state
      const deployment = hold.deploymentId
        ? this.store.getDeployment(hold.deploymentId)
        : null;

      if (deployment?.status === "succeeded") {
        this.store.admission.settleHold(
          hold.id,
          "Settled on startup: bound deployment already succeeded.",
          nowIso,
        );
        summary.settledDispatched += 1;
        continue;
      }

      // Backup and restore holds execute inside the host Runtime Bridge process.
      // Check live host activeHeavyJobs before releasing so an active host archive/restore
      // never loses its exclusive slot, while a finished/absent job clears cleanly.
      if (!hold.slug || hold.action === "backup" || hold.action === "restore") {
        const reportedJobs = hostStatsForReconcile?.activeHeavyJobs;
        if (Array.isArray(reportedJobs)) {
          const stillActiveOnHost = reportedJobs.some(
            (job) => job.action === hold.action && job.slug === hold.slug,
          );
          if (stillActiveOnHost) {
            this.store.admission.markHoldUncertain(
              hold.id,
              `Retained ${hold.action} hold on startup: host Runtime Bridge reports ${hold.action}${hold.slug ? ` for "${hold.slug}"` : ""} is still in progress.`,
              nowIso,
            );
            summary.markedUncertain += 1;
            continue;
          }
          this.store.admission.releaseHold(
            hold.id,
            `Released ${hold.action} hold on startup: host Runtime Bridge confirmed ${hold.action}${hold.slug ? ` for "${hold.slug}"` : ""} is no longer running.`,
            nowIso,
          );
          summary.releasedDispatched += 1;
          continue;
        }
        // Fallback when bridge is unreachable or predates activeHeavyJobs reporting:
        if (!hostStatsForReconcile || hold.action === "restore") {
          this.store.admission.markHoldUncertain(
            hold.id,
            `Retained ${hold.action} hold on startup: could not confirm terminal host status${hold.slug ? ` for "${hold.slug}"` : ""}.`,
            nowIso,
          );
          summary.markedUncertain += 1;
          continue;
        }
        this.store.admission.releaseHold(
          hold.id,
          `Released interrupted ${hold.action} hold${hold.slug ? ` for "${hold.slug}"` : ""} on startup.`,
          nowIso,
        );
        summary.releasedDispatched += 1;
        continue;
      }

      // Check live container state via Runtime Bridge
      let liveStatus: string | undefined;
      try {
        const statuses = await this.bridge.getStatuses([hold.slug]);
        liveStatus = statuses[hold.slug];
      } catch {
        this.store.admission.markHoldUncertain(
          hold.id,
          `Retained hold on startup: Runtime Bridge unreachable to inspect "${hold.slug}".`,
          nowIso,
        );
        summary.markedUncertain += 1;
        continue;
      }

      if (liveStatus === "error") {
        // Indeterminate Docker status ("error") is NOT proof of cleanup!
        this.store.admission.markHoldUncertain(
          hold.id,
          `Retained hold on startup: Docker status for "${hold.slug}" is indeterminate ("error").`,
          nowIso,
        );
        summary.markedUncertain += 1;
      } else if (liveStatus === "running") {
        // For rebuilds/updates/restores AND re-deploys of an existing app, a running
        // container under the same slug may be the PRIOR revision still running — never
        // falsely mark an interrupted deploy/rebuild succeeded without proof!
        const app = this.store.getApp(hold.slug);
        const hasPriorDeploymentHistory =
          Boolean(app?.rollbackAvailable) ||
          this.store
            .listDeployments({ slug: hold.slug, limit: 5 })
            .some((d) => d.id !== hold.deploymentId);
        if (
          hold.action === "rebuild" ||
          hold.action === "settings_increase" ||
          hasPriorDeploymentHistory
        ) {
          this.store.admission.markHoldUncertain(
            hold.id,
            `Retained ${hold.action} hold on startup: "${hold.slug}" is running, but cannot confirm whether it is the new or prior revision.`,
            nowIso,
          );
          summary.markedUncertain += 1;
          continue;
        }
        // Brand-new first deploy actually started before crash — reconcile without replaying!
        if (app && app.status !== "running") {
          this.store.updateAppStatus(hold.slug, "running");
        }
        if (deployment && deployment.status !== "failed") {
          this.store.updateDeployment(deployment.id, {
            status: "succeeded",
            phaseDetail: "Reconciled running app after server restart.",
          });
        }
        this.store.admission.settleHold(
          hold.id,
          `Settled on startup: "${hold.slug}" confirmed running.`,
          nowIso,
        );
        summary.settledDispatched += 1;
      } else {
        // Container is stopped or absent -> mark interrupted deployment failed & release hold
        if (deployment && deployment.status !== "failed") {
          this.store.updateDeployment(deployment.id, {
            status: "failed",
            phaseDetail: "Interrupted by server restart before completion.",
            error: "Interrupted by server restart; not automatically replayed.",
          });
        }
        const app = this.store.getApp(hold.slug);
        if (app && (app.status === "provisioning" || app.status === "building")) {
          this.store.updateAppStatus(hold.slug, "error");
        }
        this.store.admission.releaseHold(
          hold.id,
          `Released on startup: "${hold.slug}" confirmed not running.`,
          nowIso,
        );
        summary.releasedDispatched += 1;
      }
    }

    return summary;
  }
}
