import http from "node:http";
import https from "node:https";
import { z } from "zod";
import {
  CUT_LINE_CHARS,
  LOG_START,
  type RuntimeLogsSinceResult,
  hideCutSecret,
  readLogsSince,
  validateLogCursor,
  withSecretLines,
} from "./app-logs.js";
import {
  extractBuildTimePublicEnvVars,
  isBuildTimePublicEnvKey,
  isGithubHttpsRepoUrl,
  redactSecrets,
  scrubSecretValuesFromText,
  scrubTokenFromText,
  validateAppSlug,
  validateDockerfilePath,
  validateDomain,
  validateExtraDomains,
  validateGitAccessToken,
  validateGitBranch,
  validateHttpBaseUrl,
  validateTailscaleAuthKey,
} from "./safety.js";
import { type AgentScreenBridge, HttpAgentScreenBridge } from "./agent-screens.js";
import { type BigBackupBridge, HttpBigBackupBridge } from "./big-backups.js";
import type { RegistryStore } from "./store.js";
import { TASK_LIMITS } from "./tasks.js";
import {
  type AppRecord,
  type AppStatus,
  AppStatusSchema,
  ContainerResourceStatSchema,
  type DeploymentRecord,
  DiskMetricsSchema,
  type ExtraDomain,
  ExtraDomainsSchema,
  MAX_EXTRA_DOMAINS,
  HostFilesystemMetricsSchema,
  HostGpuSupportSchema,
  HostProcessStatSchema,
  SystemMetricsSchema,
  TlsStatusSchema,
} from "./types.js";

export const RuntimeLifecycleActionSchema = z.enum([
  "start",
  "stop",
  "restart",
  "restart_unhealthy",
  "status",
]);
export type RuntimeLifecycleAction = z.infer<
  typeof RuntimeLifecycleActionSchema
>;

export const RuntimeLifecycleResultSchema = z.object({
  slug: z.string(),
  status: AppStatusSchema,
  detail: z.string().optional(),
});
export type RuntimeLifecycleResult = z.infer<
  typeof RuntimeLifecycleResultSchema
>;

export const RuntimeLogsResultSchema = z.object({
  slug: z.string(),
  lines: z.array(z.string()),
  truncated: z.boolean().optional(),
});
export type RuntimeLogsResult = z.infer<typeof RuntimeLogsResultSchema>;

export const RuntimeRouteCaddyResultSchema = z.object({
  ok: z.boolean(),
  slug: z.string(),
  domain: z.string().nullable(),
  /** Missing in the answer of a Runtime Bridge that only knows the main address. */
  extraDomains: ExtraDomainsSchema.optional(),
  routed: z.boolean(),
  /** Missing in the answer of a Runtime Bridge that does not know sleeping apps. */
  wakesOnVisit: z.boolean().optional(),
  /** True when the bridge knows that these addresses ask for a password. */
  passwordProtected: z.boolean().optional(),
  passwordUser: z.string().max(64).nullable().optional(),
});
export type RuntimeRouteCaddyResult = z.infer<
  typeof RuntimeRouteCaddyResultSchema
>;

export const RuntimeAppVisitsSchema = z.object({
  visits: z.record(
    z.string(),
    z.object({
      /** When the newest visit that worked ended, in seconds since 1970. */
      lastVisitAt: z.number().nullable(),
      /**
       * Set when there is no such visit in the notes and older notes are gone: visits before
       * this moment are unknown. In seconds since 1970.
       */
      notesSince: z.number().nullable(),
      /** Requests and live connections that are open right now. */
      openRequests: z.number().int().nonnegative(),
      /** Whether Caddy would wake the app right now. */
      wakesOnVisit: z.boolean(),
    }),
  ),
});
/** An app whose notes could not be read is missing. That never means "no visitors". */
export type RuntimeAppVisits = z.infer<typeof RuntimeAppVisitsSchema>["visits"];

export const RuntimeAppPasswordResultSchema = z.object({
  slug: z.string(),
  passwordProtected: z.boolean(),
  passwordUser: z.string().max(64).nullable(),
});
export type RuntimeAppPasswordResult = z.infer<typeof RuntimeAppPasswordResultSchema>;

/** `alsoSlugs` are the previews of the app, which always have the same password. */
export type RuntimeAppPasswordInput =
  | { action: "status"; slug: string }
  | { action: "set"; slug: string; user: string; password: string; alsoSlugs: readonly string[] }
  | { action: "copy"; slug: string; copyFrom: string }
  | { action: "remove"; slug: string; alsoSlugs: readonly string[] };

export const RuntimeAddressCheckSchema = z.object({
  domain: z.string().max(253),
  redirect: z.boolean(),
  state: z.enum(["working", "not_pointing", "tls_failed", "unprotected", "unknown"]),
  reason: z.string().max(64),
  /** IP addresses the domain leads to, or only the wrong ones when some are right. */
  pointsTo: z.array(z.string().max(64)).max(4),
});
export type RuntimeAddressCheck = z.infer<typeof RuntimeAddressCheckSchema>;
export const RuntimeAddressChecksSchema = z.object({
  slug: z.string(),
  addresses: z.array(RuntimeAddressCheckSchema).max(MAX_EXTRA_DOMAINS + 1),
});
export type RuntimeAddressChecks = z.infer<typeof RuntimeAddressChecksSchema>;

export const RuntimeCoreDomainResultSchema = z.object({
  ok: z.boolean(),
  domain: z.string().nullable(),
  acmeEmail: z.string().nullable(),
  httpsActive: z.boolean(),
  tlsStatus: TlsStatusSchema.default("inactive"),
  tlsError: z.string().nullable().default(null),
});
export type RuntimeCoreDomainResult = z.infer<
  typeof RuntimeCoreDomainResultSchema
>;

export const RuntimeTlsCheckResultSchema = z.object({
  domain: z.string(),
  httpsActive: z.boolean(),
  tlsStatus: TlsStatusSchema,
  tlsError: z.string().nullable(),
  /** Validity of a working certificate. Missing on older bridges. */
  issuedAt: z.string().nullish(),
  expiresAt: z.string().nullish(),
});
export type RuntimeTlsCheckResult = z.infer<typeof RuntimeTlsCheckResultSchema>;

export const RuntimeRemoveResultSchema = z.object({
  ok: z.boolean(),
  slug: z.string(),
});
export type RuntimeRemoveResult = z.infer<typeof RuntimeRemoveResultSchema>;

export const RuntimeStatusesResultSchema = z.object({
  statuses: z.record(z.string(), AppStatusSchema),
});
export type RuntimeStatusesResult = z.infer<typeof RuntimeStatusesResultSchema>;

export const RuntimeHealthResultSchema = z.object({
  ok: z.boolean(),
  service: z.string().optional(),
  hostAdminEnabled: z.boolean().optional(),
  appsRoot: z.string().optional(),
  /** Version of the streams for backups of any size; missing on older bridges. */
  bigBackups: z.number().int().optional(),
});
export type RuntimeHealthResult = z.infer<typeof RuntimeHealthResultSchema>;

/**
 * Checks whether the host Runtime Bridge has host-level administration enabled.
 * Fails closed (`false`) if the bridge omits the flag or cannot be reached.
 */
export async function isHostAdminEnabled(
  bridge: Pick<RuntimeBridge, "health">,
): Promise<boolean> {
  try {
    const res = await bridge.health();
    return res.ok === true && res.hostAdminEnabled === true;
  } catch {
    return false;
  }
}

/**
 * Returns the authoritative host apps directory reported by the Runtime Bridge, if available.
 */
export async function getBridgeHostAppsRoot(
  bridge: Pick<RuntimeBridge, "health">,
): Promise<string | undefined> {
  try {
    const res = await bridge.health();
    const trimmed = res.appsRoot?.trim();
    return trimmed ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export const RuntimeHostStatsResultSchema = z.object({
  metrics: SystemMetricsSchema,
  disk: DiskMetricsSchema,
  filesystems: z.array(HostFilesystemMetricsSchema).optional(),
  gpu: HostGpuSupportSchema.optional(),
  buildResourceLimitsSupported: z.boolean().optional(),
  /** The operating system asks for a restart. Missing on older bridges. */
  restartRequired: z.boolean().optional(),
  activeHeavyJobs: z
    .array(
      z.object({
        action: z.enum(["backup", "restore"]),
        slug: z.string().nullable(),
      }),
    )
    .optional(),
});
export type RuntimeHostStatsResult = z.infer<
  typeof RuntimeHostStatsResultSchema
>;

export const RuntimeHostPerformanceResultSchema = z.object({
  metrics: SystemMetricsSchema,
  disk: DiskMetricsSchema,
  filesystems: z.array(HostFilesystemMetricsSchema).optional(),
  gpu: HostGpuSupportSchema.optional(),
  containers: z.array(ContainerResourceStatSchema).default([]),
  topProcesses: z.array(HostProcessStatSchema).default([]),
  dockerStatsAvailable: z.boolean().default(true),
  collectedAt: z.string(),
});
export type RuntimeHostPerformanceResult = z.infer<
  typeof RuntimeHostPerformanceResultSchema
>;

export const RuntimeBuildGitResultSchema = z.object({
  ok: z.boolean(),
  slug: z.string(),
  image: z.string(),
  commitSha: z.string().nullable(),
  durationMs: z.number().nonnegative(),
  buildLogTail: z.array(z.string()),
  detectedRuntime: z.string().nullable().optional(),
  usedAutoDockerfile: z.boolean().optional(),
  usedAuth: z.boolean().optional(),
  suggestedPort: z.number().int().min(1).max(65535).nullable().optional(),
  envExampleKeys: z.array(z.string()).optional(),
  previousImageSaved: z.boolean().optional(),
});
export type RuntimeBuildGitResult = z.infer<typeof RuntimeBuildGitResultSchema>;

export const RuntimeRollbackResultSchema = z.object({
  ok: z.boolean(),
  slug: z.string(),
  status: AppStatusSchema,
  swapped: z.boolean().default(true),
});
export type RuntimeRollbackResult = z.infer<typeof RuntimeRollbackResultSchema>;

export interface RuntimeBinaryDownloadResult {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
  sizeBytes: number;
}

/** Same as `RuntimeBinaryDownloadResult` but streams the archive instead of buffering it in RAM. */
export interface RuntimeStreamedBinaryDownloadResult {
  filename: string;
  contentType: string;
  /** Upstream `Content-Length` in bytes when the bridge sent a valid non-negative integer. */
  contentLength?: number | undefined;
  stream: ReadableStream<Uint8Array>;
}

function sanitizeBackupFilename(rawName: string | undefined): string {
  const cleaned = (rawName ?? "").trim().replace(/["\\/]/g, "");
  const base = cleaned.replace(/[^A-Za-z0-9._-]/g, "_");
  return base || "vpsagent-backup.tar.gz";
}

function readBackupHeaders(headers: http.IncomingHttpHeaders): {
  filename: string;
  contentType: string;
  contentLength: number | undefined;
} {
  const ownName = headers["x-vpsagent-backup-filename"];
  const dispositionName = headers["content-disposition"]?.match(/filename="?([^";]+)"?/i)?.[1];
  const rawLength = headers["content-length"] ?? "";
  const length = /^\d+$/.test(rawLength) ? Number(rawLength) : NaN;
  return {
    filename: sanitizeBackupFilename(typeof ownName === "string" ? ownName : dispositionName),
    contentType: headers["content-type"] ?? "application/gzip",
    contentLength: Number.isSafeInteger(length) ? length : undefined,
  };
}

/** The message of a failed backup download: JSON with `error`, or the start of plain text. */
function backupErrorMessage(status: number, body: Buffer): string {
  const text = body.toString("utf8");
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error;
  } catch {
    const plain = text.trim();
    if (plain) return plain.slice(0, 300);
  }
  return `Runtime bridge failed with HTTP ${status}.`;
}

const streamError = (err: Error) =>
  new RuntimeBridgeError(502, `Runtime bridge stream error: ${err.message}`);
const cancelledError = () =>
  new RuntimeBridgeError(499, "Backup download was cancelled by the client.");
const tooLargeError = () =>
  new RuntimeBridgeError(413, "Backup archive exceeded maximum allowed transfer size.");

const BACKUP_ACCEPT = "application/gzip, application/octet-stream, application/json";
const DEFAULT_MAX_BACKUP_BYTES = 100 * 1024 * 1024;

/** POST routes that only read, so they may be sent again when a pooled connection was already closed. */
const SAFE_RETRY_ROUTES: ReadonlySet<string> = new Set([
  "/v1/apps/statuses",
  "/v1/apps/logs",
  "/v1/apps/t3-screens",
  "/v1/apps/logs/since",
  "/v1/apps/inspect",
  "/v1/apps/addresses/check",
  "/v1/apps/backup-size",
  "/v1/apps/password/status",
  "/v1/host/files/list",
  "/v1/host/files/read",
  "/v1/host/services/list",
  "/v1/host/git/inspect",
  "/v1/core/update/status",
]);

/** One running request. The first `succeed` or `fail` counts; later ones are ignored. */
interface BridgeCall<T> {
  succeed(value: T): void;
  fail(err: RuntimeBridgeError): void;
  /** Stops the clock that limits the wait for an answer. */
  clearDeadline(): void;
  destroyRequest(): void;
  /** Lets another request give the outcome. */
  retry(send: () => Promise<T>): void;
}

interface BridgeCallSpec<T> {
  method: "GET" | "POST";
  routePath: string;
  accept: string;
  body: Record<string, unknown> | undefined;
  timeoutMs: number;
  /** Runs before anything is sent. */
  onStart?: (call: BridgeCall<T>) => void;
  onResponse: (res: http.IncomingMessage, call: BridgeCall<T>) => void;
  /** Return true when the connection error was dealt with. */
  onConnectionError?: (
    err: NodeJS.ErrnoException,
    req: http.ClientRequest,
    call: BridgeCall<T>,
  ) => boolean;
}

/** Collects a whole response body and gives up when it is larger than allowed. */
function collectBody(
  res: http.IncomingMessage,
  call: Pick<BridgeCall<never>, "fail">,
  limit: { maxBytes: number; tooLarge: () => RuntimeBridgeError },
  onEnd: (body: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let isTooLarge = false;
  res.on("data", (chunk: Buffer) => {
    totalBytes += chunk.length;
    if (totalBytes > limit.maxBytes) {
      isTooLarge = true;
      res.destroy();
      call.fail(limit.tooLarge());
      return;
    }
    chunks.push(chunk);
  });
  res.on("error", (err) => call.fail(streamError(err)));
  res.on("end", () => {
    if (!isTooLarge) onEnd(Buffer.concat(chunks));
  });
}

export const GitEnvExampleKeySchema = z.object({
  key: z.string().min(1).max(128),
  isSecret: z.boolean(),
});
export type GitEnvExampleKey = z.infer<typeof GitEnvExampleKeySchema>;

export const RuntimeInspectGitResultSchema = z.object({
  ok: z.boolean(),
  gitRepoUrl: z.string(),
  resolvedBranch: z.string().nullable(),
  commitSha: z.string().nullable(),
  hasDockerfile: z.boolean(),
  dockerfilePath: z.string(),
  detectedRuntime: z.string(),
  suggestedPort: z.number().int().min(1).max(65535),
  suggestedSlug: z.string().min(2).max(48),
  suggestedName: z.string().min(1).max(100),
  envExampleKeys: z.array(GitEnvExampleKeySchema).default([]),
  suggestedCompanions: z.array(z.enum(["postgres", "redis"])).default([]),
  buildPlanSummary: z.string(),
  notes: z.array(z.string()).default([]),
  usedAuth: z.boolean().optional(),
});
export type RuntimeInspectGitResult = z.infer<
  typeof RuntimeInspectGitResultSchema
>;

export const ContainerSecurityAuditSchema = z.object({
  capDropAll: z.boolean(),
  noNewPrivileges: z.boolean(),
  privileged: z.boolean(),
  hasDockerSocketMount: z.boolean(),
  isolatedNetworkOnly: z.boolean(),
  memoryLimitMb: z.number().int().nonnegative().nullable(),
  nanoCpus: z.number().int().nonnegative().nullable(),
  lockedApartmentCompliant: z.boolean(),
});
export type ContainerSecurityAudit = z.infer<
  typeof ContainerSecurityAuditSchema
>;

export const InspectedContainerSchema = z.object({
  id: z.string(),
  name: z.string(),
  image: z.string(),
  state: z.string(),
  running: z.boolean(),
  exitCode: z.number().int(),
  restartCount: z.number().int().nonnegative(),
  startedAt: z.string().nullable(),
  healthStatus: z.enum(["healthy", "unhealthy", "starting", "none"]),
  lastHealthOutput: z.string().nullable(),
  networks: z.array(z.string()),
  ipAddress: z.string().nullable(),
  gpuEnabled: z.boolean().optional(),
  security: ContainerSecurityAuditSchema,
});
export type InspectedContainer = z.infer<typeof InspectedContainerSchema>;

export const HttpProbeResultSchema = z.object({
  attempted: z.boolean(),
  ok: z.boolean(),
  statusCode: z.number().int().nullable(),
  latencyMs: z.number().nonnegative().nullable(),
  contentType: z.string().nullable(),
  error: z.string().nullable(),
});
export type HttpProbeResult = z.infer<typeof HttpProbeResultSchema>;

export const HostHttpHealthSchema = z.object({
  status: z.enum(["healthy", "unhealthy", "starting", "none"]),
  consecutiveFailures: z.number().int().nonnegative(),
  lastOutput: z.string().nullable(),
});
export type HostHttpHealth = z.infer<typeof HostHttpHealthSchema>;

export const RuntimeInspectResultSchema = z.object({
  slug: z.string(),
  status: AppStatusSchema,
  workspaceExists: z.boolean(),
  composeExists: z.boolean(),
  caddyRouteConfigured: z.boolean(),
  caddyDomains: z.array(z.string()),
  containers: z.array(InspectedContainerSchema),
  lockedApartmentCompliant: z.boolean(),
  httpProbe: HttpProbeResultSchema.nullable(),
  hostHttpHealth: HostHttpHealthSchema.nullable().optional(),
});
export type RuntimeInspectResult = z.infer<typeof RuntimeInspectResultSchema>;

export const RuntimeReadinessResultSchema = z.object({
  ready: z.boolean(),
  slug: z.string(),
  status: AppStatusSchema,
  attempts: z.number().int().nonnegative(),
  elapsedMs: z.number().nonnegative(),
  httpProbe: HttpProbeResultSchema.nullable(),
  reason: z.string().nullable(),
});
export type RuntimeReadinessResult = z.infer<
  typeof RuntimeReadinessResultSchema
>;

export const RuntimeCommandResultSchema = z.object({
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number().nonnegative(),
  truncated: z.boolean().default(false),
});
export type RuntimeCommandResult = z.infer<typeof RuntimeCommandResultSchema>;

export const RuntimeTaskResultSchema = RuntimeCommandResultSchema.extend({
  /** The command was stopped at its time limit. */
  timedOut: z.boolean(),
  /** The app's container was stopped, restarted or replaced under the command. */
  containerChanged: z.boolean(),
});
export type RuntimeTaskResult = z.infer<typeof RuntimeTaskResultSchema>;

export const RuntimeFileEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(["file", "dir", "symlink", "other"]),
  sizeBytes: z.number().int().nonnegative(),
  modifiedAt: z.string().nullable(),
});
export type RuntimeFileEntry = z.infer<typeof RuntimeFileEntrySchema>;

export const RuntimeListFilesResultSchema = z.object({
  path: z.string(),
  entries: z.array(RuntimeFileEntrySchema),
  truncated: z.boolean().default(false),
});
export type RuntimeListFilesResult = z.infer<
  typeof RuntimeListFilesResultSchema
>;

export const RuntimeReadFileResultSchema = z.object({
  path: z.string(),
  content: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().nonnegative(),
  truncated: z.boolean().default(false),
});
export type RuntimeReadFileResult = z.infer<typeof RuntimeReadFileResultSchema>;

export const RuntimeWriteFileResultSchema = z.object({
  ok: z.boolean(),
  path: z.string(),
  bytesWritten: z.number().int().nonnegative(),
  appended: z.boolean().default(false),
});
export type RuntimeWriteFileResult = z.infer<
  typeof RuntimeWriteFileResultSchema
>;

export const RuntimeDeleteFileResultSchema = z.object({
  ok: z.boolean(),
  path: z.string(),
  deletedType: z.enum(["file", "dir", "symlink"]),
});
export type RuntimeDeleteFileResult = z.infer<
  typeof RuntimeDeleteFileResultSchema
>;

export const RuntimeServiceEntrySchema = z.object({
  name: z.string(),
  loadState: z.string(),
  activeState: z.string(),
  subState: z.string(),
  description: z.string(),
});
export type RuntimeServiceEntry = z.infer<typeof RuntimeServiceEntrySchema>;

export const RuntimeListServicesResultSchema = z.object({
  services: z.array(RuntimeServiceEntrySchema),
  truncated: z.boolean().default(false),
});
export type RuntimeListServicesResult = z.infer<
  typeof RuntimeListServicesResultSchema
>;

export const RuntimeServiceActionSchema = z.enum([
  "start",
  "stop",
  "restart",
  "reload",
  "enable",
  "disable",
  "status",
]);
export type RuntimeServiceAction = z.infer<typeof RuntimeServiceActionSchema>;

export const RuntimeManageServiceResultSchema = z.object({
  ok: z.boolean(),
  service: z.string(),
  action: RuntimeServiceActionSchema,
  activeState: z.string(),
  output: z.string(),
});
export type RuntimeManageServiceResult = z.infer<
  typeof RuntimeManageServiceResultSchema
>;

export const RuntimeDockerCleanupResultSchema = z.object({
  ok: z.boolean(),
  output: z.string(),
  reclaimedSummary: z.string(),
});
export type RuntimeDockerCleanupResult = z.infer<
  typeof RuntimeDockerCleanupResultSchema
>;

export const RuntimeCoreUpdateStateSchema = z.enum([
  "idle",
  "updating",
  "succeeded",
  "failed",
]);
export type RuntimeCoreUpdateState = z.infer<
  typeof RuntimeCoreUpdateStateSchema
>;

export const RuntimeCoreUpdateSourceSchema = z.enum(["release", "git", "none"]);
export type RuntimeCoreUpdateSource = z.infer<
  typeof RuntimeCoreUpdateSourceSchema
>;

export const RuntimeReleaseStatusSchema = z.enum([
  "unchecked",
  "available",
  "up_to_date",
  "no_releases",
  "unavailable",
]);
export type RuntimeReleaseStatus = z.infer<typeof RuntimeReleaseStatusSchema>;

export const RuntimeInstalledFromSchema = z.enum([
  "release",
  "git",
  "unknown",
]);
export type RuntimeInstalledFrom = z.infer<typeof RuntimeInstalledFromSchema>;

export const RuntimeChecksumStatusSchema = z.enum([
  "none",
  "available",
  "verified",
  "not_provided",
  "failed",
]);
export type RuntimeChecksumStatus = z.infer<typeof RuntimeChecksumStatusSchema>;

export const RuntimeCoreUpdateStatusSchema = z.object({
  state: RuntimeCoreUpdateStateSchema,
  phase: z.string().nullable().default(null),
  canUpdate: z.boolean(),
  unavailableReason: z.string().nullable().default(null),
  repoDir: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  updateSource: RuntimeCoreUpdateSourceSchema.default("none"),
  releaseRepo: z.string().nullable().default(null),
  releaseStatus: RuntimeReleaseStatusSchema.default("unchecked"),
  releaseNote: z.string().nullable().default(null),
  installedFrom: RuntimeInstalledFromSchema.default("unknown"),
  currentVersion: z.string().nullable().default(null),
  currentReleaseTag: z.string().nullable().default(null),
  currentCommit: z.string().nullable().default(null),
  latestVersion: z.string().nullable().default(null),
  latestReleaseTag: z.string().nullable().default(null),
  latestReleaseName: z.string().nullable().default(null),
  latestReleaseUrl: z.string().nullable().default(null),
  latestReleaseNotes: z.string().nullable().default(null),
  latestReleasePublishedAt: z.string().nullable().default(null),
  latestReleasePrerelease: z.boolean().default(false),
  latestReleaseAssetName: z.string().nullable().default(null),
  checksumAvailable: z.boolean().default(false),
  checksumStatus: RuntimeChecksumStatusSchema.default("none"),
  checksumSha256: z.string().nullable().default(null),
  latestCommit: z.string().nullable().default(null),
  latestCommitSubject: z.string().nullable().default(null),
  latestCommitDate: z.string().nullable().default(null),
  commitsBehind: z.number().int().nonnegative().default(0),
  updateAvailable: z.boolean().default(false),
  dirtyWorkingTree: z.boolean().default(false),
  checkedAt: z.string().nullable().default(null),
  startedAt: z.string().nullable().default(null),
  finishedAt: z.string().nullable().default(null),
  message: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  logs: z.array(z.string()).default([]),
});
export type RuntimeCoreUpdateStatus = z.infer<
  typeof RuntimeCoreUpdateStatusSchema
>;

export interface RuntimeCoreUpdateApplyInput {
  source?: "auto" | "release" | "git" | undefined;
}

export const RuntimeCoreUpdateApplyResultSchema = z.object({
  ok: z.boolean(),
  started: z.boolean(),
  status: RuntimeCoreUpdateStatusSchema,
});
export type RuntimeCoreUpdateApplyResult = z.infer<
  typeof RuntimeCoreUpdateApplyResultSchema
>;

export const TailscaleBackendStateSchema = z.enum([
  "not_installed",
  "stopped",
  "needs_login",
  "needs_machine_auth",
  "starting",
  "running",
  "unknown",
]);
export type TailscaleBackendState = z.infer<typeof TailscaleBackendStateSchema>;

export const RuntimeTailscaleServeConflictDetailsSchema = z.object({
  funnelActive: z.boolean().default(false),
  preservedFunnelSiblings: z.array(z.string()).default([]),
  replacedRootRoute: z.string().nullable().default(null),
  removedMcpRoute: z.string().nullable().default(null),
});
export type RuntimeTailscaleServeConflictDetails = z.infer<
  typeof RuntimeTailscaleServeConflictDetailsSchema
>;

export const RuntimeTailscaleStatusSchema = z.object({
  installed: z.boolean(),
  serviceActive: z.boolean(),
  connected: z.boolean(),
  backendState: TailscaleBackendStateSchema,
  tailscaleIp: z.string().nullable(),
  tailscaleIps: z.array(z.string()).default([]),
  hostname: z.string().nullable(),
  dnsName: z.string().nullable(),
  tailnetName: z.string().nullable(),
  magicDnsEnabled: z.boolean().default(false),
  httpsCertsAvailable: z.boolean().default(false),
  loginUrl: z.string().nullable().default(null),
  serveEnabled: z.boolean().default(false),
  serveTarget: z.string().nullable().default(null),
  serveUrl: z.string().nullable().default(null),
  mcpUrl: z.string().nullable().default(null),
  serveConflict: z.string().nullable().default(null),
  serveConflictDetails: RuntimeTailscaleServeConflictDetailsSchema.nullable().default(null),
  cliVersion: z.string().nullable().default(null),
  detail: z.string().nullable().default(null),
});
export type RuntimeTailscaleStatus = z.infer<
  typeof RuntimeTailscaleStatusSchema
>;

export const RuntimeTailscaleActionResultSchema = z.object({
  ok: z.boolean(),
  status: RuntimeTailscaleStatusSchema,
  actionUrl: z.string().nullable().default(null),
});
export type RuntimeTailscaleActionResult = z.infer<
  typeof RuntimeTailscaleActionResultSchema
>;

export const RuntimeTailscaleConnectResultSchema = z.object({
  ok: z.boolean(),
  status: RuntimeTailscaleStatusSchema,
  loginUrl: z.string().nullable().default(null),
});
export type RuntimeTailscaleConnectResult = z.infer<
  typeof RuntimeTailscaleConnectResultSchema
>;

export interface RuntimeExecInAppInput {
  slug: string;
  command: string;
  service?: string | undefined;
  timeoutSeconds?: number | undefined;
}

export interface RuntimeExecTaskInput {
  slug: string;
  command: string;
  timeoutSeconds: number;
}

export interface RuntimeT3PairingLink {
  pairingUrl: string;
  token: string;
  expiresAt: string;
}

const REDACTION_PLACEHOLDER_PATTERN = /\[REDACTED/i;
const T3_PAIRING_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{8,512}$/;

/** Validates a bridge pairing result; rejects redaction placeholders and malformed links. */
export function validateT3PairingLink(raw: unknown): RuntimeT3PairingLink {
  const parsed = z
    .object({
      pairingUrl: z.string().min(1).max(2048),
      token: z.string().min(1).max(512),
      expiresAt: z.string().min(1).max(64),
    })
    .parse(raw);
  if (
    REDACTION_PLACEHOLDER_PATTERN.test(parsed.pairingUrl) ||
    REDACTION_PLACEHOLDER_PATTERN.test(parsed.token) ||
    !T3_PAIRING_TOKEN_PATTERN.test(parsed.token) ||
    !/^https?:\/\//i.test(parsed.pairingUrl) ||
    !parsed.pairingUrl.endsWith(`#token=${parsed.token}`)
  ) {
    throw new RuntimeBridgeError(
      502,
      "T3 Code returned an unusable pairing link. Please try again.",
    );
  }
  return parsed;
}

export interface RuntimeHostCommandInput {
  command: string;
  cwd?: string | undefined;
  timeoutSeconds?: number | undefined;
}

export interface RuntimeListFilesInput {
  path: string;
  showHidden?: boolean | undefined;
  maxEntries?: number | undefined;
  restrictToAppsRoot?: boolean | undefined;
  restrictToSlugs?: string[] | undefined;
}

export interface RuntimeReadFileInput {
  path: string;
  startLine?: number | undefined;
  endLine?: number | undefined;
  maxBytes?: number | undefined;
  restrictToAppsRoot?: boolean | undefined;
  restrictToSlugs?: string[] | undefined;
}

export interface RuntimeWriteFileInput {
  path: string;
  content: string;
  append?: boolean | undefined;
  createDirs?: boolean | undefined;
}

export interface RuntimeDeleteFileInput {
  path: string;
  recursive?: boolean | undefined;
}

export interface RuntimeListServicesInput {
  filter?: string | undefined;
  state?: "all" | "running" | "failed" | undefined;
  limit?: number | undefined;
}

export interface RuntimeManageServiceInput {
  service: string;
  action: RuntimeServiceAction;
}

export interface RuntimeDockerCleanupInput {
  pruneImages?: boolean | undefined;
  pruneBuildCache?: boolean | undefined;
  pruneVolumes?: boolean | undefined;
}

export interface RuntimeInspectOptions {
  probeHttp?: boolean | undefined;
  internalPort?: number | undefined;
  probePath?: string | undefined;
}

export interface RuntimeBuildGitInput {
  slug: string;
  gitRepoUrl: string;
  gitBranch?: string | null | undefined;
  dockerfilePath?: string | undefined;
  gitToken?: string | null | undefined;
  allowAutoDetect?: boolean | undefined;
  timeoutSeconds?: number | undefined;
  previousMode?: "save" | "preserve" | "clear" | undefined;
  /** The kind this app has now. It keeps a working app from changing its kind on a rebuild. */
  previousRuntime?: string | undefined;
  buildArgs?: Record<string, string> | undefined;
  memoryLimitMb?: number | undefined;
  cpuLimit?: string | undefined;
}

export interface RuntimeInspectGitInput {
  gitRepoUrl: string;
  gitBranch?: string | null | undefined;
  dockerfilePath?: string | undefined;
  gitToken?: string | null | undefined;
  timeoutSeconds?: number | undefined;
}

export interface RuntimeReadinessOptions {
  internalPort: number;
  probeHttp?: boolean | undefined;
  probePath?: string | undefined;
  timeoutSeconds?: number | undefined;
  pollIntervalMs?: number | undefined;
}

export interface RuntimeTailscaleServeInput {
  enabled: boolean;
  force?: boolean | undefined;
}

export interface RuntimeTailscaleConnectInput {
  mode?: "login" | "authkey" | undefined;
  authKey?: string | undefined;
}

/** Narrow, allowlisted runtime bridge interface between core services and host Docker/Caddy. */
export const WakeCardSchema = z.object({
  mac: z.string().regex(/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/),
  ip: z.ipv4(),
});
export type WakeCard = z.infer<typeof WakeCardSchema>;

export interface RuntimeBridge {
  health(): Promise<RuntimeHealthResult>;
  getHostStats(): Promise<RuntimeHostStatsResult>;
  getHostPerformance?(): Promise<RuntimeHostPerformanceResult>;
  lifecycle(
    slug: string,
    action: RuntimeLifecycleAction,
  ): Promise<RuntimeLifecycleResult>;
  buildGitImage(input: RuntimeBuildGitInput): Promise<RuntimeBuildGitResult>;
  inspectGitRepo?(input: RuntimeInspectGitInput): Promise<RuntimeInspectGitResult>;
  getLogs(slug: string, tail: number): Promise<string[]>;
  getLogsDetailed?(slug: string, tail: number): Promise<RuntimeLogsResult>;
  /** New lines since a cursor from an earlier answer. Without a cursor: the newest lines. */
  getLogsSince?(
    slug: string,
    tail: number,
    since?: string,
  ): Promise<RuntimeLogsSinceResult>;
  /**
   * Replaces every web address of an app. Use `routeApp` in the API instead: it knows
   * whether the app needs `requirePassword` and what to do when that is not confirmed.
   */
  routeCaddy(input: {
    slug: string;
    domain: string | null;
    extraDomains?: readonly ExtraDomain[];
    internalPort: number;
    requirePassword?: boolean;
    /** Notes visits and wakes the app when it sleeps. */
    wakeOnVisit?: boolean;
  }): Promise<RuntimeRouteCaddyResult>;
  /** Only for apps that are routed with `wakeOnVisit`. */
  getAppVisits?(slugs: string[]): Promise<RuntimeAppVisits>;
  /** Never log the input: "set" carries the password itself. */
  appPassword?(input: RuntimeAppPasswordInput): Promise<RuntimeAppPasswordResult>;
  /** Checks the addresses that are saved on the host for this app. */
  checkAppAddresses?(
    slug: string,
    serverIp: string | null,
    options?: { expectPassword?: boolean },
  ): Promise<RuntimeAddressChecks>;
  routeCoreDomain(input: {
    domain: string | null;
    acmeEmail?: string | null | undefined;
  }): Promise<RuntimeCoreDomainResult>;
  checkCoreTls?(domain: string): Promise<RuntimeTlsCheckResult>;
  removeWorkload(
    slug: string,
    options?: { removeFiles?: boolean | undefined; keepPassword?: boolean | undefined },
  ): Promise<RuntimeRemoveResult>;
  getStatuses(slugs: string[]): Promise<Record<string, AppStatus>>;
  inspectWorkload(
    slug: string,
    options?: RuntimeInspectOptions,
  ): Promise<RuntimeInspectResult>;
  waitForReadiness(
    slug: string,
    options: RuntimeReadinessOptions,
  ): Promise<RuntimeReadinessResult>;
  execInApp(input: RuntimeExecInAppInput): Promise<RuntimeCommandResult>;
  /** `execInApp` for a scheduled task: may take longer, and never holds up other work on the app. */
  execTask?(input: RuntimeExecTaskInput): Promise<RuntimeTaskResult>;
  /**
   * Owner-only: runs the bridge's fixed `t3 pair` operation in a t3-code app and returns the
   * parsed pairing link. Never call this from MCP, and never log or store its result.
   */
  createT3PairingLink?(
    slug: string,
    ttlMinutes: number,
  ): Promise<RuntimeT3PairingLink>;
  runHostCommand(input: RuntimeHostCommandInput): Promise<RuntimeCommandResult>;
  listHostFiles(input: RuntimeListFilesInput): Promise<RuntimeListFilesResult>;
  readHostFile(input: RuntimeReadFileInput): Promise<RuntimeReadFileResult>;
  writeHostFile(input: RuntimeWriteFileInput): Promise<RuntimeWriteFileResult>;
  deleteHostFile(
    input: RuntimeDeleteFileInput,
  ): Promise<RuntimeDeleteFileResult>;
  listHostServices(
    input?: RuntimeListServicesInput,
  ): Promise<RuntimeListServicesResult>;
  manageHostService(
    input: RuntimeManageServiceInput,
  ): Promise<RuntimeManageServiceResult>;
  getVpsBootId?(): Promise<string>;
  restartVps?(): Promise<{ scheduled: true; delaySeconds: number }>;
  shutdownVps?(): Promise<{ scheduled: true; delaySeconds: number }>;
  /** This server's network card, or null when no other machine can wake the server. */
  getWakeCard?(): Promise<WakeCard | null>;
  /** Whether that server, on right now, is on the same local network as this one. */
  isWakeTargetNearby?(card: WakeCard): Promise<boolean>;
  sendWakeSignal?(card: WakeCard): Promise<void>;
  dockerCleanup(
    input?: RuntimeDockerCleanupInput,
  ): Promise<RuntimeDockerCleanupResult>;
  getCoreUpdateStatus?(): Promise<RuntimeCoreUpdateStatus>;
  checkCoreUpdate?(): Promise<RuntimeCoreUpdateStatus>;
  applyCoreUpdate?(
    input?: RuntimeCoreUpdateApplyInput,
  ): Promise<RuntimeCoreUpdateApplyResult>;
  getTailscaleStatus?(): Promise<RuntimeTailscaleStatus>;
  setTailscaleServe?(
    input: RuntimeTailscaleServeInput,
  ): Promise<RuntimeTailscaleActionResult>;
  connectTailscale?(
    input?: RuntimeTailscaleConnectInput,
  ): Promise<RuntimeTailscaleConnectResult>;
  rollbackApp?(slug: string): Promise<RuntimeRollbackResult>;
  /** `startDatabase`: starts only the database for a moment if it is stopped, to copy it. */
  downloadAppBackup?(
    slug: string,
    options?: { startDatabase?: boolean | undefined },
  ): Promise<RuntimeBinaryDownloadResult>;
  downloadCoreBackup?(options?: {
    includeAppData?: boolean | undefined;
    /** Apps whose database is started for a moment if it is stopped, one after the other. */
    startDatabases?: string[] | undefined;
  }): Promise<RuntimeBinaryDownloadResult>;
  /** Streaming variants (same 100 MB cap); keep RAM flat instead of buffering the archive. */
  downloadAppBackupStream?(
    slug: string,
    options?: {
      startDatabase?: boolean | undefined;
      idleTimeoutMs?: number | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<RuntimeStreamedBinaryDownloadResult>;
  downloadRecoveryPointStream?(
    slug: string,
    options?: {
      idleTimeoutMs?: number | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<RuntimeStreamedBinaryDownloadResult>;
  restoreRecoveryPoint?(input: {
    slug: string;
    transfer: string;
    sha256: string;
  }): Promise<{ restored: true }>;
  downloadCoreBackupStream?(options?: {
    includeAppData?: boolean | undefined;
    startDatabases?: string[] | undefined;
    idleTimeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<RuntimeStreamedBinaryDownloadResult>;
  /** Backups and restores without a size-bound archive. Ask `health()` whether the host has them. */
  bigBackups?: BigBackupBridge;
  /** Watching and using agent screens. Owner-only: never call this for an AI pass. */
  agentScreens?: AgentScreenBridge;
}

export class RuntimeBridgeError extends Error {
  readonly statusCode: number;
  readonly buildLogTail: string[];

  constructor(
    statusCode: number,
    message: string,
    buildLogTail: string[] = [],
  ) {
    super(redactSecrets(message));
    this.name = "RuntimeBridgeError";
    this.statusCode = statusCode;
    this.buildLogTail = buildLogTail.map((line) => redactSecrets(line));
  }
}

export interface HttpRuntimeBridgeClientOptions {
  socketPath?: string | undefined;
  baseUrl?: string | undefined;
  runtimeToken?: string | undefined;
  defaultTimeoutMs?: number | undefined;
  maxResponseBytes?: number | undefined;
}

/** A bridge that does not know a path answers 404, and these paths never use 404 themselves. */
function explainOutdatedBridge(before: string): (err: unknown) => never {
  return (err) => {
    if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
      throw new RuntimeBridgeError(
        501,
        `The host Runtime Bridge needs a one-time update before ${before}. Nothing was changed.`,
      );
    }
    throw err;
  };
}

const DEFAULT_TIMEOUT_MS = 240_000;
const BUILD_TIMEOUT_MS = 630_000;
const SHORT_TIMEOUT_MS = 30_000;
/** The bridge hashes, tests and reloads, and may wait for another change first. */
const APP_PASSWORD_TIMEOUT_MS = 120_000;
/** The bridge stops after 20 seconds, and may first wait as long for another check. */
const ADDRESS_CHECK_TIMEOUT_MS = 60_000;
/** The longest the bridge may take to start a sleeping app's database and stop it again. */
const BACKUP_DATABASE_START_MS = 180_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_STATUS_BATCH = 100;

/**
 * Typed HTTP-over-Unix-Socket (or loopback HTTP for tests) client for the host
 * `vpsagent-runtime` daemon. Enforces input validation, wall-clock timeouts,
 * response caps, and secret redaction on every boundary.
 */
export class HttpRuntimeBridgeClient implements RuntimeBridge {
  private readonly socketPath: string | undefined;
  private readonly parsedBaseUrl: URL | undefined;
  private readonly runtimeToken: string | undefined;
  private readonly defaultTimeoutMs: number;
  private readonly maxResponseBytes: number;
  // Reusable keep-alive pools so repeated bridge RPCs reuse open sockets.
  // Free sockets are unref'd (and re-ref'd on reuse) so idle keep-alive
  // connections never keep Node/Vitest from exiting cleanly; close() destroys
  // the pools for explicit shutdown.
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;
  readonly bigBackups: BigBackupBridge = new HttpBigBackupBridge((path, headers) =>
    this.openRequest(path, headers),
  );
  readonly agentScreens: AgentScreenBridge = new HttpAgentScreenBridge(
    (slug) =>
      this.requestJson("POST", "/v1/apps/t3-screens", { slug }, SHORT_TIMEOUT_MS).catch(
        explainOutdatedBridge("you can watch agent screens"),
      ),
    (path, headers) => this.openRequest(path, headers),
    (status, message) => new RuntimeBridgeError(status, message),
  );

  constructor(options: HttpRuntimeBridgeClientOptions) {
    const socket = options.socketPath?.trim() || undefined;
    const rawUrl = options.baseUrl?.trim() || undefined;
    if (!socket && !rawUrl) {
      throw new Error(
        "HttpRuntimeBridgeClient requires either socketPath or baseUrl.",
      );
    }

    this.socketPath = socket;
    this.parsedBaseUrl = rawUrl
      ? new URL(validateHttpBaseUrl(rawUrl))
      : undefined;
    this.runtimeToken = options.runtimeToken?.trim() || undefined;
    this.defaultTimeoutMs = Math.max(
      500,
      options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    this.maxResponseBytes = Math.max(
      4096,
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    );
    const agentOptions = {
      keepAlive: true,
      maxSockets: 16,
      keepAliveMsecs: 15_000,
    } as const;
    const IDLE_SOCKET_TTL_MS = 20_000;
    const destroyIdleSocket = function (this: { destroy: () => void }) {
      this.destroy();
    };
    this.httpAgent = new http.Agent(agentOptions);
    this.httpsAgent = new https.Agent(agentOptions);
    for (const agent of [this.httpAgent, this.httpsAgent]) {
      agent.on("free", (socket) => {
        socket.unref();
        // Close idle keep-alive sockets before the host Python daemon's 30s timeout
        // so pooled requests don't race against server-side EOF.
        socket.off("timeout", destroyIdleSocket);
        socket.setTimeout(IDLE_SOCKET_TTL_MS, destroyIdleSocket);
      });
    }
  }

  /** Destroys the keep-alive socket pools; safe to call once on shutdown. */
  close(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  async health(): Promise<RuntimeHealthResult> {
    const raw = await this.requestJson(
      "GET",
      "/health",
      undefined,
      SHORT_TIMEOUT_MS,
    );
    return RuntimeHealthResultSchema.parse(raw);
  }

  async getHostStats(): Promise<RuntimeHostStatsResult> {
    const raw = await this.requestJson(
      "GET",
      "/v1/host/stats",
      undefined,
      SHORT_TIMEOUT_MS,
    );
    return RuntimeHostStatsResultSchema.parse(raw);
  }

  async getHostPerformance(): Promise<RuntimeHostPerformanceResult> {
    const raw = await this.requestJson(
      "GET",
      "/v1/host/performance",
      undefined,
      SHORT_TIMEOUT_MS,
    );
    return RuntimeHostPerformanceResultSchema.parse(raw);
  }

  async lifecycle(
    slug: string,
    action: RuntimeLifecycleAction,
  ): Promise<RuntimeLifecycleResult> {
    const safeSlug = validateAppSlug(slug);
    const safeAction = RuntimeLifecycleActionSchema.parse(action);
    const timeoutMs =
      safeAction === "status" ? SHORT_TIMEOUT_MS : this.defaultTimeoutMs;
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/lifecycle",
      { slug: safeSlug, action: safeAction },
      timeoutMs,
    );
    const parsed = RuntimeLifecycleResultSchema.parse(raw);
    return {
      ...parsed,
      ...(parsed.detail !== undefined
        ? { detail: redactSecrets(parsed.detail) }
        : {}),
    };
  }

  async buildGitImage(
    input: RuntimeBuildGitInput,
  ): Promise<RuntimeBuildGitResult> {
    const safeSlug = validateAppSlug(input.slug);
    const safeRepoUrl = validateHttpBaseUrl(input.gitRepoUrl, {
      allowPrivateNetwork: false,
    });
    if (!safeRepoUrl.startsWith("https://")) {
      throw new Error("Git repository URL must use https://.");
    }
    const safeToken = input.gitToken?.trim()
      ? validateGitAccessToken(input.gitToken)
      : undefined;
    if (safeToken && !isGithubHttpsRepoUrl(safeRepoUrl)) {
      throw new Error(
        "GitHub access tokens can only be used with https://github.com repositories.",
      );
    }
    const safeBranch = input.gitBranch
      ? validateGitBranch(input.gitBranch)
      : undefined;
    const safeDockerfile =
      input.dockerfilePath && input.dockerfilePath !== "auto"
        ? validateDockerfilePath(input.dockerfilePath)
        : input.dockerfilePath === "auto"
          ? "auto"
          : "Dockerfile";
    const safeTimeoutSeconds =
      input.timeoutSeconds !== undefined
        ? z.number().int().min(10).max(600).parse(input.timeoutSeconds)
        : undefined;

    const httpTimeoutMs = safeTimeoutSeconds
      ? Math.max(SHORT_TIMEOUT_MS, (safeTimeoutSeconds + 30) * 1000)
      : Math.max(this.defaultTimeoutMs, BUILD_TIMEOUT_MS);

    const safeBuildArgs = input.buildArgs
      ? (() => {
          for (const key of Object.keys(input.buildArgs)) {
            if (!isBuildTimePublicEnvKey(key)) {
              throw new Error(
                `Build argument "${key}" is not an allowed public build-time variable.`,
              );
            }
          }
          return extractBuildTimePublicEnvVars(input.buildArgs);
        })()
      : undefined;

    let raw: unknown;
    try {
      raw = await this.requestJson(
        "POST",
        "/v1/apps/build-git",
        {
          slug: safeSlug,
          gitRepoUrl: safeRepoUrl,
          ...(safeBranch !== undefined ? { gitBranch: safeBranch } : {}),
          ...(safeToken !== undefined ? { gitToken: safeToken } : {}),
          dockerfilePath: safeDockerfile,
          ...(input.allowAutoDetect !== undefined
            ? { allowAutoDetect: Boolean(input.allowAutoDetect) }
            : {}),
          ...(safeTimeoutSeconds !== undefined
            ? { timeoutSeconds: safeTimeoutSeconds }
            : {}),
          ...(input.previousMode ? { previousMode: input.previousMode } : {}),
          ...(input.previousRuntime ? { previousRuntime: input.previousRuntime } : {}),
          ...(safeBuildArgs && Object.keys(safeBuildArgs).length > 0
            ? { buildArgs: safeBuildArgs }
            : {}),
          ...(typeof input.memoryLimitMb === "number" &&
          Number.isFinite(input.memoryLimitMb) &&
          input.memoryLimitMb >= 64
            ? { memoryLimitMb: Math.floor(input.memoryLimitMb) }
            : {}),
          ...(typeof input.cpuLimit === "string" && input.cpuLimit.trim()
            ? { cpuLimit: input.cpuLimit.trim() }
            : {}),
        },
        httpTimeoutMs,
      );
    } catch (err) {
      if (err instanceof RuntimeBridgeError) {
        throw new RuntimeBridgeError(
          err.statusCode,
          scrubTokenFromText(err.message, safeToken),
          err.buildLogTail.map((line) => scrubTokenFromText(line, safeToken)),
        );
      }
      throw err;
    }
    const parsed = RuntimeBuildGitResultSchema.parse(raw);
    return {
      ...parsed,
      buildLogTail: parsed.buildLogTail.map((line) =>
        scrubTokenFromText(line, safeToken),
      ),
    };
  }

  async inspectGitRepo(
    input: RuntimeInspectGitInput,
  ): Promise<RuntimeInspectGitResult> {
    const safeRepoUrl = validateHttpBaseUrl(input.gitRepoUrl, {
      allowPrivateNetwork: false,
    });
    if (!safeRepoUrl.startsWith("https://")) {
      throw new Error("Git repository URL must use https://.");
    }
    const safeToken = input.gitToken?.trim()
      ? validateGitAccessToken(input.gitToken)
      : undefined;
    if (safeToken && !isGithubHttpsRepoUrl(safeRepoUrl)) {
      throw new Error(
        "GitHub access tokens can only be used with https://github.com repositories.",
      );
    }
    const safeBranch = input.gitBranch
      ? validateGitBranch(input.gitBranch)
      : undefined;
    const safeDockerfile =
      input.dockerfilePath && input.dockerfilePath !== "auto"
        ? validateDockerfilePath(input.dockerfilePath)
        : "Dockerfile";
    const safeTimeoutSeconds =
      input.timeoutSeconds !== undefined
        ? z.number().int().min(5).max(120).parse(input.timeoutSeconds)
        : undefined;

    const httpTimeoutMs = safeTimeoutSeconds
      ? Math.max(SHORT_TIMEOUT_MS, (safeTimeoutSeconds + 15) * 1000)
      : 90_000;

    let raw: unknown;
    try {
      raw = await this.requestJson(
        "POST",
        "/v1/apps/inspect-git",
        {
          gitRepoUrl: safeRepoUrl,
          ...(safeBranch !== undefined ? { gitBranch: safeBranch } : {}),
          ...(safeToken !== undefined ? { gitToken: safeToken } : {}),
          dockerfilePath: safeDockerfile,
          ...(safeTimeoutSeconds !== undefined
            ? { timeoutSeconds: safeTimeoutSeconds }
            : {}),
        },
        httpTimeoutMs,
      );
    } catch (err) {
      if (err instanceof RuntimeBridgeError) {
        throw new RuntimeBridgeError(
          err.statusCode,
          scrubTokenFromText(err.message, safeToken),
          err.buildLogTail.map((line) => scrubTokenFromText(line, safeToken)),
        );
      }
      throw err;
    }
    return RuntimeInspectGitResultSchema.parse(raw);
  }

  async getLogsDetailed(slug: string, tail: number): Promise<RuntimeLogsResult> {
    const safeSlug = validateAppSlug(slug);
    const safeTail = z.number().int().min(1).max(500).parse(tail);
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/logs",
      { slug: safeSlug, tail: safeTail },
      SHORT_TIMEOUT_MS,
    );
    const parsed = RuntimeLogsResultSchema.parse(raw);
    const joined = redactSecrets(parsed.lines.join("\n"));
    const lines = joined ? joined.split(/\r?\n/).slice(-safeTail) : [];
    return {
      slug: parsed.slug,
      lines,
      ...(parsed.truncated !== undefined
        ? { truncated: parsed.truncated }
        : {}),
    };
  }

  async getLogsSince(
    slug: string,
    tail: number,
    since: string = LOG_START,
  ): Promise<RuntimeLogsSinceResult> {
    const safeSlug = validateAppSlug(slug);
    const safeTail = z.number().int().min(1).max(500).parse(tail);
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/logs",
      { slug: safeSlug, tail: safeTail, since: validateLogCursor(since) },
      SHORT_TIMEOUT_MS,
    );
    return readLogsSince(raw, safeTail);
  }

  async getLogs(slug: string, tail: number): Promise<string[]> {
    const detailed = await this.getLogsDetailed(slug, tail);
    return detailed.lines;
  }

  async routeCaddy(input: {
    slug: string;
    domain: string | null;
    extraDomains?: readonly ExtraDomain[];
    internalPort: number;
    requirePassword?: boolean;
    wakeOnVisit?: boolean;
  }): Promise<RuntimeRouteCaddyResult> {
    const safeSlug = validateAppSlug(input.slug);
    const safeDomain = input.domain ? validateDomain(input.domain) : null;
    const safeExtras = validateExtraDomains(safeDomain, input.extraDomains ?? []);
    const safePort = z
      .number()
      .int()
      .min(1)
      .max(65535)
      .parse(input.internalPort);
    const isProtected = input.requirePassword === true && safeDomain !== null;
    // An outdated bridge refuses the other path, where it would ignore a new field.
    const answer = this.requestJson(
      "POST",
      isProtected ? "/v1/apps/route-protected" : "/v1/apps/route-caddy",
      {
        slug: safeSlug,
        domain: safeDomain,
        extraDomains: safeExtras,
        internalPort: safePort,
        ...(input.wakeOnVisit ? { wakeOnVisit: true } : {}),
      },
      this.defaultTimeoutMs,
    );
    const raw = await (isProtected
      ? answer.catch(explainOutdatedBridge("it can publish an app that has a password"))
      : answer);
    const result = RuntimeRouteCaddyResultSchema.parse(raw);
    if (safeExtras.length > 0 && !result.extraDomains) {
      throw new RuntimeBridgeError(
        501,
        "The host Runtime Bridge needs a one-time update before an app can have several web addresses.",
      );
    }
    if (input.wakeOnVisit && result.routed && !result.wakesOnVisit) {
      throw new RuntimeBridgeError(
        501,
        "The host Runtime Bridge needs a one-time update before apps can sleep.",
      );
    }
    return result;
  }

  async getAppVisits(slugs: string[]): Promise<RuntimeAppVisits> {
    const unique = [...new Set(slugs.map((slug) => validateAppSlug(slug)))];
    const merged: RuntimeAppVisits = {};
    for (let i = 0; i < unique.length; i += MAX_STATUS_BATCH) {
      const raw = await this.requestJson(
        "POST",
        "/v1/apps/visits",
        { slugs: unique.slice(i, i + MAX_STATUS_BATCH) },
        SHORT_TIMEOUT_MS,
      ).catch(explainOutdatedBridge("apps can sleep"));
      Object.assign(merged, RuntimeAppVisitsSchema.parse(raw).visits);
    }
    return merged;
  }

  async appPassword(input: RuntimeAppPasswordInput): Promise<RuntimeAppPasswordResult> {
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/password",
      { ...input, slug: validateAppSlug(input.slug) },
      APP_PASSWORD_TIMEOUT_MS,
    ).catch(explainOutdatedBridge("an app can have a password"));
    return RuntimeAppPasswordResultSchema.parse(raw);
  }

  async checkAppAddresses(
    slug: string,
    serverIp: string | null,
    options?: { expectPassword?: boolean },
  ): Promise<RuntimeAddressChecks> {
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/check-addresses",
      {
        slug: validateAppSlug(slug),
        ...(serverIp ? { serverIp } : {}),
        ...(options?.expectPassword ? { expectPassword: true } : {}),
      },
      ADDRESS_CHECK_TIMEOUT_MS,
    ).catch(explainOutdatedBridge("it can check web addresses"));
    return RuntimeAddressChecksSchema.parse(raw);
  }

  async routeCoreDomain(input: {
    domain: string | null;
    acmeEmail?: string | null | undefined;
  }): Promise<RuntimeCoreDomainResult> {
    const safeDomain = input.domain ? validateDomain(input.domain) : null;
    const safeEmail = input.acmeEmail?.trim() || null;
    const raw = await this.requestJson(
      "POST",
      "/v1/core/route-domain",
      {
        domain: safeDomain,
        acmeEmail: safeEmail,
      },
      this.defaultTimeoutMs,
    );
    return RuntimeCoreDomainResultSchema.parse(raw);
  }

  async checkCoreTls(domain: string): Promise<RuntimeTlsCheckResult> {
    const safeDomain = validateDomain(domain);
    const raw = await this.requestJson(
      "POST",
      "/v1/core/tls-check",
      { domain: safeDomain },
      SHORT_TIMEOUT_MS,
    );
    return RuntimeTlsCheckResultSchema.parse(raw);
  }

  async removeWorkload(
    slug: string,
    options?: { removeFiles?: boolean | undefined; keepPassword?: boolean | undefined },
  ): Promise<RuntimeRemoveResult> {
    const safeSlug = validateAppSlug(slug);
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/remove",
      {
        slug: safeSlug,
        removeFiles: Boolean(options?.removeFiles),
        ...(options?.keepPassword ? { keepPassword: true } : {}),
      },
      this.defaultTimeoutMs,
    );
    return RuntimeRemoveResultSchema.parse(raw);
  }

  async getStatuses(slugs: string[]): Promise<Record<string, AppStatus>> {
    const uniqueSlugs = Array.from(
      new Set(slugs.map((slug) => validateAppSlug(slug))),
    );
    if (uniqueSlugs.length === 0) {
      return {};
    }

    const merged: Record<string, AppStatus> = {};
    for (let i = 0; i < uniqueSlugs.length; i += MAX_STATUS_BATCH) {
      const batch = uniqueSlugs.slice(i, i + MAX_STATUS_BATCH);
      const raw = await this.requestJson(
        "POST",
        "/v1/apps/statuses",
        { slugs: batch },
        SHORT_TIMEOUT_MS,
      );
      const parsed = RuntimeStatusesResultSchema.parse(raw);
      Object.assign(merged, parsed.statuses);
    }
    return merged;
  }

  async inspectWorkload(
    slug: string,
    options?: RuntimeInspectOptions,
  ): Promise<RuntimeInspectResult> {
    const safeSlug = validateAppSlug(slug);
    const safePort =
      options?.internalPort !== undefined
        ? z.number().int().min(1).max(65535).parse(options.internalPort)
        : undefined;
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/inspect",
      {
        slug: safeSlug,
        probeHttp: Boolean(options?.probeHttp),
        ...(safePort !== undefined ? { internalPort: safePort } : {}),
        ...(options?.probePath !== undefined
          ? { probePath: options.probePath }
          : {}),
      },
      SHORT_TIMEOUT_MS,
    );
    return RuntimeInspectResultSchema.parse(raw);
  }

  async waitForReadiness(
    slug: string,
    options: RuntimeReadinessOptions,
  ): Promise<RuntimeReadinessResult> {
    const safeSlug = validateAppSlug(slug);
    const safePort = z
      .number()
      .int()
      .min(1)
      .max(65535)
      .parse(options.internalPort);
    const safeTimeoutS =
      options.timeoutSeconds !== undefined
        ? z.number().min(0.1).max(60).parse(options.timeoutSeconds)
        : undefined;
    const safePollMs =
      options.pollIntervalMs !== undefined
        ? z.number().int().min(10).max(5000).parse(options.pollIntervalMs)
        : undefined;

    const httpTimeoutMs = Math.max(
      SHORT_TIMEOUT_MS,
      Math.ceil(((safeTimeoutS ?? 15) + 10) * 1000),
    );

    const raw = await this.requestJson(
      "POST",
      "/v1/apps/readiness",
      {
        slug: safeSlug,
        internalPort: safePort,
        ...(options.probeHttp !== undefined
          ? { probeHttp: options.probeHttp }
          : {}),
        ...(options.probePath !== undefined
          ? { probePath: options.probePath }
          : {}),
        ...(safeTimeoutS !== undefined ? { timeoutSeconds: safeTimeoutS } : {}),
        ...(safePollMs !== undefined ? { pollIntervalMs: safePollMs } : {}),
      },
      httpTimeoutMs,
    );
    return RuntimeReadinessResultSchema.parse(raw);
  }

  async execInApp(
    input: RuntimeExecInAppInput,
  ): Promise<RuntimeCommandResult> {
    const safeSlug = validateAppSlug(input.slug);
    const command = z.string().trim().min(1).max(8000).parse(input.command);
    const service =
      input.service !== undefined
        ? z
            .string()
            .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/)
            .parse(input.service)
        : undefined;
    const timeoutSeconds =
      input.timeoutSeconds !== undefined
        ? z.number().int().min(1).max(180).parse(input.timeoutSeconds)
        : undefined;
    const httpTimeoutMs = Math.max(
      SHORT_TIMEOUT_MS,
      ((timeoutSeconds ?? 30) + 15) * 1000,
    );
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/exec",
      {
        slug: safeSlug,
        command,
        ...(service !== undefined ? { service } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      },
      httpTimeoutMs,
    );
    const parsed = RuntimeCommandResultSchema.parse(raw);
    return {
      ...parsed,
      stdout: redactSecrets(parsed.stdout),
      stderr: redactSecrets(parsed.stderr),
    };
  }

  async execTask(input: RuntimeExecTaskInput): Promise<RuntimeTaskResult> {
    const slug = validateAppSlug(input.slug);
    const command = z.string().trim().min(1).max(8000).parse(input.command);
    const timeoutSeconds = z
      .number()
      .int()
      .min(1)
      .max(TASK_LIMITS.maxTimeoutSeconds)
      .parse(input.timeoutSeconds);
    let raw: unknown;
    try {
      raw = await this.requestJson(
        "POST",
        "/v1/apps/exec-task",
        { slug, command, timeoutSeconds },
        // Room for the lookup of the container before and after the command.
        (timeoutSeconds + 60) * 1000,
      );
    } catch (error) {
      if (
        error instanceof RuntimeBridgeError &&
        error.statusCode === 404 &&
        error.message === "Not found."
      ) {
        throw new RuntimeBridgeError(
          501,
          "The host Runtime Bridge needs a one-time update before scheduled tasks can run.",
        );
      }
      throw error;
    }
    const result = RuntimeTaskResultSchema.parse(raw);
    return {
      ...result,
      stdout: redactSecrets(result.stdout),
      stderr: redactSecrets(result.stderr),
    };
  }

  async createT3PairingLink(
    slug: string,
    ttlMinutes: number,
  ): Promise<RuntimeT3PairingLink> {
    const safeSlug = validateAppSlug(slug);
    const ttl = z.number().int().min(1).max(60).parse(ttlMinutes);
    // Deliberately NOT passed through redactSecrets: the result is a structured, validated
    // pairing credential for the owner's dashboard only (see RuntimeBridge docs).
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/t3-pair",
      { slug: safeSlug, ttlMinutes: ttl },
      75_000,
    );
    return validateT3PairingLink(raw);
  }

  async runHostCommand(
    input: RuntimeHostCommandInput,
  ): Promise<RuntimeCommandResult> {
    const command = z.string().trim().min(1).max(8000).parse(input.command);
    const cwd =
      input.cwd !== undefined
        ? z.string().trim().min(1).max(512).parse(input.cwd)
        : undefined;
    const timeoutSeconds =
      input.timeoutSeconds !== undefined
        ? z.number().int().min(1).max(180).parse(input.timeoutSeconds)
        : undefined;
    const httpTimeoutMs = Math.max(
      SHORT_TIMEOUT_MS,
      ((timeoutSeconds ?? 30) + 15) * 1000,
    );
    const raw = await this.requestJson(
      "POST",
      "/v1/host/exec",
      {
        command,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      },
      httpTimeoutMs,
    );
    const parsed = RuntimeCommandResultSchema.parse(raw);
    return {
      ...parsed,
      stdout: redactSecrets(parsed.stdout),
      stderr: redactSecrets(parsed.stderr),
    };
  }

  async listHostFiles(
    input: RuntimeListFilesInput,
  ): Promise<RuntimeListFilesResult> {
    const targetPath = z.string().trim().min(1).max(1024).parse(input.path);
    const maxEntries =
      input.maxEntries !== undefined
        ? z.number().int().min(1).max(500).parse(input.maxEntries)
        : undefined;
    if (
      input.restrictToSlugs !== undefined &&
      input.restrictToSlugs.length === 0
    ) {
      throw new Error(
        "Field 'restrictToSlugs' must be a non-empty list of app slugs when provided.",
      );
    }
    const restrictToSlugs =
      input.restrictToSlugs !== undefined
        ? input.restrictToSlugs.map((slug) => validateAppSlug(slug))
        : undefined;
    const raw = await this.requestJson(
      "POST",
      "/v1/host/files/list",
      {
        path: targetPath,
        ...(input.showHidden !== undefined
          ? { showHidden: Boolean(input.showHidden) }
          : {}),
        ...(maxEntries !== undefined ? { maxEntries } : {}),
        ...(input.restrictToAppsRoot ? { restrictToAppsRoot: true } : {}),
        ...(restrictToSlugs ? { restrictToSlugs } : {}),
      },
      SHORT_TIMEOUT_MS,
    );
    return RuntimeListFilesResultSchema.parse(raw);
  }

  async readHostFile(
    input: RuntimeReadFileInput,
  ): Promise<RuntimeReadFileResult> {
    const targetPath = z.string().trim().min(1).max(1024).parse(input.path);
    const startLine =
      input.startLine !== undefined
        ? z.number().int().min(1).parse(input.startLine)
        : undefined;
    const endLine =
      input.endLine !== undefined
        ? z.number().int().min(1).parse(input.endLine)
        : undefined;
    const maxBytes =
      input.maxBytes !== undefined
        ? z.number().int().min(256).max(131072).parse(input.maxBytes)
        : undefined;
    if (
      input.restrictToSlugs !== undefined &&
      input.restrictToSlugs.length === 0
    ) {
      throw new Error(
        "Field 'restrictToSlugs' must be a non-empty list of app slugs when provided.",
      );
    }
    const restrictToSlugs =
      input.restrictToSlugs !== undefined
        ? input.restrictToSlugs.map((slug) => validateAppSlug(slug))
        : undefined;
    const raw = await this.requestJson(
      "POST",
      "/v1/host/files/read",
      {
        path: targetPath,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(input.restrictToAppsRoot ? { restrictToAppsRoot: true } : {}),
        ...(restrictToSlugs ? { restrictToSlugs } : {}),
      },
      SHORT_TIMEOUT_MS,
    );
    const parsed = RuntimeReadFileResultSchema.parse(raw);
    return {
      ...parsed,
      content: redactSecrets(parsed.content),
    };
  }

  async writeHostFile(
    input: RuntimeWriteFileInput,
  ): Promise<RuntimeWriteFileResult> {
    const targetPath = z.string().trim().min(1).max(1024).parse(input.path);
    const content = z.string().max(262144).parse(input.content);
    const raw = await this.requestJson(
      "POST",
      "/v1/host/files/write",
      {
        path: targetPath,
        content,
        append: Boolean(input.append),
        createDirs: Boolean(input.createDirs),
      },
      SHORT_TIMEOUT_MS,
    );
    return RuntimeWriteFileResultSchema.parse(raw);
  }

  async deleteHostFile(
    input: RuntimeDeleteFileInput,
  ): Promise<RuntimeDeleteFileResult> {
    const targetPath = z.string().trim().min(1).max(1024).parse(input.path);
    const raw = await this.requestJson(
      "POST",
      "/v1/host/files/delete",
      {
        path: targetPath,
        recursive: Boolean(input.recursive),
      },
      SHORT_TIMEOUT_MS,
    );
    return RuntimeDeleteFileResultSchema.parse(raw);
  }

  async listHostServices(
    input?: RuntimeListServicesInput,
  ): Promise<RuntimeListServicesResult> {
    const filter = input?.filter?.trim() || undefined;
    const state =
      input?.state !== undefined
        ? z.enum(["all", "running", "failed"]).parse(input.state)
        : undefined;
    const limit =
      input?.limit !== undefined
        ? z.number().int().min(1).max(300).parse(input.limit)
        : undefined;
    const raw = await this.requestJson(
      "POST",
      "/v1/host/services/list",
      {
        ...(filter !== undefined ? { filter } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
      SHORT_TIMEOUT_MS,
    );
    return RuntimeListServicesResultSchema.parse(raw);
  }

  async manageHostService(
    input: RuntimeManageServiceInput,
  ): Promise<RuntimeManageServiceResult> {
    const service = z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9@._-]{1,128}$/)
      .parse(input.service);
    const action = RuntimeServiceActionSchema.parse(input.action);
    const raw = await this.requestJson(
      "POST",
      "/v1/host/services/manage",
      { service, action },
      this.defaultTimeoutMs,
    );
    const parsed = RuntimeManageServiceResultSchema.parse(raw);
    return {
      ...parsed,
      output: redactSecrets(parsed.output),
    };
  }

  async getVpsBootId(): Promise<string> {
    const raw = await this.requestJson("GET", "/v1/host/boot-id", undefined, SHORT_TIMEOUT_MS);
    return z.object({ bootId: z.string().uuid() }).parse(raw).bootId;
  }

  async restartVps() {
    return this.schedulePowerAction("/v1/host/restart");
  }

  async shutdownVps() {
    return this.schedulePowerAction("/v1/host/shutdown");
  }

  async getWakeCard(): Promise<WakeCard | null> {
    const raw = await this.requestJson("GET", "/v1/host/wake-card", undefined, SHORT_TIMEOUT_MS);
    return z.object({ card: WakeCardSchema.nullable() }).parse(raw).card;
  }

  async isWakeTargetNearby(card: WakeCard): Promise<boolean> {
    const raw = await this.requestJson("POST", "/v1/host/wake/nearby", card, SHORT_TIMEOUT_MS);
    return z.object({ nearby: z.boolean() }).parse(raw).nearby;
  }

  async sendWakeSignal(card: WakeCard): Promise<void> {
    await this.requestJson("POST", "/v1/host/wake", card, SHORT_TIMEOUT_MS);
  }

  private async schedulePowerAction(path: "/v1/host/restart" | "/v1/host/shutdown") {
    const raw = await this.requestJson(
      "POST",
      path,
      { confirm: true },
      this.defaultTimeoutMs,
    );
    return z.object({
      scheduled: z.literal(true),
      delaySeconds: z.number().int().positive(),
    }).parse(raw);
  }

  async dockerCleanup(
    input?: RuntimeDockerCleanupInput,
  ): Promise<RuntimeDockerCleanupResult> {
    const raw = await this.requestJson(
      "POST",
      "/v1/host/docker/cleanup",
      {
        pruneImages: input?.pruneImages !== false,
        pruneBuildCache: input?.pruneBuildCache !== false,
        pruneVolumes: Boolean(input?.pruneVolumes),
      },
      this.defaultTimeoutMs,
    );
    const parsed = RuntimeDockerCleanupResultSchema.parse(raw);
    return {
      ...parsed,
      output: redactSecrets(parsed.output),
      reclaimedSummary: redactSecrets(parsed.reclaimedSummary),
    };
  }

  private sanitizeUpdateStatus(
    parsed: RuntimeCoreUpdateStatus,
  ): RuntimeCoreUpdateStatus {
    return {
      ...parsed,
      unavailableReason: parsed.unavailableReason
        ? redactSecrets(parsed.unavailableReason)
        : null,
      releaseNote: parsed.releaseNote
        ? redactSecrets(parsed.releaseNote)
        : null,
      latestReleaseName: parsed.latestReleaseName
        ? redactSecrets(parsed.latestReleaseName)
        : null,
      latestReleaseNotes: parsed.latestReleaseNotes
        ? redactSecrets(parsed.latestReleaseNotes)
        : null,
      latestCommitSubject: parsed.latestCommitSubject
        ? redactSecrets(parsed.latestCommitSubject)
        : null,
      message: parsed.message ? redactSecrets(parsed.message) : null,
      error: parsed.error ? redactSecrets(parsed.error) : null,
      logs: parsed.logs.map((line) => redactSecrets(line)),
    };
  }

  async getCoreUpdateStatus(): Promise<RuntimeCoreUpdateStatus> {
    const raw = await this.requestJson(
      "GET",
      "/v1/core/update/status",
      undefined,
      SHORT_TIMEOUT_MS,
    );
    return this.sanitizeUpdateStatus(RuntimeCoreUpdateStatusSchema.parse(raw));
  }

  async checkCoreUpdate(): Promise<RuntimeCoreUpdateStatus> {
    const raw = await this.requestJson(
      "POST",
      "/v1/core/update/check",
      {},
      60_000,
    );
    return this.sanitizeUpdateStatus(RuntimeCoreUpdateStatusSchema.parse(raw));
  }

  async applyCoreUpdate(
    input?: RuntimeCoreUpdateApplyInput,
  ): Promise<RuntimeCoreUpdateApplyResult> {
    const source =
      input?.source !== undefined
        ? z.enum(["auto", "release", "git"]).parse(input.source)
        : undefined;
    const raw = await this.requestJson(
      "POST",
      "/v1/core/update/apply",
      source !== undefined ? { source } : {},
      SHORT_TIMEOUT_MS,
    );
    const parsed = RuntimeCoreUpdateApplyResultSchema.parse(raw);
    return {
      ...parsed,
      status: this.sanitizeUpdateStatus(parsed.status),
    };
  }

  private sanitizeTailscaleStatus(
    parsed: RuntimeTailscaleStatus,
  ): RuntimeTailscaleStatus {
    return {
      ...parsed,
      serveConflict: parsed.serveConflict
        ? redactSecrets(parsed.serveConflict)
        : null,
      serveConflictDetails: parsed.serveConflictDetails
        ? {
            funnelActive: parsed.serveConflictDetails.funnelActive,
            preservedFunnelSiblings:
              parsed.serveConflictDetails.preservedFunnelSiblings.map((item) =>
                redactSecrets(item),
              ),
            replacedRootRoute: parsed.serveConflictDetails.replacedRootRoute
              ? redactSecrets(parsed.serveConflictDetails.replacedRootRoute)
              : null,
            removedMcpRoute: parsed.serveConflictDetails.removedMcpRoute
              ? redactSecrets(parsed.serveConflictDetails.removedMcpRoute)
              : null,
          }
        : null,
      detail: parsed.detail ? redactSecrets(parsed.detail) : null,
    };
  }

  async getTailscaleStatus(): Promise<RuntimeTailscaleStatus> {
    const raw = await this.requestJson(
      "GET",
      "/v1/host/tailscale/status",
      undefined,
      SHORT_TIMEOUT_MS,
    );
    return this.sanitizeTailscaleStatus(
      RuntimeTailscaleStatusSchema.parse(raw),
    );
  }

  async setTailscaleServe(
    input: RuntimeTailscaleServeInput,
  ): Promise<RuntimeTailscaleActionResult> {
    const enabled = z.boolean().parse(input.enabled);
    const force = Boolean(input.force);
    const raw = await this.requestJson(
      "POST",
      "/v1/host/tailscale/serve",
      { enabled, force },
      45_000,
    );
    const parsed = RuntimeTailscaleActionResultSchema.parse(raw);
    return {
      ...parsed,
      status: this.sanitizeTailscaleStatus(parsed.status),
    };
  }

  async connectTailscale(
    input?: RuntimeTailscaleConnectInput,
  ): Promise<RuntimeTailscaleConnectResult> {
    const mode = z.enum(["login", "authkey"]).parse(input?.mode ?? "login");
    const safeKey =
      mode === "authkey"
        ? validateTailscaleAuthKey(input?.authKey ?? "")
        : undefined;
    let raw: unknown;
    try {
      raw = await this.requestJson(
        "POST",
        "/v1/host/tailscale/connect",
        {
          mode,
          ...(safeKey !== undefined ? { authKey: safeKey } : {}),
        },
        45_000,
      );
    } catch (err) {
      if (err instanceof RuntimeBridgeError) {
        throw new RuntimeBridgeError(
          err.statusCode,
          scrubTokenFromText(err.message, safeKey),
          err.buildLogTail.map((line) => scrubTokenFromText(line, safeKey)),
        );
      }
      throw err;
    }
    const parsed = RuntimeTailscaleConnectResultSchema.parse(raw);
    return {
      ...parsed,
      status: this.sanitizeTailscaleStatus(parsed.status),
    };
  }

  async rollbackApp(slug: string): Promise<RuntimeRollbackResult> {
    const safeSlug = validateAppSlug(slug);
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/rollback",
      { slug: safeSlug },
      this.defaultTimeoutMs,
    );
    return RuntimeRollbackResultSchema.parse(raw);
  }

  async downloadAppBackup(
    slug: string,
    options?: { startDatabase?: boolean | undefined },
  ): Promise<RuntimeBinaryDownloadResult> {
    const safeSlug = validateAppSlug(slug);
    return this.requestBinary(
      "POST",
      "/v1/apps/backup",
      { slug: safeSlug, ...(options?.startDatabase ? { startDatabase: true } : {}) },
      180_000 + (options?.startDatabase ? BACKUP_DATABASE_START_MS : 0),
    );
  }

  async downloadCoreBackup(options?: {
    includeAppData?: boolean | undefined;
    startDatabases?: string[] | undefined;
  }): Promise<RuntimeBinaryDownloadResult> {
    return this.requestBinary(
      "POST",
      "/v1/core/backup",
      {
        includeAppData: Boolean(options?.includeAppData),
        ...(options?.startDatabases?.length ? { startDatabases: options.startDatabases } : {}),
      },
      240_000 + (options?.startDatabases?.length ?? 0) * BACKUP_DATABASE_START_MS,
    );
  }

  async downloadAppBackupStream(
    slug: string,
    options?: {
      startDatabase?: boolean | undefined;
      idleTimeoutMs?: number | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<RuntimeStreamedBinaryDownloadResult> {
    const safeSlug = validateAppSlug(slug);
    return this.requestBinaryStream(
      "POST",
      "/v1/apps/backup",
      { slug: safeSlug, ...(options?.startDatabase ? { startDatabase: true } : {}) },
      180_000 + (options?.startDatabase ? BACKUP_DATABASE_START_MS : 0),
      undefined,
      options?.idleTimeoutMs,
      options?.signal,
    );
  }

  async downloadRecoveryPointStream(
    slug: string,
    options?: {
      idleTimeoutMs?: number | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<RuntimeStreamedBinaryDownloadResult> {
    const safeSlug = validateAppSlug(slug);
    return this.requestBinaryStream(
      "POST",
      "/v1/apps/recovery-point",
      { slug: safeSlug },
      180_000,
      undefined,
      options?.idleTimeoutMs,
      options?.signal,
    );
  }

  async restoreRecoveryPoint(input: {
    slug: string;
    transfer: string;
    sha256: string;
  }): Promise<{ restored: true }> {
    const safeSlug = validateAppSlug(input.slug);
    const raw = await this.requestJson(
      "POST",
      "/v1/apps/restore",
      {
        slug: safeSlug,
        transfer: input.transfer,
        sha256: input.sha256,
      },
      240_000,
    );
    return z.object({ restored: z.literal(true) }).parse(raw);
  }

  async downloadCoreBackupStream(options?: {
    includeAppData?: boolean | undefined;
    startDatabases?: string[] | undefined;
    idleTimeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<RuntimeStreamedBinaryDownloadResult> {
    return this.requestBinaryStream(
      "POST",
      "/v1/core/backup",
      {
        includeAppData: Boolean(options?.includeAppData),
        ...(options?.startDatabases?.length ? { startDatabases: options.startDatabases } : {}),
      },
      240_000 + (options?.startDatabases?.length ?? 0) * BACKUP_DATABASE_START_MS,
      undefined,
      options?.idleTimeoutMs,
      options?.signal,
    );
  }

  private requestTarget(routePath: string) {
    if (this.socketPath) {
      return { transport: http, agent: this.httpAgent, socketPath: this.socketPath, path: routePath };
    }
    const url = this.parsedBaseUrl;
    if (!url) throw new RuntimeBridgeError(500, "Runtime bridge transport is unconfigured.");
    const isHttps = url.protocol === "https:";
    return {
      transport: isHttps ? https : http,
      agent: isHttps ? this.httpsAgent : this.httpAgent,
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname.replace(/\/+$/, "")}${routePath}`,
    };
  }

  private authHeaders(): Record<string, string> {
    return this.runtimeToken ? { "x-vpsagent-runtime-token": this.runtimeToken } : {};
  }

  /** A POST on a connection of its own, for streams that can take hours. */
  private openRequest(routePath: string, headers: Record<string, string>): http.ClientRequest {
    const { transport, ...target } = this.requestTarget(routePath);
    return transport.request({
      ...target,
      method: "POST",
      agent: false,
      headers: { ...headers, ...this.authHeaders() },
    });
  }

  /** Sends one request over the connection pool, with a deadline and one definite outcome. */
  private async callBridge<T>(spec: BridgeCallSpec<T>): Promise<T> {
    const { method, routePath, timeoutMs } = spec;
    const payload = spec.body !== undefined ? JSON.stringify(spec.body) : undefined;
    const headers: Record<string, string> = { accept: spec.accept, ...this.authHeaders() };
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload, "utf8"));
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let req: http.ClientRequest | undefined;
      const settle = (finish: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        finish();
      };
      const call: BridgeCall<T> = {
        succeed: (value) => settle(() => resolve(value)),
        fail: (err) => settle(() => reject(err)),
        clearDeadline: () => clearTimeout(timer),
        destroyRequest: () => req?.destroy(),
        retry: (send) => settle(() => resolve(send())),
      };
      const timer = setTimeout(() => {
        req?.destroy();
        call.fail(
          new RuntimeBridgeError(504, `Host runtime bridge timed out after ${timeoutMs}ms.`),
        );
      }, timeoutMs);
      timer.unref();
      spec.onStart?.(call);

      const { transport, ...target } = this.requestTarget(routePath);
      const sent = transport.request({ ...target, method, headers }, (res) =>
        spec.onResponse(res, call),
      );
      req = sent;
      sent.on("socket", (socket) => {
        // A reused connection still has the idle timeout from its time in the pool.
        socket.removeAllListeners("timeout");
        socket.setTimeout(0);
        socket.ref();
      });
      sent.on("error", (err: NodeJS.ErrnoException) => {
        if (spec.onConnectionError?.(err, sent, call)) return;
        call.fail(
          new RuntimeBridgeError(503, `Host runtime bridge is unavailable: ${err.message}`),
        );
      });
      if (payload !== undefined) sent.write(payload);
      sent.end();
    });
  }

  private requestBinary(
    method: "POST",
    routePath: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    maxBytes = DEFAULT_MAX_BACKUP_BYTES,
  ): Promise<RuntimeBinaryDownloadResult> {
    return this.callBridge<RuntimeBinaryDownloadResult>({
      method,
      routePath,
      accept: BACKUP_ACCEPT,
      body,
      timeoutMs,
      onResponse: (res, call) =>
        collectBody(res, call, { maxBytes, tooLarge: tooLargeError }, (buf) => {
          const status = res.statusCode ?? 502;
          if (status >= 400) {
            call.fail(new RuntimeBridgeError(status, backupErrorMessage(status, buf)));
            return;
          }
          const { filename, contentType } = readBackupHeaders(res.headers);
          call.succeed({
            filename,
            contentType,
            bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
            sizeBytes: buf.byteLength,
          });
        }),
    });
  }

  private requestJson(
    method: "GET" | "POST",
    routePath: string,
    body: Record<string, unknown> | undefined,
    timeoutMs: number,
    allowStaleSocketRetry = true,
  ): Promise<unknown> {
    let responseStarted = false;
    return this.callBridge<unknown>({
      method,
      routePath,
      accept: "application/json",
      body,
      timeoutMs,
      onResponse: (res, call) => {
        responseStarted = true;
        const limit = {
          maxBytes: this.maxResponseBytes,
          tooLarge: () =>
            new RuntimeBridgeError(502, "Runtime bridge response exceeded maximum allowed size."),
        };
        collectBody(res, call, limit, (buf) => {
          const text = buf.toString("utf8");
          const status = res.statusCode ?? 502;
          let parsed: unknown = null;
          if (text.trim()) {
            try {
              parsed = JSON.parse(text);
            } catch {
              call.fail(
                new RuntimeBridgeError(
                  status >= 400 ? status : 502,
                  `Runtime bridge returned invalid JSON (HTTP ${status}).`,
                ),
              );
              return;
            }
          }
          if (status < 400) {
            call.succeed(parsed);
            return;
          }
          const { error, buildLogTail } = (
            typeof parsed === "object" && parsed !== null ? parsed : {}
          ) as { error?: unknown; buildLogTail?: unknown };
          call.fail(
            new RuntimeBridgeError(
              status,
              typeof error === "string" ? error : `Runtime bridge failed with HTTP ${status}.`,
              Array.isArray(buildLogTail)
                ? buildLogTail.filter((line): line is string => typeof line === "string")
                : [],
            ),
          );
        });
      },
      // The host may close an idle pooled connection just as it is used again. Only reads are
      // repeated, only once, and only when no answer had started.
      onConnectionError: (err, req, call) => {
        const canRetry =
          allowStaleSocketRetry &&
          (method === "GET" || SAFE_RETRY_ROUTES.has(routePath)) &&
          !responseStarted &&
          req.reusedSocket &&
          (err.code === "ECONNRESET" || err.code === "EPIPE");
        if (!canRetry) return false;
        call.retry(() => this.requestJson(method, routePath, body, timeoutMs, false));
        return true;
      },
    });
  }

  /**
   * Streaming variant of `requestBinary`: resolves as soon as the response
   * headers arrive (rejecting cleanly on non-2xx before any stream is handed
   * out) and pipes the body through a Web ReadableStream with backpressure and
   * the same `maxBytes` cap, so backup RAM stays flat (~64 KB) instead of
   * buffering the whole archive. Cancelling the stream destroys the socket.
   *
   * `timeoutMs` only guards archive generation (until response headers
   * arrive); the body transfer is guarded by a progress-based `idleTimeoutMs`
   * (default 60s) that resets on every chunk and is paused while the socket is
   * paused for downstream backpressure. Any timeout or upstream truncation
   * errors the Web stream instead of closing it, so a truncated archive can
   * never look like a completed download.
   */
  private async requestBinaryStream(
    method: "POST",
    routePath: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    maxBytes = DEFAULT_MAX_BACKUP_BYTES,
    idleTimeoutMs = 60_000,
    signal?: AbortSignal,
  ): Promise<RuntimeStreamedBinaryDownloadResult> {
    if (signal?.aborted) throw cancelledError();

    let abortActiveStream: (() => void) | undefined;
    let abortPendingCall: (() => void) | undefined;
    const onAbort = () => (abortActiveStream ?? abortPendingCall)?.();
    const detachAbort = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });

    const download = this.callBridge<RuntimeStreamedBinaryDownloadResult>({
      method,
      routePath,
      accept: BACKUP_ACCEPT,
      body,
      timeoutMs,
      onStart: (call) => {
        abortPendingCall = () => {
          call.destroyRequest();
          call.fail(cancelledError());
        };
      },
      onResponse: (res, call) => {
        const status = res.statusCode ?? 502;
        if (status >= 400) {
          // Error bodies are small JSON; buffer them (bounded) to reject with
          // the bridge's message before any stream reaches the consumer.
          const chunks: Buffer[] = [];
          let errorBytes = 0;
          res.on("data", (chunk: Buffer) => {
            errorBytes += chunk.length;
            if (errorBytes <= 64 * 1024) {
              chunks.push(chunk);
            }
          });
          res.on("end", () => {
            const message = backupErrorMessage(status, Buffer.concat(chunks));
            call.fail(new RuntimeBridgeError(status, message));
          });
          res.on("error", (err) => call.fail(streamError(err)));
          return;
        }

        const { filename, contentType, contentLength } = readBackupHeaders(res.headers);

        // The header deadline has served its purpose: archive generation
        // finished and headers arrived. From here on, progress (not wall
        // clock) guards the transfer so a slow consumer download cannot be
        // killed by the generation deadline.
        call.clearDeadline();

        let streamDone = false;
        let errored = false;
        let streamController:
          | ReadableStreamDefaultController<Uint8Array>
          | undefined;
        let idleTimer: NodeJS.Timeout | undefined;

        const clearIdleTimer = () => {
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
        };
        const finishStream = () => {
          streamDone = true;
          clearIdleTimer();
          detachAbort();
        };
        abortActiveStream = () => {
          if (streamDone) return;
          errored = true;
          try {
            streamController?.error(cancelledError());
          } catch {
            // Already errored or closed; nothing to do.
          }
          finishStream();
          call.destroyRequest();
          res.destroy();
        };
        if (signal?.aborted) {
          abortActiveStream();
          call.fail(cancelledError());
          return;
        }
        // Progress-based idle timeout: reset on every chunk, paused while
        // the socket is paused for downstream backpressure, and fired as a
        // stream ERROR (never a normal close) so a truncated archive can
        // never masquerade as a completed download.
        const armIdleTimer = () => {
          if (streamDone || idleTimeoutMs <= 0) return;
          clearIdleTimer();
          idleTimer = setTimeout(() => {
            if (streamDone) return;
            errored = true;
            const timeoutErr = new RuntimeBridgeError(
              504,
              `Host runtime bridge streaming stalled for ${idleTimeoutMs}ms without progress.`,
            );
            // Error the Web stream FIRST so the consumer observes a stream
            // failure rather than a silent EOF, then tear the transfer down.
            try {
              streamController?.error(timeoutErr);
            } catch {
              // Already errored or closed; nothing to do.
            }
            finishStream();
            call.destroyRequest();
            res.destroy();
          }, idleTimeoutMs);
          idleTimer.unref();
        };

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            let totalBytes = 0;
            res.on("data", (chunk: Buffer) => {
              if (streamDone) return;
              // Progress resets the idle deadline.
              armIdleTimer();
              totalBytes += chunk.length;
              if (totalBytes > maxBytes) {
                errored = true;
                finishStream();
                res.destroy();
                controller.error(tooLargeError());
                return;
              }
              controller.enqueue(
                new Uint8Array(
                  chunk.buffer,
                  chunk.byteOffset,
                  chunk.byteLength,
                ),
              );
              // Backpressure: pause the socket until the consumer reads
              // again. The idle clock must not tick while paused.
              if ((controller.desiredSize ?? 1) <= 0) {
                clearIdleTimer();
                res.pause();
              }
            });
            res.on("error", (err) => {
              if (streamDone) return;
              errored = true;
              finishStream();
              controller.error(streamError(err));
            });
            res.on("end", () => {
              if (streamDone || errored) return;
              finishStream();
              if (res.complete) {
                try {
                  controller.close();
                } catch {
                  // Already errored or closed; nothing to do.
                }
              } else {
                // Truncated upstream body: never deliver a normal EOF.
                errored = true;
                try {
                  controller.error(
                    new RuntimeBridgeError(
                      502,
                      "Runtime bridge stream ended before the full archive was received.",
                    ),
                  );
                } catch {
                  // Already errored or closed; nothing to do.
                }
              }
            });
          },
          pull() {
            if (streamDone) return;
            armIdleTimer();
            res.resume();
          },
          cancel() {
            finishStream();
            res.destroy();
          },
        });

        // Guard the body transfer even before the first chunk arrives.
        armIdleTimer();

        call.succeed({ filename, contentType, contentLength, stream });
      },
    });
    return download.catch((err: unknown) => {
      detachAbort();
      throw err;
    });
  }
}

/** Builds an `HttpRuntimeBridgeClient` from standard `VPSAGENT_RUNTIME_*` environment variables. */
export function createRuntimeBridgeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): HttpRuntimeBridgeClient | undefined {
  const socketPath = env.VPSAGENT_RUNTIME_SOCKET?.trim();
  const baseUrl = env.VPSAGENT_RUNTIME_URL?.trim();
  const runtimeToken = env.VPSAGENT_RUNTIME_TOKEN?.trim();
  if (!socketPath && !baseUrl) {
    return undefined;
  }
  return new HttpRuntimeBridgeClient({
    socketPath,
    baseUrl,
    runtimeToken,
  });
}

export type StatusSyncProvider =
  | Pick<RuntimeBridge, "getStatuses">
  | ((
      slugs: string[],
    ) => Promise<Record<string, AppStatus>> | Record<string, AppStatus>);

/**
 * Queries live container statuses from a runtime bridge and updates drifted registry
 * records while preserving workloads currently in `"provisioning"` or `"building"`.
 */
export async function syncAppStatuses(
  store: RegistryStore,
  provider: StatusSyncProvider | undefined,
  slugs?: string[],
): Promise<AppRecord[]> {
  const existingApps = store.listApps();
  if (!provider || existingApps.length === 0) {
    return existingApps;
  }

  const isSyncEligible = (app: AppRecord): boolean =>
    app.status !== "provisioning" && app.status !== "building";

  const targetSlugs = slugs
    ? slugs.filter((s) =>
        existingApps.some((app) => app.slug === s && isSyncEligible(app)),
      )
    : existingApps.filter(isSyncEligible).map((app) => app.slug);

  if (targetSlugs.length === 0) {
    return existingApps;
  }

  try {
    const fetchStatuses =
      typeof provider === "function"
        ? provider
        : (ids: string[]) => provider.getStatuses(ids);
    const liveStatuses = await fetchStatuses(targetSlugs);
    const updates: Array<{ slug: string; status: AppStatus }> = [];
    for (const app of existingApps) {
      if (!isSyncEligible(app)) continue;
      const answer = liveStatuses[app.slug];
      // Many programs end with an error code when they are told to stop.
      const asleepSince = app.sleep?.asleepSince;
      const live = asleepSince && answer === "error" ? "stopped" : answer;
      // The answer is older than a start, stop or nap that finished in the meantime.
      const current = store.getApp(app.slug);
      if (current?.status !== app.status || current.sleep?.asleepSince !== asleepSince) continue;
      if (live && live !== app.status) {
        updates.push({ slug: app.slug, status: live });
      }
    }
    if (updates.length === 0) {
      return existingApps;
    }
    const changed = store.updateAppStatuses(updates);
    return changed ? store.listApps() : existingApps;
  } catch {
    return existingApps;
  }
}

/** Scrubs both regex-matched secrets and an app's known secret env values from log lines. */
export function scrubAppLogLines(
  lines: readonly string[],
  secretValues: readonly string[],
): string[] {
  const values = withSecretLines(secretValues);
  return lines.map((line) => {
    const scrubbed = scrubSecretValuesFromText(line, values);
    return line.length < CUT_LINE_CHARS ? scrubbed : hideCutSecret(scrubbed, values);
  });
}

/** Scrubs both regex-matched secrets and an app's known secret env values from command stdout/stderr. */
export function scrubAppCommandResult(
  result: RuntimeCommandResult,
  secretValues: readonly string[],
): RuntimeCommandResult {
  return {
    ...result,
    stdout: scrubSecretValuesFromText(result.stdout, secretValues),
    stderr: scrubSecretValuesFromText(result.stderr, secretValues),
  };
}

/** Scrubs both regex-matched secrets and an app's known secret env values from container inspect outputs. */
export function scrubAppInspectResult(
  inspect: RuntimeInspectResult,
  secretValues: readonly string[],
): RuntimeInspectResult {
  return {
    ...inspect,
    containers: inspect.containers.map((c) => ({
      ...c,
      lastHealthOutput:
        c.lastHealthOutput !== null
          ? scrubSecretValuesFromText(c.lastHealthOutput, secretValues)
          : null,
    })),
    httpProbe: inspect.httpProbe
      ? {
          ...inspect.httpProbe,
          error:
            inspect.httpProbe.error !== null
              ? scrubSecretValuesFromText(inspect.httpProbe.error, secretValues)
              : null,
        }
      : null,
    ...(inspect.hostHttpHealth !== undefined
      ? {
          hostHttpHealth: inspect.hostHttpHealth
            ? {
                ...inspect.hostHttpHealth,
                lastOutput:
                  inspect.hostHttpHealth.lastOutput !== null
                    ? scrubSecretValuesFromText(
                        inspect.hostHttpHealth.lastOutput,
                        secretValues,
                      )
                    : null,
              }
            : null,
        }
      : {}),
  };
}

/** Scrubs both regex-matched secrets and an app's known secret env values from a deployment record. */
export function scrubAppDeploymentRecord(
  deployment: DeploymentRecord,
  secretValues: readonly string[],
): DeploymentRecord {
  return {
    ...deployment,
    phaseDetail:
      deployment.phaseDetail !== null
        ? scrubSecretValuesFromText(deployment.phaseDetail, secretValues)
        : null,
    buildLogs: deployment.buildLogs.map((line) =>
      scrubSecretValuesFromText(line, secretValues),
    ),
    error:
      deployment.error !== null
        ? scrubSecretValuesFromText(deployment.error, secretValues)
        : null,
  };
}
