import {
  type CapacityPolicy,
  DEFAULT_APP_CPU_LIMIT,
  DEFAULT_APP_MEMORY_LIMIT_MB,
  DEFAULT_CAPACITY_POLICY,
  type RegistryStore,
  type ServerCapacitySnapshot,
  type ServerOperationalState,
  type ServerPlacementEvaluation,
  type ServerRoomSummary,
  evaluateServerCapacity,
  normalizeServerArch,
  sumCommittedWorkloads,
} from "@vpsagent/shared";
import type { RestartRecovery } from "./restart-recovery.js";
import type { TelemetryCollector } from "./telemetry.js";

export const LOCAL_SERVER_ID = "local-self";
export const FLEET_PLACEMENT_PAUSED_SETTING = "fleet_placement_paused";

/**
 * Conservative baseline probe representing one default VPSAgent app (0.5 CPU, 512 MiB RAM,
 * 512 MiB image + 256 MiB data growth) used to summarize "Room for new apps" locally.
 */
export const DEFAULT_BASELINE_WORKLOAD = Object.freeze({
  sourceType: "image" as const,
  cpuLimit: DEFAULT_APP_CPU_LIMIT,
  memoryLimitMb: DEFAULT_APP_MEMORY_LIMIT_MB,
  diskRequirements: [
    { role: "docker" as const, peakGrowthMb: 512, peakInodes: 2_000 },
    { role: "app_data" as const, peakGrowthMb: 256, peakInodes: 500 },
  ],
});

export interface LocalCapacityCounts {
  appsTotal: number;
  appsRunning: number;
  appsStopped: number;
  appsError: number;
  appsProvisioningOrBuilding: number;
  previewsActive: number;
  companionsPostgres: number;
  companionsRedis: number;
}

export interface LocalCapacitySummary {
  snapshot: ServerCapacitySnapshot;
  counts: LocalCapacityCounts;
  room: ServerRoomSummary;
  baselineFit: ServerPlacementEvaluation;
  collectedAt: string | null;
  placementPaused: boolean;
}

export interface BuildLocalCapacitySummaryOptions {
  store: RegistryStore;
  telemetryCollector: TelemetryCollector;
  restartRecovery?: Pick<RestartRecovery, "status"> | undefined;
  isHeavyWorkActive?: (() => boolean) | undefined;
  isSelfUpdating?: (() => boolean) | undefined;
  serverId?: string | undefined;
  policy?: Partial<CapacityPolicy> | undefined;
  nowMs?: number | undefined;
}

function resolveOperationalState(params: {
  restartPhase: string | null;
  selfUpdating: boolean;
  placementPaused: boolean;
  hasLatestStats: boolean;
  isStale: boolean;
}): ServerOperationalState {
  if (params.restartPhase === "scheduled" || params.restartPhase === "uncertain") {
    return "rebooting";
  }
  if (params.restartPhase === "checking") {
    return "recovering";
  }
  if (params.selfUpdating) {
    return "self_updating";
  }
  if (params.placementPaused) {
    return "paused";
  }
  if (!params.hasLatestStats) {
    return "metrics_unavailable";
  }
  if (params.isStale) {
    return "stale";
  }
  return "active";
}

/**
 * Builds a bounded, read-only local capacity summary purely from the in-memory raw
 * telemetry sampler (`TelemetryCollector`), SQLite app registry, and `RestartRecovery`
 * status. Never spawns Docker commands or network requests, and never includes free-text
 * hostnames, app names, or secrets in the snapshot.
 */
export function buildLocalCapacitySummary(
  options: BuildLocalCapacitySummaryOptions,
): LocalCapacitySummary {
  const { store, telemetryCollector } = options;
  const nowMs = options.nowMs ?? Date.now();
  const serverId = options.serverId ?? LOCAL_SERVER_ID;

  const apps = store.listApps();
  const committed = sumCommittedWorkloads(apps);

  let appsRunning = 0;
  let appsStopped = 0;
  let appsError = 0;
  let appsProvisioningOrBuilding = 0;
  let previewsActive = 0;
  let companionsPostgres = 0;
  let companionsRedis = 0;

  for (const app of apps) {
    if (app.status === "running") appsRunning += 1;
    else if (app.status === "stopped") appsStopped += 1;
    else if (app.status === "error") appsError += 1;
    else if (app.status === "provisioning" || app.status === "building") {
      appsProvisioningOrBuilding += 1;
    }
    if (app.previewOfSlug) previewsActive += 1;

    const seenComps = new Set(app.companions.map((c) => c.type));
    if (seenComps.has("postgres")) companionsPostgres += 1;
    if (seenComps.has("redis")) companionsRedis += 1;
  }

  const counts: LocalCapacityCounts = {
    appsTotal: apps.length,
    appsRunning,
    appsStopped,
    appsError,
    appsProvisioningOrBuilding,
    previewsActive,
    companionsPostgres,
    companionsRedis,
  };

  const rawTelemetry = telemetryCollector.getRawCapacityTelemetry(nowMs);
  const nowIso = new Date(nowMs).toISOString();
  const pendingHolds = store.admission.summarizeActivePending(nowIso);
  const restartPhase = options.restartRecovery?.status()?.phase ?? null;
  const placementPaused =
    store.getSetting<boolean>(FLEET_PLACEMENT_PAUSED_SETTING) === true;
  const selfUpdating = Boolean(options.isSelfUpdating?.());
  const heavyWorkActive =
    Boolean(options.isHeavyWorkActive?.()) ||
    pendingHolds.heavyWorkActive ||
    appsProvisioningOrBuilding > 0;

  const latestStats = rawTelemetry.latestStats;
  const staleAfterSeconds =
    options.policy?.staleAfterSeconds ??
    DEFAULT_CAPACITY_POLICY.staleAfterSeconds;
  const isStale =
    latestStats !== null &&
    ((rawTelemetry.sampleAgeSeconds !== null &&
      rawTelemetry.sampleAgeSeconds >= staleAfterSeconds) ||
      (rawTelemetry.receivedAgeSeconds !== null &&
        rawTelemetry.receivedAgeSeconds >= staleAfterSeconds));
  const operationalState = resolveOperationalState({
    restartPhase,
    selfUpdating,
    placementPaused,
    hasLatestStats: latestStats !== null,
    isStale,
  });

  if (!latestStats) {
    const emptySnapshot: ServerCapacitySnapshot = {
      serverId,
      operationalState,
      arch: "unknown",
      sampleAgeSeconds: null,
      receivedAgeSeconds: null,
      cpuWarmupComplete: false,
      heavyWorkActive,
      cpu: {
        cores: 1,
        committedMcpu: committed.cpuMcpu,
        pendingMcpu: pendingHolds.pendingCpuMcpu,
        avgUtilization1mPercent: null,
      },
      memory: {
        totalMb: 1,
        availableMb: null,
        committedMb: committed.memoryMb,
        pendingMb: pendingHolds.pendingMemoryMb,
      },
      filesystems: [],
    };
    const baselineFit = evaluateServerCapacity(
      emptySnapshot,
      DEFAULT_BASELINE_WORKLOAD,
      options.policy,
    );
    return {
      snapshot: emptySnapshot,
      counts,
      room: baselineFit.room,
      baselineFit,
      collectedAt: null,
      placementPaused,
    };
  }

  const { metrics, disk } = latestStats;

  // Prefer multi-path statvfs filesystem entries from the modern bridge.
  // When connected to an older bridge that only sends `disk`, always use `disk.freeGb`
  // (never `totalGb - usedGb`, which includes root-reserved blocks) and mark only
  // `app_data` as covered so unverified Docker/tmp mounts stay `needs_local_review`.
  const filesystems: NonNullable<ServerCapacitySnapshot["filesystems"]> =
    latestStats.filesystems && latestStats.filesystems.length > 0
      ? latestStats.filesystems
          .filter((fs) => fs.totalMb > 0)
          .map((fs) => {
            const holdDisk = pendingHolds.diskByDevice[fs.deviceId];
            return {
              deviceId: fs.deviceId,
              coveredRoles: fs.coveredRoles,
              totalMb: Math.floor(fs.totalMb),
              freeMb: Math.floor(fs.freeMb),
              pendingGrowthMb: holdDisk?.growthMb ?? 0,
              totalInodes:
                fs.totalInodes !== null && fs.totalInodes > 0
                  ? Math.floor(fs.totalInodes)
                  : null,
              freeInodes:
                fs.freeInodes !== null && fs.totalInodes !== null && fs.totalInodes > 0
                  ? Math.floor(fs.freeInodes)
                  : null,
              pendingInodes: holdDisk?.inodes ?? 0,
            };
          })
      : disk.totalGb > 0
        ? [
            {
              deviceId: disk.deviceId ?? "mount:root",
              coveredRoles: ["app_data"],
              totalMb: Math.max(1, Math.floor(disk.totalGb * 1024)),
              freeMb: Math.max(0, Math.floor(disk.freeGb * 1024)),
              pendingGrowthMb:
                pendingHolds.diskByDevice[disk.deviceId ?? "mount:root"]?.growthMb ?? 0,
              totalInodes:
                typeof disk.totalInodes === "number" && disk.totalInodes > 0
                  ? Math.floor(disk.totalInodes)
                  : null,
              freeInodes:
                typeof disk.freeInodes === "number" &&
                typeof disk.totalInodes === "number" &&
                disk.totalInodes > 0
                  ? Math.floor(disk.freeInodes)
                  : null,
              pendingInodes:
                pendingHolds.diskByDevice[disk.deviceId ?? "mount:root"]?.inodes ?? 0,
            },
          ]
        : [];

  const snapshot: ServerCapacitySnapshot = {
    serverId,
    operationalState,
    arch: normalizeServerArch(metrics.platform),
    sampleAgeSeconds: rawTelemetry.sampleAgeSeconds,
    receivedAgeSeconds: rawTelemetry.receivedAgeSeconds,
    cpuWarmupComplete: rawTelemetry.cpuWarmupComplete,
    heavyWorkActive,
    cpu: {
      cores: Math.max(1, Math.floor(metrics.cpuCount)),
      committedMcpu: Math.max(
        0,
        committed.cpuMcpu - pendingHolds.alreadyCommittedCpuMcpu,
      ),
      pendingMcpu: pendingHolds.pendingCpuMcpu,
      avgUtilization1mPercent: rawTelemetry.avgCpu1mPercent,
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
        committed.memoryMb - pendingHolds.alreadyCommittedMemoryMb,
      ),
      pendingMb: pendingHolds.pendingMemoryMb,
    },
    filesystems,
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

  const baselineFit = evaluateServerCapacity(
    snapshot,
    DEFAULT_BASELINE_WORKLOAD,
    options.policy,
  );

  return {
    snapshot,
    counts,
    room: baselineFit.room,
    baselineFit,
    collectedAt: metrics.collectedAt,
    placementPaused,
  };
}
