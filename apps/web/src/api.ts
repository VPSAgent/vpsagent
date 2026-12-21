import {
  computeServerTimeOffsetMs,
  isMcpTokenActive,
  msUntilNextTokenExpiry,
} from "./token-expiry";

export { computeServerTimeOffsetMs, isMcpTokenActive, msUntilNextTokenExpiry };

import type {
  FleetOperationalState,
  FleetServerArch,
} from "./fleet-display";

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
    cpuWarmupComplete: boolean;
    heavyWorkActive: boolean;
  };
  room: FleetRoomSummary;
  baselineFit: FleetPlacementEvaluation;
  pressureWarnings: string[];
  pairingGeneration: number | null;
}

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
  inviteId: string | null;
  sasCode: string | null;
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
  template?: "t3-code" | null;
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

export interface FleetGrantAppTarget {
  serverId: string;
  slug: string;
}

export interface FleetGrantView {
  id: string;
  tokenId: string;
  label: string;
  serverReadIds: string[];
  appTargets: FleetGrantAppTarget[];
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  status: "active" | "expired" | "revoked";
  effectiveExpiresAt?: string;
  parentPassExpired?: boolean;
  tokenName: string | null;
  tokenPrefix: string | null;
  tokenScope: string | null;
  serverLabels: Record<string, string>;
}

export interface FleetMemberProposalView {
  pairingGeneration: number;
  operationId: string;
  hubServerId: string;
  hubOrigin: string;
  action: "restart_app";
  slug: string;
  requestDigest: string;
  capturedAppRevision: string;
  currentAppRevision: string | null;
  appRevisionMatches: boolean;
  unverifiedInitiatorLabel: string;
  initiatorVerifiedByThisServer: false;
  status:
    | "requested"
    | "awaiting_approval"
    | "running"
    | "succeeded"
    | "failed"
    | "rejected"
    | "expired"
    | "cancelled"
    | "unknown";
  reasonCode: string;
  claimedForExecution: boolean;
  statusSyncedToHub: boolean;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  executedAt: string | null;
  updatedAt: string;
}

export interface FleetMemberProposalsResponse {
  policy: {
    allowRemoteProposals: boolean;
    allowedSlugs: string[];
  };
  linkStatus: string | null;
  hubOrigin: string | null;
  hubServerId: string | null;
  consecutiveRejections: number;
  cooldownUntilMs: number;
  proposals: FleetMemberProposalView[];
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

export interface AppRecord {
  slug: string;
  name: string;
  sourceType: "image" | "git";
  image: string | null;
  gitRepoUrl: string | null;
  gitBranch: string | null;
  dockerfilePath: string;
  domain: string | null;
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
    template: "t3-code" | null;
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
}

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

export interface McpTokenRecord {
  id: string;
  name: string;
  scope: McpTokenScope;
  allowedSlugs: string[];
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
  lastSentAt: string | null;
  lastError: string | null;
}

/** Default timeout for plain GET polls so a hung request can never wedge a poller. */
const DEFAULT_GET_TIMEOUT_MS = 15_000;

/**
 * In-flight GET requests keyed by URL: concurrent identical GET calls share a
 * single network request instead of firing duplicates.
 */
const inFlightGetRequests = new Map<string, Promise<unknown>>();

async function performFetch<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  const text = await res.text();
  let data: unknown = null;
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Server returned unexpected response (${res.status}).`);
    }
  }
  if (!res.ok) {
    const msg =
      typeof data === "object" &&
      data !== null &&
      "error" in data &&
      typeof (data as { error: unknown }).error === "string"
        ? (data as { error: string }).error
        : `Request failed (${res.status}).`;
    throw new ApiHttpError(msg, res.status);
  }
  return data as T;
}

export class ApiHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
  }
}

async function apiFetch<T>(
  url: string,
  init?: RequestInit & { fresh?: boolean },
): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const { fresh, ...fetchInit } = init ?? {};
  // Mutating/long-running requests (deploy, update, ...) and calls with a
  // caller-provided abort signal bypass dedup and the default timeout so slow
  // builds/updates never abort prematurely.
  if (method !== "GET" || fetchInit.signal != null) {
    return performFetch<T>(url, fetchInit);
  }
  if (fresh) {
    return performFetch<T>(url, {
      ...fetchInit,
      signal: AbortSignal.timeout(DEFAULT_GET_TIMEOUT_MS),
    });
  }
  const existing = inFlightGetRequests.get(url);
  if (existing) {
    return existing as Promise<T>;
  }
  const request = performFetch<T>(url, {
    ...fetchInit,
    signal: AbortSignal.timeout(DEFAULT_GET_TIMEOUT_MS),
  });
  inFlightGetRequests.set(url, request);
  try {
    return await request;
  } finally {
    if (inFlightGetRequests.get(url) === request) {
      inFlightGetRequests.delete(url);
    }
  }
}

async function downloadBackupArchive(
  url: string,
  body: Record<string, unknown>,
  fallbackFilename: string,
): Promise<{ filename: string; sizeBytes: number }> {
  const res = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    let msg = `Download failed (${res.status}).`;
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === "string" && parsed.error.trim()) {
          msg = parsed.error;
        }
      } catch {
        // Ignore non-JSON error text
      }
    }
    throw new Error(msg);
  }
  const headerName = res.headers.get("x-vpsagent-backup-filename");
  const disp = res.headers.get("content-disposition") ?? "";
  const dispMatch = disp.match(/filename="?([^";]+)"?/i);
  const filename =
    (headerName || dispMatch?.[1] || fallbackFilename)
      .replace(/[^A-Za-z0-9._-]/g, "_") || fallbackFilename;
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  return { filename, sizeBytes: blob.size };
}

export const api = {
  getSession: () => apiFetch<SessionInfo>("/api/auth/session"),
  claimSetup: (claimToken: string, passphrase: string) =>
    apiFetch<{ ok: true; setup: SetupState }>("/api/setup/claim", {
      method: "POST",
      body: JSON.stringify({ claimToken, passphrase }),
    }),
  updateSetupDomain: (domain: string | null, acmeEmail: string | null) =>
    apiFetch<{ ok: true; setup: SetupState }>("/api/setup/domain", {
      method: "POST",
      body: JSON.stringify({ domain, acmeEmail }),
    }),
  updateAppsBaseDomain: (appsBaseDomain: string | null) =>
    apiFetch<{ ok: true; setup: SetupState }>("/api/setup/apps-base-domain", {
      method: "POST",
      body: JSON.stringify({ appsBaseDomain }),
    }),
  recheckTls: () =>
    apiFetch<{ ok: true; setup: SetupState }>("/api/setup/tls-recheck", {
      method: "POST",
    }),
  getTailscaleStatus: () =>
    apiFetch<TailscaleStatusResponse>("/api/tailscale/status"),
  setTailscaleServe: (enabled: boolean, force = false) =>
    apiFetch<{
      ok: boolean;
      status: TailscaleStatus;
      actionUrl: string | null;
      setup: SetupState;
    }>("/api/tailscale/serve", {
      method: "POST",
      body: JSON.stringify({ enabled, force }),
    }),
  connectTailscale: (body?: { mode?: "login" | "authkey"; authKey?: string }) =>
    apiFetch<{
      ok: boolean;
      status: TailscaleStatus;
      loginUrl: string | null;
      setup: SetupState;
    }>("/api/tailscale/connect", {
      method: "POST",
      body: JSON.stringify(body ?? { mode: "login" }),
    }),
  login: (passphrase: string) =>
    apiFetch<
      | { ok: true; requiresTwoFactor?: false; setup: SetupState }
      | { ok: true; requiresTwoFactor: true; challengeToken: string }
    >("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ passphrase }),
    }),
  verifyTwoFactorLogin: (challengeToken: string, code: string) =>
    apiFetch<{
      ok: true;
      setup: SetupState;
      usedRecoveryCode: boolean;
      recoveryCodesRemaining: number;
    }>("/api/auth/login/verify-2fa", {
      method: "POST",
      body: JSON.stringify({ challengeToken, code }),
    }),
  getTwoFactorStatus: () =>
    apiFetch<{ status: TwoFactorStatus }>("/api/auth/2fa/status"),
  startTwoFactorSetup: () =>
    apiFetch<TwoFactorSetupStartResponse>("/api/auth/2fa/setup/start", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  confirmTwoFactorSetup: (code: string) =>
    apiFetch<{
      ok: true;
      recoveryCodes: string[];
      status: TwoFactorStatus;
    }>("/api/auth/2fa/setup/confirm", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  disableTwoFactor: (currentPassword: string, code: string) =>
    apiFetch<{ ok: true; status: TwoFactorStatus }>("/api/auth/2fa/disable", {
      method: "POST",
      body: JSON.stringify({ currentPassword, code }),
    }),
  regenerateTwoFactorRecoveryCodes: (currentPassword: string, code: string) =>
    apiFetch<{
      ok: true;
      recoveryCodes: string[];
      status: TwoFactorStatus;
    }>("/api/auth/2fa/recovery-codes/regenerate", {
      method: "POST",
      body: JSON.stringify({ currentPassword, code }),
    }),
  logout: () => apiFetch<{ ok: true }>("/api/auth/logout", { method: "POST" }),
  changePassword: (currentPassword: string, newPassword: string) =>
    apiFetch<{ ok: true }>("/api/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  logoutAll: (keepCurrent = false) =>
    apiFetch<{ ok: true; signedOutCurrent: boolean }>("/api/auth/logout-all", {
      method: "POST",
      body: JSON.stringify({ keepCurrent }),
    }),

  getOverview: () => apiFetch<OverviewResponse>("/api/overview"),
  getMetrics: (options?: { light?: boolean }) =>
    apiFetch<
      Pick<
        OverviewResponse,
        "metrics" | "disk" | "telemetryHistory" | "insights" | "apps" | "pendingApprovals"
      > & {
        approvals: ApprovalRequest[];
      }
    >(options?.light ? "/api/metrics?light=1" : "/api/metrics"),
  getPerformance: (range: TelemetryRange = "1h") =>
    apiFetch<PerformanceResponse>(
      `/api/performance?range=${encodeURIComponent(range)}`,
    ),
  listApps: () => apiFetch<{ apps: AppRecord[] }>("/api/apps"),
  listAppPreviews: (slug: string) =>
    apiFetch<{ previews: AppRecord[] }>(
      `/api/apps/${encodeURIComponent(slug)}/previews`,
    ),
  createAppPreview: (
    parentSlug: string,
    body: {
      branch: string;
      ttlHours?: number;
      domain?: string | null;
      copyEnv?: boolean;
    },
  ) =>
    apiFetch<{ ok: true; app: AppRecord; deployment: DeploymentRecord }>(
      `/api/apps/${encodeURIComponent(parentSlug)}/previews`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  createT3PairingLink: (slug: string, ttlMinutes = 15) =>
    apiFetch<{
      pairingUrl: string;
      token: string;
      expiresAt: string;
      expiresInMinutes: number;
    }>(`/api/apps/${encodeURIComponent(slug)}/t3-pairing-link`, {
      method: "POST",
      body: JSON.stringify({ ttlMinutes }),
    }),
  extendPreview: (slug: string, ttlHours = 24) =>
    apiFetch<{ ok: true; app: AppRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/preview/extend`,
      {
        method: "POST",
        body: JSON.stringify({ ttlHours }),
      },
    ),
  promotePreview: (slug: string, deletePreviewAfter = false) =>
    apiFetch<{
      ok: true;
      parentApp: AppRecord;
      branch: string;
      deletedPreview: boolean;
    }>(`/api/apps/${encodeURIComponent(slug)}/preview/promote`, {
      method: "POST",
      body: JSON.stringify({ deletePreviewAfter }),
    }),
  inspectGitRepo: (
    gitRepoUrl: string,
    gitBranch?: string | null,
    dockerfilePath?: string,
    gitCredentialId?: string | null,
  ) =>
    apiFetch<{ inspect: GitInspectResult }>("/api/git/inspect", {
      method: "POST",
      body: JSON.stringify({
        gitRepoUrl,
        ...(gitBranch ? { gitBranch } : {}),
        ...(dockerfilePath ? { dockerfilePath } : {}),
        ...(gitCredentialId ? { gitCredentialId } : {}),
      }),
    }),
  listGitCredentials: () =>
    apiFetch<{ credentials: GitCredentialRecord[] }>("/api/git/credentials"),
  createGitCredential: (body: {
    label?: string;
    token: string;
    isDefault?: boolean;
  }) =>
    apiFetch<{
      credential: GitCredentialRecord;
      accountLogin: string | null;
      accessibleRepoCount: number;
      warning: string | null;
    }>("/api/git/credentials", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  setDefaultGitCredential: (id: string) =>
    apiFetch<{ ok: true; credential: GitCredentialRecord }>(
      `/api/git/credentials/${encodeURIComponent(id)}/default`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),
  testGitCredential: (id: string) =>
    apiFetch<{
      ok: true;
      credential: GitCredentialRecord;
      accountLogin: string | null;
      accessibleRepoCount: number;
      warning: string | null;
    }>(`/api/git/credentials/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  deleteGitCredential: (id: string) =>
    apiFetch<{ ok: true }>(`/api/git/credentials/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listGithubRepos: (options?: {
    credentialId?: string;
    query?: string;
    limit?: number;
    signal?: AbortSignal;
  }) => {
    const params = new URLSearchParams();
    if (options?.credentialId) params.set("credentialId", options.credentialId);
    if (options?.query) params.set("query", options.query);
    if (options?.limit) params.set("limit", String(options.limit));
    const qs = params.toString();
    return apiFetch<{
      connected: boolean;
      repos: GithubRepoSummary[];
      hasMore?: boolean;
      errors: Array<{ credentialId: string; label: string; error: string }>;
    }>(
      `/api/git/repos${qs ? `?${qs}` : ""}`,
      options?.signal ? { signal: options.signal } : undefined,
    );
  },
  listDeployments: (slug?: string, limit = 15, signal?: AbortSignal) =>
    apiFetch<{ deployments: DeploymentRecord[] }>(
      `/api/deployments?limit=${limit}${slug ? `&slug=${encodeURIComponent(slug)}` : ""}`,
      signal ? { signal } : undefined,
    ),
  getDeployment: (id: string) =>
    apiFetch<{
      deployment: DeploymentRecord;
      app: AppRecord | null;
      missingEnvKeys: string[];
    }>(`/api/deployments/${encodeURIComponent(id)}`),
  deployApp: (
    body: {
      slug: string;
      name: string;
      sourceType: "image" | "git";
      image?: string | null;
      gitRepoUrl?: string | null;
      gitBranch?: string | null;
      gitCredentialId?: string | null;
      dockerfilePath?: string;
      domain?: string | null;
      noDomain?: boolean;
      internalPort?: number;
      cpuLimit: string;
      memoryLimitMb: number;
      companions: CompanionService[];
      envVars: Record<string, string>;
      createOnly?: boolean;
    },
    asyncMode = true,
  ) =>
    apiFetch<{ app: AppRecord | null; deployment?: DeploymentRecord }>(
      `/api/apps${asyncMode ? "?async=true" : ""}`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  appAction: (
    slug: string,
    action: "start" | "stop" | "restart" | "rebuild",
    asyncRebuild = false,
  ) =>
    apiFetch<{ app: AppRecord | null; deployment?: DeploymentRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/${action}${action === "rebuild" && asyncRebuild ? "?async=true" : ""}`,
      {
        method: "POST",
      },
    ),
  deleteApp: (slug: string) =>
    apiFetch<{ ok: true }>(`/api/apps/${encodeURIComponent(slug)}?removeFiles=true`, {
      method: "DELETE",
    }),
  updateAppSettings: (
    slug: string,
    patch: {
      name?: string;
      cpuLimit?: string;
      memoryLimitMb?: number;
      internalPort?: number;
      probeHttp?: boolean;
      probePath?: string;
      image?: string;
      gitBranch?: string | null;
      dockerfilePath?: string;
      gitCredentialId?: string | null;
      companions?: CompanionService[];
    },
  ) =>
    apiFetch<{ app: AppRecord; needsRebuild: boolean; needsStart?: boolean }>(
      `/api/apps/${encodeURIComponent(slug)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    ),
  rollbackApp: (slug: string) =>
    apiFetch<{ app: AppRecord; deployment: DeploymentRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/rollback`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),
  enableAppWebhook: (slug: string) =>
    apiFetch<{
      app: AppRecord;
      webhookUrl: string;
      rawSecret: string;
      branch: string;
      publicDomainReady: boolean;
    }>(`/api/apps/${encodeURIComponent(slug)}/webhook`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  disableAppWebhook: (slug: string) =>
    apiFetch<{ app: AppRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/webhook`,
      {
        method: "DELETE",
      },
    ),
  downloadAppBackup: (slug: string) =>
    downloadBackupArchive(
      `/api/apps/${encodeURIComponent(slug)}/backup`,
      {},
      `vpsagent-app-${slug}.tar.gz`,
    ),
  downloadSystemBackup: (includeAppData = false) =>
    downloadBackupArchive(
      "/api/system/backup",
      { includeAppData },
      "vpsagent-server-backup.tar.gz",
    ),
  getNotifications: () =>
    apiFetch<{ settings: NotificationSettings }>("/api/notifications"),
  updateNotifications: (payload: {
    enabled?: boolean;
    channel?: NotificationChannel;
    webhookUrl?: string | null;
    telegramBotToken?: string | null;
    telegramChatId?: string | null;
    notifyOnApproval?: boolean;
    notifyOnAppDown?: boolean;
    notifyOnDeployFailure?: boolean;
  }) =>
    apiFetch<{ settings: NotificationSettings }>("/api/notifications", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  testNotification: () =>
    apiFetch<{
      ok: boolean;
      error: string | null;
      settings: NotificationSettings;
    }>("/api/notifications/test", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  getAppLogs: (slug: string, tail = 100, signal?: AbortSignal) =>
    apiFetch<{ slug: string; lines: string[] }>(
      `/api/apps/${encodeURIComponent(slug)}/logs?tail=${tail}`,
      signal ? { signal } : undefined,
    ),
  inspectApp: (slug: string, signal?: AbortSignal) =>
    apiFetch<{ inspect: InspectResult }>(
      `/api/apps/${encodeURIComponent(slug)}/inspect`,
      signal ? { signal } : undefined,
    ),
  setAppDomain: (slug: string, domain: string | null) =>
    apiFetch<{ app: AppRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/domain`,
      {
        method: "PUT",
        body: JSON.stringify({ domain }),
      },
    ),
  getAppEnv: (slug: string, signal?: AbortSignal) =>
    apiFetch<{
      envVars: AppEnvEntry[];
      missingEnvKeys: string[];
      envRequest?: AppEnvRequest | null;
    }>(
      `/api/apps/${encodeURIComponent(slug)}/env`,
      signal ? { signal } : undefined,
    ),
  updateAppEnv: (
    slug: string,
    vars: Array<{ key: string; value: string; isSecret?: boolean }>,
  ) =>
    apiFetch<{
      app: AppRecord;
      envVars: AppEnvEntry[];
      missingEnvKeys: string[];
      envRequest?: AppEnvRequest | null;
      needsRebuild?: boolean;
      changedBuildTimeKeys?: string[];
    }>(`/api/apps/${encodeURIComponent(slug)}/env`, {
      method: "PUT",
      body: JSON.stringify({ vars, deleteKeys: [] }),
    }),
  deleteAppEnv: (slug: string, key: string) =>
    apiFetch<{
      app: AppRecord;
      envVars: AppEnvEntry[];
      missingEnvKeys: string[];
      envRequest?: AppEnvRequest | null;
      needsRebuild?: boolean;
      changedBuildTimeKeys?: string[];
    }>(`/api/apps/${encodeURIComponent(slug)}/env/${encodeURIComponent(key)}`, {
      method: "DELETE",
    }),
  setAppEnvVisibility: (slug: string, key: string, isSecret: boolean) =>
    apiFetch<{
      app: AppRecord;
      envVars: AppEnvEntry[];
      missingEnvKeys: string[];
      envRequest?: AppEnvRequest | null;
      needsRebuild?: boolean;
      changedBuildTimeKeys?: string[];
    }>(
      `/api/apps/${encodeURIComponent(slug)}/env/${encodeURIComponent(key)}/visibility`,
      {
        method: "PATCH",
        body: JSON.stringify({ isSecret }),
      },
    ),
  dismissAppEnvRequest: (slug: string) =>
    apiFetch<{ ok: true; envRequest: null }>(
      `/api/apps/${encodeURIComponent(slug)}/env-request`,
      {
        method: "DELETE",
      },
    ),
  getAppSelfHealing: (slug: string, signal?: AbortSignal) =>
    apiFetch<{ selfHealing: SelfHealingStatus }>(
      `/api/apps/${encodeURIComponent(slug)}/self-healing`,
      { signal },
    ),
  setAppSelfHealing: (slug: string, enabled: boolean) =>
    apiFetch<{ selfHealing: SelfHealingStatus }>(
      `/api/apps/${encodeURIComponent(slug)}/self-healing`,
      {
        method: "PUT",
        body: JSON.stringify({ enabled }),
      },
    ),
  getBackupStorageSettings: () =>
    apiFetch<{ settings: BackupStorageSettings; runs: BackupRunRecord[] }>(
      "/api/system/backups/settings",
    ),
  updateBackupStorageSettings: (input: UpdateBackupStorageInput) =>
    apiFetch<{ settings: BackupStorageSettings }>(
      "/api/system/backups/settings",
      {
        method: "PUT",
        body: JSON.stringify(input),
      },
    ),
  testBackupStorage: (override?: UpdateBackupStorageInput) =>
    apiFetch<{ ok: true }>("/api/system/backups/test", {
      method: "POST",
      body: override ? JSON.stringify(override) : "{}",
    }),
  runScheduledBackupsNow: () =>
    apiFetch<{
      run: BackupRunRecord;
      settings: BackupStorageSettings;
      runs: BackupRunRecord[];
    }>("/api/system/backups/run", {
      method: "POST",
      body: "{}",
    }),
  listAppRecoveryPoints: (slug: string, signal?: AbortSignal) =>
    apiFetch<{
      recoveryPoints: RecoveryPointRecord[];
      storageConfigured: boolean;
    }>(`/api/apps/${encodeURIComponent(slug)}/recovery-points`, { signal }),
  createAppRecoveryPoint: (slug: string) =>
    apiFetch<{
      recoveryPoint: RecoveryPointRecord;
      recoveryPoints: RecoveryPointRecord[];
    }>(`/api/apps/${encodeURIComponent(slug)}/recovery-points`, {
      method: "POST",
      body: "{}",
    }),
  verifyAppRecoveryPoint: (slug: string, id: string) =>
    apiFetch<{ verified: boolean; recoveryPoint: RecoveryPointRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/recovery-points/${encodeURIComponent(id)}/verify`,
      { method: "POST", body: "{}" },
    ),
  restoreAppRecoveryPoint: (slug: string, id: string) =>
    apiFetch<{ restored: true; recoveryPoint: RecoveryPointRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/recovery-points/${encodeURIComponent(id)}/restore`,
      {
        method: "POST",
        body: "{}",
      },
    ),
  deleteAppRecoveryPoint: (slug: string, id: string) =>
    apiFetch<{ ok: true; recoveryPoints: RecoveryPointRecord[] }>(
      `/api/apps/${encodeURIComponent(slug)}/recovery-points/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
      },
    ),

  listApprovals: () =>
    apiFetch<{ approvals: ApprovalRequest[]; pendingApprovals?: number }>(
      "/api/approvals",
    ),
  approveRequest: (
    id: string,
    note?: string,
    asyncDeploy = true,
    expectedPayloadSha256?: string,
  ) =>
    apiFetch<{
      ok: boolean;
      approval: ApprovalRequest;
      summary: string;
      deployment?: DeploymentRecord;
    }>(
      `/api/approvals/${encodeURIComponent(id)}/approve${asyncDeploy ? "?async=true" : ""}`,
      {
        method: "POST",
        body: JSON.stringify({
          ...(note ? { note } : {}),
          ...(asyncDeploy ? { async: true } : {}),
          ...(expectedPayloadSha256 ? { expectedPayloadSha256 } : {}),
        }),
      },
    ),
  rejectRequest: (id: string, note?: string) =>
    apiFetch<{ ok: boolean; approval: ApprovalRequest }>(
      `/api/approvals/${encodeURIComponent(id)}/reject`,
      {
        method: "POST",
        body: JSON.stringify(note ? { note } : {}),
      },
    ),
  listAudit: (query?: string) =>
    apiFetch<{ events: AuditEvent[] }>(
      `/api/audit${query ? `?query=${encodeURIComponent(query)}` : ""}`,
    ),

  listTokens: (options?: { fresh?: boolean }) =>
    apiFetch<{
      tokens: McpTokenRecord[];
      hostAdminEnabled?: boolean;
      serverNow?: string;
    }>("/api/mcp/tokens", options?.fresh ? { cache: "no-store", fresh: true } : undefined),
  createToken: (
    name: string,
    scope: McpTokenScope,
    allowedSlugs: string[] = [],
    ttlHours: McpTokenTtlHours = null,
  ) =>
    apiFetch<{ token: McpTokenRecord; rawToken: string }>("/api/mcp/tokens", {
      method: "POST",
      body: JSON.stringify({ name, scope, allowedSlugs, ttlHours }),
    }),
  revokeToken: (id: string) =>
    apiFetch<{ ok: true }>(`/api/mcp/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  getSnippets: () => apiFetch<McpSnippets>("/api/mcp/snippets"),
  testMcpConnection: () =>
    apiFetch<McpConnectionTestResult>("/api/mcp/test", { method: "POST" }),
  getRestartStatus: () =>
    apiFetch<{ status: RestartStatus | null }>("/api/system/restart/status", {
      signal: AbortSignal.timeout(5_000),
      cache: "no-store",
    }),
  restartVps: () =>
    apiFetch<{ scheduled: true; delaySeconds: number; restartId: string }>("/api/system/restart", {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
      signal: AbortSignal.timeout(30_000),
    }),
  getSystemUpdateStatus: () =>
    apiFetch<{ status: SystemUpdateStatus }>("/api/system/update/status"),
  checkSystemUpdate: () =>
    apiFetch<{ status: SystemUpdateStatus }>("/api/system/update/check", {
      method: "POST",
    }),
  applySystemUpdate: (source?: "auto" | "release" | "git") =>
    apiFetch<{ ok: boolean; started: boolean; status: SystemUpdateStatus }>(
      "/api/system/update/apply",
      {
        method: "POST",
        ...(source ? { body: JSON.stringify({ source }) } : {}),
      },
    ),

  // Local capacity admission control (PR 5, opt-in)
  getAdmissionStatus: (options?: { fresh?: boolean }) =>
    apiFetch<CapacityAdmissionStatusResponse>("/api/capacity/admission", {
      cache: "no-store",
      ...(options?.fresh ? { fresh: true } : {}),
    }),
  setAdmissionEnforced: (params: {
    enforced: boolean;
    passphrase: string;
    totpCode?: string;
  }) =>
    apiFetch<{ enforced: boolean }>("/api/capacity/admission", {
      method: "POST",
      body: JSON.stringify(params),
    }),

  // Multi-VPS Fleet (PR 4: read-only Servers view, pairing, and placement advisor)
  getFleetServers: (options?: { fresh?: boolean }) =>
    apiFetch<FleetServersOverviewResponse>("/api/fleet/servers", {
      cache: "no-store",
      ...(options?.fresh ? { fresh: true } : {}),
    }),
  getFleetStatus: (options?: { fresh?: boolean }) =>
    apiFetch<FleetStatusOverviewResponse>("/api/fleet/status", {
      cache: "no-store",
      ...(options?.fresh ? { fresh: true } : {}),
    }),
  recommendFleetPlacement: (payload: FleetRecommendRequest) =>
    apiFetch<FleetRecommendResponse>("/api/fleet/recommend", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  enableFleetHub: (params: {
    hubOrigin: string;
    passphrase: string;
    totpCode?: string;
  }) =>
    apiFetch<{ serverId: string; publicKeyB64: string; hubOrigin: string }>(
      "/api/fleet/hub/enable",
      {
        method: "POST",
        body: JSON.stringify(params),
      },
    ),
  createFleetInvite: (params: {
    label: string;
    dashboardOrigin: string;
    passphrase: string;
    totpCode?: string;
  }) =>
    apiFetch<{
      inviteId: string;
      inviteCode: string;
      hubOrigin: string;
      hubPublicKey: string;
      expiresAt: string;
    }>("/api/fleet/invites", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  confirmFleetInvite: (
    inviteId: string,
    params: { passphrase: string; totpCode?: string },
  ) =>
    apiFetch<{ member: { serverId: string; label: string } }>(
      `/api/fleet/invites/${encodeURIComponent(inviteId)}/confirm`,
      {
        method: "POST",
        body: JSON.stringify(params),
      },
    ),
  updateFleetMember: (
    serverId: string,
    params: { label?: string; dashboardOrigin?: string },
  ) =>
    apiFetch<{ member: { serverId: string; label: string; dashboardOrigin: string } }>(
      `/api/fleet/members/${encodeURIComponent(serverId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(params),
      },
    ),
  pauseFleetMember: (serverId: string) =>
    apiFetch<{ member: { serverId: string } }>(
      `/api/fleet/members/${encodeURIComponent(serverId)}/pause`,
      { method: "POST" },
    ),
  resumeFleetMember: (serverId: string) =>
    apiFetch<{ member: { serverId: string } }>(
      `/api/fleet/members/${encodeURIComponent(serverId)}/resume`,
      { method: "POST" },
    ),
  revokeFleetMember: (
    serverId: string,
    params: { passphrase: string; totpCode?: string },
  ) =>
    apiFetch<{ member: { serverId: string } }>(
      `/api/fleet/members/${encodeURIComponent(serverId)}/revoke`,
      {
        method: "POST",
        body: JSON.stringify(params),
      },
    ),
  pauseLocalPlacements: () =>
    apiFetch<{ paused: true }>("/api/fleet/local/pause", { method: "POST" }),
  resumeLocalPlacements: () =>
    apiFetch<{ paused: false }>("/api/fleet/local/resume", { method: "POST" }),
  pairMemberWithHub: (params: {
    hubOrigin: string;
    inviteId: string;
    inviteCode: string;
    passphrase: string;
    totpCode?: string;
  }) =>
    apiFetch<{ sasCode: string; status: string }>("/api/fleet/member/pair", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  confirmMemberPairing: (params: { passphrase: string; totpCode?: string }) =>
    apiFetch<{ status: string; pairingGeneration: number }>(
      "/api/fleet/member/confirm",
      {
        method: "POST",
        body: JSON.stringify(params),
      },
    ),
  rotateMemberKey: (params: { passphrase: string; totpCode?: string }) =>
    apiFetch<{ status: string; pairingGeneration: number }>(
      "/api/fleet/member/rotate-key",
      {
        method: "POST",
        body: JSON.stringify(params),
      },
    ),
  revokeMemberLink: (params: { passphrase: string; totpCode?: string }) =>
    apiFetch<{ status: string }>("/api/fleet/member/revoke", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  listFleetGrants: (options?: { fresh?: boolean }) =>
    apiFetch<{ grants: FleetGrantView[] }>("/api/fleet/grants", {
      cache: "no-store",
      ...(options?.fresh ? { fresh: true } : {}),
    }),
  createFleetGrant: (params: {
    tokenId: string;
    label: string;
    serverReadIds: string[];
    appTargets: FleetGrantAppTarget[];
    canProposeRestarts?: boolean;
    expiresInHours: number;
    passphrase: string;
    totpCode?: string;
  }) =>
    apiFetch<{ grant: FleetGrantView }>("/api/fleet/grants", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  revokeFleetGrant: (grantId: string) =>
    apiFetch<{ grant: FleetGrantView }>(
      `/api/fleet/grants/${encodeURIComponent(grantId)}/revoke`,
      { method: "POST" },
    ),
  listMemberProposals: (options?: { fresh?: boolean }) =>
    apiFetch<FleetMemberProposalsResponse>("/api/fleet/member/proposals", {
      cache: "no-store",
      ...(options?.fresh ? { fresh: true } : {}),
    }),
  updateMemberProposalPolicy: (params: {
    allowRemoteProposals: boolean;
    allowedSlugs?: string[];
    passphrase?: string;
    totpCode?: string;
  }) =>
    apiFetch<{
      policy: { allowRemoteProposals: boolean; allowedSlugs: string[] };
    }>("/api/fleet/member/proposal-policy", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  approveMemberProposal: (operationId: string) =>
    apiFetch<{ proposal: FleetMemberProposalView }>(
      `/api/fleet/member/proposals/${encodeURIComponent(operationId)}/approve`,
      { method: "POST" },
    ),
  rejectMemberProposal: (operationId: string) =>
    apiFetch<{
      proposal: FleetMemberProposalView;
      consecutiveRejections: number;
      cooldownUntilMs: number;
    }>(
      `/api/fleet/member/proposals/${encodeURIComponent(operationId)}/reject`,
      { method: "POST" },
    ),
};
