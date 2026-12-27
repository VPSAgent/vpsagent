import { z } from "zod";
import { type AppTemplateDefinition, getAppTemplate } from "./app-templates.js";
import { MAX_APP_SHM_SIZE_MB, MIN_APP_SHM_SIZE_MB } from "./compose.js";
import {
  AppSourceTypeSchema,
  AppStatusSchema,
  type AppTemplateId,
  AppTemplateIdSchema,
  type CompanionService,
  CompanionServiceSchema,
  type CompanionServiceType,
} from "./types.js";

/**
 * Pure multi-VPS capacity calculation and deterministic placement ranking engine (PR 1).
 *
 * Design guarantees:
 * - Zero network I/O, zero database access, zero side effects.
 * - Exact integer arithmetic in millicores (mCPU) and MiB: requests and reserves round UP;
 *   available room rounds DOWN. Never counts swap as RAM.
 * - Dual-bound RAM and CPU room checks: guards against both overbooking sleeping/stopped
 *   apps and unmanaged host workloads without double-counting managed containers.
 * - Closed-enum reason codes mapped to static plain-English messages (zero member free text).
 * - Deterministic two-tier ranking: quiet healthy servers (Tier 0) always outrank servers
 *   with moderate pressure warnings (Tier 1), then highest bottleneck remaining fraction,
 *   then stable lexicographical `serverId`.
 */

export const DEFAULT_APP_CPU_LIMIT = "0.5";
export const DEFAULT_APP_MEMORY_LIMIT_MB = 512;

export const MIN_CPU_LIMIT_MCPU = 100; // 0.1 cores (matches compose.ts)
export const MAX_CPU_LIMIT_MCPU = 64_000; // 64 cores (matches compose.ts)
export const MIN_MEMORY_LIMIT_MB = 64;
export const MAX_MEMORY_LIMIT_MB = 131_072;

/**
 * Resolved Compose companion limits matching `packages/shared/src/compose.ts`.
 */
export const COMPANION_RESOURCE_LIMITS: Readonly<
  Record<CompanionServiceType, { readonly cpuMcpu: number; readonly memoryMb: number }>
> = Object.freeze({
  postgres: Object.freeze({ cpuMcpu: 500, memoryMb: 256 }),
  redis: Object.freeze({ cpuMcpu: 250, memoryMb: 128 }),
});

export const ServerArchSchema = z.enum(["amd64", "arm64", "unknown"]);
export type ServerArch = z.infer<typeof ServerArchSchema>;

export const RequiredServerArchSchema = z.enum(["amd64", "arm64"]);
export type RequiredServerArch = z.infer<typeof RequiredServerArchSchema>;

export const ServerOperationalStateSchema = z.enum([
  "active",
  "paused",
  "quarantined",
  "offline",
  "stale",
  "metrics_unavailable",
  "rebooting",
  "recovering",
  "self_updating",
]);
export type ServerOperationalState = z.infer<typeof ServerOperationalStateSchema>;

export const DiskPathRoleSchema = z.enum([
  "docker",
  "app_data",
  "tmp",
  "backup_staging",
]);
export type DiskPathRole = z.infer<typeof DiskPathRoleSchema>;

export const LimitingResourceSchema = z.enum(["ram", "cpu", "disk", "inodes"]);
export type LimitingResource = z.infer<typeof LimitingResourceSchema>;

export const CapacityVerdictSchema = z.enum([
  "fit",
  "needs_local_review",
  "excluded",
]);
export type CapacityVerdict = z.infer<typeof CapacityVerdictSchema>;

export const PressureTierSchema = z.union([z.literal(0), z.literal(1)]);
export type PressureTier = z.infer<typeof PressureTierSchema>;

export const CapacityReasonSeveritySchema = z.enum(["exclude", "review", "warn"]);
export type CapacityReasonSeverity = z.infer<typeof CapacityReasonSeveritySchema>;

/**
 * Closed set of reason codes — never populated with untrusted member free text.
 */
export const CapacityReasonCodeSchema = z.enum([
  // Operational / freshness / lifecycle exclusions
  "server_paused",
  "server_quarantined",
  "server_offline",
  "metrics_stale",
  "server_rebooting",
  "server_recovering",
  "server_self_updating",
  "heavy_work_in_progress",
  // Missing / uncertain / unverified (needs local review)
  "metrics_unavailable",
  "cpu_warmup_incomplete",
  "arch_unknown",
  "git_build_unbounded",
  "limits_unknown",
  "disk_unverified",
  "inodes_unverified",
  "mount_coverage_incomplete",
  // Compatibility & resource shortfalls (excluded)
  "arch_mismatch",
  "ram_insufficient",
  "cpu_insufficient",
  "cpu_utilization_high",
  "disk_insufficient",
  "inodes_insufficient",
  "invalid_capacity_denominator",
  // Hard host pressure gates (excluded)
  "swap_thrashing",
  "cpu_steal_high",
  "memory_pressure_high",
  "io_pressure_high",
  // Moderate pressure warnings (fits, Tier 1)
  "swap_warning",
  "cpu_steal_warning",
  "disk_iowait_warning",
  "memory_pressure_warning",
  "io_pressure_warning",
]);
export type CapacityReasonCode = z.infer<typeof CapacityReasonCodeSchema>;

export const CAPACITY_REASON_MESSAGES: Readonly<Record<CapacityReasonCode, string>> =
  Object.freeze({
    server_paused: "Placements are paused on this server.",
    server_quarantined:
      "Server link is quarantined pending owner verification and re-pairing.",
    server_offline: "Server has been unreachable for 5 minutes or longer.",
    metrics_stale: "Latest capacity reading is older than 90 seconds.",
    server_rebooting: "Server is currently rebooting.",
    server_recovering: "Server is finishing post-reboot recovery checks.",
    server_self_updating: "VPSAgent is currently installing a self-update.",
    heavy_work_in_progress:
      "A build, restore, or scheduled backup is already running on this server.",
    metrics_unavailable:
      "Server is connected, but live capacity readings are unavailable.",
    cpu_warmup_incomplete:
      "Waiting for a full minute of measured CPU readings before placing new apps.",
    arch_unknown:
      "Server CPU architecture is unknown and must be verified locally.",
    git_build_unbounded:
      "Git builds require local review until peak CPU, RAM, and scratch space are bounded.",
    limits_unknown: "App resource limits are incomplete and require local review.",
    disk_unverified:
      "Disk requirements or filesystem readings are unverified and require local review.",
    inodes_unverified:
      "Free filesystem inode readings are unavailable and require local review.",
    mount_coverage_incomplete:
      "Reported disk mounts do not cleanly cover every affected app, Docker, or temporary path.",
    arch_mismatch: "Server CPU architecture does not match the app's required architecture.",
    ram_insufficient: "Not enough available RAM after keeping the system safety reserve.",
    cpu_insufficient: "Not enough available CPU headroom after keeping the system safety reserve.",
    cpu_utilization_high:
      "Server CPU utilization is at or above 90% over the last minute.",
    disk_insufficient:
      "Not enough free disk space on an affected filesystem after keeping the safety floor.",
    inodes_insufficient:
      "Not enough free file slots (inodes) on an affected filesystem after keeping the safety floor.",
    invalid_capacity_denominator:
      "Server has no usable capacity above its required system safety reserve.",
    swap_thrashing:
      "Server is actively spilling heavy memory onto disk swap; deferring new placements.",
    cpu_steal_high:
      "Severe shared-host CPU throttling (CPU steal) detected; deferring new placements.",
    memory_pressure_high:
      "Severe Linux memory stall pressure detected; deferring new placements.",
    io_pressure_high:
      "Severe Linux disk I/O stall pressure detected; deferring new placements.",
    swap_warning: "Server is using moderate disk swap.",
    cpu_steal_warning: "Moderate shared-host CPU throttling (CPU steal) detected.",
    disk_iowait_warning: "Server is experiencing moderate disk wait times.",
    memory_pressure_warning: "Moderate Linux memory stall pressure detected.",
    io_pressure_warning: "Moderate Linux disk I/O stall pressure detected.",
  });

export const CapacityPolicySchema = z.object({
  ramReserveMinMb: z.number().int().min(64).default(256),
  ramReservePercent: z.number().int().min(1).max(90).default(20),
  cpuReservePercent: z.number().int().min(1).max(90).default(10),
  cpuHighUtilPercent: z.number().min(1).max(100).default(90),
  diskFloorMinMb: z.number().int().min(256).default(2048),
  diskFloorPercent: z.number().int().min(1).max(90).default(15),
  inodeFloorMin: z.number().int().min(1000).default(25_000),
  inodeFloorPercent: z.number().int().min(1).max(90).default(10),
  staleAfterSeconds: z.number().positive().default(90),
  offlineAfterSeconds: z.number().positive().default(300),
  swapDeferPercent: z.number().min(1).max(100).default(50),
  swapDeferUsedMb: z.number().positive().default(1024),
  stealDeferPercent: z.number().min(1).max(100).default(25),
  memoryPsiFullDeferPercent: z.number().min(1).max(100).default(10),
  memoryPsiSomeDeferPercent: z.number().min(1).max(100).default(20),
  ioPsiSomeDeferPercent: z.number().min(1).max(100).default(30),
  swapWarnPercent: z.number().min(1).max(100).default(25),
  swapWarnUsedMb: z.number().positive().default(512),
  stealWarnPercent: z.number().min(1).max(100).default(10),
  iowaitWarnPercent: z.number().min(1).max(100).default(15),
  memoryPsiSomeWarnPercent: z.number().min(1).max(100).default(10),
  ioPsiSomeWarnPercent: z.number().min(1).max(100).default(10),
});
export type CapacityPolicy = z.infer<typeof CapacityPolicySchema>;

export const DEFAULT_CAPACITY_POLICY: Readonly<CapacityPolicy> = Object.freeze(
  CapacityPolicySchema.parse({}),
);

export const DiskGrowthRequirementSchema = z.object({
  role: DiskPathRoleSchema,
  peakGrowthMb: z.number().nonnegative(),
  peakInodes: z.number().int().nonnegative().default(0),
});
export type DiskGrowthRequirement = z.infer<typeof DiskGrowthRequirementSchema>;

export const ProposedWorkloadInputSchema = z.object({
  sourceType: AppSourceTypeSchema.optional(),
  template: AppTemplateIdSchema.nullable().optional(),
  cpuLimit: z.union([z.string().min(1).max(16), z.number().positive()]).optional(),
  memoryLimitMb: z.number().positive().optional(),
  shmSizeMb: z.number().int().nullable().optional(),
  companions: z.array(CompanionServiceSchema).default([]),
  requiredArch: RequiredServerArchSchema.nullable().optional(),
  requiresHeavyWork: z.boolean().default(false),
  /**
   * Git builds remain out of remote placement until peak CPU, RAM, and scratch usage
   * are explicitly bounded.
   */
  gitBuildBounded: z.boolean().default(false),
  /**
   * Peak disk and inode growth per path role (e.g., Docker image extraction, app data,
   * temporary scratch space). `null` or omitted signals unverified disk requirements.
   */
  diskRequirements: z.array(DiskGrowthRequirementSchema).nullable().optional(),
  /**
   * Set to true when an app's limits are not yet known (forces Needs local review).
   */
  limitsUnknown: z.boolean().default(false),
});
export type ProposedWorkloadInput = z.input<typeof ProposedWorkloadInputSchema>;

export interface ResolvedDiskRequirement {
  role: DiskPathRole;
  peakGrowthMb: number;
  peakInodes: number;
}

export interface ResolvedWorkloadRequirements {
  sourceType: "image" | "git";
  template: AppTemplateId | null;
  appCpuMcpu: number;
  appMemoryMb: number;
  companionCpuMcpu: number;
  companionMemoryMb: number;
  totalCpuMcpu: number;
  totalMemoryMb: number;
  shmSizeMb: number | null;
  companions: CompanionServiceType[];
  requiredArch: RequiredServerArch | null;
  requiresHeavyWork: boolean;
  gitBuildBounded: boolean;
  diskRequirements: ResolvedDiskRequirement[] | null;
  limitsUnknown: boolean;
}

export const ServerFilesystemSnapshotSchema = z.object({
  deviceId: z.string().regex(/^[a-zA-Z0-9:._-]{1,64}$/, "Invalid filesystem deviceId."),
  coveredRoles: z.array(DiskPathRoleSchema).min(1),
  totalMb: z.number().positive(),
  freeMb: z.number().nonnegative(),
  pendingGrowthMb: z.number().nonnegative().default(0),
  totalInodes: z.number().int().positive().nullable().default(null),
  freeInodes: z.number().int().nonnegative().nullable().default(null),
  pendingInodes: z.number().int().nonnegative().default(0),
});
export type ServerFilesystemSnapshot = z.input<typeof ServerFilesystemSnapshotSchema>;

export const ServerPressureSnapshotSchema = z.object({
  swapTotalMb: z.number().nonnegative().nullable().default(null),
  swapUsedMb: z.number().nonnegative().nullable().default(null),
  swapUsagePercent: z.number().min(0).max(100).nullable().default(null),
  cpuStealPercent: z.number().min(0).max(100).nullable().default(null),
  cpuIowaitPercent: z.number().min(0).max(100).nullable().default(null),
  memoryPsiSomeAvg60: z.number().min(0).max(100).nullable().default(null),
  memoryPsiFullAvg60: z.number().min(0).max(100).nullable().default(null),
  ioPsiSomeAvg60: z.number().min(0).max(100).nullable().default(null),
});
export type ServerPressureSnapshot = z.input<typeof ServerPressureSnapshotSchema>;

export const ServerCapacitySnapshotSchema = z.object({
  serverId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{4,64}$/, "serverId must be 4-64 alphanumeric, hyphen, or underscore characters."),
  operationalState: ServerOperationalStateSchema.default("active"),
  arch: ServerArchSchema.default("unknown"),
  sampleAgeSeconds: z.number().nonnegative().nullable(),
  receivedAgeSeconds: z.number().nonnegative().nullable().default(null),
  cpuWarmupComplete: z.boolean().default(true),
  heavyWorkActive: z.boolean().default(false),
  cpu: z.object({
    cores: z.number().int().min(1).max(4096),
    committedMcpu: z.number().int().nonnegative(),
    pendingMcpu: z.number().int().nonnegative().default(0),
    avgUtilization1mPercent: z.number().min(0).max(100).nullable(),
  }),
  memory: z.object({
    totalMb: z.number().positive(),
    availableMb: z.number().nonnegative().nullable(),
    committedMb: z.number().int().nonnegative(),
    pendingMb: z.number().int().nonnegative().default(0),
  }),
  filesystems: z.array(ServerFilesystemSnapshotSchema).default([]),
  pressure: ServerPressureSnapshotSchema.optional(),
});
export type ServerCapacitySnapshot = z.input<typeof ServerCapacitySnapshotSchema>;

export interface CapacityShortfall {
  unit: "MiB" | "mCPU" | "inodes";
  needed: number;
  available: number;
  deficit: number;
}

export interface CapacityReasonDetail {
  code: CapacityReasonCode;
  severity: CapacityReasonSeverity;
  message: string;
  resource?: LimitingResource;
  shortfall?: CapacityShortfall;
}

export interface FilesystemRoomEvaluation {
  deviceId: string;
  coveredRoles: DiskPathRole[];
  totalMb: number;
  freeMb: number;
  floorMb: number;
  pendingGrowthMb: number;
  roomMb: number;
  requestedMb: number;
  afterMb: number;
  denominatorMb: number;
  remainingFraction: number | null;
  totalInodes: number | null;
  freeInodes: number | null;
  inodeFloor: number | null;
  pendingInodes: number;
  inodeRoom: number | null;
  requestedInodes: number;
  inodeAfter: number | null;
}

export interface ServerRoomSummary {
  ramReserveMb: number;
  ramRoomMb: number | null;
  ramAfterMb: number | null;
  cpuReserveMcpu: number;
  liveFreeCpuMcpu: number | null;
  cpuRoomMcpu: number | null;
  cpuAfterMcpu: number | null;
  minDiskRoomMb: number | null;
  minDiskAfterMb: number | null;
  minInodeRoom: number | null;
  filesystems: FilesystemRoomEvaluation[];
}

export interface ServerPlacementEvaluation {
  serverId: string;
  verdict: CapacityVerdict;
  pressureTier: PressureTier | null;
  bottleneckFraction: number | null;
  limitingResource: LimitingResource | null;
  room: ServerRoomSummary;
  reasons: CapacityReasonDetail[];
}

export interface PlacementShortlist {
  workload: ResolvedWorkloadRequirements;
  recommended: ServerPlacementEvaluation | null;
  fits: ServerPlacementEvaluation[];
  needsReview: ServerPlacementEvaluation[];
  excluded: ServerPlacementEvaluation[];
  all: ServerPlacementEvaluation[];
  summary: string;
}

export interface CommittedWorkloadItem {
  status: z.infer<typeof AppStatusSchema>;
  cpuLimit: string | number;
  memoryLimitMb: number;
  companions?: CompanionService[] | undefined;
  sleep?: { asleepSince: string | null } | undefined;
}

export interface CommittedResourcesTotal {
  cpuMcpu: number;
  memoryMb: number;
  appCount: number;
}

const CPU_STRING_PATTERN = /^(\d+)(?:\.(\d{1,3}))?$/;

/**
 * Parses a CPU limit (cores as decimal string or number) into exact integer millicores,
 * rounding fractional sub-millicore requests UP without floating-point drift.
 */
export function parseCpuLimitToMcpu(raw: string | number): number {
  let mcpu: number;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const match = CPU_STRING_PATTERN.exec(trimmed);
    if (!match) {
      throw new Error(
        `Invalid CPU limit "${raw}": expected a positive number with up to 3 decimal places (e.g. "0.5" or "1.25").`,
      );
    }
    const whole = Number.parseInt(match[1]!, 10);
    const fracStr = (match[2] ?? "").padEnd(3, "0");
    const frac = Number.parseInt(fracStr, 10);
    mcpu = whole * 1000 + frac;
  } else {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw new Error(`Invalid CPU limit "${raw}": expected a positive finite number.`);
    }
    // Expand to an exact 15-significant-digit decimal string so exact decimal inputs
    // like 0.29 (or 0.1+0.2) stay exact while any positive remainder (e.g. 0.5000001)
    // always rounds UP to the next millicore without micro-core truncation.
    const expStr = raw.toPrecision(15);
    const [mantissa, expPart] = expStr.split("e");
    const exponent = expPart ? Number.parseInt(expPart, 10) : 0;
    const dotIdx = mantissa!.indexOf(".");
    const digits = (dotIdx >= 0 ? mantissa!.replace(".", "") : mantissa!).replace(
      /^0+/,
      "",
    );
    const fracLen = dotIdx >= 0 ? mantissa!.length - dotIdx - 1 : 0;
    // Shift decimal point right by (exponent + 3) to convert cores -> millicores
    const shift = exponent + 3 - fracLen;
    if (!digits) {
      mcpu = 0;
    } else if (shift >= 0) {
      mcpu = Number.parseInt(digits + "0".repeat(shift), 10);
    } else {
      const splitAt = digits.length + shift;
      const wholePart = splitAt > 0 ? digits.slice(0, splitAt) : "0";
      const remPart = splitAt > 0 ? digits.slice(splitAt) : digits;
      const hasRemainder = /[1-9]/.test(remPart);
      mcpu = Number.parseInt(wholePart, 10) + (hasRemainder ? 1 : 0);
    }
  }

  if (mcpu < MIN_CPU_LIMIT_MCPU || mcpu > MAX_CPU_LIMIT_MCPU) {
    throw new Error(
      `CPU limit "${raw}" must be between ${MIN_CPU_LIMIT_MCPU / 1000} and ${MAX_CPU_LIMIT_MCPU / 1000} cores.`,
    );
  }
  return mcpu;
}

/**
 * Normalizes a host platform string (such as `linux-x86_64` or `linux-aarch64`)
 * into a closed architecture enum.
 */
export function normalizeServerArch(platform: string | null | undefined): ServerArch {
  if (!platform) return "unknown";
  const lower = platform.trim().toLowerCase();
  if (
    lower === "amd64" ||
    lower === "x86_64" ||
    lower === "x64" ||
    lower.endsWith("-x86_64") ||
    lower.endsWith("-amd64") ||
    lower.endsWith("/amd64")
  ) {
    return "amd64";
  }
  if (
    lower === "arm64" ||
    lower === "aarch64" ||
    lower.endsWith("-aarch64") ||
    lower.endsWith("-arm64") ||
    lower.endsWith("/arm64")
  ) {
    return "arm64";
  }
  return "unknown";
}

function ceilPercent(value: number, percent: number): number {
  return Math.ceil((value * percent) / 100);
}

function validateMemoryLimitMb(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) {
    throw new Error(`Invalid memoryLimitMb "${raw}": expected a positive number.`);
  }
  const mb = Math.ceil(raw);
  if (mb < MIN_MEMORY_LIMIT_MB || mb > MAX_MEMORY_LIMIT_MB) {
    throw new Error(
      `memoryLimitMb "${raw}" must be between ${MIN_MEMORY_LIMIT_MB} and ${MAX_MEMORY_LIMIT_MB} MiB.`,
    );
  }
  return mb;
}

function deduplicateCompanionTypes(
  companions: CompanionService[] | undefined,
): CompanionServiceType[] {
  if (!companions || companions.length === 0) return [];
  const seen = new Set<CompanionServiceType>();
  const out: CompanionServiceType[] = [];
  for (const comp of companions) {
    if (!seen.has(comp.type)) {
      seen.add(comp.type);
      out.push(comp.type);
    }
  }
  return out;
}

/** Disk a ready-made app needs: its download, plus room for the data of its first days. */
export function templateDiskRequirements(
  template: Pick<AppTemplateDefinition, "imageDiskMb">,
): ResolvedDiskRequirement[] {
  return [
    { role: "docker", peakGrowthMb: template.imageDiskMb ?? 512, peakInodes: 20_000 },
    { role: "app_data", peakGrowthMb: 256, peakInodes: 500 },
  ];
}

/**
 * Resolves a proposed app (including optional template defaults and companion databases)
 * into exact integer resource requirements and validates `shmSizeMb <= memoryLimitMb`.
 */
export function resolveWorkloadRequirements(
  rawInput: ProposedWorkloadInput,
): ResolvedWorkloadRequirements {
  const input = ProposedWorkloadInputSchema.parse(rawInput);
  const templateDef = input.template ? getAppTemplate(input.template) : null;

  const rawCpu =
    input.cpuLimit ?? templateDef?.cpuLimit ?? DEFAULT_APP_CPU_LIMIT;
  const rawMemoryMb =
    input.memoryLimitMb ??
    templateDef?.memoryLimitMb ??
    DEFAULT_APP_MEMORY_LIMIT_MB;

  const appCpuMcpu = parseCpuLimitToMcpu(rawCpu);
  const appMemoryMb = validateMemoryLimitMb(rawMemoryMb);

  const shmSizeMb =
    input.shmSizeMb !== undefined
      ? input.shmSizeMb
      : (templateDef?.runtimeOptions.shmSizeMb ?? null);

  if (shmSizeMb !== null) {
    if (
      !Number.isInteger(shmSizeMb) ||
      shmSizeMb < MIN_APP_SHM_SIZE_MB ||
      shmSizeMb > MAX_APP_SHM_SIZE_MB
    ) {
      throw new Error(
        `shmSizeMb must be an integer between ${MIN_APP_SHM_SIZE_MB} and ${MAX_APP_SHM_SIZE_MB} MiB.`,
      );
    }
    if (shmSizeMb > appMemoryMb) {
      throw new Error(
        `shmSizeMb (${shmSizeMb} MiB) cannot exceed app memoryLimitMb (${appMemoryMb} MiB).`,
      );
    }
  }

  const companionTypes = deduplicateCompanionTypes([
    ...input.companions,
    ...(templateDef?.companions ?? []),
  ]);
  let companionCpuMcpu = 0;
  let companionMemoryMb = 0;
  for (const compType of companionTypes) {
    const limits = COMPANION_RESOURCE_LIMITS[compType];
    companionCpuMcpu += limits.cpuMcpu;
    companionMemoryMb += limits.memoryMb;
  }

  let diskRequirements: ResolvedDiskRequirement[] | null = null;
  if (input.diskRequirements !== undefined && input.diskRequirements !== null) {
    const mergedByRole = new Map<DiskPathRole, ResolvedDiskRequirement>();
    for (const req of input.diskRequirements) {
      const peakGrowthMb = Math.ceil(req.peakGrowthMb);
      const peakInodes = Math.ceil(req.peakInodes);
      const existing = mergedByRole.get(req.role);
      if (existing) {
        existing.peakGrowthMb += peakGrowthMb;
        existing.peakInodes += peakInodes;
      } else {
        mergedByRole.set(req.role, {
          role: req.role,
          peakGrowthMb,
          peakInodes,
        });
      }
    }
    diskRequirements = Array.from(mergedByRole.values());
  } else if (templateDef?.imageDiskMb) {
    diskRequirements = templateDiskRequirements(templateDef);
  }

  if (templateDef && input.sourceType && input.sourceType !== templateDef.source.type) {
    throw new Error(
      templateDef.source.type === "git"
        ? `Template "${templateDef.id}" deploys from Git and cannot use sourceType "image".`
        : `Template "${templateDef.id}" uses a ready-made image and cannot use sourceType "git".`,
    );
  }
  const resolvedSourceType: "image" | "git" =
    templateDef?.source.type ?? input.sourceType ?? "image";

  return {
    sourceType: resolvedSourceType,
    template: input.template ?? null,
    appCpuMcpu,
    appMemoryMb,
    companionCpuMcpu,
    companionMemoryMb,
    totalCpuMcpu: appCpuMcpu + companionCpuMcpu,
    totalMemoryMb: appMemoryMb + companionMemoryMb,
    shmSizeMb,
    companions: companionTypes,
    requiredArch: input.requiredArch ?? null,
    // Git builds always require exclusive heavy work even when peak bounds are known.
    requiresHeavyWork: input.requiresHeavyWork || resolvedSourceType === "git",
    gitBuildBounded: input.gitBuildBounded,
    diskRequirements,
    limitsUnknown: input.limitsUnknown,
  };
}

/**
 * Sums total committed CPU (mCPU) and RAM (MiB) across existing managed apps,
 * including stopped apps, failed (`error`) apps whose containers/data still exist,
 * companion databases, and active previews.
 *
 * Sleeping apps together count as the largest one of them. That is the point of sleeping: more
 * apps fit. Before one wakes, VPSAgent checks the memory that is free at that moment.
 */
export function sumCommittedWorkloads(
  apps: readonly CommittedWorkloadItem[],
): CommittedResourcesTotal {
  let cpuMcpu = 0;
  let memoryMb = 0;
  let largestAsleepMcpu = 0;
  let largestAsleepMb = 0;

  for (const app of apps) {
    AppStatusSchema.parse(app.status);
    let appMcpu = parseCpuLimitToMcpu(app.cpuLimit);
    let appMb = validateMemoryLimitMb(app.memoryLimitMb);
    for (const compType of deduplicateCompanionTypes(app.companions)) {
      const limits = COMPANION_RESOURCE_LIMITS[compType];
      appMcpu += limits.cpuMcpu;
      appMb += limits.memoryMb;
    }
    if (app.status === "stopped" && app.sleep?.asleepSince) {
      largestAsleepMcpu = Math.max(largestAsleepMcpu, appMcpu);
      largestAsleepMb = Math.max(largestAsleepMb, appMb);
    } else {
      cpuMcpu += appMcpu;
      memoryMb += appMb;
    }
  }
  cpuMcpu += largestAsleepMcpu;
  memoryMb += largestAsleepMb;

  return {
    cpuMcpu,
    memoryMb,
    appCount: apps.length,
  };
}

/**
 * Calculates the additional peak CPU, RAM, and optional rollback disk needed when
 * updating an existing app in place or with version overlap (e.g. preview promotion).
 */
export function computeUpdateDeltaRequirements(
  existingApp: Pick<CommittedWorkloadItem, "cpuLimit" | "memoryLimitMb" | "companions"> &
    Partial<Pick<CommittedWorkloadItem, "status" | "sleep">>,
  proposed: ResolvedWorkloadRequirements,
  options?: {
    overlapDuringUpdate?: boolean;
    rollbackImageDiskMb?: number;
    /** All other apps. Needed when a sleeping app starts to run, because it then counts in full. */
    otherApps?: readonly CommittedWorkloadItem[] | undefined;
  },
): {
  additionalCpuMcpu: number;
  additionalMemoryMb: number;
  rollbackImageDiskMb: number;
} {
  const overlap = options?.overlapDuringUpdate === true;
  const rollbackImageDiskMb = Math.ceil(Math.max(0, options?.rollbackImageDiskMb ?? 0));

  if (overlap) {
    return {
      additionalCpuMcpu: proposed.totalCpuMcpu,
      additionalMemoryMb: proposed.totalMemoryMb,
      rollbackImageDiskMb,
    };
  }

  if (options?.otherApps && existingApp.status === "stopped" && existingApp.sleep?.asleepSince) {
    const others = sumCommittedWorkloads(options.otherApps);
    const before = sumCommittedWorkloads([
      ...options.otherApps,
      { ...existingApp, status: "stopped" },
    ]);
    return {
      additionalCpuMcpu: Math.max(0, others.cpuMcpu + proposed.totalCpuMcpu - before.cpuMcpu),
      additionalMemoryMb: Math.max(0, others.memoryMb + proposed.totalMemoryMb - before.memoryMb),
      rollbackImageDiskMb,
    };
  }

  const currentTotals = sumCommittedWorkloads([
    {
      status: "running",
      cpuLimit: existingApp.cpuLimit,
      memoryLimitMb: existingApp.memoryLimitMb,
      companions: existingApp.companions,
    },
  ]);

  return {
    additionalCpuMcpu: Math.max(0, proposed.totalCpuMcpu - currentTotals.cpuMcpu),
    additionalMemoryMb: Math.max(0, proposed.totalMemoryMb - currentTotals.memoryMb),
    rollbackImageDiskMb,
  };
}

function makeReason(
  code: CapacityReasonCode,
  severity: CapacityReasonSeverity,
  extra?: {
    message?: string;
    resource?: LimitingResource;
    shortfall?: CapacityShortfall;
  },
): CapacityReasonDetail {
  return {
    code,
    severity,
    message: extra?.message ?? CAPACITY_REASON_MESSAGES[code],
    ...(extra?.resource ? { resource: extra.resource } : {}),
    ...(extra?.shortfall ? { shortfall: extra.shortfall } : {}),
  };
}

function formatMcpuAsCores(mcpu: number): string {
  const cores = mcpu / 1000;
  return Number.isInteger(cores) ? `${cores}` : cores.toFixed(2).replace(/0$/, "");
}

function compareServerId(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

interface ValidatedFilesystem {
  deviceId: string;
  coveredRoles: DiskPathRole[];
  totalMb: number;
  freeMb: number;
  pendingGrowthMb: number;
  totalInodes: number | null;
  freeInodes: number | null;
  pendingInodes: number;
}

function validateAndIndexFilesystems(
  rawFilesystems: readonly z.output<typeof ServerFilesystemSnapshotSchema>[],
): {
  byDevice: Map<string, ValidatedFilesystem>;
  roleToDevice: Map<DiskPathRole, string>;
  hasConflict: boolean;
} {
  const byDevice = new Map<string, ValidatedFilesystem>();
  const roleToDevice = new Map<DiskPathRole, string>();
  let hasConflict = false;

  for (const fs of rawFilesystems) {
    // Round available space DOWN and pending growth UP.
    const totalMb = Math.floor(fs.totalMb);
    const freeMb = Math.floor(fs.freeMb);
    const pendingGrowthMb = Math.ceil(fs.pendingGrowthMb);
    const totalInodes = fs.totalInodes !== null ? Math.floor(fs.totalInodes) : null;
    const freeInodes = fs.freeInodes !== null ? Math.floor(fs.freeInodes) : null;
    const pendingInodes = Math.ceil(fs.pendingInodes);

    if (freeMb > totalMb) {
      hasConflict = true;
    }
    if (
      totalInodes !== null &&
      freeInodes !== null &&
      freeInodes > totalInodes
    ) {
      hasConflict = true;
    }

    const existing = byDevice.get(fs.deviceId);
    if (existing) {
      if (
        existing.totalMb !== totalMb ||
        existing.freeMb !== freeMb ||
        existing.pendingGrowthMb !== pendingGrowthMb ||
        existing.totalInodes !== totalInodes ||
        existing.freeInodes !== freeInodes ||
        existing.pendingInodes !== pendingInodes
      ) {
        hasConflict = true;
      } else {
        for (const role of fs.coveredRoles) {
          if (!existing.coveredRoles.includes(role)) {
            existing.coveredRoles.push(role);
          }
        }
      }
    } else {
      byDevice.set(fs.deviceId, {
        deviceId: fs.deviceId,
        coveredRoles: [...new Set(fs.coveredRoles)],
        totalMb,
        freeMb,
        pendingGrowthMb,
        totalInodes,
        freeInodes,
        pendingInodes,
      });
    }

    for (const role of fs.coveredRoles) {
      const prevDevice = roleToDevice.get(role);
      if (prevDevice !== undefined && prevDevice !== fs.deviceId) {
        hasConflict = true;
      } else {
        roleToDevice.set(role, fs.deviceId);
      }
    }
  }

  return { byDevice, roleToDevice, hasConflict };
}

/**
 * Evaluates a single server snapshot against a resolved (or raw) workload specification.
 */
export function evaluateServerCapacity(
  rawServer: ServerCapacitySnapshot,
  workloadOrInput: ProposedWorkloadInput | ResolvedWorkloadRequirements,
  policyOverrides?: Partial<CapacityPolicy>,
): ServerPlacementEvaluation {
  const server = ServerCapacitySnapshotSchema.parse(rawServer);
  const workload: ResolvedWorkloadRequirements =
    "totalCpuMcpu" in workloadOrInput
      ? workloadOrInput
      : resolveWorkloadRequirements(workloadOrInput);
  const policy = policyOverrides
    ? CapacityPolicySchema.parse({ ...DEFAULT_CAPACITY_POLICY, ...policyOverrides })
    : DEFAULT_CAPACITY_POLICY;
  return evaluateServerCapacityValidated(server, workload, policy);
}

function evaluateServerCapacityValidated(
  server: z.output<typeof ServerCapacitySnapshotSchema>,
  workload: ResolvedWorkloadRequirements,
  policy: CapacityPolicy,
): ServerPlacementEvaluation {

  const reasons: CapacityReasonDetail[] = [];

  // 1. Operational state & freshness gates
  switch (server.operationalState) {
    case "paused":
      reasons.push(makeReason("server_paused", "exclude"));
      break;
    case "quarantined":
      reasons.push(makeReason("server_quarantined", "exclude"));
      break;
    case "offline":
      reasons.push(makeReason("server_offline", "exclude"));
      break;
    case "stale":
      reasons.push(makeReason("metrics_stale", "exclude"));
      break;
    case "metrics_unavailable":
      reasons.push(makeReason("metrics_unavailable", "review"));
      break;
    case "rebooting":
      reasons.push(makeReason("server_rebooting", "exclude"));
      break;
    case "recovering":
      reasons.push(makeReason("server_recovering", "exclude"));
      break;
    case "self_updating":
      reasons.push(makeReason("server_self_updating", "exclude"));
      break;
    case "active":
      break;
  }

  // Freshness uses BOTH hub receipt age and actual measurement age so re-sending
  // an old sample cannot refresh staleness.
  if (
    server.operationalState !== "offline" &&
    server.receivedAgeSeconds !== null &&
    server.receivedAgeSeconds >= policy.offlineAfterSeconds
  ) {
    reasons.push(makeReason("server_offline", "exclude"));
  } else if (server.sampleAgeSeconds === null) {
    if (
      server.operationalState !== "metrics_unavailable" &&
      server.operationalState !== "offline"
    ) {
      reasons.push(makeReason("metrics_unavailable", "review"));
    }
  } else {
    const effectiveAge = Math.max(
      server.sampleAgeSeconds,
      server.receivedAgeSeconds ?? 0,
    );
    if (
      server.operationalState !== "offline" &&
      server.operationalState !== "stale" &&
      effectiveAge >= policy.staleAfterSeconds
    ) {
      reasons.push(makeReason("metrics_stale", "exclude"));
    }
  }

  if (!server.cpuWarmupComplete) {
    reasons.push(makeReason("cpu_warmup_incomplete", "review"));
  }

  // 2. Heavy-work concurrency gate
  if (server.heavyWorkActive && workload.requiresHeavyWork) {
    reasons.push(makeReason("heavy_work_in_progress", "exclude"));
  }

  // 3. Workload uncertainty gates
  if (workload.limitsUnknown) {
    reasons.push(makeReason("limits_unknown", "review"));
  }
  if (workload.sourceType === "git" && !workload.gitBuildBounded) {
    reasons.push(makeReason("git_build_unbounded", "review"));
  }

  // 4. CPU architecture check
  if (workload.requiredArch !== null) {
    if (server.arch === "unknown") {
      reasons.push(makeReason("arch_unknown", "review"));
    } else if (server.arch !== workload.requiredArch) {
      reasons.push(
        makeReason("arch_mismatch", "exclude", {
          message: `Requires ${workload.requiredArch}, but this server is ${server.arch}.`,
        }),
      );
    }
  }

  // 5. Dual-bound RAM calculation (available rounded down, reserve rounded up; swap never counted)
  const totalRamMb = Math.floor(server.memory.totalMb);
  const ramReserveMb = Math.max(
    policy.ramReserveMinMb,
    ceilPercent(totalRamMb, policy.ramReservePercent),
  );
  const ramDenominatorMb = totalRamMb - ramReserveMb;
  let ramRoomMb: number | null = null;
  let ramAfterMb: number | null = null;
  let ramFraction: number | null = null;

  if (server.memory.availableMb === null) {
    if (!reasons.some((r) => r.code === "metrics_unavailable")) {
      reasons.push(makeReason("metrics_unavailable", "review", { resource: "ram" }));
    }
  } else {
    const availableRamMb = Math.floor(server.memory.availableMb);
    const committedHeadroomMb = totalRamMb - ramReserveMb - server.memory.committedMb;
    const liveHeadroomMb = availableRamMb - ramReserveMb;
    ramRoomMb = Math.max(
      0,
      Math.min(committedHeadroomMb, liveHeadroomMb) - server.memory.pendingMb,
    );
    ramAfterMb = ramRoomMb - workload.totalMemoryMb;

    if (ramDenominatorMb <= 0) {
      reasons.push(
        makeReason("invalid_capacity_denominator", "exclude", { resource: "ram" }),
      );
    } else if (ramRoomMb < workload.totalMemoryMb) {
      const deficit = workload.totalMemoryMb - ramRoomMb;
      reasons.push(
        makeReason("ram_insufficient", "exclude", {
          resource: "ram",
          message: `Needs ${deficit} MiB more RAM (${ramRoomMb} MiB free after reserve, ${workload.totalMemoryMb} MiB needed).`,
          shortfall: {
            unit: "MiB",
            needed: workload.totalMemoryMb,
            available: ramRoomMb,
            deficit,
          },
        }),
      );
    } else {
      ramFraction = ramAfterMb / ramDenominatorMb;
    }
  }

  // 6. Dual-bound CPU calculation (millicores)
  const totalMcpu = server.cpu.cores * 1000;
  const cpuReserveMcpu = ceilPercent(totalMcpu, policy.cpuReservePercent);
  const cpuDenominatorMcpu = totalMcpu - cpuReserveMcpu;
  let liveFreeCpuMcpu: number | null = null;
  let cpuRoomMcpu: number | null = null;
  let cpuAfterMcpu: number | null = null;
  let cpuFraction: number | null = null;

  if (server.cpu.avgUtilization1mPercent === null) {
    if (!reasons.some((r) => r.code === "metrics_unavailable")) {
      reasons.push(makeReason("metrics_unavailable", "review", { resource: "cpu" }));
    }
  } else {
    if (server.cpu.avgUtilization1mPercent >= policy.cpuHighUtilPercent) {
      reasons.push(
        makeReason("cpu_utilization_high", "exclude", {
          resource: "cpu",
          message: `1-minute average CPU usage is ${server.cpu.avgUtilization1mPercent}% (limit ${policy.cpuHighUtilPercent}%).`,
        }),
      );
    }
    // Round observed utilization UP in tenths of a percent so available CPU rounds DOWN.
    const usedTenths = Math.min(
      1000,
      Math.max(0, Math.ceil(server.cpu.avgUtilization1mPercent * 10)),
    );
    liveFreeCpuMcpu = Math.floor((totalMcpu * (1000 - usedTenths)) / 1000);
    const committedHeadroomMcpu = totalMcpu - cpuReserveMcpu - server.cpu.committedMcpu;
    const liveHeadroomMcpu = liveFreeCpuMcpu - cpuReserveMcpu;
    cpuRoomMcpu = Math.max(
      0,
      Math.min(committedHeadroomMcpu, liveHeadroomMcpu) - server.cpu.pendingMcpu,
    );
    cpuAfterMcpu = cpuRoomMcpu - workload.totalCpuMcpu;

    if (cpuDenominatorMcpu <= 0) {
      reasons.push(
        makeReason("invalid_capacity_denominator", "exclude", { resource: "cpu" }),
      );
    } else if (cpuRoomMcpu < workload.totalCpuMcpu) {
      const deficit = workload.totalCpuMcpu - cpuRoomMcpu;
      reasons.push(
        makeReason("cpu_insufficient", "exclude", {
          resource: "cpu",
          message: `Needs ${formatMcpuAsCores(deficit)} more CPU (${formatMcpuAsCores(cpuRoomMcpu)} CPU free after reserve, ${formatMcpuAsCores(workload.totalCpuMcpu)} CPU needed).`,
          shortfall: {
            unit: "mCPU",
            needed: workload.totalCpuMcpu,
            available: cpuRoomMcpu,
            deficit,
          },
        }),
      );
    } else {
      cpuFraction = cpuAfterMcpu / cpuDenominatorMcpu;
    }
  }

  // 7. Host pressure hard gates & moderate warnings
  const p = server.pressure;
  if (p) {
    const swapConfigured = p.swapTotalMb === null || p.swapTotalMb > 0;
    const swapThrashing =
      swapConfigured &&
      ((p.swapUsagePercent !== null && p.swapUsagePercent >= policy.swapDeferPercent) ||
        (p.swapUsedMb !== null && p.swapUsedMb >= policy.swapDeferUsedMb));
    const swapWarning =
      !swapThrashing &&
      swapConfigured &&
      ((p.swapUsagePercent !== null && p.swapUsagePercent >= policy.swapWarnPercent) ||
        (p.swapUsedMb !== null && p.swapUsedMb >= policy.swapWarnUsedMb));

    if (swapThrashing) {
      reasons.push(makeReason("swap_thrashing", "exclude", { resource: "ram" }));
    } else if (swapWarning) {
      reasons.push(makeReason("swap_warning", "warn", { resource: "ram" }));
    }

    if (p.cpuStealPercent !== null && p.cpuStealPercent >= policy.stealDeferPercent) {
      reasons.push(makeReason("cpu_steal_high", "exclude", { resource: "cpu" }));
    } else if (p.cpuStealPercent !== null && p.cpuStealPercent >= policy.stealWarnPercent) {
      reasons.push(makeReason("cpu_steal_warning", "warn", { resource: "cpu" }));
    }

    if (p.cpuIowaitPercent !== null && p.cpuIowaitPercent >= policy.iowaitWarnPercent) {
      reasons.push(makeReason("disk_iowait_warning", "warn", { resource: "disk" }));
    }

    const memPsiHigh =
      (p.memoryPsiFullAvg60 !== null &&
        p.memoryPsiFullAvg60 >= policy.memoryPsiFullDeferPercent) ||
      (p.memoryPsiSomeAvg60 !== null &&
        p.memoryPsiSomeAvg60 >= policy.memoryPsiSomeDeferPercent);
    if (memPsiHigh) {
      reasons.push(makeReason("memory_pressure_high", "exclude", { resource: "ram" }));
    } else if (
      p.memoryPsiSomeAvg60 !== null &&
      p.memoryPsiSomeAvg60 >= policy.memoryPsiSomeWarnPercent
    ) {
      reasons.push(makeReason("memory_pressure_warning", "warn", { resource: "ram" }));
    }

    if (p.ioPsiSomeAvg60 !== null && p.ioPsiSomeAvg60 >= policy.ioPsiSomeDeferPercent) {
      reasons.push(makeReason("io_pressure_high", "exclude", { resource: "disk" }));
    } else if (
      p.ioPsiSomeAvg60 !== null &&
      p.ioPsiSomeAvg60 >= policy.ioPsiSomeWarnPercent
    ) {
      reasons.push(makeReason("io_pressure_warning", "warn", { resource: "disk" }));
    }
  }

  // 8. Filesystem & inode checks grouped by underlying deviceId
  const { byDevice, roleToDevice, hasConflict } = validateAndIndexFilesystems(
    server.filesystems,
  );
  if (hasConflict) {
    reasons.push(makeReason("mount_coverage_incomplete", "review", { resource: "disk" }));
  }

  const requestedByDevice = new Map<string, { growthMb: number; inodes: number }>();
  if (workload.diskRequirements === null) {
    reasons.push(makeReason("disk_unverified", "review", { resource: "disk" }));
  } else if (byDevice.size === 0) {
    reasons.push(makeReason("disk_unverified", "review", { resource: "disk" }));
  } else {
    let missingRoleCoverage = false;
    for (const req of workload.diskRequirements) {
      const deviceId = roleToDevice.get(req.role);
      if (!deviceId) {
        missingRoleCoverage = true;
        continue;
      }
      const prev = requestedByDevice.get(deviceId);
      if (prev) {
        prev.growthMb += req.peakGrowthMb;
        prev.inodes += req.peakInodes;
      } else {
        requestedByDevice.set(deviceId, {
          growthMb: req.peakGrowthMb,
          inodes: req.peakInodes,
        });
      }
    }
    if (missingRoleCoverage && !hasConflict) {
      reasons.push(
        makeReason("mount_coverage_incomplete", "review", { resource: "disk" }),
      );
    }
  }

  const filesystemEvals: FilesystemRoomEvaluation[] = [];
  let minDiskRoomMb: number | null = null;
  let minDiskAfterMb: number | null = null;
  let minInodeRoom: number | null = null;
  let minDiskFraction: number | null = null;
  let hasInodeShortfall = false;
  let hasInodesUnverified = false;
  let hasInvalidDiskDenom = false;

  const sortedDevices = Array.from(byDevice.values()).sort((a, b) =>
    compareServerId(a.deviceId, b.deviceId),
  );

  for (const fs of sortedDevices) {
    const floorMb = Math.max(
      policy.diskFloorMinMb,
      ceilPercent(fs.totalMb, policy.diskFloorPercent),
    );
    const denominatorMb = fs.totalMb - floorMb;
    const rawDiskHeadroomMb = fs.freeMb - floorMb - fs.pendingGrowthMb;
    const roomMb = Math.max(0, rawDiskHeadroomMb);
    const req = requestedByDevice.get(fs.deviceId);
    const isAffected = req !== undefined;
    const requestedMb = req?.growthMb ?? 0;
    const requestedInodes = req?.inodes ?? 0;
    const rawDiskAfterMb = rawDiskHeadroomMb - requestedMb;
    const afterMb = roomMb - requestedMb;

    let remainingFraction: number | null = null;
    if (denominatorMb > 0 && rawDiskAfterMb >= 0) {
      remainingFraction = rawDiskAfterMb / denominatorMb;
    }

    let inodeFloor: number | null = null;
    let rawInodeHeadroom: number | null = null;
    let inodeRoom: number | null = null;
    let inodeAfter: number | null = null;
    if (fs.totalInodes !== null && fs.freeInodes !== null) {
      inodeFloor = Math.max(
        policy.inodeFloorMin,
        ceilPercent(fs.totalInodes, policy.inodeFloorPercent),
      );
      rawInodeHeadroom = fs.freeInodes - inodeFloor - fs.pendingInodes;
      inodeRoom = Math.max(0, rawInodeHeadroom);
      inodeAfter = inodeRoom - requestedInodes;
    }

    filesystemEvals.push({
      deviceId: fs.deviceId,
      coveredRoles: fs.coveredRoles,
      totalMb: fs.totalMb,
      freeMb: fs.freeMb,
      floorMb,
      pendingGrowthMb: fs.pendingGrowthMb,
      roomMb,
      requestedMb,
      afterMb,
      denominatorMb,
      remainingFraction,
      totalInodes: fs.totalInodes,
      freeInodes: fs.freeInodes,
      inodeFloor,
      pendingInodes: fs.pendingInodes,
      inodeRoom,
      requestedInodes,
      inodeAfter,
    });

    if (isAffected) {
      minDiskRoomMb = minDiskRoomMb === null ? roomMb : Math.min(minDiskRoomMb, roomMb);
      minDiskAfterMb =
        minDiskAfterMb === null ? afterMb : Math.min(minDiskAfterMb, afterMb);

      if (denominatorMb <= 0) {
        hasInvalidDiskDenom = true;
      } else if (rawDiskAfterMb < 0) {
        const deficit = -rawDiskAfterMb;
        const neededTotalMb = floorMb + fs.pendingGrowthMb + requestedMb;
        reasons.push(
          makeReason("disk_insufficient", "exclude", {
            resource: "disk",
            message: `Needs ${deficit} MiB more free disk space on an affected filesystem (${fs.freeMb} MiB free, ${neededTotalMb} MiB needed including safety floor and pending writes).`,
            shortfall: {
              unit: "MiB",
              needed: neededTotalMb,
              available: fs.freeMb,
              deficit,
            },
          }),
        );
      } else if (remainingFraction !== null) {
        minDiskFraction =
          minDiskFraction === null
            ? remainingFraction
            : Math.min(minDiskFraction, remainingFraction);
      }

      if (inodeRoom === null || inodeFloor === null || rawInodeHeadroom === null) {
        hasInodesUnverified = true;
      } else {
        minInodeRoom =
          minInodeRoom === null ? inodeRoom : Math.min(minInodeRoom, inodeRoom);
        const rawInodeAfter = rawInodeHeadroom - requestedInodes;
        if (fs.totalInodes !== null && fs.totalInodes - inodeFloor <= 0) {
          hasInvalidDiskDenom = true;
        } else if (rawInodeAfter < 0) {
          hasInodeShortfall = true;
          const deficit = -rawInodeAfter;
          const freeInodes = fs.freeInodes ?? 0;
          const neededTotalInodes =
            inodeFloor + fs.pendingInodes + requestedInodes;
          reasons.push(
            makeReason("inodes_insufficient", "exclude", {
              resource: "inodes",
              message: `Affected filesystem needs ${deficit} more free file slots (inodes) above the safety floor.`,
              shortfall: {
                unit: "inodes",
                needed: neededTotalInodes,
                available: freeInodes,
                deficit,
              },
            }),
          );
        }
      }
    }
  }

  if (hasInvalidDiskDenom) {
    reasons.push(
      makeReason("invalid_capacity_denominator", "exclude", { resource: "disk" }),
    );
  }
  if (hasInodesUnverified && !hasInodeShortfall) {
    reasons.push(makeReason("inodes_unverified", "review", { resource: "inodes" }));
  }

  // If workload requested empty diskRequirements array `[]` (no disk needed),
  // still ensure any reported filesystem's overall room is summarized without blocking.
  if (
    workload.diskRequirements !== null &&
    workload.diskRequirements.length === 0 &&
    filesystemEvals.length > 0 &&
    minDiskRoomMb === null
  ) {
    for (const fsEval of filesystemEvals) {
      minDiskRoomMb =
        minDiskRoomMb === null ? fsEval.roomMb : Math.min(minDiskRoomMb, fsEval.roomMb);
      minDiskAfterMb =
        minDiskAfterMb === null
          ? fsEval.afterMb
          : Math.min(minDiskAfterMb, fsEval.afterMb);
      if (fsEval.inodeRoom !== null) {
        minInodeRoom =
          minInodeRoom === null
            ? fsEval.inodeRoom
            : Math.min(minInodeRoom, fsEval.inodeRoom);
      }
      if (fsEval.remainingFraction !== null) {
        minDiskFraction =
          minDiskFraction === null
            ? fsEval.remainingFraction
            : Math.min(minDiskFraction, fsEval.remainingFraction);
      }
    }
  }

  // 9. Determine final verdict, pressure tier, and bottleneck resource
  const hasExclude = reasons.some((r) => r.severity === "exclude");
  const hasReview = reasons.some((r) => r.severity === "review");
  const hasWarn = reasons.some((r) => r.severity === "warn");

  const verdict: CapacityVerdict = hasExclude
    ? "excluded"
    : hasReview
      ? "needs_local_review"
      : "fit";

  let bottleneckFraction: number | null = null;
  let limitingResource: LimitingResource | null = null;
  let pressureTier: PressureTier | null = null;

  if (verdict === "fit") {
    pressureTier = hasWarn ? 1 : 0;

    // Candidate resource fractions in deterministic tie-break order: ram -> cpu -> disk
    const candidates: Array<{ resource: LimitingResource; fraction: number }> = [];
    if (ramFraction !== null) {
      candidates.push({ resource: "ram", fraction: ramFraction });
    }
    if (cpuFraction !== null) {
      candidates.push({ resource: "cpu", fraction: cpuFraction });
    }
    if (minDiskFraction !== null) {
      candidates.push({ resource: "disk", fraction: minDiskFraction });
    }

    for (const candidate of candidates) {
      if (
        bottleneckFraction === null ||
        candidate.fraction < bottleneckFraction
      ) {
        bottleneckFraction = candidate.fraction;
        limitingResource = candidate.resource;
      }
    }
  } else {
    // Surface primary limiting resource for excluded/review servers if one caused failure
    const resourceFailure = reasons.find(
      (r) =>
        (r.severity === "exclude" || r.severity === "review") &&
        r.resource !== undefined,
    );
    limitingResource = resourceFailure?.resource ?? null;
  }

  return {
    serverId: server.serverId,
    verdict,
    pressureTier,
    bottleneckFraction,
    limitingResource,
    room: {
      ramReserveMb,
      ramRoomMb,
      ramAfterMb,
      cpuReserveMcpu,
      liveFreeCpuMcpu,
      cpuRoomMcpu,
      cpuAfterMcpu,
      minDiskRoomMb,
      minDiskAfterMb,
      minInodeRoom,
      filesystems: filesystemEvals,
    },
    reasons,
  };
}

/**
 * Evaluates a set of servers and returns a reproducible, deterministically sorted
 * placement shortlist with plain-English reasons for every excluded, stressed, or
 * uncertain server.
 */
export function rankPlacementCandidates(
  servers: readonly ServerCapacitySnapshot[],
  rawWorkload: ProposedWorkloadInput,
  policyOverrides?: Partial<CapacityPolicy>,
): PlacementShortlist {
  const workload = resolveWorkloadRequirements(rawWorkload);
  const policy = policyOverrides
    ? CapacityPolicySchema.parse({ ...DEFAULT_CAPACITY_POLICY, ...policyOverrides })
    : DEFAULT_CAPACITY_POLICY;

  const seenIds = new Set<string>();
  const evaluations: ServerPlacementEvaluation[] = [];

  for (const server of servers) {
    const parsed = ServerCapacitySnapshotSchema.parse(server);
    if (seenIds.has(parsed.serverId)) {
      throw new Error(
        `Duplicate serverId "${parsed.serverId}" in placement candidates.`,
      );
    }
    seenIds.add(parsed.serverId);
    evaluations.push(evaluateServerCapacityValidated(parsed, workload, policy));
  }

  const fits = evaluations
    .filter((e) => e.verdict === "fit")
    .sort((a, b) => {
      const tierDiff = (a.pressureTier ?? 1) - (b.pressureTier ?? 1);
      if (tierDiff !== 0) return tierDiff;
      const fracDiff = (b.bottleneckFraction ?? -1) - (a.bottleneckFraction ?? -1);
      if (fracDiff !== 0) return fracDiff;
      return compareServerId(a.serverId, b.serverId);
    });

  const needsReview = evaluations
    .filter((e) => e.verdict === "needs_local_review")
    .sort((a, b) => compareServerId(a.serverId, b.serverId));

  const excluded = evaluations
    .filter((e) => e.verdict === "excluded")
    .sort((a, b) => compareServerId(a.serverId, b.serverId));

  const recommended = fits[0] ?? null;

  let summary: string;
  if (servers.length === 0) {
    summary = "No servers available to evaluate.";
  } else if (recommended !== null) {
    const cleanCount = fits.filter((f) => f.pressureTier === 0).length;
    if (recommended.pressureTier === 0) {
      summary =
        cleanCount === 1
          ? "1 server fits cleanly."
          : `${cleanCount} servers fit cleanly.`;
    } else {
      summary =
        fits.length === 1
          ? "1 server fits with moderate pressure warnings."
          : `${fits.length} servers fit with moderate pressure warnings.`;
    }
  } else if (needsReview.length > 0 && excluded.length === 0) {
    summary =
      needsReview.length === 1
        ? "No confirmed fit. 1 server needs local review."
        : `No confirmed fit. ${needsReview.length} servers need local review.`;
  } else if (excluded.length > 1 && needsReview.length === 0) {
    summary = `No single server fits (${excluded.length} servers excluded; one app cannot be split across multiple small servers).`;
  } else {
    summary = `No confirmed fit (${needsReview.length} need local review, ${excluded.length} excluded).`;
  }

  return {
    workload,
    recommended,
    fits,
    needsReview,
    excluded,
    all: [...fits, ...needsReview, ...excluded],
    summary,
  };
}
