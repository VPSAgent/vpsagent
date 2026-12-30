import { z } from "zod";
import { type EarlyWarningSwitches, EarlyWarningSwitchesSchema } from "./early-warnings.js";
import { McpTokenScopeSchema } from "./mcp.js";

export const AppSourceTypeSchema = z.enum(["image", "git"]);
export type AppSourceType = z.infer<typeof AppSourceTypeSchema>;

export const GitProviderSchema = z.enum(["github"]);
export type GitProvider = z.infer<typeof GitProviderSchema>;

export const GitCredentialRecordSchema = z.object({
  id: z.string().min(1),
  provider: GitProviderSchema.default("github"),
  label: z.string().min(1).max(80),
  accountLogin: z.string().max(100).nullable().default(null),
  tokenHint: z.string().min(4).max(32),
  isDefault: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.string().nullable().default(null),
});
export type GitCredentialRecord = z.infer<typeof GitCredentialRecordSchema>;

export const GithubRepoSummarySchema = z.object({
  fullName: z.string(),
  name: z.string(),
  owner: z.string(),
  private: z.boolean(),
  defaultBranch: z.string().nullable(),
  htmlUrl: z.string(),
  description: z.string().nullable(),
  updatedAt: z.string().nullable(),
  credentialId: z.string(),
  credentialLabel: z.string(),
});
export type GithubRepoSummary = z.infer<typeof GithubRepoSummarySchema>;

export const CompanionServiceTypeSchema = z.enum(["postgres", "redis"]);
export type CompanionServiceType = z.infer<typeof CompanionServiceTypeSchema>;

export const CompanionServiceSchema = z.object({
  type: CompanionServiceTypeSchema,
  version: z.string().min(1).max(32).optional(),
  envKey: z.string().min(1).max(64).optional(),
});
export type CompanionService = z.infer<typeof CompanionServiceSchema>;

export const AppStatusSchema = z.enum([
  "provisioning",
  "building",
  "running",
  "stopped",
  "error",
]);
export type AppStatus = z.infer<typeof AppStatusSchema>;

export const AppTemplateIdSchema = z.enum([
  "t3-code",
  "uptime-kuma",
  "vaultwarden",
  "miniflux",
  "actual-budget",
  "trilium",
]);
export type AppTemplateId = z.infer<typeof AppTemplateIdSchema>;

/**
 * Optional container runtime knobs kept with each app so every re-deploy, rebuild,
 * settings change and rollback regenerates the same Locked Apartment blueprint.
 * `null` / `false` always means "use the safe VPSAgent default".
 */
export const AppRuntimeOptionsSchema = z.object({
  /** Built-in preset this app was created from (e.g. "t3-code"). */
  template: AppTemplateIdSchema.nullable().default(null),
  /** Numeric non-root "uid" or "uid:gid" the app container runs as. */
  runAsUser: z.string().min(1).max(23).nullable().default(null),
  /** Where the kept `./data` folder is mounted inside the container (default /app/data). */
  dataMountTarget: z.string().min(1).max(64).nullable().default(null),
  /** Also keep a `./workspace` folder mounted at /workspace. */
  mountWorkspace: z.boolean().default(false),
  /** Max processes inside the app container (default 512). */
  pidsLimit: z.number().int().nullable().default(null),
  /** Shared memory (/dev/shm) size in MB, e.g. for headless Chrome (default Docker's 64 MB). */
  shmSizeMb: z.number().int().nullable().default(null),
  /** Give the main app container access to the server's NVIDIA GPU (CUDA, utility, video/NVENC). */
  gpu: z.boolean().default(false),
});
export type AppRuntimeOptions = z.infer<typeof AppRuntimeOptionsSchema>;

export const DEFAULT_APP_RUNTIME_OPTIONS: AppRuntimeOptions = Object.freeze({
  template: null,
  runAsUser: null,
  dataMountTarget: null,
  mountWorkspace: false,
  pidsLimit: null,
  shmSizeMb: null,
  gpu: false,
}) as AppRuntimeOptions;

/** Most web addresses one app may have besides its main one. */
export const MAX_EXTRA_DOMAINS = 10;

/** One more web address of an app, next to its main `domain`. */
export const ExtraDomainSchema = z.object({
  domain: z.string().trim().min(1).max(253),
  /** True sends visitors on to the main address. False shows the app at this address too. */
  redirect: z.boolean().default(false),
});
export type ExtraDomain = z.infer<typeof ExtraDomainSchema>;
export const ExtraDomainsSchema = z.array(ExtraDomainSchema).max(MAX_EXTRA_DOMAINS);

/** Sleeping while nobody visits. `status` is "stopped" while `asleepSince` is set. */
export const AppSleepSchema = z.object({
  /** Hours without visitors before the app falls asleep. Null: it never sleeps. */
  afterHours: z.number().int().positive().nullable(),
  asleepSince: z.string().nullable(),
  lastVisitAt: z.string().nullable(),
  wakesLastDay: z.number().int().nonnegative(),
  /** Why sleeping cannot be turned on for this app, in plain words. */
  cannotSleepBecause: z.string().nullable(),
});
export type AppSleep = z.infer<typeof AppSleepSchema>;

export const AppRecordSchema = z.object({
  slug: z.string().min(2).max(48),
  name: z.string().min(1).max(100),
  sourceType: AppSourceTypeSchema,
  image: z.string().min(1).max(255).nullable(),
  gitRepoUrl: z.string().min(1).max(500).nullable(),
  gitBranch: z.string().min(1).max(120).nullable(),
  dockerfilePath: z.string().min(1).max(200).default("Dockerfile"),
  domain: z.string().min(1).max(253).nullable(),
  /** Always empty for an app without a main `domain`. */
  extraDomains: ExtraDomainsSchema.default([]),
  /** Visitors must enter a password on every address. Only the owner can change this. */
  passwordProtected: z.boolean().default(false),
  folderPath: z.string().min(1),
  internalPort: z.number().int().min(1).max(65535),
  probeHttp: z.boolean().default(true),
  probePath: z.string().min(1).max(128).default("/"),
  status: AppStatusSchema,
  /** Always set by the store. Use `isAsleep` to tell a sleeping app from a stopped one. */
  sleep: AppSleepSchema.optional(),
  cpuLimit: z.string().min(1).max(16),
  memoryLimitMb: z.number().int().min(64).max(131072),
  companions: z.array(CompanionServiceSchema).default([]),
  lastCommitSha: z.string().max(64).nullable().default(null),
  detectedRuntime: z.string().max(48).nullable().default(null),
  envExampleKeys: z.array(z.string().min(1).max(128)).default([]),
  gitCredentialId: z.string().max(64).nullable().default(null),
  webhookEnabled: z.boolean().default(false),
  webhookLastTriggeredAt: z.string().nullable().default(null),
  previousCommitSha: z.string().max(64).nullable().default(null),
  previousImage: z.string().max(255).nullable().default(null),
  rollbackAvailable: z.boolean().default(false),
  previewOfSlug: z.string().min(2).max(48).nullable().default(null),
  previewBranch: z.string().min(1).max(120).nullable().default(null),
  previewExpiresAt: z.string().nullable().default(null),
  runtimeOptions: AppRuntimeOptionsSchema.default(() => ({
    ...DEFAULT_APP_RUNTIME_OPTIONS,
  })),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AppRecord = z.infer<typeof AppRecordSchema>;

export const DetectedRuntimeSchema = z.enum([
  "dockerfile",
  "nextjs",
  "vite-static",
  "node",
  "python",
  "go",
  "rust",
  "php",
  "ruby",
  "bun",
  "deno",
  "static",
  "unknown",
]);
export type DetectedRuntime = z.infer<typeof DetectedRuntimeSchema>;

export const DeploymentStatusSchema = z.enum([
  "queued",
  "cloning",
  "building",
  "starting",
  "verifying",
  "succeeded",
  "failed",
]);
export type DeploymentStatus = z.infer<typeof DeploymentStatusSchema>;

export const DeploymentActionSchema = z.enum([
  "deploy_app",
  "rebuild_app",
  "rollback_app",
]);
export type DeploymentAction = z.infer<typeof DeploymentActionSchema>;

export const DeploymentRecordSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(2).max(48),
  action: DeploymentActionSchema,
  status: DeploymentStatusSchema,
  actor: z.enum(["user", "agent", "system"]),
  actorTokenId: z.string().nullable().default(null),
  sourceType: AppSourceTypeSchema,
  gitRepoUrl: z.string().nullable().default(null),
  gitBranch: z.string().nullable().default(null),
  commitSha: z.string().nullable().default(null),
  detectedRuntime: z.string().nullable().default(null),
  usedAutoDockerfile: z.boolean().default(false),
  domain: z.string().nullable().default(null),
  phaseDetail: z.string().nullable().default(null),
  buildLogs: z.array(z.string()).default([]),
  error: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable().default(null),
});
export type DeploymentRecord = z.infer<typeof DeploymentRecordSchema>;

export const AppEnvEntrySchema = z.object({
  key: z.string().min(1).max(128),
  isSecret: z.boolean(),
  maskedValue: z.string(),
  updatedAt: z.string(),
});
export type AppEnvEntry = z.infer<typeof AppEnvEntrySchema>;

export const RequestedEnvKeySchema = z.object({
  key: z.string().min(1).max(128),
  description: z.string().max(240).optional(),
  isSecret: z.boolean().default(true),
  required: z.boolean().default(true),
});
export type RequestedEnvKey = z.infer<typeof RequestedEnvKeySchema>;

export const AppEnvRequestSchema = z.object({
  slug: z.string().min(2).max(48),
  note: z.string().max(400).nullable().default(null),
  keys: z.array(RequestedEnvKeySchema).max(60),
  rebuildAfterSave: z.boolean().default(false),
  requestedBy: z.string().min(1).max(80),
  updatedAt: z.string(),
});
export type AppEnvRequest = z.infer<typeof AppEnvRequestSchema>;

export const ActorSchema = z.enum(["user", "agent", "system"]);
export type Actor = z.infer<typeof ActorSchema>;

export const RiskLevelSchema = z.enum(["low", "medium", "high"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const AuditEventSchema = z.object({
  id: z.string().min(1),
  actor: ActorSchema,
  actorTokenId: z.string().nullable().default(null),
  action: z.string().min(1).max(100),
  targetSlug: z.string().nullable(),
  summary: z.string().min(1).max(500),
  riskLevel: RiskLevelSchema,
  createdAt: z.string(),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const ApprovalStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "executed",
  "failed",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalActionTypeSchema = z.enum([
  "deploy_app",
  "rebuild_app",
  "rollback_app",
  "update_app_settings",
  "update_env",
  "set_domain",
  "start_app",
  "restart_app",
  "stop_app",
  "delete_app",
  "create_preview",
  "extend_preview",
  "promote_preview",
  "delete_preview",
  "exec_in_app",
  "save_task",
  "delete_task",
  "run_task",
  "run_host_command",
  "write_file",
  "delete_file",
  "manage_service",
  "docker_cleanup",
  "restart_vps",
  "shutdown_vps",
]);
export type ApprovalActionType = z.infer<typeof ApprovalActionTypeSchema>;

export const ApprovalExecutionReviewSchema = z.object({
  kind: z.enum([
    "host_command",
    "app_command",
    "file_write",
    "container_command",
  ]),
  label: z.string(),
  text: z.string(),
  path: z.string().optional(),
  cwd: z.string().nullable().optional(),
  service: z.string().optional(),
  /** For a command that will run again and again: when, in plain words. */
  schedule: z.string().optional(),
  append: z.boolean().optional(),
  createDirs: z.boolean().optional(),
  bytes: z.number().int().nonnegative().optional(),
  containsPossibleSecrets: z.boolean(),
  payloadSha256: z.string(),
});
export type ApprovalExecutionReview = z.infer<
  typeof ApprovalExecutionReviewSchema
>;

export const ApprovalRequestSchema = z.object({
  id: z.string().min(1),
  action: ApprovalActionTypeSchema,
  targetSlug: z.string().nullable(),
  summary: z.string().min(1).max(500),
  payload: z.record(z.string(), z.unknown()),
  requestedBy: z.string().min(1).max(120),
  tokenId: z.string().nullable().default(null),
  tokenScope: McpTokenScopeSchema,
  status: ApprovalStatusSchema,
  riskLevel: RiskLevelSchema,
  decidedBy: z.string().nullable(),
  decisionNote: z.string().nullable(),
  resultSummary: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
  executedAt: z.string().nullable(),
  /** When a pending request auto-expires; null once decided. */
  expiresAt: z.string().nullable().default(null),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const TlsStatusSchema = z.enum(["inactive", "pending", "active", "failed"]);
export type TlsStatus = z.infer<typeof TlsStatusSchema>;

export const SetupStateSchema = z.object({
  claimed: z.boolean(),
  domain: z.string().nullable(),
  appsBaseDomain: z.string().nullable().default(null),
  acmeEmail: z.string().nullable(),
  httpsActive: z.boolean().default(false),
  tlsStatus: TlsStatusSchema.default("inactive"),
  tlsError: z.string().nullable().default(null),
  claimedAt: z.string().nullable(),
  tailscaleDomain: z.string().nullable().default(null),
  tailscaleServeEnabled: z.boolean().default(false),
});
export type SetupState = z.infer<typeof SetupStateSchema>;

export const CpuBreakdownSchema = z.object({
  userPercent: z.number().min(0).max(100),
  systemPercent: z.number().min(0).max(100),
  iowaitPercent: z.number().min(0).max(100),
  stealPercent: z.number().min(0).max(100),
  idlePercent: z.number().min(0).max(100),
});
export type CpuBreakdown = z.infer<typeof CpuBreakdownSchema>;

export const PressureMetricSchema = z.object({
  someAvg10: z.number().nonnegative(),
  someAvg60: z.number().nonnegative(),
  someAvg300: z.number().nonnegative(),
  fullAvg10: z.number().nonnegative().nullable().default(null),
  fullAvg60: z.number().nonnegative().nullable().default(null),
  fullAvg300: z.number().nonnegative().nullable().default(null),
});
export type PressureMetric = z.infer<typeof PressureMetricSchema>;

export const HostPressureSchema = z.object({
  cpu: PressureMetricSchema.nullable().default(null),
  memory: PressureMetricSchema.nullable().default(null),
  io: PressureMetricSchema.nullable().default(null),
});
export type HostPressure = z.infer<typeof HostPressureSchema>;

export const HostIoRatesSchema = z.object({
  diskReadKbPerSec: z.number().nonnegative(),
  diskWriteKbPerSec: z.number().nonnegative(),
  netRxKbPerSec: z.number().nonnegative(),
  netTxKbPerSec: z.number().nonnegative(),
});
export type HostIoRates = z.infer<typeof HostIoRatesSchema>;

export const SystemMetricsSchema = z.object({
  hostname: z.string(),
  platform: z.string(),
  uptimeSeconds: z.number().nonnegative(),
  cpuCount: z.number().int().positive(),
  loadAverage1m: z.number().nonnegative(),
  loadAverage5m: z.number().nonnegative().optional(),
  loadAverage15m: z.number().nonnegative().optional(),
  cpuUsagePercent: z.number().min(0).max(100).optional(),
  cpuBreakdown: CpuBreakdownSchema.optional(),
  memoryTotalMb: z.number().nonnegative(),
  memoryUsedMb: z.number().nonnegative(),
  memoryAvailableMb: z.number().nonnegative().optional(),
  memoryCachedMb: z.number().nonnegative().optional(),
  memoryUsagePercent: z.number().min(0).max(100),
  swapTotalMb: z.number().nonnegative().optional(),
  swapUsedMb: z.number().nonnegative().optional(),
  swapUsagePercent: z.number().min(0).max(100).optional(),
  io: HostIoRatesSchema.optional(),
  pressure: HostPressureSchema.optional(),
  collectedAt: z.string(),
});
export type SystemMetrics = z.infer<typeof SystemMetricsSchema>;

export const DiskMetricsSchema = z.object({
  totalGb: z.number().nonnegative(),
  usedGb: z.number().nonnegative(),
  freeGb: z.number().nonnegative(),
  usedPercent: z.number().min(0).max(100),
  mount: z.string(),
  deviceId: z.string().min(1).max(64).optional(),
  totalInodes: z.number().int().nonnegative().nullable().optional(),
  freeInodes: z.number().int().nonnegative().nullable().optional(),
});
export type DiskMetrics = z.infer<typeof DiskMetricsSchema>;

export const HostFilesystemRoleSchema = z.enum([
  "docker",
  "app_data",
  "tmp",
  "backup_staging",
]);
export type HostFilesystemRole = z.infer<typeof HostFilesystemRoleSchema>;

export const HostFilesystemMetricsSchema = z.object({
  deviceId: z.string().min(1).max(64),
  coveredRoles: z.array(HostFilesystemRoleSchema).min(1),
  totalMb: z.number().nonnegative(),
  freeMb: z.number().nonnegative(),
  usedMb: z.number().nonnegative().optional(),
  totalInodes: z.number().int().nonnegative().nullable().default(null),
  freeInodes: z.number().int().nonnegative().nullable().default(null),
});
export type HostFilesystemMetrics = z.infer<typeof HostFilesystemMetricsSchema>;

export const HostGpuDeviceSchema = z.object({
  name: z.string().min(1).max(200),
  memoryMb: z.number().int().nonnegative().nullable().default(null),
});
export type HostGpuDevice = z.infer<typeof HostGpuDeviceSchema>;

export const HostGpuSupportSchema = z.object({
  /** True only when the host has a working NVIDIA GPU and Docker's "nvidia" runtime. */
  available: z.boolean(),
  provider: z.literal("nvidia").nullable().default(null),
  driverPresent: z.boolean(),
  toolkitConfigured: z.boolean(),
  devices: z.array(HostGpuDeviceSchema).default([]),
  /** Plain-English reason when `available` is false; null when ready. */
  reason: z.string().nullable().default(null),
});
export type HostGpuSupport = z.infer<typeof HostGpuSupportSchema>;

export const ContainerResourceRoleSchema = z.enum([
  "app",
  "companion",
  "core",
  "other",
]);
export type ContainerResourceRole = z.infer<typeof ContainerResourceRoleSchema>;

export const ContainerResourceStatSchema = z.object({
  id: z.string(),
  name: z.string(),
  appSlug: z.string().nullable().default(null),
  role: ContainerResourceRoleSchema.default("other"),
  cpuPercent: z.number().nonnegative(),
  memoryUsedMb: z.number().nonnegative(),
  memoryLimitMb: z.number().nonnegative().nullable().default(null),
  memoryPercent: z.number().nonnegative(),
  netRxMb: z.number().nonnegative().default(0),
  netTxMb: z.number().nonnegative().default(0),
  blockReadMb: z.number().nonnegative().default(0),
  blockWriteMb: z.number().nonnegative().default(0),
  pids: z.number().int().nonnegative().default(0),
});
export type ContainerResourceStat = z.infer<typeof ContainerResourceStatSchema>;

export const HostProcessStatSchema = z.object({
  pid: z.number().int().nonnegative(),
  name: z.string(),
  cpuPercent: z.number().nonnegative(),
  memoryPercent: z.number().nonnegative(),
  memoryMb: z.number().nonnegative(),
  state: z.string().default(""),
});
export type HostProcessStat = z.infer<typeof HostProcessStatSchema>;

export const TelemetryRangeSchema = z.enum(["15m", "1h", "6h", "24h"]);
export type TelemetryRange = z.infer<typeof TelemetryRangeSchema>;

export const TelemetrySampleSchema = z.object({
  collectedAt: z.string(),
  cpuPercent: z.number().min(0).max(100),
  cpuUserPercent: z.number().min(0).max(100).nullable().default(null),
  cpuSystemPercent: z.number().min(0).max(100).nullable().default(null),
  cpuIowaitPercent: z.number().min(0).max(100).nullable().default(null),
  cpuStealPercent: z.number().min(0).max(100).nullable().default(null),
  load1m: z.number().nonnegative(),
  load5m: z.number().nonnegative().nullable().default(null),
  load15m: z.number().nonnegative().nullable().default(null),
  memoryUsedMb: z.number().nonnegative(),
  memoryTotalMb: z.number().nonnegative(),
  memoryPercent: z.number().min(0).max(100),
  swapUsedMb: z.number().nonnegative().nullable().default(null),
  swapTotalMb: z.number().nonnegative().nullable().default(null),
  swapPercent: z.number().min(0).max(100).nullable().default(null),
  diskUsedGb: z.number().nonnegative(),
  diskTotalGb: z.number().nonnegative(),
  diskPercent: z.number().min(0).max(100),
  diskReadKbPerSec: z.number().nonnegative().nullable().default(null),
  diskWriteKbPerSec: z.number().nonnegative().nullable().default(null),
  netRxKbPerSec: z.number().nonnegative().nullable().default(null),
  netTxKbPerSec: z.number().nonnegative().nullable().default(null),
  psiCpuSome10: z.number().nonnegative().nullable().default(null),
  psiMemorySome10: z.number().nonnegative().nullable().default(null),
  psiIoSome10: z.number().nonnegative().nullable().default(null),
});
export type TelemetrySample = z.infer<typeof TelemetrySampleSchema>;
/** A sample to save: readings that are left out are saved as unknown. */
export type TelemetrySampleInput = z.input<typeof TelemetrySampleSchema>;

export const TelemetrySeriesSummarySchema = z.object({
  min: z.number(),
  avg: z.number(),
  p95: z.number(),
  max: z.number(),
});
export type TelemetrySeriesSummary = z.infer<
  typeof TelemetrySeriesSummarySchema
>;

export const TelemetryHistorySummarySchema = z.object({
  sampleCount: z.number().int().nonnegative(),
  oldestAt: z.string().nullable(),
  newestAt: z.string().nullable(),
  cpuPercent: TelemetrySeriesSummarySchema.nullable(),
  cpuStealPercent: TelemetrySeriesSummarySchema.nullable(),
  cpuIowaitPercent: TelemetrySeriesSummarySchema.nullable(),
  load1m: TelemetrySeriesSummarySchema.nullable(),
  memoryPercent: TelemetrySeriesSummarySchema.nullable(),
  swapPercent: TelemetrySeriesSummarySchema.nullable(),
  diskPercent: TelemetrySeriesSummarySchema.nullable(),
  diskWriteKbPerSec: TelemetrySeriesSummarySchema.nullable(),
  netRxKbPerSec: TelemetrySeriesSummarySchema.nullable(),
  netTxKbPerSec: TelemetrySeriesSummarySchema.nullable(),
});
export type TelemetryHistorySummary = z.infer<
  typeof TelemetryHistorySummarySchema
>;

export const PerformanceInsightSeveritySchema = z.enum(["ok", "warn", "high"]);
export type PerformanceInsightSeverity = z.infer<
  typeof PerformanceInsightSeveritySchema
>;

export const PerformanceInsightCategorySchema = z.enum([
  "cpu",
  "memory",
  "swap",
  "disk",
  "io",
  "container",
]);
export type PerformanceInsightCategory = z.infer<
  typeof PerformanceInsightCategorySchema
>;

export const PerformanceInsightSchema = z.object({
  id: z.string(),
  severity: PerformanceInsightSeveritySchema,
  category: PerformanceInsightCategorySchema,
  title: z.string(),
  detail: z.string(),
  appSlug: z.string().nullable().default(null),
});
export type PerformanceInsight = z.infer<typeof PerformanceInsightSchema>;

export const NotificationChannelSchema = z.enum([
  "none",
  "discord",
  "slack",
  "telegram",
  "webhook",
]);
export type NotificationChannel = z.infer<typeof NotificationChannelSchema>;

export const NotificationSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  channel: NotificationChannelSchema.default("none"),
  hasTargetSecret: z.boolean().default(false),
  targetHint: z.string().nullable().default(null),
  telegramChatId: z.string().max(64).nullable().default(null),
  notifyOnApproval: z.boolean().default(true),
  notifyOnAppDown: z.boolean().default(true),
  notifyOnDeployFailure: z.boolean().default(true),
  notifyOnTaskFailure: z.boolean().default(true),
  notifyOnSignIn: z.boolean().default(true),
  ...EarlyWarningSwitchesSchema.shape,
  lastSentAt: z.string().nullable().default(null),
  lastError: z.string().nullable().default(null),
});
export type NotificationSettings = z.infer<typeof NotificationSettingsSchema>;

export interface NotificationRuntimeConfig extends EarlyWarningSwitches {
  enabled: boolean;
  channel: NotificationChannel;
  webhookUrl: string | null;
  telegramBotToken: string | null;
  telegramChatId: string | null;
  notifyOnApproval: boolean;
  notifyOnAppDown: boolean;
  notifyOnDeployFailure: boolean;
  notifyOnTaskFailure: boolean;
  notifyOnSignIn: boolean;
}
