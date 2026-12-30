import type {
  AggregatedServerState,
  AppSleep,
  ApprovalExecutionReview,
  BigBackupSize,
  CompanionService,
  ContainerResourceStat,
  ExtraDomain,
  FleetManagementMode,
  HostGpuSupport,
  HostProcessStat,
  McpTokenScope,
  OnServer,
  PerformanceInsight,
  SetupState,
  SystemMetrics,
  TailscaleBackendState,
  TelemetryHistorySummary,
  TelemetryRange,
  TelemetrySample,
} from "@vpsagent/shared";
import type {
  FleetOperationalState,
  FleetServerArch,
} from "../fleet-display";

// The dashboard uses the server's own types. A type is only written out below when it differs on
// purpose, mostly because an older server leaves something out.
export type {
  AggregatedServerState,
  AppEnvEntry,
  AppEnvRequest,
  AppSleep,
  ApprovalExecutionReview,
  BackupJob,
  BackupRunRecord,
  BackupStorageSettings,
  BigBackupSize,
  CompanionService,
  ContainerResourceStat,
  CpuBreakdown,
  DeploymentRecord,
  EarlyWarningSwitches,
  ExtraDomain,
  FleetManagementMode,
  GitCredentialRecord,
  GithubRepoSummary,
  HostGpuDevice,
  HostGpuSupport,
  HostIoRates,
  HostPressure,
  HostProcessStat,
  McpTokenScope,
  NotificationChannel,
  NotificationSettings,
  OnServer,
  PerformanceInsight,
  PressureMetric,
  RequestedEnvKey,
  ServerDataState,
  SetupState,
  SystemMetrics,
  TailscaleBackendState,
  TelemetryHistorySummary,
  TelemetryRange,
  TelemetrySample,
  TelemetrySeriesSummary,
  UpdateBackupStorageInput,
} from "@vpsagent/shared";

export interface FleetServerCounts {
  appsTotal: number;
  appsRunning: number;
  appsStopped: number;
  appsError: number;
  appsProvisioningOrBuilding: number;
  previewsActive: number;
  companionsPostgres: number;
  companionsRedis: number;
}

export interface FleetReasonDetail {
  code: string;
  severity: "exclude" | "review" | "warn";
  message: string;
  resource?: "ram" | "cpu" | "disk" | "inodes";
  shortfall?: {
    unit: "MiB" | "mCPU" | "inodes";
    needed: number;
    available: number;
    deficit: number;
  };
}

export interface FleetRoomSummary {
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
}

export interface FleetPlacementEvaluation {
  serverId: string;
  verdict: "fit" | "needs_local_review" | "excluded";
  pressureTier: 0 | 1 | null;
  bottleneckFraction: number | null;
  limitingResource: "ram" | "cpu" | "disk" | "inodes" | null;
  room: FleetRoomSummary;
  reasons: FleetReasonDetail[];
}

export interface FleetServerOverviewEntry {
  serverId: string;
  label: string;
  dashboardOrigin: string | null;
  isLocal: boolean;
  operationalState: FleetOperationalState;
  placementPaused?: boolean;
  quarantineReason: string | null;
  arch: FleetServerArch;
  lastContactAgeSeconds: number | null;
  sampleAgeSeconds: number | null;
  counts: FleetServerCounts | null;
  snapshot: {
    cpu: {
      cores: number;
      committedMcpu: number;
      pendingMcpu: number;
      avgUtilization1mPercent: number | null;
    };
    memory: {
      totalMb: number;
      availableMb: number | null;
      committedMb: number;
      pendingMb: number;
    };
    filesystems?: Array<{ totalMb: number; freeMb: number }>;
    cpuWarmupComplete: boolean;
    heavyWorkActive: boolean;
  };
  room: FleetRoomSummary;
  baselineFit: FleetPlacementEvaluation;
  pressureWarnings: string[];
  pairingGeneration: number | null;
  /** Newer servers only; see server/server-list.ts for the fallbacks. */
  connection?: ServerConnection;
  appVersion?: string | null;
  hostAdminEnabled?: boolean;
  managed?: boolean;
}

/** `watch-only`: health is visible, but the server cannot be managed from here. */
export type ServerConnection = "connected" | "offline" | "watch-only";

export interface FleetServersOverviewResponse {
  hubEnabled: boolean;
  hubServerId: string | null;
  hubOrigin: string | null;
  generatedAt: string;
  servers: FleetServerOverviewEntry[];
}

export interface FleetInviteSafeRecord {
  id: string;
  hubServerId: string;
  label: string;
  dashboardOrigin: string;
  memberServerId: string | null;
  /** Set when the new server takes the place of one that is already connected. */
  replacesServer?: string | null;
  sasCode: string | null;
  status: "open" | "pending_confirmation" | "consumed" | "expired" | "locked";
  failedAttempts: number;
  createdAt: string;
  expiresAt: string;
}

export interface FleetMemberLinkSafeRecord {
  hubServerId: string;
  hubOrigin: string;
  hubPublicKey: string;
  pairingGeneration: number;
  status: "pending_confirmation" | "active" | "revoked" | "repair_required";
  /** `monitor`: the main server only sees this server's health. */
  managementMode?: FleetManagementMode;
  inviteId: string | null;
  sasCode: string | null;
  /** Set while waiting: until then the main server can still confirm the code. */
  joinExpiresAt?: string | null;
  lastSeq: number;
  createdAt: string;
  updatedAt: string;
}

export interface FleetStateEvent {
  id: number;
  serverId: string;
  eventType: string;
  detail: string;
  createdAt: string;
}

export interface FleetStatusOverviewResponse {
  hubEnabled: boolean;
  hubServerId: string | null;
  hubOrigin: string | null;
  invites: FleetInviteSafeRecord[];
  memberLink: FleetMemberLinkSafeRecord | null;
  recentEvents: FleetStateEvent[];
}

export interface FleetRecommendRequest {
  sourceType?: "image" | "git";
  template?: string | null;
  cpuLimit?: string;
  memoryLimitMb?: number;
  companions?: Array<{ type: "postgres" | "redis" }>;
  requiredArch?: "amd64" | "arm64" | null;
  requiresHeavyWork?: boolean;
  gitBuildBounded?: boolean;
  diskRequirements?: Array<{
    role: "docker" | "app_data" | "tmp" | "backup_staging";
    peakGrowthMb: number;
    peakInodes?: number;
  }> | null;
}

export interface FleetRecommendResponse {
  generatedAt: string;
  shortlist: {
    recommended: FleetPlacementEvaluation | null;
    fits: FleetPlacementEvaluation[];
    needsReview: FleetPlacementEvaluation[];
    excluded: FleetPlacementEvaluation[];
    all: FleetPlacementEvaluation[];
    summary: string;
  };
  serverMeta: Record<
    string,
    {
      label: string;
      dashboardOrigin: string | null;
      isLocal: boolean;
      arch: FleetServerArch;
      operationalState: FleetOperationalState;
      lastContactAgeSeconds: number | null;
    }
  >;
}

export interface CapacityAdmissionStatusResponse {
  enforced: boolean;
  capacityRevision: number;
  activeHolds: Array<{
    id: string;
    slug: string | null;
    action: string;
    status: string;
  }>;
}

export interface TailscaleServeConflictDetails {
  funnelActive: boolean;
  preservedFunnelSiblings: string[];
  replacedRootRoute: string | null;
  removedMcpRoute: string | null;
}

export interface TailscaleStatus {
  installed: boolean;
  serviceActive: boolean;
  connected: boolean;
  backendState: TailscaleBackendState;
  tailscaleIp: string | null;
  tailscaleIps: string[];
  hostname: string | null;
  dnsName: string | null;
  tailnetName: string | null;
  magicDnsEnabled: boolean;
  httpsCertsAvailable: boolean;
  loginUrl: string | null;
  serveEnabled: boolean;
  serveTarget: string | null;
  serveUrl: string | null;
  mcpUrl: string | null;
  serveConflict: string | null;
  serveConflictDetails: TailscaleServeConflictDetails | null;
  cliVersion: string | null;
  detail: string | null;
}

export interface TailscaleStatusResponse {
  status: TailscaleStatus;
  bridgeSupported: boolean;
  setup: SetupState;
}

export interface TwoFactorStatus {
  enabled: boolean;
  enabledAt: string | null;
  recoveryCodesRemaining: number;
}

export interface TwoFactorSetupStartResponse {
  secret: string;
  formattedSecret: string;
  otpauthUri: string;
  qrSvg: string;
}

export interface SessionInfo {
  claimed: boolean;
  authenticated: boolean;
  setup: SetupState;
  publicIp: string | null;
  twoFactor?: TwoFactorStatus;
  /** Set when this server takes instructions from another VPSAgent dashboard. */
  managedBy?: { origin: string } | null;
}

export interface AllAppsResponse {
  apps: Array<AppRecord & OnServer>;
  servers: AggregatedServerState[];
}

export interface AllApprovalsResponse {
  approvals: Array<ApprovalRequest & OnServer>;
  servers: AggregatedServerState[];
  pendingApprovals?: number;
}

/** Who can open an app, and the IP address its web addresses must point to. */
export interface AppAccess {
  /** The address of the server that runs the app, or null when it is not known. */
  serverIp: string | null;
  password: {
    state: "on" | "off" | "missing" | "unavailable";
    user: string | null;
    /** The main app whose password this preview has. */
    fromApp: string | null;
  };
}

/** What a server says about one web address. Read it with `readAddressChecks`. */
export interface AddressCheck {
  domain: string;
  state: "working" | "not_pointing" | "tls_failed" | "unprotected" | "unknown";
  reason: string;
  message: string;
}

export interface AppRecord {
  slug: string;
  name: string;
  sourceType: "image" | "git";
  image: string | null;
  gitRepoUrl: string | null;
  gitBranch: string | null;
  dockerfilePath: string;
  domain: string | null;
  /** Missing when the server's version only knows one address per app. */
  extraDomains?: ExtraDomain[];
  /** Visitors must enter a password. Missing when the server's version cannot do that. */
  passwordProtected?: boolean;
  folderPath: string;
  internalPort: number;
  probeHttp?: boolean;
  probePath?: string;
  status: "provisioning" | "building" | "running" | "stopped" | "error";
  cpuLimit: string;
  memoryLimitMb: number;
  companions: CompanionService[];
  lastCommitSha: string | null;
  detectedRuntime: string | null;
  envExampleKeys: string[];
  gitCredentialId: string | null;
  webhookEnabled?: boolean;
  webhookLastTriggeredAt?: string | null;
  previousCommitSha?: string | null;
  previousImage?: string | null;
  rollbackAvailable?: boolean;
  /** Missing when the server's version has no sleeping apps. */
  sleep?: AppSleep;
  previewOfSlug?: string | null;
  previewBranch?: string | null;
  previewExpiresAt?: string | null;
  runtimeOptions?: {
    /** A built-in template. A newer server can know more of them than this page. */
    template: string | null;
    runAsUser: string | null;
    dataMountTarget: string | null;
    mountWorkspace: boolean;
    pidsLimit: number | null;
    shmSizeMb: number | null;
    /** Missing when the server's version has no per-app GPU setting. */
    gpu?: boolean;
  };
  createdAt: string;
  updatedAt: string;
}

export interface GitInspectResult {
  ok: boolean;
  gitRepoUrl: string;
  resolvedBranch: string | null;
  commitSha: string | null;
  hasDockerfile: boolean;
  dockerfilePath: string;
  detectedRuntime: string;
  suggestedPort: number;
  suggestedSlug: string;
  suggestedName: string;
  suggestedDomain: string | null;
  envExampleKeys: Array<{ key: string; isSecret: boolean }>;
  suggestedCompanions: Array<"postgres" | "redis">;
  buildPlanSummary: string;
  notes: string[];
  usedAuth?: boolean;
  gitCredentialId?: string | null;
}

export interface DiskMetrics {
  totalGb: number;
  usedGb: number;
  freeGb: number;
  usedPercent: number;
  mount: string;
}

export interface PerformanceResponse {
  metrics: SystemMetrics;
  disk: DiskMetrics;
  containers: ContainerResourceStat[];
  topProcesses: HostProcessStat[];
  dockerStatsAvailable: boolean;
  range: TelemetryRange;
  history: TelemetrySample[];
  summary: TelemetryHistorySummary;
  insights: PerformanceInsight[];
  collectedAt: string;
}

export interface OverviewResponse {
  metrics: SystemMetrics;
  disk: DiskMetrics;
  gpu?: HostGpuSupport;
  telemetryHistory?: TelemetrySample[];
  insights?: PerformanceInsight[];
  apps: AppRecord[];
  pendingApprovals: number;
  activeMcpTokens: number;
  githubConnected?: boolean;
  setup: SetupState;
}

export interface ApprovalRequest {
  id: string;
  action: string;
  targetSlug: string | null;
  summary: string;
  payload: Record<string, unknown>;
  requestedBy: string;
  tokenScope: McpTokenScope;
  status: "pending" | "approved" | "rejected" | "executed" | "failed";
  riskLevel: "low" | "medium" | "high";
  decidedBy: string | null;
  decisionNote: string | null;
  resultSummary: string | null;
  createdAt: string;
  decidedAt: string | null;
  executedAt: string | null;
  expiresAt?: string | null;
  executionReview?: ApprovalExecutionReview;
  /** True when a list cut the text. The full request must be read before approving. */
  truncated?: boolean;
}

/** Shows the server that the owner saw all of what they approve. */
export type ApprovalProof = { expectedPayloadSha256: string } | { reviewedInFull: true };

export interface AuditEvent {
  id: string;
  actor: "user" | "agent" | "system";
  action: string;
  targetSlug: string | null;
  summary: string;
  riskLevel: "low" | "medium" | "high";
  createdAt: string;
}

export type McpTokenTtlHours = 1 | 24 | 168 | null;

/** The servers a key works on. "main" may also be one of the listed ids. */
export type ServerAccess = "main" | "all" | string[];

export interface McpTokenRecord {
  id: string;
  name: string;
  scope: McpTokenScope;
  allowedSlugs: string[];
  /** Missing in answers from older versions, where every key is for the main server. */
  serverAccess?: ServerAccess;
  tokenPrefix: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface McpSnippetVariant {
  mcpUrl: string;
  httpsReady: boolean;
  tokenPlaceholder: string;
  claudeCode: string;
  t3AndAgy: string;
  cursor: string;
  codex: string;
  genericHttp: string;
  curlTest: string;
}

export interface McpSnippetEndpoint {
  url: string;
  httpsReady: boolean;
  snippets: McpSnippetVariant;
}

export interface McpSnippets extends McpSnippetVariant {
  primarySource?: "domain" | "tailscale" | "local";
  customDomain?: McpSnippetEndpoint | null;
  tailscale?: McpSnippetEndpoint | null;
}

export interface McpConnectionTestResult {
  ok: boolean;
  mcpUrl: string;
  domainMcpUrl?: string | null;
  tailscaleMcpUrl?: string | null;
  httpsReady: boolean;
  bridgeOk: boolean;
  toolCount: number;
  activeTokens: number;
  protocolVersion: string;
  message: string;
}

export type PowerAction = "restart" | "shutdown";

export interface RestartStatus {
  id: string;
  /** Missing on servers with an older version, which can only restart. */
  kind?: PowerAction;
  requestedAt: string;
  bootConfirmedAt: string | null;
  finishedAt: string | null;
  phase: "scheduled" | "uncertain" | "checking" | "recovered" | "incomplete" | "unconfirmed";
  apps: {
    slug: string;
    status: "pending" | "stopped" | "unhealthy" | "unknown" | "running" | "healthy";
  }[];
}

export interface SelfHealingStatus {
  enabled: boolean;
  attempts: number;
  maxAttempts: number;
  cooldownMinutes: number;
  windowMinutes: number;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
}

export interface RecoveryPointDetails {
  format: 3;
  unpackedBytes: number;
  entries: number;
  databaseBytes: number;
  folders: Array<"data" | "workspace">;
  changed: number;
  changedNames: string[];
  leftOut: number;
  unsettledDatabases?: string[];
}

export interface BigBackupFolderSize {
  bytes: number;
  files: number;
  complete: boolean;
}

export type BigBackupSizeResponse =
  | { supported: true; size: BigBackupSize; maxBytes: number }
  | { supported: false; reason: string; maxBytes: number };

export interface RecoveryPointRecord {
  id: string;
  slug: string;
  objectKey: string;
  sizeBytes: number;
  plaintextSha256: string;
  includesPostgres: boolean;
  trigger: "scheduled" | "manual";
  createdAt: string;
  checkedAt: string | null;
  checkResult: "verified" | "failed" | null;
  archived: boolean;
  details?: RecoveryPointDetails | null;
}

export interface SystemUpdateStatus {
  state: "idle" | "updating" | "succeeded" | "failed";
  phase: string | null;
  canUpdate: boolean;
  unavailableReason: string | null;
  repoDir: string | null;
  branch: string | null;
  updateSource: "release" | "git" | "none";
  releaseRepo: string | null;
  releaseStatus:
    | "unchecked"
    | "available"
    | "up_to_date"
    | "no_releases"
    | "unavailable";
  releaseNote: string | null;
  installedFrom: "release" | "git" | "unknown";
  currentVersion: string | null;
  currentReleaseTag: string | null;
  currentCommit: string | null;
  latestVersion: string | null;
  latestReleaseTag: string | null;
  latestReleaseName: string | null;
  latestReleaseUrl: string | null;
  latestReleaseNotes: string | null;
  latestReleasePublishedAt: string | null;
  latestReleasePrerelease: boolean;
  latestReleaseAssetName: string | null;
  checksumAvailable: boolean;
  checksumStatus: "none" | "available" | "verified" | "not_provided" | "failed";
  checksumSha256: string | null;
  latestCommit: string | null;
  latestCommitSubject: string | null;
  latestCommitDate: string | null;
  commitsBehind: number;
  updateAvailable: boolean;
  dirtyWorkingTree: boolean;
  checkedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  message: string | null;
  error: string | null;
  logs: string[];
}

export interface InspectResult {
  slug: string;
  status: AppRecord["status"];
  lockedApartmentCompliant: boolean;
  caddyRouteConfigured: boolean;
  caddyDomains: string[];
  httpProbe?: {
    attempted: boolean;
    ok: boolean;
    statusCode: number | null;
    latencyMs: number | null;
    contentType: string | null;
    error: string | null;
  } | null;
  hostHttpHealth?: {
    status: string;
    consecutiveFailures: number;
    lastOutput: string | null;
  } | null;
  containers: Array<{
    id: string;
    name: string;
    image: string;
    state: string;
    running: boolean;
    healthStatus: string;
    lastHealthOutput?: string | null;
    gpuEnabled?: boolean;
    security: {
      capDropAll: boolean;
      noNewPrivileges: boolean;
      privileged: boolean;
      hasDockerSocketMount: boolean;
      isolatedNetworkOnly: boolean;
      lockedApartmentCompliant: boolean;
    };
  }>;
}

export type TaskSchedule =
  | { kind: "minutes" | "hours"; every: number }
  | { kind: "daily"; time: string }
  | { kind: "weekly"; days: Array<"mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun">; time: string }
  | { kind: "monthly"; day: number; time: string }
  | { kind: "cron"; expression: string };

export interface AppTaskRun {
  id: number;
  trigger: "schedule" | "manual";
  status: "running" | "succeeded" | "failed" | "skipped" | "interrupted";
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  exitCode: number | null;
  detail: string | null;
  output: string | null;
  outputCut: boolean;
  repeatCount: number;
}

/** A scheduled task, after `apps/tasks.ts` checked the server's answer. */
export interface AppTask {
  id: string;
  name: string;
  command: string;
  schedule: TaskSchedule;
  timeZone: string;
  timeoutSeconds: number;
  enabled: boolean;
  offReason: string | null;
  revision: number;
  savedBy: { isAi: boolean; name: string; reviewed: boolean };
  scheduleText: string;
  nextRunAt: string | null;
  nextRunText: string | null;
  isRunning: boolean;
  waitingReason: string | null;
  lastRun: AppTaskRun | null;
}

/** What the form sends. In a change, only the fields that are present change. */
export interface TaskFields {
  name: string;
  command: string;
  schedule: TaskSchedule;
  timeZone: string;
  timeoutSeconds: number;
  enabled: boolean;
}
