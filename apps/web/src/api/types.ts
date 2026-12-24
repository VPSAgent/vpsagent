import type {
  FleetOperationalState,
  FleetServerArch,
} from "../fleet-display";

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

export type FleetManagementMode = "managed" | "monitor";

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


export interface SetupState {
  claimed: boolean;
  domain: string | null;
  appsBaseDomain: string | null;
  acmeEmail: string | null;
  httpsActive: boolean;
  tlsStatus: "inactive" | "pending" | "active" | "failed";
  tlsError: string | null;
  claimedAt: string | null;
  tailscaleDomain: string | null;
  tailscaleServeEnabled: boolean;
}

export type TailscaleBackendState =
  | "not_installed"
  | "stopped"
  | "needs_login"
  | "needs_machine_auth"
  | "starting"
  | "running"
  | "unknown";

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

/** Which server a row in a combined answer belongs to. */
export interface OnServer {
  serverId: string;
  serverName: string;
}

export type ServerDataState = "ok" | "stale" | "unavailable";

export interface AggregatedServerState extends OnServer {
  state: ServerDataState;
  /** When this server's part was fetched. Null when there is none. */
  asOf: string | null;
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

export interface CompanionService {
  type: "postgres" | "redis";
  version?: string;
  envKey?: string;
}

export interface GitCredentialRecord {
  id: string;
  provider: "github";
  label: string;
  accountLogin: string | null;
  tokenHint: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

export interface GithubRepoSummary {
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  defaultBranch: string | null;
  htmlUrl: string;
  description: string | null;
  updatedAt: string | null;
  credentialId: string;
  credentialLabel: string;
}

/** One more web address of an app, next to its main one. */
export interface ExtraDomain {
  domain: string;
  /** True sends visitors on to the main address. False shows the app here too. */
  redirect: boolean;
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
  };
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentRecord {
  id: string;
  slug: string;
  action: "deploy_app" | "rebuild_app" | "rollback_app";
  status:
    | "queued"
    | "cloning"
    | "building"
    | "starting"
    | "verifying"
    | "succeeded"
    | "failed";
  actor: "user" | "agent" | "system";
  actorTokenId: string | null;
  sourceType: "image" | "git";
  gitRepoUrl: string | null;
  gitBranch: string | null;
  commitSha: string | null;
  detectedRuntime: string | null;
  usedAutoDockerfile: boolean;
  domain: string | null;
  phaseDetail: string | null;
  buildLogs: string[];
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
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

export interface AppEnvEntry {
  key: string;
  isSecret: boolean;
  maskedValue: string;
  updatedAt: string;
}

export interface RequestedEnvKey {
  key: string;
  description?: string;
  isSecret: boolean;
  required: boolean;
}

export interface AppEnvRequest {
  slug: string;
  note: string | null;
  keys: RequestedEnvKey[];
  rebuildAfterSave: boolean;
  requestedBy: string;
  updatedAt: string;
}

export interface CpuBreakdown {
  userPercent: number;
  systemPercent: number;
  iowaitPercent: number;
  stealPercent: number;
  idlePercent: number;
}

export interface PressureMetric {
  someAvg10: number;
  someAvg60: number;
  someAvg300: number;
  fullAvg10: number | null;
  fullAvg60: number | null;
  fullAvg300: number | null;
}

export interface HostPressure {
  cpu: PressureMetric | null;
  memory: PressureMetric | null;
  io: PressureMetric | null;
}

export interface HostIoRates {
  diskReadKbPerSec: number;
  diskWriteKbPerSec: number;
  netRxKbPerSec: number;
  netTxKbPerSec: number;
}

export interface SystemMetrics {
  hostname: string;
  platform: string;
  uptimeSeconds: number;
  cpuCount: number;
  loadAverage1m: number;
  loadAverage5m?: number;
  loadAverage15m?: number;
  cpuUsagePercent?: number;
  cpuBreakdown?: CpuBreakdown;
  memoryTotalMb: number;
  memoryUsedMb: number;
  memoryAvailableMb?: number;
  memoryCachedMb?: number;
  memoryUsagePercent: number;
  swapTotalMb?: number;
  swapUsedMb?: number;
  swapUsagePercent?: number;
  io?: HostIoRates;
  pressure?: HostPressure;
  collectedAt: string;
}

export interface DiskMetrics {
  totalGb: number;
  usedGb: number;
  freeGb: number;
  usedPercent: number;
  mount: string;
}

export interface ContainerResourceStat {
  id: string;
  name: string;
  appSlug: string | null;
  role: "app" | "companion" | "core" | "other";
  cpuPercent: number;
  memoryUsedMb: number;
  memoryLimitMb: number | null;
  memoryPercent: number;
  netRxMb: number;
  netTxMb: number;
  blockReadMb: number;
  blockWriteMb: number;
  pids: number;
}

export interface HostProcessStat {
  pid: number;
  name: string;
  cpuPercent: number;
  memoryPercent: number;
  memoryMb: number;
  state: string;
}

export type TelemetryRange = "15m" | "1h" | "6h" | "24h";

export interface TelemetrySample {
  collectedAt: string;
  cpuPercent: number;
  cpuUserPercent: number | null;
  cpuSystemPercent: number | null;
  cpuIowaitPercent: number | null;
  cpuStealPercent: number | null;
  load1m: number;
  load5m: number | null;
  load15m: number | null;
  memoryUsedMb: number;
  memoryTotalMb: number;
  memoryPercent: number;
  swapUsedMb: number | null;
  swapTotalMb: number | null;
  swapPercent: number | null;
  diskUsedGb: number;
  diskTotalGb: number;
  diskPercent: number;
  diskReadKbPerSec: number | null;
  diskWriteKbPerSec: number | null;
  netRxKbPerSec: number | null;
  netTxKbPerSec: number | null;
  psiCpuSome10: number | null;
  psiMemorySome10: number | null;
  psiIoSome10: number | null;
}

export interface TelemetrySeriesSummary {
  min: number;
  avg: number;
  p95: number;
  max: number;
}

export interface TelemetryHistorySummary {
  sampleCount: number;
  oldestAt: string | null;
  newestAt: string | null;
  cpuPercent: TelemetrySeriesSummary | null;
  cpuStealPercent: TelemetrySeriesSummary | null;
  cpuIowaitPercent: TelemetrySeriesSummary | null;
  load1m: TelemetrySeriesSummary | null;
  memoryPercent: TelemetrySeriesSummary | null;
  swapPercent: TelemetrySeriesSummary | null;
  diskPercent: TelemetrySeriesSummary | null;
  diskWriteKbPerSec: TelemetrySeriesSummary | null;
  netRxKbPerSec: TelemetrySeriesSummary | null;
  netTxKbPerSec: TelemetrySeriesSummary | null;
}

export interface PerformanceInsight {
  id: string;
  severity: "ok" | "warn" | "high";
  category: "cpu" | "memory" | "swap" | "disk" | "io" | "container";
  title: string;
  detail: string;
  appSlug: string | null;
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
  telemetryHistory?: TelemetrySample[];
  insights?: PerformanceInsight[];
  apps: AppRecord[];
  pendingApprovals: number;
  activeMcpTokens: number;
  githubConnected?: boolean;
  setup: SetupState;
}

export type McpTokenScope =
  | "read-only"
  | "approval-required"
  | "safe-auto-deploy"
  | "auto-approve"
  | "host-admin";

export interface ApprovalExecutionReview {
  kind: "host_command" | "app_command" | "file_write" | "container_command";
  label: string;
  text: string;
  path?: string;
  cwd?: string | null;
  service?: string;
  /** When a scheduled task will run. Missing from servers without scheduled tasks. */
  schedule?: string;
  append?: boolean;
  createDirs?: boolean;
  bytes?: number;
  containsPossibleSecrets: boolean;
  payloadSha256: string;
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

export interface RestartStatus {
  id: string;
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

export interface BackupStorageSettings {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  hasSecretAccessKey: boolean;
  hasEncryptionKey: boolean;
  scheduleHourUtc: number;
  retentionCount: number;
  lastRunAt: string | null;
  lastRunStatus: "succeeded" | "partial" | "failed" | null;
  lastRunSummary: string | null;
  lastScheduledDateUtc: string | null;
}

export interface UpdateBackupStorageInput {
  enabled?: boolean;
  endpoint?: string;
  region?: string;
  bucket?: string;
  prefix?: string;
  accessKeyId?: string;
  secretAccessKey?: string | null;
  encryptionPassphrase?: string;
  scheduleHourUtc?: number;
  retentionCount?: number;
}

export interface BackupRunRecord {
  id: string;
  trigger: "scheduled" | "manual";
  status: "running" | "succeeded" | "partial" | "failed";
  startedAt: string;
  finishedAt: string | null;
  appsAttempted: number;
  appsSucceeded: number;
  appsFailed: number;
  summary: string | null;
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

export interface BigBackupSize {
  folders: {
    data?: BigBackupFolderSize;
    workspace?: BigBackupFolderSize;
  };
  leftOut: number;
  hasDatabase: boolean;
  databaseBytes: number | null;
  freeBytes: number;
}

export type BigBackupSizeResponse =
  | { supported: true; size: BigBackupSize; maxBytes: number }
  | { supported: false; reason: string; maxBytes: number };

export interface BackupJob {
  id: string;
  kind: "backup" | "check" | "restore";
  slug: string;
  trigger: "scheduled" | "manual";
  status: "running" | "succeeded" | "failed" | "cancelled";
  phase:
    | "starting"
    | "database"
    | "uploading"
    | "checking"
    | "cleaning"
    | "downloading"
    | "swapping"
    | "finished";
  doneBytes: number;
  totalBytes: number | null;
  startedAt: string;
  finishedAt: string | null;
  pointId: string | null;
  canCancel: boolean;
  message: string | null;
}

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

export type NotificationChannel =
  | "none"
  | "discord"
  | "slack"
  | "telegram"
  | "webhook";

export interface NotificationSettings {
  enabled: boolean;
  channel: NotificationChannel;
  hasTargetSecret: boolean;
  targetHint: string | null;
  telegramChatId: string | null;
  notifyOnApproval: boolean;
  notifyOnAppDown: boolean;
  notifyOnDeployFailure: boolean;
  notifyOnTaskFailure: boolean;
  lastSentAt: string | null;
  lastError: string | null;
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
