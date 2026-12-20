import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  type ApprovalExecutionReview,
  ApprovalExpiredError,
  ApprovalPayloadMismatchError,
  type ApprovalRequest,
  ApprovalTokenRevokedError,
  CreateMcpTokenInputSchema,
  FLEET_GRANT_MAX_APP_TARGETS,
  FLEET_GRANT_MAX_SERVERS,
  FLEET_GRANT_MAX_TTL_HOURS,
  FLEET_GRANT_MIN_TTL_HOURS,
  FLEET_MAX_REPORT_BYTES,
  FleetGrantAppTargetSchema,
  FleetKeyFileStore,
  FleetServerIdSchema,
  type HostLookupFn,
  NotificationChannelSchema,
  ProposedWorkloadInputSchema,
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  type RuntimeStreamedBinaryDownloadResult,
  type RuntimeTailscaleStatus,
  type SetupState,
  TelemetryRangeSchema,
  UpdateBackupStorageInputSchema,
  analyzePerformanceInsights,
  buildHostAdminDisabledError,
  buildOtpAuthUri,
  formatTotpSecretForDisplay,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  isBuildTimePublicEnvKey,
  isHostAdminEnabled,
  redactSecrets,
  renderQrSvg,
  scrubAppDeploymentRecord,
  scrubAppInspectResult,
  scrubAppLogLines,
  scrubTokenFromText,
  syncAppStatuses,
  validateAppSlug,
  validateDomain,
  validateFleetOrigin,
  validateHttpBaseUrl,
  validateTailscaleAuthKey,
  verifyTotpCode,
} from "@vpsagent/shared";
import {
  SessionManager,
  type TransportContextOptions,
  assertSecureTransport,
  getRequestHost,
  getRequestProtocol,
  normalizeHostWithoutDefaultPort,
} from "./auth.js";
import {
  AdmissionController,
  CapacityAdmissionError,
} from "./admission-controller.js";
import {
  FLEET_PLACEMENT_PAUSED_SETTING,
  buildLocalCapacitySummary,
} from "./capacity-summary.js";
import {
  type FleetHttpTransport,
  FleetService,
  FleetServiceError,
} from "./fleet-service.js";
import {
  AppExecutor,
  CreatePreviewInputSchema,
  DeployAppInputSchema,
  ExtendPreviewInputSchema,
  InspectGitInputSchema,
  PreviewExpirySweeper,
  PromotePreviewInputSchema,
  UpdateAppEnvInputSchema,
  UpdateAppSettingsInputSchema,
} from "./executor.js";
import { verifyGithubToken } from "./github.js";
import {
  MCP_TOOLS,
  McpSessionStore,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  buildMcpSetupSnippets,
  createMcpPostHandler,
  enforceMcpBoundary,
} from "./mcp-gateway.js";
import { AppHealthAlerter, NotificationService } from "./notifications.js";
import type { S3CompatibleClient } from "./s3-client.js";
import { BackupScheduler } from "./scheduled-backups.js";
import {
  TelemetryCollector,
  getCoalescedHostPerformance,
} from "./telemetry.js";

export interface VpsAgentAppOptions {
  store: RegistryStore;
  bridge: RuntimeBridge;
  appsRoot: string;
  /** Host-side apps directory when different from container mount `appsRoot`. */
  hostAppsRoot?: string | undefined;
  sessionSecret: string;
  claimToken?: string | undefined;
  webDistDir?: string | undefined;
  publicIp?: string | undefined;
  trustProxy?: boolean | undefined;
  /** Set true ONLY for the loopback-only local setup server (127.0.0.1:3002). */
  isLocalListener?: boolean | undefined;
  /** Optional default peer IP for unit tests without a real Node TCP socket. */
  defaultPeerIp?: string | undefined;
  lookupFn?: HostLookupFn | undefined;
  readinessTimeoutSeconds?: number | undefined;
  readinessPollIntervalMs?: number | undefined;
  buildTimeoutSeconds?: number | undefined;
  mcpDeployGraceMs?: number | undefined;
  githubApiBaseUrl?: string | undefined;
  githubFetchFn?: typeof fetch | undefined;
  notificationFetchFn?: typeof fetch | undefined;
  telegramApiBaseUrl?: string | undefined;
  notifier?: NotificationService | undefined;
  healthAlerter?: AppHealthAlerter | undefined;
  telemetryCollector?: TelemetryCollector | undefined;
  previewSweeper?: PreviewExpirySweeper | undefined;
  backupScheduler?: BackupScheduler | undefined;
  admissionController?: AdmissionController | undefined;
  fleetService?: FleetService | undefined;
  fleetKeyFilePath?: string | null | undefined;
  fleetKeyEncryptionSecret?: string | undefined;
  fleetTransport?: FleetHttpTransport | undefined;
  s3Client?: S3CompatibleClient | undefined;
  executor?: AppExecutor | undefined;
  /** Optional shared instances when running both primary and local-setup listeners in one process. */
  shared?: {
    sessions?: SessionManager | undefined;
    executor?: AppExecutor | undefined;
    mcpSessions?: McpSessionStore | undefined;
    assetCache?: Map<string, CachedStaticAsset> | undefined;
  } | undefined;
}

const ClaimInputSchema = z.object({
  claimToken: z.string().min(1),
  passphrase: z
    .string()
    .min(8, "Password must be at least 8 characters long.")
    .max(256),
});

const LoginInputSchema = z.object({
  passphrase: z.string().min(1).max(256),
});

const VerifyTwoFactorLoginInputSchema = z.object({
  challengeToken: z.string().min(1).max(1024),
  code: z.string().trim().min(1).max(64),
});

const ConfirmTwoFactorSetupInputSchema = z.object({
  code: z.string().trim().min(1).max(32),
});

const DisableTwoFactorInputSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  code: z.string().trim().min(1).max(64),
});

const RegenerateRecoveryCodesInputSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  code: z.string().trim().min(1).max(32),
});

const SetupDomainInputSchema = z.object({
  domain: z.string().trim().min(1).max(253).nullable(),
  acmeEmail: z.string().trim().email().nullable().optional(),
});

const SetupAppsBaseDomainSchema = z.object({
  appsBaseDomain: z.string().trim().min(1).max(253).nullable(),
});

const SetAppDomainBodySchema = z.object({
  domain: z.string().trim().min(1).max(253).nullable(),
});

const DecisionBodySchema = z.object({
  note: z.string().max(400).optional(),
  async: z.boolean().optional(),
  expectedPayloadSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i, "Invalid payload checksum.")
    .optional(),
});

const CreateGitCredentialBodySchema = z.object({
  label: z.string().trim().max(80).optional(),
  token: z.string().trim().min(1, "GitHub token is required.").max(512),
  isDefault: z.boolean().optional(),
});

const TailscaleServeBodySchema = z.object({
  enabled: z.boolean(),
  force: z.boolean().optional(),
});

const TailscaleConnectBodySchema = z.object({
  mode: z.enum(["login", "authkey"]).default("login"),
  authKey: z.string().trim().min(1).max(300).optional(),
});

/** Blocks injected scripts, framing, and off-site form posts; only Google Fonts is allowed off-origin. */
export const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

// Hoisted once instead of re-allocating the promisified wrapper per request.
const gzipAsync = promisify(zlib.gzip);

const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".css", ".svg", ".json"]);
const STATIC_CACHE_MAX_ENTRIES = 64;

interface CachedStaticAsset {
  signature: string;
  etag: string;
  contentType: string;
  /** Stored uncompressed ONLY when asset is not compressible; otherwise decompressed on rare non-compressed requests. */
  raw: Buffer | null;
  gzip: Buffer | null;
  /** Pre-compressed Brotli (q=11) for compressible assets; served when the client prefers it. */
  br: Buffer | null;
}

function readInstalledPackageVersion(): string | null {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(dir, "..", "..", "..", "package.json"),
    path.resolve(dir, "..", "package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      if (!fs.existsSync(pkgPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      continue;
    }
  }
  return null;
}

const ApplySystemUpdateBodySchema = z.object({
  source: z.enum(["auto", "release", "git"]).optional(),
});

const ChangePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z
    .string()
    .min(8, "New password must be at least 8 characters long.")
    .max(256),
});

const LogoutAllBodySchema = z.object({
  keepCurrent: z.boolean().optional(),
});

const SystemBackupBodySchema = z.object({
  includeAppData: z.boolean().optional(),
});

const UpdateNotificationsBodySchema = z.object({
  enabled: z.boolean().optional(),
  channel: NotificationChannelSchema.optional(),
  webhookUrl: z.string().max(1024).nullable().optional(),
  telegramBotToken: z.string().max(256).nullable().optional(),
  telegramChatId: z.string().max(64).nullable().optional(),
  notifyOnApproval: z.boolean().optional(),
  notifyOnAppDown: z.boolean().optional(),
  notifyOnDeployFailure: z.boolean().optional(),
});

const MAX_GITHUB_WEBHOOK_BYTES = 1024 * 1024;
const WEBHOOK_RATE_WINDOW_MS = 60_000;
const WEBHOOK_MAX_REQUESTS_PER_WINDOW = 10;

async function readBoundedRequestBody(
  req: Request,
  maxBytes: number,
): Promise<Buffer | null> {
  const rawLength = req.headers.get("content-length");
  if (rawLength !== null) {
    const parsedLength = Number.parseInt(rawLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return null;
    }
  }
  if (!req.body) {
    return Buffer.alloc(0);
  }
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks, totalBytes);
  } finally {
    reader.releaseLock();
  }
}

function toStatusCode(code: number): ContentfulStatusCode {
  if (code >= 400 && code <= 599) {
    return code as ContentfulStatusCode;
  }
  return 500;
}

function listApprovalsWithPending(store: RegistryStore): {
  approvals: ApprovalRequest[];
  pendingApprovals: number;
} {
  const pendingList = store.listApprovals({ status: "pending", limit: 50 });
  const recentApprovals = store.listApprovals({ limit: 100 });
  const seenIds = new Set(recentApprovals.map((a) => a.id));
  return {
    approvals: [
      ...pendingList.filter((a) => !seenIds.has(a.id)),
      ...recentApprovals,
    ],
    pendingApprovals: store.countPendingApprovals(),
  };
}

function buildOwnerApprovalExecutionReview(
  store: RegistryStore,
  approval: ApprovalRequest,
): ApprovalExecutionReview | undefined {
  if (approval.status !== "pending") {
    return undefined;
  }
  let peeked: { payload: Record<string, unknown>; sha256: string } | null = null;
  try {
    peeked = store.peekApprovalExecutionPayload(approval.id);
  } catch {
    return undefined;
  }
  if (!peeked) {
    return undefined;
  }
  const raw = peeked.payload;

  if (approval.action === "run_host_command") {
    const text = typeof raw.command === "string" ? raw.command : "";
    return {
      kind: "host_command",
      label: "Exact host command that will run",
      text,
      cwd: typeof raw.cwd === "string" ? raw.cwd : null,
      containsPossibleSecrets: redactSecrets(text) !== text,
      payloadSha256: peeked.sha256,
    };
  }

  if (approval.action === "exec_in_app") {
    const text = typeof raw.command === "string" ? raw.command : "";
    return {
      kind: "app_command",
      label: "Exact container command that will run",
      text,
      service: typeof raw.service === "string" ? raw.service : "app",
      containsPossibleSecrets: redactSecrets(text) !== text,
      payloadSha256: peeked.sha256,
    };
  }

  if (approval.action === "write_file") {
    const text = typeof raw.content === "string" ? raw.content : "";
    return {
      kind: "file_write",
      label: raw.append
        ? "Exact content that will be appended"
        : "Exact file content that will be written",
      text,
      path: typeof raw.path === "string" ? raw.path : "",
      append: Boolean(raw.append),
      createDirs: Boolean(raw.createDirs),
      bytes: Buffer.byteLength(text, "utf8"),
      containsPossibleSecrets: redactSecrets(text) !== text,
      payloadSha256: peeked.sha256,
    };
  }

  if (approval.action === "deploy_app" && raw.command !== undefined) {
    const text =
      typeof raw.command === "string"
        ? raw.command
        : Array.isArray(raw.command) && raw.command.length > 0
          ? JSON.stringify(raw.command)
          : "";
    if (text) {
      return {
        kind: "container_command",
        label: "Exact container command that will run",
        text,
        containsPossibleSecrets: redactSecrets(text) !== text,
        payloadSha256: peeked.sha256,
      };
    }
  }

  return undefined;
}

function attachOwnerApprovalExecutionReviews(
  store: RegistryStore,
  approvals: ApprovalRequest[],
) {
  return approvals.map((approval) => {
    const executionReview = buildOwnerApprovalExecutionReview(store, approval);
    return executionReview ? { ...approval, executionReview } : approval;
  });
}

function handleError(err: unknown): {
  status: ContentfulStatusCode;
  error: string;
} {
  if (err instanceof RuntimeBridgeError) {
    return { status: toStatusCode(err.statusCode), error: err.message };
  }
  if (err instanceof CapacityAdmissionError) {
    return { status: toStatusCode(err.statusCode), error: err.message };
  }
  if (
    err instanceof ApprovalExpiredError ||
    err instanceof ApprovalPayloadMismatchError ||
    err instanceof ApprovalTokenRevokedError
  ) {
    return { status: 409, error: err.message };
  }
  if (err instanceof z.ZodError) {
    const first = err.issues[0];
    return {
      status: 400,
      error: first
        ? `${first.path.join(".") || "input"}: ${first.message}`
        : "Invalid request payload.",
    };
  }
  const message = redactSecrets(
    err instanceof Error ? err.message : String(err),
  );
  const status: ContentfulStatusCode = /not found/i.test(message)
    ? 404
    : /invalid|reserved|blocked|cannot|must|required|duplicate|exceeds/i.test(
          message,
        )
      ? 400
      : 500;
  return { status, error: message };
}

/**
 * Builds the `200` download Response for a streamed bridge backup WITHOUT ever
 * emitting a misleading `200` + `Content-Length: 0`: `@hono/node-server` reads
 * the first chunks of a ReadableStream body before writing headers, so we
 * pre-read the first chunk here. A stream that errors before producing data
 * throws to the route's `catch` (which returns a proper error status, e.g.
 * 502), and a known `contentLength` is set explicitly so any mid-stream
 * truncation surfaces as a content-length mismatch rather than a
 * complete-looking HTTP 200.
 */
async function createSafeStreamedBackupResponse(
  result: RuntimeStreamedBinaryDownloadResult,
  signal?: AbortSignal,
  onFinish?: () => void,
): Promise<Response> {
  const reader = result.stream.getReader();
  let finishCalled = false;
  const finishOnce = () => {
    if (!finishCalled) {
      finishCalled = true;
      onFinish?.();
    }
  };
  let firstDone = false;
  let firstValue: Uint8Array | undefined;
  try {
    if (signal?.aborted) {
      throw new RuntimeBridgeError(
        499,
        "Backup download was cancelled by the client.",
      );
    }
    const first = await reader.read();
    if (signal?.aborted) {
      throw new RuntimeBridgeError(
        499,
        "Backup download was cancelled by the client.",
      );
    }
    firstDone = first.done;
    firstValue = first.value;
  } catch (err) {
    // Clean up the bridge transfer, then let the route's catch return the
    // error status — never a fake empty 200.
    try {
      await reader.cancel(err);
    } catch {
      // The bridge stream is already dead; nothing to do.
    } finally {
      finishOnce();
    }
    throw err;
  }

  const headers = new Headers({
    "Content-Type": result.contentType,
    "Content-Disposition": `attachment; filename="${result.filename}"`,
    "X-VPSAgent-Backup-Filename": result.filename,
    "Cache-Control": "no-store",
  });
  if (result.contentLength !== undefined) {
    headers.set("content-length", String(result.contentLength));
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (firstDone) {
        controller.close();
        finishOnce();
        return;
      }
      // Not done implies a chunk was produced by the pre-read above.
      controller.enqueue(firstValue as Uint8Array);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          finishOnce();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        // Mid-stream failure: error the Web stream so the client observes a
        // truncated transfer (content-length mismatch), never a clean EOF.
        finishOnce();
        controller.error(err);
      }
    },
    cancel(reason) {
      finishOnce();
      return reader.cancel(reason);
    },
  });

  return new Response(body, { status: 200, headers });
}

interface AcceptEncodingQualities {
  gzip: number | null;
  brotli: number | null;
  wildcard: number | null;
}

/** Parses Accept-Encoding into per-coding quality weights (q-values). */
function parseAcceptEncodingQualities(
  acceptEncoding: string | undefined,
): AcceptEncodingQualities {
  const qualities: AcceptEncodingQualities = {
    gzip: null,
    brotli: null,
    wildcard: null,
  };
  if (!acceptEncoding) {
    return qualities;
  }
  for (const part of acceptEncoding.split(",")) {
    const segments = part.trim().split(";");
    const coding = segments[0]?.trim().toLowerCase();
    if (!coding) {
      continue;
    }
    let quality = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]?.trim();
      if (!param) continue;
      const eq = param.indexOf("=");
      if (eq === -1) continue;
      if (param.slice(0, eq).trim().toLowerCase() === "q") {
        const parsed = Number(param.slice(eq + 1).trim());
        quality = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
        break;
      }
    }
    if (coding === "gzip" || coding === "x-gzip") {
      qualities.gzip =
        qualities.gzip === null ? quality : Math.max(qualities.gzip, quality);
    } else if (coding === "br") {
      qualities.brotli =
        qualities.brotli === null
          ? quality
          : Math.max(qualities.brotli, quality);
    } else if (coding === "*") {
      qualities.wildcard =
        qualities.wildcard === null
          ? quality
          : Math.max(qualities.wildcard, quality);
    }
  }
  return qualities;
}

function clientAcceptsGzip(acceptEncoding: string | undefined): boolean {
  const qualities = parseAcceptEncodingQualities(acceptEncoding);
  if (qualities.gzip !== null) {
    return qualities.gzip > 0;
  }
  return qualities.wildcard !== null && qualities.wildcard > 0;
}

/**
 * Picks the best available pre-compressed encoding for a static asset:
 * Brotli when the client explicitly accepts it (q > 0) with a quality at
 * least as high as gzip's, otherwise gzip, otherwise null (serve identity).
 * Wildcard `*` never triggers Brotli on its own — only an explicit `br`
 * counts — so clients that merely tolerate "any" coding keep the widely
 * understood gzip path.
 */
function selectStaticEncoding(
  acceptEncoding: string | undefined,
  asset: { gzip: Buffer | null; br: Buffer | null },
): "br" | "gzip" | null {
  const qualities = parseAcceptEncodingQualities(acceptEncoding);
  const gzipQuality =
    qualities.gzip !== null ? qualities.gzip : (qualities.wildcard ?? 0);
  const brotliQuality = qualities.brotli ?? 0;
  if (asset.br && brotliQuality > 0 && brotliQuality >= gzipQuality) {
    return "br";
  }
  if (asset.gzip && gzipQuality > 0) {
    return "gzip";
  }
  return null;
}

function appendVaryAcceptEncoding(headers: Headers): void {
  const existingVary = headers.get("vary");
  if (!existingVary) {
    headers.set("vary", "Accept-Encoding");
    return;
  }
  const hasAcceptEncoding = existingVary
    .split(",")
    .some((token) => token.trim().toLowerCase() === "accept-encoding");
  if (!hasAcceptEncoding) {
    headers.set("vary", `${existingVary}, Accept-Encoding`);
  }
}

export function createVpsAgentApp(options: VpsAgentAppOptions): {
  app: Hono;
  sessions: SessionManager;
  executor: AppExecutor;
  mcpSessions: McpSessionStore;
  assetCache: Map<string, CachedStaticAsset>;
  notifier: NotificationService;
  healthAlerter: AppHealthAlerter;
  telemetryCollector: TelemetryCollector;
  previewSweeper: PreviewExpirySweeper;
  backupScheduler: BackupScheduler;
  admissionController: AdmissionController;
  fleetService: FleetService;
  generatedClaimToken: string | null;
} {
  const { store, bridge } = options;
  const trustProxy = Boolean(options.trustProxy);
  const transportOptions: TransportContextOptions = {
    trustProxy,
    isLocalListener: options.isLocalListener,
    defaultPeerIp: options.defaultPeerIp,
  };

  const sessions =
    options.shared?.sessions ??
    new SessionManager({
      store,
      sessionSecret: options.sessionSecret,
      claimToken: options.claimToken,
    });
  const generatedClaimToken = options.shared?.sessions
    ? null
    : sessions.ensureClaimToken();

  const notifier =
    options.notifier ??
    new NotificationService({
      store,
      lookupFn: options.lookupFn,
      fetchFn: options.notificationFetchFn,
      telegramApiBaseUrl: options.telegramApiBaseUrl,
    });

  const healthAlerter =
    options.healthAlerter ??
    new AppHealthAlerter({
      store,
      bridge,
      notifier,
      // Share the coalesced status sync from the API routes so active health
      // checks ride the same in-flight Docker query as dashboard polls.
      syncApps: () => getCoalescedAppStatuses(),
      healApp: (slug): Promise<void> => executor.healApp(slug),
    });

  const telemetryCollector =
    options.telemetryCollector ?? new TelemetryCollector({ store, bridge });

  const executor =
    options.executor ??
    options.shared?.executor ??
    new AppExecutor({
      store,
      bridge,
      appsRoot: options.appsRoot,
      lookupFn: options.lookupFn,
      readinessTimeoutSeconds: options.readinessTimeoutSeconds,
      readinessPollIntervalMs: options.readinessPollIntervalMs,
      buildTimeoutSeconds: options.buildTimeoutSeconds,
      githubApiBaseUrl: options.githubApiBaseUrl,
      githubFetchFn: options.githubFetchFn,
      notifier,
      onIntentionalStop: (slug) => healthAlerter.markIntentionalStop(slug),
      onAppStarted: (slug) => healthAlerter.clearIntentionalStop(slug),
    });
  const webhookHitsBySlug = new Map<string, number[]>();

  const admissionController =
    options.admissionController ??
    new AdmissionController({
      store,
      bridge,
      telemetryCollector,
      restartRecovery: executor.restartRecovery,
    });
  if (!options.executor && !options.shared?.executor) {
    executor.setAdmissionController(admissionController);
  }

  const backupScheduler =
    options.backupScheduler ??
    new BackupScheduler({
      store,
      bridge,
      executor,
      appsRoot: options.appsRoot,
      notifier,
      admissionController,
      s3Client: options.s3Client,
      lookupFn: options.lookupFn,
      onIntentionalStop: (slug) => healthAlerter.markIntentionalStop(slug),
      onAppStarted: (slug) => healthAlerter.clearIntentionalStop(slug),
    });

  let selfUpdatingActive = false;
  let manualBackupDownloadsActive = 0;
  const isHeavyWorkActive = () =>
    backupScheduler.isRunning() || manualBackupDownloadsActive > 0;
  const isSelfUpdating = () => selfUpdatingActive;

  const fleetService =
    options.fleetService ??
    new FleetService({
      store,
      keyStore: new FleetKeyFileStore({
        filePath: options.fleetKeyFilePath ?? null,
        encryptionSecret:
          options.fleetKeyEncryptionSecret ?? options.sessionSecret,
        fallbackEncryptionSecrets:
          options.fleetKeyEncryptionSecret &&
          options.fleetKeyEncryptionSecret !== options.sessionSecret
            ? [options.sessionSecret]
            : [],
      }),
      telemetryCollector,
      restartRecovery: executor.restartRecovery,
      isHeavyWorkActive,
      isSelfUpdating,
      transport: options.fleetTransport,
      lookupFn: options.lookupFn,
    });

  const app = new Hono();

  // Security headers + gzip compression for JSON API / MCP responses (>= 1 KiB)
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Content-Security-Policy", DASHBOARD_CSP);
    c.header("Cross-Origin-Opener-Policy", "same-origin");
    c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    if (forwardedProto === "https" || new URL(c.req.url).protocol === "https:") {
      c.header("Strict-Transport-Security", "max-age=31536000");
    }

    const res = c.res;
    if (
      !res ||
      res.status === 204 ||
      res.status === 304 ||
      res.headers.has("content-encoding")
    ) {
      return;
    }
    const contentType = res.headers.get("content-type") ?? "";
    const isStreaming =
      contentType.includes("text/event-stream") ||
      (res.headers.get("cache-control")?.toLowerCase().includes("no-transform") ??
        false);
    if (
      isStreaming ||
      (!contentType.includes("application/json") &&
        !contentType.startsWith("text/"))
    ) {
      return;
    }
    if (!clientAcceptsGzip(c.req.header("accept-encoding"))) {
      appendVaryAcceptEncoding(res.headers);
      return;
    }
    const rawBuf = Buffer.from(await res.arrayBuffer());
    if (rawBuf.length < 1024) {
      const headers = new Headers(res.headers);
      headers.set("content-length", String(rawBuf.length));
      appendVaryAcceptEncoding(headers);
      c.res = new Response(new Uint8Array(rawBuf), {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
      return;
    }
    // Async gzip so large JSON responses never block the event loop for
    // concurrent MCP calls / webhooks. Same headers as the old sync path.
    const gz = await gzipAsync(rawBuf, { level: 5 });
    const headers = new Headers(res.headers);
    headers.set("content-encoding", "gzip");
    headers.set("content-length", String(gz.length));
    appendVaryAcceptEncoding(headers);
    c.res = new Response(new Uint8Array(gz), {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  });

  const assertSameOriginRequest = (
    c: Parameters<Parameters<typeof app.use>[1]>[0],
    opts: { requireJsonContentType: boolean },
  ): Response | null => {
    const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      return c.json(
        { error: "Cross-origin or sibling-site request blocked." },
        403,
      );
    }
    const origin = c.req.header("origin")?.trim();
    if (origin) {
      let parsedOrigin: URL;
      try {
        parsedOrigin = new URL(origin);
      } catch {
        return c.json({ error: "Invalid Origin header." }, 403);
      }
      const expectedProto = getRequestProtocol(c, trustProxy);
      const isHttps = expectedProto === "https";
      const expectedHost = normalizeHostWithoutDefaultPort(
        getRequestHost(c, trustProxy) || "",
        isHttps,
      );
      const originHost = normalizeHostWithoutDefaultPort(
        parsedOrigin.host,
        parsedOrigin.protocol.toLowerCase() === "https:",
      );
      if (!expectedHost || originHost !== expectedHost) {
        return c.json({ error: "Cross-origin request blocked." }, 403);
      }
      if (isHttps && parsedOrigin.protocol.toLowerCase() !== "https:") {
        return c.json(
          { error: "HTTPS Origin is required for this request." },
          403,
        );
      }
    }
    const contentType = (c.req.header("content-type") || "").toLowerCase();
    if (opts.requireJsonContentType) {
      if (!contentType.includes("application/json")) {
        return c.json(
          { error: "Content-Type: application/json is required." },
          415,
        );
      }
    } else if (contentType && !contentType.includes("application/json")) {
      return c.json(
        { error: "Content-Type: application/json is required." },
        415,
      );
    }
    return null;
  };

  const assertSameOriginPost = (
    c: Parameters<Parameters<typeof app.use>[1]>[0],
  ): Response | null =>
    assertSameOriginRequest(c, { requireJsonContentType: true });

  // Global same-origin CSRF protection for all browser API mutations (excluding public HMAC webhooks)
  app.use("/api/*", async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (
      (method === "POST" ||
        method === "PUT" ||
        method === "PATCH" ||
        method === "DELETE") &&
      !c.req.path.startsWith("/api/webhooks/") &&
      !c.req.path.startsWith("/api/fleet/ingress/")
    ) {
      const blocked = assertSameOriginRequest(c, {
        requireJsonContentType: false,
      });
      if (blocked) {
        return blocked;
      }
    }
    await next();
  });

  // Request body size limits (auth endpoints: 16 KB; general API & MCP: 1 MB; webhooks keep their own bounded reader)
  const authBodyLimit = bodyLimit({
    maxSize: 16 * 1024,
    onError: (c) =>
      c.json(
        { error: "Request body too large (maximum 16 KB for authentication requests)." },
        413,
      ),
  });
  const defaultBodyLimit = bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) =>
      c.json({ error: "Request body too large (maximum 1 MB)." }, 413),
  });
  const fleetIngressBodyLimit = bodyLimit({
    maxSize: FLEET_MAX_REPORT_BYTES,
    onError: (c) =>
      c.json(
        {
          code: "payload_too_large",
          error: `Fleet ingress payload too large (maximum ${FLEET_MAX_REPORT_BYTES} bytes).`,
        },
        413,
      ),
  });
  app.use("/api/auth/*", authBodyLimit);
  app.use("/api/setup/claim", authBodyLimit);
  app.use("/api/fleet/ingress/*", fleetIngressBodyLimit);
  app.use("/mcp", defaultBodyLimit);
  app.use("/api/*", async (c, next) => {
    if (
      c.req.path.startsWith("/api/webhooks/") ||
      c.req.path.startsWith("/api/auth/") ||
      c.req.path.startsWith("/api/fleet/ingress/") ||
      c.req.path === "/api/setup/claim"
    ) {
      await next();
      return;
    }
    return defaultBodyLimit(c, next);
  });

  // ---------------------------------------------------------------------------
  // Public Health & Session State
  // ---------------------------------------------------------------------------

  app.get("/api/health", async (c) => {
    let bridgeOk = false;
    try {
      bridgeOk = (await bridge.health()).ok;
    } catch {
      bridgeOk = false;
    }
    return c.json({
      ok: true,
      service: "vpsagent-api",
      bridgeOk,
      claimed: store.getSetupState().claimed,
    });
  });

  app.get("/api/auth/session", (c) => {
    const setup = store.getSetupState();
    const authenticated = sessions.isAuthenticatedRequest(c);
    return c.json({
      claimed: setup.claimed,
      authenticated,
      setup,
      publicIp: options.publicIp ?? null,
      ...(authenticated ? { twoFactor: store.getTwoFactorStatus() } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // 2-Step First-Boot Setup + Login / Logout (HTTPS or genuine local loopback)
  // ---------------------------------------------------------------------------

  let claimInProgress = false;
  let passwordChangeInProgress = false;

  app.post("/api/setup/claim", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }

    if (store.getSetupState().claimed || claimInProgress) {
      return c.json(
        { error: "This VPSAgent server has already been claimed." },
        409,
      );
    }
    let acquiredClaimLock = false;
    try {
      const body = ClaimInputSchema.parse(await c.req.json());
      if (store.getSetupState().claimed || claimInProgress) {
        return c.json(
          { error: "This VPSAgent server has already been claimed." },
          409,
        );
      }
      if (!sessions.verifyClaimToken(body.claimToken)) {
        return c.json(
          {
            error:
              "Invalid setup link token. Check the link printed by the installer.",
          },
          401,
        );
      }
      claimInProgress = true;
      acquiredClaimLock = true;
      await store.setAdminPassphraseAsync(body.passphrase);
      sessions.clearStoredClaimToken();
      const setup = store.updateSetupState({
        claimed: true,
        claimedAt: new Date().toISOString(),
      });
      store.recordAudit({
        actor: "user",
        action: "setup.claimed",
        summary: "Server claimed and owner login password set",
        riskLevel: "high",
      });

      const token = sessions.createSessionToken();
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(token, transport.isHttps),
      );
      return c.json({ ok: true, setup });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    } finally {
      if (acquiredClaimLock) {
        claimInProgress = false;
      }
    }
  });

  app.post("/api/auth/login", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }

    if (!store.getSetupState().claimed) {
      return c.json(
        { error: "Complete first-time setup before logging in." },
        409,
      );
    }
    const clientKey =
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    if (!sessions.tryAcquireLoginSlot(clientKey)) {
      return c.json(
        { error: "Too many failed login attempts. Please wait 5 minutes." },
        429,
      );
    }
    try {
      const body = LoginInputSchema.parse(await c.req.json());
      const sessionVersionBefore = store.getSessionVersion();
      if (!(await store.verifyAdminPassphraseAsync(body.passphrase))) {
        sessions.recordLoginFailure(clientKey);
        return c.json({ error: "Incorrect password." }, 401);
      }
      if (store.getSessionVersion() !== sessionVersionBefore) {
        return c.json(
          { error: "Password or session state changed. Please sign in again." },
          401,
        );
      }
      if (store.getTwoFactorStatus().enabled) {
        const challengeToken =
          sessions.createTwoFactorChallengeToken(sessionVersionBefore);
        return c.json({
          ok: true,
          requiresTwoFactor: true,
          challengeToken,
        });
      }
      sessions.clearLoginFailures(clientKey);
      const token = sessions.createSessionToken(sessionVersionBefore);
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(token, transport.isHttps),
      );
      return c.json({ ok: true, setup: store.getSetupState() });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    } finally {
      sessions.releaseLoginSlot(clientKey);
    }
  });

  app.post("/api/auth/login/verify-2fa", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }

    if (!store.getSetupState().claimed) {
      return c.json(
        { error: "Complete first-time setup before logging in." },
        409,
      );
    }
    const clientKey =
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    if (!sessions.tryAcquireLoginSlot(clientKey)) {
      return c.json(
        { error: "Too many failed login attempts. Please wait 5 minutes." },
        429,
      );
    }
    try {
      const body = VerifyTwoFactorLoginInputSchema.parse(await c.req.json());
      const challenge = sessions.verifyTwoFactorChallengeToken(
        body.challengeToken,
      );
      if (!challenge.valid) {
        sessions.recordLoginFailure(clientKey);
        return c.json(
          {
            error:
              "Your two-factor verification session expired. Please enter your password again.",
          },
          401,
        );
      }
      if (!store.getTwoFactorStatus().enabled) {
        return c.json(
          {
            error:
              "Two-factor authentication is no longer enabled. Please sign in again.",
          },
          409,
        );
      }

      const check = store.verifyTwoFactorCode(body.code, {
        allowRecoveryCode: true,
      });
      if (!check.valid) {
        sessions.recordLoginFailure(clientKey);
        store.recordAudit({
          actor: "user",
          action: "auth.2fa_failed",
          summary: "Failed two-factor authentication login attempt",
          riskLevel: "medium",
        });
        return c.json(
          {
            error:
              "Invalid 6-digit code or recovery code. Check your authenticator app and try again.",
          },
          401,
        );
      }

      sessions.clearLoginFailures(clientKey);
      const token = sessions.createSessionToken(challenge.sessionVersion);
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(token, transport.isHttps),
      );
      if (check.usedRecoveryCode) {
        store.recordAudit({
          actor: "user",
          action: "auth.2fa_recovery_used",
          summary: `Signed in using a one-time recovery code (${check.recoveryCodesRemaining} remaining)`,
          riskLevel: "high",
        });
      }
      return c.json({
        ok: true,
        setup: store.getSetupState(),
        usedRecoveryCode: check.usedRecoveryCode,
        recoveryCodesRemaining: check.recoveryCodesRemaining,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    } finally {
      sessions.releaseLoginSlot(clientKey);
    }
  });

  app.post("/api/auth/logout", (c) => {
    const isSecure = getRequestProtocol(c, trustProxy) === "https";
    c.header("Set-Cookie", sessions.buildClearSessionCookie(isSecure));
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Remote MCP Gateway (`POST /mcp` — bearer token auth + HTTPS/Host/Origin)
  // ---------------------------------------------------------------------------

  const mcpSessions = options.shared?.mcpSessions ?? new McpSessionStore();

  app.post(
    "/mcp",
    createMcpPostHandler({
      store,
      bridge,
      executor,
      transportOptions,
      appsRoot: options.appsRoot,
      hostAppsRoot: options.hostAppsRoot,
      mcpDeployGraceMs: options.mcpDeployGraceMs,
      sessions: mcpSessions,
      notifier,
      telemetryCollector,
      fleetService,
    }),
  );

  // Streamable HTTP spec: return 405 Method Not Allowed on GET /mcp when SSE is not offered
  app.get("/mcp", async (c) => {
    const guard = await enforceMcpBoundary(c, store, transportOptions, bridge);
    if (!guard.ok) {
      return guard.response;
    }
    c.header("Allow", "POST, DELETE");
    return c.json(
      { error: "Method Not Allowed: /mcp only accepts POST JSON-RPC requests." },
      405,
    );
  });

  // Streamable HTTP spec: close & invalidate a server-issued session via DELETE /mcp
  app.delete("/mcp", async (c) => {
    const guard = await enforceMcpBoundary(c, store, transportOptions, bridge);
    if (!guard.ok) {
      return guard.response;
    }
    const authHeader = c.req.header("authorization") ?? "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const rawToken = match?.[1]?.trim();
    const token = rawToken ? store.verifyMcpToken(rawToken) : null;
    if (!token) {
      return c.json({ error: "Invalid or missing Bearer token." }, 401);
    }
    const sessionId = c.req.header("mcp-session-id")?.trim();
    if (sessionId && !mcpSessions.close(sessionId, token.id)) {
      return c.json({ error: "MCP session not found." }, 404);
    }
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------------------
  // Public GitHub Push Webhook Receiver (`POST /api/webhooks/github/:slug`)
  // Authenticates strictly via HMAC-SHA256 signature (`X-Hub-Signature-256`).
  // ---------------------------------------------------------------------------

  app.post("/api/webhooks/github/:slug", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }

    let slug: string;
    try {
      slug = validateAppSlug(c.req.param("slug"));
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Invalid app slug." },
        400,
      );
    }

    const appRecord = store.getApp(slug);
    const webhookSecret = appRecord
      ? store.getAppWebhookSecretForRuntime(slug)
      : null;
    if (
      !appRecord ||
      appRecord.sourceType !== "git" ||
      !appRecord.webhookEnabled ||
      !webhookSecret
    ) {
      return c.json(
        { error: "GitHub push webhook is not enabled for this app." },
        404,
      );
    }

    const rawBuffer = await readBoundedRequestBody(
      c.req.raw,
      MAX_GITHUB_WEBHOOK_BYTES,
    );
    if (!rawBuffer) {
      return c.json({ error: "Webhook payload too large." }, 413);
    }

    const freshApp = store.getApp(slug);
    const freshWebhookSecret = freshApp
      ? store.getAppWebhookSecretForRuntime(slug)
      : null;
    if (
      !freshApp ||
      freshApp.sourceType !== "git" ||
      !freshApp.webhookEnabled ||
      !freshWebhookSecret
    ) {
      return c.json(
        { error: "GitHub push webhook is not enabled for this app." },
        404,
      );
    }

    const sigHeader = (c.req.header("x-hub-signature-256") ?? "").trim().toLowerCase();
    const expectedSig = `sha256=${crypto
      .createHmac("sha256", freshWebhookSecret)
      .update(rawBuffer)
      .digest("hex")}`;
    const sigBuf = Buffer.from(sigHeader, "utf8");
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    if (
      !sigHeader.startsWith("sha256=") ||
      sigBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(sigBuf, expectedBuf)
    ) {
      return c.json({ error: "Invalid webhook signature." }, 401);
    }

    const now = Date.now();
    const recentHits = (webhookHitsBySlug.get(slug) ?? []).filter(
      (ts) => now - ts < WEBHOOK_RATE_WINDOW_MS,
    );
    // Prune stale entries so deleted apps never leak map keys.
    if (recentHits.length === 0) {
      webhookHitsBySlug.delete(slug);
    }
    if (recentHits.length >= WEBHOOK_MAX_REQUESTS_PER_WINDOW) {
      webhookHitsBySlug.set(slug, recentHits);
      return c.json(
        { error: "Too many webhook deliveries for this app. Try again shortly." },
        429,
      );
    }
    recentHits.push(now);
    webhookHitsBySlug.set(slug, recentHits);

    const eventType = (c.req.header("x-github-event") ?? "").trim().toLowerCase();
    if (eventType === "ping") {
      return c.json({ ok: true, event: "ping", slug });
    }
    if (eventType !== "push") {
      return c.json({
        ok: true,
        ignored: true,
        reason: `Ignored GitHub event "${eventType || "unknown"}".`,
      });
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBuffer.toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: "Webhook payload must be a JSON object." }, 400);
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON webhook payload." }, 400);
    }

    if (payload.deleted === true) {
      return c.json({
        ok: true,
        ignored: true,
        reason: "Branch deletion event ignored.",
      });
    }

    const ref = typeof payload.ref === "string" ? payload.ref : "";
    if (!ref.startsWith("refs/heads/")) {
      return c.json({
        ok: true,
        ignored: true,
        reason: "Non-branch push ref ignored.",
      });
    }

    const pushedBranch = ref.slice("refs/heads/".length);
    const repoObj =
      payload.repository && typeof payload.repository === "object"
        ? (payload.repository as { default_branch?: unknown })
        : null;
    const defaultBranch =
      typeof repoObj?.default_branch === "string" && repoObj.default_branch.trim()
        ? repoObj.default_branch.trim()
        : "main";
    const targetBranch = freshApp.gitBranch || defaultBranch;

    if (pushedBranch !== targetBranch) {
      return c.json({
        ok: true,
        ignored: true,
        reason: `Push was to "${pushedBranch}", watching "${targetBranch}".`,
      });
    }

    store.touchAppWebhookTriggered(slug);
    store.recordAudit({
      actor: "system",
      action: "webhook.push_deploy",
      targetSlug: slug,
      summary: `GitHub push to "${pushedBranch}" triggered automatic rebuild for "${slug}"`,
      riskLevel: "medium",
    });

    try {
      const queuedRes = await executor.queueOrStartWebhookRebuild(slug);
      return c.json(
        {
          ok: true,
          triggered: queuedRes.triggered,
          queued: queuedRes.queued,
          ...(queuedRes.deploymentId
            ? { deploymentId: queuedRes.deploymentId }
            : {}),
          ...(queuedRes.reason ? { reason: queuedRes.reason } : {}),
          branch: pushedBranch,
        },
        202,
      );
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // ---------------------------------------------------------------------------
  // Authenticated Owner Dashboard API (`/api/*`)
  // ---------------------------------------------------------------------------

  const requireOwner = async (
    c: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    if (!sessions.isAuthenticatedRequest(c)) {
      return c.json({ error: "Authentication required." }, 401);
    }
    await next();
  };

  app.use("/api/auth/change-password", requireOwner);
  app.use("/api/auth/logout-all", requireOwner);
  app.use("/api/auth/2fa/*", requireOwner);
  app.use("/api/setup/domain", requireOwner);
  app.use("/api/setup/apps-base-domain", requireOwner);
  app.use("/api/setup/tls-recheck", requireOwner);
  app.use("/api/overview", requireOwner);
  app.use("/api/metrics", requireOwner);
  app.use("/api/performance", requireOwner);
  app.use("/api/capacity/*", requireOwner);
  app.use("/api/fleet/status", requireOwner);
  app.use("/api/fleet/servers", requireOwner);
  app.use("/api/fleet/recommend", requireOwner);
  app.use("/api/fleet/local/*", requireOwner);
  app.use("/api/fleet/hub/*", requireOwner);
  app.use("/api/fleet/invites", requireOwner);
  app.use("/api/fleet/invites/*", requireOwner);
  app.use("/api/fleet/grants", requireOwner);
  app.use("/api/fleet/grants/*", requireOwner);
  app.use("/api/fleet/proposals", requireOwner);
  app.use("/api/fleet/proposals/*", requireOwner);
  app.use("/api/fleet/members/*", requireOwner);
  app.use("/api/fleet/member/*", requireOwner);
  app.use("/api/git/*", requireOwner);
  app.use("/api/deployments/*", requireOwner);
  app.use("/api/deployments", requireOwner);
  app.use("/api/apps/*", requireOwner);
  app.use("/api/apps", requireOwner);
  app.use("/api/approvals/*", requireOwner);
  app.use("/api/approvals", requireOwner);
  app.use("/api/audit", requireOwner);
  app.use("/api/mcp/*", requireOwner);
  app.use("/api/system/*", requireOwner);
  app.use("/api/tailscale/*", requireOwner);
  app.use("/api/notifications/*", requireOwner);
  app.use("/api/notifications", requireOwner);

  app.post("/api/auth/change-password", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    let acquiredPwLock = false;
    try {
      const body = ChangePasswordBodySchema.parse(await c.req.json());
      if (passwordChangeInProgress) {
        return c.json(
          { error: "Another password change is already in progress." },
          409,
        );
      }
      passwordChangeInProgress = true;
      acquiredPwLock = true;
      const sessionVersionBefore = store.getSessionVersion();
      if (!(await store.verifyAdminPassphraseAsync(body.currentPassword))) {
        return c.json({ error: "Current password is incorrect." }, 401);
      }
      if (
        store.getSessionVersion() !== sessionVersionBefore ||
        !sessions.isAuthenticatedRequest(c)
      ) {
        return c.json({ error: "Authentication required." }, 401);
      }
      await store.setAdminPassphraseAsync(body.newPassword);
      store.bumpSessionVersion();
      const freshToken = sessions.createSessionToken();
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(freshToken, transport.isHttps),
      );
      store.recordAudit({
        actor: "user",
        action: "auth.password_changed",
        summary: "Changed dashboard password and signed out older sessions",
        riskLevel: "high",
      });
      return c.json({ ok: true });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    } finally {
      if (acquiredPwLock) {
        passwordChangeInProgress = false;
      }
    }
  });

  app.post("/api/auth/logout-all", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      let keepCurrent = false;
      const rawBody = await c.req.text();
      if (rawBody.trim()) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody);
        } catch {
          return c.json({ error: "Invalid JSON body." }, 400);
        }
        keepCurrent = Boolean(LogoutAllBodySchema.parse(parsedJson).keepCurrent);
      }
      store.bumpSessionVersion();
      const isHttps = getRequestProtocol(c, trustProxy) === "https";
      if (keepCurrent) {
        const freshToken = sessions.createSessionToken();
        c.header("Set-Cookie", sessions.buildSetSessionCookie(freshToken, isHttps));
      } else {
        c.header("Set-Cookie", sessions.buildClearSessionCookie(isHttps));
      }
      store.recordAudit({
        actor: "user",
        action: "auth.sessions_revoked",
        summary: keepCurrent
          ? "Signed out all other dashboard sessions"
          : "Signed out all dashboard sessions",
        riskLevel: "high",
      });
      return c.json({ ok: true, signedOutCurrent: !keepCurrent });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/auth/2fa/status", (c) => {
    return c.json({ status: store.getTwoFactorStatus() });
  });

  app.post("/api/auth/2fa/setup/start", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (store.getTwoFactorStatus().enabled) {
        return c.json(
          { error: "Two-factor authentication is already enabled." },
          409,
        );
      }
      const secret = generateTotpSecret(20);
      store.beginTwoFactorSetup(secret);
      const setup = store.getSetupState();
      const accountName =
        setup.domain || setup.tailscaleDomain || "owner";
      const otpauthUri = buildOtpAuthUri({
        secret,
        issuer: "VPSAgent",
        accountName,
      });
      const qrSvg = renderQrSvg(otpauthUri);
      return c.json({
        secret,
        formattedSecret: formatTotpSecretForDisplay(secret),
        otpauthUri,
        qrSvg,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/auth/2fa/setup/confirm", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (store.getTwoFactorStatus().enabled) {
        return c.json(
          { error: "Two-factor authentication is already enabled." },
          409,
        );
      }
      const body = ConfirmTwoFactorSetupInputSchema.parse(await c.req.json());
      const pendingSecret = store.getPendingTwoFactorSecret();
      if (!pendingSecret) {
        return c.json(
          {
            error:
              "Setup session expired or not started. Click Enable 2FA to generate a fresh QR code.",
          },
          409,
        );
      }
      const check = verifyTotpCode(pendingSecret, body.code);
      if (!check.valid || check.matchedStep === null) {
        return c.json(
          {
            error:
              "That 6-digit code did not match. Check your authenticator app and try again.",
          },
          400,
        );
      }
      const recoveryCodes = generateRecoveryCodes(8);
      const recoveryHashes = recoveryCodes.map((code) =>
        hashRecoveryCode(code),
      );
      const status = store.enableTwoFactor(
        pendingSecret,
        recoveryHashes,
        check.matchedStep,
      );
      store.bumpSessionVersion();
      const freshToken = sessions.createSessionToken();
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(freshToken, transport.isHttps),
      );
      store.recordAudit({
        actor: "user",
        action: "auth.2fa_enabled",
        summary: "Enabled two-factor authentication (TOTP) with 8 recovery codes",
        riskLevel: "high",
      });
      return c.json({ ok: true, recoveryCodes, status });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/auth/2fa/disable", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (!store.getTwoFactorStatus().enabled) {
        return c.json(
          { error: "Two-factor authentication is not enabled." },
          409,
        );
      }
      const body = DisableTwoFactorInputSchema.parse(await c.req.json());
      if (!(await store.verifyAdminPassphraseAsync(body.currentPassword))) {
        return c.json({ error: "Current password is incorrect." }, 401);
      }
      const check = store.verifyTwoFactorCode(body.code, {
        allowRecoveryCode: true,
      });
      if (!check.valid) {
        return c.json(
          {
            error:
              "Invalid 6-digit code or recovery code. Check your authenticator app and try again.",
          },
          401,
        );
      }
      store.disableTwoFactor();
      store.bumpSessionVersion();
      const freshToken = sessions.createSessionToken();
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(freshToken, transport.isHttps),
      );
      store.recordAudit({
        actor: "user",
        action: "auth.2fa_disabled",
        summary: "Disabled two-factor authentication and signed out older sessions",
        riskLevel: "high",
      });
      return c.json({ ok: true, status: store.getTwoFactorStatus() });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/auth/2fa/recovery-codes/regenerate", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (!store.getTwoFactorStatus().enabled) {
        return c.json(
          { error: "Two-factor authentication is not enabled." },
          409,
        );
      }
      const body = RegenerateRecoveryCodesInputSchema.parse(await c.req.json());
      if (!(await store.verifyAdminPassphraseAsync(body.currentPassword))) {
        return c.json({ error: "Current password is incorrect." }, 401);
      }
      const check = store.verifyTwoFactorCode(body.code, {
        allowRecoveryCode: false,
      });
      if (!check.valid) {
        return c.json(
          {
            error:
              "Invalid 6-digit authenticator code. Enter the current code from your authenticator app.",
          },
          401,
        );
      }
      const recoveryCodes = generateRecoveryCodes(8);
      const recoveryHashes = recoveryCodes.map((code) =>
        hashRecoveryCode(code),
      );
      const status = store.replaceTwoFactorRecoveryCodes(recoveryHashes);
      store.recordAudit({
        actor: "user",
        action: "auth.2fa_recovery_regenerated",
        summary: "Generated 8 new two-factor recovery codes (older codes invalidated)",
        riskLevel: "high",
      });
      return c.json({ ok: true, recoveryCodes, status });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // Step 2 of first-boot setup (applies directly to Caddy via Runtime Bridge!)
  app.post("/api/setup/domain", async (c) => {
    try {
      const body = SetupDomainInputSchema.parse(await c.req.json());
      const safeDomain = body.domain ? validateDomain(body.domain) : null;
      const acmeEmail = body.acmeEmail ?? null;

      // Apply to Caddy and validate+reload BEFORE persisting setup state!
      const applied = await bridge.routeCoreDomain({
        domain: safeDomain,
        acmeEmail,
      });

      const setup = store.updateSetupState({
        domain: applied.domain,
        acmeEmail: applied.acmeEmail,
        httpsActive: applied.httpsActive,
        tlsStatus: applied.tlsStatus,
        tlsError: applied.tlsError,
      });
      store.recordAudit({
        actor: "user",
        action: "setup.domain_updated",
        summary: applied.domain
          ? `Configured Caddy for ${applied.domain} (TLS status: ${applied.tlsStatus})`
          : "Cleared dashboard custom domain (reverted to local-only mode)",
        riskLevel: "medium",
      });
      return c.json({ ok: true, setup });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/setup/tls-recheck", async (c) => {
    try {
      const current = store.getSetupState();
      if (!current.domain) {
        return c.json({ ok: true, setup: current });
      }
      if (!bridge.checkCoreTls) {
        return c.json({ ok: true, setup: current });
      }
      const checked = await bridge.checkCoreTls(current.domain);
      const setup = store.updateSetupState({
        httpsActive: checked.httpsActive,
        tlsStatus: checked.tlsStatus,
        tlsError: checked.tlsError,
      });
      return c.json({ ok: true, setup });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/setup/apps-base-domain", async (c) => {
    try {
      const body = SetupAppsBaseDomainSchema.parse(await c.req.json());
      const safeBase = body.appsBaseDomain
        ? validateDomain(body.appsBaseDomain)
        : null;
      const setup = store.updateSetupState({ appsBaseDomain: safeBase });
      store.recordAudit({
        actor: "user",
        action: "setup.apps_base_domain_updated",
        summary: safeBase
          ? `Set default apps base domain to *.${safeBase}`
          : "Cleared default apps base domain",
        riskLevel: "low",
      });
      return c.json({ ok: true, setup });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/git/inspect", async (c) => {
    try {
      const body = InspectGitInputSchema.parse(await c.req.json());
      const inspect = await executor.inspectGitRepo(body);
      return c.json({ inspect });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/git/credentials", (c) => {
    return c.json({ credentials: store.listGitCredentials() });
  });

  app.post("/api/git/credentials", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }

    let rawToken = "";
    try {
      const body = CreateGitCredentialBodySchema.parse(await c.req.json());
      rawToken = body.token;
      const verified = await verifyGithubToken(rawToken, {
        apiBaseUrl: options.githubApiBaseUrl,
        fetchFn: options.githubFetchFn,
      });
      const label =
        body.label?.trim() ||
        (verified.accountLogin
          ? `GitHub (@${verified.accountLogin})`
          : "GitHub Token");
      const record = store.createGitCredential({
        provider: "github",
        label,
        token: rawToken,
        accountLogin: verified.accountLogin,
        ...(body.isDefault !== undefined ? { isDefault: body.isDefault } : {}),
      });
      store.recordAudit({
        actor: "user",
        action: "git.credential_added",
        summary: `Connected GitHub access token "${record.label}" (${record.tokenHint})`,
        riskLevel: "medium",
      });
      return c.json(
        {
          credential: record,
          accountLogin: verified.accountLogin,
          accessibleRepoCount: verified.accessibleRepoCount,
          warning: verified.warning,
        },
        201,
      );
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error: scrubTokenFromText(error, rawToken) }, status);
    }
  });

  app.post("/api/git/credentials/:id/default", (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    const id = c.req.param("id");
    const updated = store.setDefaultGitCredential(id);
    if (!updated) {
      return c.json({ error: "GitHub access token not found." }, 404);
    }
    store.recordAudit({
      actor: "user",
      action: "git.credential_default_updated",
      summary: `Set "${updated.label}" (${updated.tokenHint}) as default GitHub token`,
      riskLevel: "low",
    });
    return c.json({ ok: true, credential: updated });
  });

  app.post("/api/git/credentials/:id/test", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    const id = c.req.param("id");
    const secret = store.getGitCredentialSecretForRuntime(id);
    if (!secret) {
      return c.json({ error: "GitHub access token not found." }, 404);
    }
    try {
      const verified = await verifyGithubToken(secret.token, {
        apiBaseUrl: options.githubApiBaseUrl,
        fetchFn: options.githubFetchFn,
      });
      store.touchGitCredentialLastUsed(id);
      if (
        verified.accountLogin &&
        verified.accountLogin !== secret.record.accountLogin
      ) {
        store.updateGitCredentialMeta(id, {
          accountLogin: verified.accountLogin,
        });
      }
      const latest = store.getGitCredential(id)!;
      return c.json({
        ok: true,
        credential: latest,
        accountLogin: verified.accountLogin,
        accessibleRepoCount: verified.accessibleRepoCount,
        warning: verified.warning,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json(
        { error: scrubTokenFromText(error, secret.token) },
        status,
      );
    }
  });

  app.delete("/api/git/credentials/:id", (c) => {
    const id = c.req.param("id");
    const existing = store.getGitCredential(id);
    if (!existing) {
      return c.json({ error: "GitHub access token not found." }, 404);
    }
    store.deleteGitCredential(id);
    store.recordAudit({
      actor: "user",
      action: "git.credential_deleted",
      summary: `Removed GitHub access token "${existing.label}" (${existing.tokenHint})`,
      riskLevel: "medium",
    });
    return c.json({ ok: true });
  });

  app.get("/api/git/repos", async (c) => {
    try {
      const credentialId = c.req.query("credentialId")?.trim() || undefined;
      const query = c.req.query("query")?.trim() || undefined;
      const rawLimit = Number.parseInt(c.req.query("limit") ?? "50", 10);
      const limit = Number.isFinite(rawLimit)
        ? Math.min(Math.max(rawLimit, 1), 100)
        : 50;
      const result = await executor.listGithubRepos({
        ...(credentialId ? { credentialId } : {}),
        ...(query ? { query } : {}),
        limit,
      });
      return c.json(result);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/deployments", (c) => {
    const slug = c.req.query("slug")?.trim() || undefined;
    const rawLimit = Number.parseInt(c.req.query("limit") ?? "20", 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 100)
      : 20;
    const secretCache = new Map<string, string[]>();
    const deployments = store
      .listDeployments({
        ...(slug ? { slug } : {}),
        limit,
      })
      .map((d) => {
        let secrets = secretCache.get(d.slug);
        if (!secrets) {
          secrets = store.getAppSecretValuesForScrubbing(d.slug);
          secretCache.set(d.slug, secrets);
        }
        return scrubAppDeploymentRecord(d, secrets);
      });
    return c.json({ deployments });
  });

  app.get("/api/deployments/:id", (c) => {
    const deployment = store.getDeployment(c.req.param("id"));
    if (!deployment) {
      return c.json({ error: "Deployment not found." }, 404);
    }
    const appRecord = store.getApp(deployment.slug);
    const scrubbedDeployment = scrubAppDeploymentRecord(
      deployment,
      store.getAppSecretValuesForScrubbing(deployment.slug),
    );
    return c.json({
      deployment: scrubbedDeployment,
      app: appRecord,
      missingEnvKeys: executor.getMissingEnvKeys(deployment.slug, appRecord),
    });
  });

  // Coalesce concurrent in-flight host stats / status sync calls (0ms TTL — always live)
  let inFlightHostStats: ReturnType<RuntimeBridge["getHostStats"]> | null =
    null;
  const getCoalescedHostStats = () => {
    if (!inFlightHostStats) {
      inFlightHostStats = bridge.getHostStats().finally(() => {
        inFlightHostStats = null;
      });
    }
    return inFlightHostStats;
  };

  let inFlightStatusSync: ReturnType<typeof syncAppStatuses> | null = null;
  const getCoalescedAppStatuses = () => {
    if (!inFlightStatusSync) {
      inFlightStatusSync = syncAppStatuses(store, bridge).finally(() => {
        inFlightStatusSync = null;
      });
    }
    return inFlightStatusSync;
  };

  // Tab 1 — Overview
  app.get("/api/overview", async (c) => {
    try {
      const [hostStats, apps] = await Promise.all([
        getCoalescedHostStats(),
        getCoalescedAppStatuses(),
      ]);
      telemetryCollector.recordFromStats(hostStats);
      const { history: telemetryHistory } = telemetryCollector.getHistory(
        "1h",
        60,
      );
      const insights = analyzePerformanceInsights({
        metrics: hostStats.metrics,
        disk: hostStats.disk,
      });
      const pendingApprovals = store.countPendingApprovals();
      const activeMcpTokens = store.countActiveMcpTokens();
      return c.json({
        ...hostStats,
        telemetryHistory,
        insights,
        apps,
        pendingApprovals,
        activeMcpTokens,
        githubConnected: store.hasGitCredentials(),
        setup: store.getSetupState(),
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/metrics", async (c) => {
    try {
      const hostStats = await getCoalescedHostStats();
      telemetryCollector.recordFromStats(hostStats);
      const { history: telemetryHistory } = telemetryCollector.getHistory(
        "1h",
        60,
      );
      const insights = analyzePerformanceInsights({
        metrics: hostStats.metrics,
        disk: hostStats.disk,
      });
      // Light mode for Overview chart polls: same response shape, but skips
      // the full app list and the approval decrypt/execution-review pass
      // (~60% smaller payload, zero approval CPU per poll).
      if (c.req.query("light") === "1") {
        return c.json({
          ok: true,
          metrics: hostStats.metrics,
          disk: hostStats.disk,
          telemetryHistory,
          insights,
          pendingApprovals: store.countPendingApprovals(),
          apps: [],
          approvals: [],
        });
      }
      const apps = store.listApps();
      const { approvals: rawApprovals, pendingApprovals } =
        listApprovalsWithPending(store);
      const approvals = attachOwnerApprovalExecutionReviews(store, rawApprovals);
      return c.json({
        ...hostStats,
        telemetryHistory,
        insights,
        apps,
        approvals,
        pendingApprovals,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // Tab — Performance Monitor
  app.get("/api/performance", async (c) => {
    try {
      const rawRange = (c.req.query("range") ?? "1h").trim();
      const parsedRange = TelemetryRangeSchema.safeParse(rawRange);
      if (!parsedRange.success) {
        return c.json(
          { error: 'Invalid range. Use one of: "15m", "1h", "6h", "24h".' },
          400,
        );
      }
      const range = parsedRange.data;
      const perf = await getCoalescedHostPerformance(bridge);
      telemetryCollector.recordFromStats({
        metrics: perf.metrics,
        disk: perf.disk,
        ...(perf.filesystems ? { filesystems: perf.filesystems } : {}),
      });
      const { history, summary } = telemetryCollector.getHistory(range, 120);
      const insights = analyzePerformanceInsights({
        metrics: perf.metrics,
        disk: perf.disk,
        containers: perf.containers,
      });
      return c.json({
        ...perf,
        range,
        history,
        summary,
        insights,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // Read-only local capacity summary (served strictly from in-memory raw sampler + registry;
  // never spawns Docker commands or network fan-out)
  app.get("/api/capacity/summary", (c) => {
    const summary = buildLocalCapacitySummary({
      store,
      telemetryCollector,
      restartRecovery: executor.restartRecovery,
      isHeavyWorkActive,
      isSelfUpdating,
    });
    return c.json(summary);
  });

  const requireStepUpOwnerAuth = async (
    c: Context,
    params: {
      passphrase?: string | undefined;
      totpCode?: string | undefined;
    },
  ): Promise<{ ok: true } | { ok: false; status: ContentfulStatusCode; error: string }> => {
    if (!params.passphrase || !params.passphrase.trim()) {
      return {
        ok: false,
        status: 401,
        error: "Confirm your owner password to perform this security action.",
      };
    }
    if (!(await store.verifyAdminPassphraseAsync(params.passphrase))) {
      return { ok: false, status: 401, error: "Incorrect owner password." };
    }
    // Re-verify the owner session after async scrypt work so a session invalidated
    // (logout / password change / 2FA reset) mid-request cannot consume a TOTP code
    // or complete a privileged security action.
    if (!sessions.isAuthenticatedRequest(c)) {
      return {
        ok: false,
        status: 401,
        error: "Your session expired. Sign in again to continue.",
      };
    }
    if (store.getTwoFactorStatus().enabled) {
      if (!params.totpCode || !params.totpCode.trim()) {
        return {
          ok: false,
          status: 401,
          error: "Enter your 2FA code to confirm this security action.",
        };
      }
      const check = store.verifyTwoFactorCode(params.totpCode.trim(), {
        allowRecoveryCode: true,
      });
      if (!check.valid) {
        return { ok: false, status: 401, error: "Invalid 2FA verification code." };
      }
    }
    return { ok: true };
  };

  // Target-local capacity admission controls & crash reconciliation (PR 5, opt-in)
  app.get("/api/capacity/admission", (c) => {
    return c.json(admissionController.getStatus());
  });

  app.post("/api/capacity/admission", async (c) => {
    try {
      const body = z
        .object({
          enforced: z.boolean(),
          passphrase: z.string().min(1).max(256),
          totpCode: z.string().max(32).optional(),
        })
        .strict()
        .parse(await c.req.json());
      const stepUp = await requireStepUpOwnerAuth(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      return c.json(admissionController.setEnforced(body.enforced));
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/capacity/admission/reconcile", async (c) => {
    try {
      const result = await admissionController.reconcileOnStartup();
      return c.json({ ok: true, ...result, status: admissionController.getStatus() });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // ---------------------------------------------------------------------------
  // Multi-VPS Fleet Protocol (PR 3: Opt-in pairing, signed reports, key rotation)
  // ---------------------------------------------------------------------------

  const handleFleetError = (c: Context, err: unknown) => {
    if (err instanceof FleetServiceError) {
      if (err.retryAfterSeconds !== undefined) {
        c.header("Retry-After", String(err.retryAfterSeconds));
      }
      return c.json(
        { code: err.code, error: err.message },
        err.statusCode as ContentfulStatusCode,
      );
    }
    const { status, error } = handleError(err);
    return c.json({ error }, status);
  };

  // Member -> Hub signed ingress routes (4 KiB pre-auth limit enforced above)
  app.post("/api/fleet/ingress/pair-hello", async (c) => {
    try {
      const rawText = await c.req.text();
      const sourceKey =
        c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
      const result = fleetService.handlePairingHelloRaw(rawText, sourceKey);
      return c.json(result);
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/ingress/pair-activate", async (c) => {
    try {
      const rawText = await c.req.text();
      const responseJson = fleetService.handlePairingActivateRaw(rawText);
      return c.body(responseJson, 200, { "Content-Type": "application/json" });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/ingress/report", async (c) => {
    try {
      const rawText = await c.req.text();
      const sourceKey =
        c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
      const { status, responseJson } = fleetService.handleMemberReportRaw(
        rawText,
        sourceKey,
      );
      return c.body(responseJson, status as ContentfulStatusCode, {
        "Content-Type": "application/json",
      });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/ingress/rotate-key", async (c) => {
    try {
      const rawText = await c.req.text();
      const { status, responseJson } = fleetService.handleMemberKeyRotationRaw(rawText);
      return c.body(responseJson, status as ContentfulStatusCode, {
        "Content-Type": "application/json",
      });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/ingress/poll-proposals", async (c) => {
    try {
      const rawText = await c.req.text();
      const { status, responseJson } =
        fleetService.handleMemberPollProposalsRaw(rawText);
      return c.body(responseJson, status as ContentfulStatusCode, {
        "Content-Type": "application/json",
      });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/ingress/confirm-proposal", async (c) => {
    try {
      const rawText = await c.req.text();
      const { status, responseJson } =
        fleetService.handleMemberConfirmProposalRaw(rawText);
      return c.body(responseJson, status as ContentfulStatusCode, {
        "Content-Type": "application/json",
      });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/ingress/proposal-status", async (c) => {
    try {
      const rawText = await c.req.text();
      const { status, responseJson } =
        fleetService.handleMemberProposalStatusRaw(rawText);
      return c.body(responseJson, status as ContentfulStatusCode, {
        "Content-Type": "application/json",
      });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  // Owner-only fleet overview (read strictly from local SQLite cache, zero network fan-out)
  app.get("/api/fleet/status", (c) => {
    return c.json(fleetService.getStatusOverview());
  });

  // Unified servers list (this server + all non-revoked paired members, zero member traffic)
  app.get("/api/fleet/servers", (c) => {
    return c.json(fleetService.listServersOverview());
  });

  // Read-only placement advisor ("Find room"), computed 100% from hub local cache
  app.post("/api/fleet/recommend", async (c) => {
    try {
      const workload = ProposedWorkloadInputSchema.parse(await c.req.json());
      return c.json(fleetService.recommendPlacement(workload));
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/local/pause", (c) => {
    store.setSetting(FLEET_PLACEMENT_PAUSED_SETTING, true);
    return c.json({ paused: true });
  });

  app.post("/api/fleet/local/resume", (c) => {
    store.setSetting(FLEET_PLACEMENT_PAUSED_SETTING, false);
    return c.json({ paused: false });
  });

  app.patch("/api/fleet/members/:serverId", async (c) => {
    try {
      const body = z
        .object({
          label: z.string().trim().min(1).max(64).optional(),
          dashboardOrigin: z.string().min(8).max(255).optional(),
          allowApprovedPrivateEndpoint: z.boolean().optional(),
        })
        .parse(await c.req.json());
      const validatedOrigin =
        body.dashboardOrigin !== undefined
          ? validateFleetOrigin(body.dashboardOrigin, {
              allowTailscaleCgnat: true,
              allowApprovedPrivateEndpoint: body.allowApprovedPrivateEndpoint === true,
            })
          : undefined;
      const member = store.fleet.updateMemberOwnerMeta(c.req.param("serverId"), {
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(validatedOrigin !== undefined ? { dashboardOrigin: validatedOrigin } : {}),
      });
      if (!member) return c.json({ error: "Fleet member not found." }, 404);
      return c.json({ member });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  // Owner-only Hub controls (requireOwner + CSRF + step-up auth)
  app.post("/api/fleet/hub/enable", async (c) => {
    try {
      const body = z
        .object({
          hubOrigin: z.string().min(8).max(255),
          allowApprovedPrivateEndpoint: z.boolean().optional(),
          passphrase: z.string().min(1).max(256),
          totpCode: z.string().max(32).optional(),
        })
        .parse(await c.req.json());
      const stepUp = await requireStepUpOwnerAuth(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      const res = fleetService.enableHub(body.hubOrigin, {
        allowApprovedPrivateEndpoint: body.allowApprovedPrivateEndpoint === true,
      });
      return c.json(res);
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/invites", async (c) => {
    try {
      const body = z
        .object({
          label: z.string().min(1).max(64),
          dashboardOrigin: z.string().min(8).max(255),
          allowApprovedPrivateEndpoint: z.boolean().optional(),
          passphrase: z.string().min(1).max(256),
          totpCode: z.string().max(32).optional(),
        })
        .parse(await c.req.json());
      const stepUp = await requireStepUpOwnerAuth(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      const created = fleetService.createPairingInvite({
        label: body.label,
        dashboardOrigin: body.dashboardOrigin,
        allowApprovedPrivateEndpoint: body.allowApprovedPrivateEndpoint === true,
      });
      return c.json({
        inviteId: created.invite.id,
        inviteCode: created.inviteCode,
        hubOrigin: created.hubOrigin,
        hubPublicKey: created.hubPublicKey,
        expiresAt: created.invite.expiresAt,
      });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/invites/:id/confirm", async (c) => {
    try {
      const body = z
        .object({
          passphrase: z.string().min(1).max(256),
          totpCode: z.string().max(32).optional(),
        })
        .parse(await c.req.json());
      const stepUp = await requireStepUpOwnerAuth(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      const member = fleetService.confirmPairingOnHub(c.req.param("id"));
      return c.json({ member });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/members/:serverId/pause", async (c) => {
    try {
      const member = store.fleet.updateMemberOwnerMeta(c.req.param("serverId"), {
        status: "paused",
      });
      if (!member) return c.json({ error: "Fleet member not found." }, 404);
      return c.json({ member });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/members/:serverId/resume", async (c) => {
    try {
      const member = store.fleet.updateMemberOwnerMeta(c.req.param("serverId"), {
        status: "active",
      });
      if (!member) return c.json({ error: "Fleet member not found." }, 404);
      return c.json({ member });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/members/:serverId/revoke", async (c) => {
    try {
      const body = z
        .object({
          passphrase: z.string().min(1).max(256),
          totpCode: z.string().max(32).optional(),
        })
        .parse(await c.req.json());
      const stepUp = await requireStepUpOwnerAuth(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      const member = fleetService.revokeMemberOnHub(c.req.param("serverId"));
      return c.json({ member });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  // Owner-only Fleet AI Grant controls (PR 6: expiring, explicit server/app grants)
  app.get("/api/fleet/grants", (c) => {
    try {
      return c.json(fleetService.listFleetGrants());
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/grants", async (c) => {
    try {
      const body = z
        .object({
          tokenId: z.string().trim().min(1).max(128),
          label: z.string().trim().min(1).max(80).default("Fleet access grant"),
          serverReadIds: z
            .array(FleetServerIdSchema)
            .max(FLEET_GRANT_MAX_SERVERS)
            .default([]),
          appTargets: z
            .array(FleetGrantAppTargetSchema)
            .max(FLEET_GRANT_MAX_APP_TARGETS)
            .default([]),
          expiresInHours: z
            .number()
            .finite()
            .min(FLEET_GRANT_MIN_TTL_HOURS)
            .max(FLEET_GRANT_MAX_TTL_HOURS)
            .default(24),
          canProposeRestarts: z.boolean().optional(),
          passphrase: z.string().min(1).max(256),
          totpCode: z.string().max(32).optional(),
        })
        .strict()
        .parse(await c.req.json());
      const stepUp = await requireStepUpOwnerAuth(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      const grant = fleetService.createFleetGrant({
        tokenId: body.tokenId,
        label: body.label,
        serverReadIds: body.serverReadIds,
        appTargets: body.appTargets,
        ...(body.canProposeRestarts !== undefined
          ? { canProposeRestarts: body.canProposeRestarts }
          : {}),
        expiresInHours: body.expiresInHours,
      });
      store.recordAudit({
        actor: "user",
        action: "fleet.grant_created",
        summary: `Granted fleet AI access "${grant.label}" (${grant.serverReadIds.length} server read, ${grant.appTargets.length} app target, expires ${grant.expiresAt}).`,
        riskLevel: "medium",
      });
      return c.json({ grant }, 201);
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/grants/:id/revoke", (c) => {
    try {
      const grant = fleetService.revokeFleetGrant(c.req.param("id"));
      store.recordAudit({
        actor: "user",
        action: "fleet.grant_revoked",
        summary: `Revoked fleet AI grant "${grant.label}" (${grant.id}).`,
        riskLevel: "low",
      });
      return c.json({ grant });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  // Owner-only Member controls (requireOwner + CSRF + step-up auth)
  app.post("/api/fleet/member/pair", async (c) => {
    try {
      const body = z
        .object({
          hubOrigin: z.string().min(8).max(255),
          inviteId: z.string().min(8).max(64),
          inviteCode: z.string().min(16).max(128),
          allowApprovedPrivateEndpoint: z.boolean().optional(),
          passphrase: z.string().min(1).max(256),
          totpCode: z.string().max(32).optional(),
        })
        .parse(await c.req.json());
      const stepUp = await requireStepUpOwnerAuth(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      const result = await fleetService.initiatePairingOnMember({
        hubOrigin: body.hubOrigin,
        inviteId: body.inviteId,
        inviteCode: body.inviteCode,
        allowApprovedPrivateEndpoint: body.allowApprovedPrivateEndpoint === true,
      });
      return c.json({ sasCode: result.sasCode, status: result.link.status });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/member/confirm", async (c) => {
    try {
      const body = z
        .object({
          passphrase: z.string().min(1).max(256),
          totpCode: z.string().max(32).optional(),
        })
        .parse(await c.req.json());
      const stepUp = await requireStepUpOwnerAuth(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      const link = await fleetService.confirmPairingOnMember();
      if (link.status === "active") {
        fleetService.startMemberReporter();
      }
      return c.json({ status: link.status, pairingGeneration: link.pairingGeneration });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/member/rotate-key", async (c) => {
    try {
      const body = z
        .object({
          passphrase: z.string().min(1).max(256),
          totpCode: z.string().max(32).optional(),
        })
        .parse(await c.req.json());
      const stepUp = await requireStepUpOwnerAuth(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      const res = await fleetService.rotateOwnLinkKey();
      return c.json({
        status: res.link.status,
        pairingGeneration: res.link.pairingGeneration,
      });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/member/revoke", async (c) => {
    try {
      const body = z
        .object({
          passphrase: z.string().min(1).max(256),
          totpCode: z.string().max(32).optional(),
        })
        .parse(await c.req.json());
      const stepUp = await requireStepUpOwnerAuth(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      const link = fleetService.revokeHubLinkOnMember();
      return c.json({ status: link?.status ?? "revoked" });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  // Hub-side Owner Proposal controls (PR 7: restart_app ONLY)
  app.get("/api/fleet/proposals", (c) => {
    try {
      const serverId = c.req.query("serverId")?.trim() || undefined;
      return c.json({
        proposals: fleetService.listHubProposalsForOwner(serverId),
      });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/proposals/restart", async (c) => {
    try {
      const body = z
        .object({
          serverId: FleetServerIdSchema,
          slug: z.string().trim().min(1).max(63),
        })
        .strict()
        .parse(await c.req.json());
      const proposal = fleetService.createRestartProposal({
        serverId: body.serverId,
        slug: body.slug,
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      store.recordAudit({
        actor: "user",
        action: "fleet.proposal_created",
        summary: `Proposed restart of "${proposal.slug}" on server ${proposal.serverId} (${proposal.operationId}).`,
        riskLevel: "low",
      });
      return c.json({ proposal }, 201);
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  // Member-side Local Approval & Kill-Switch controls (PR 7)
  app.get("/api/fleet/member/proposals", (c) => {
    try {
      return c.json(fleetService.listMemberProposalsForOwner());
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/member/proposal-policy", async (c) => {
    try {
      const body = z
        .object({
          allowRemoteProposals: z.boolean(),
          allowedSlugs: z.array(z.string().trim().min(1).max(63)).max(100).optional(),
          passphrase: z.string().min(1).max(256).optional(),
          totpCode: z.string().max(32).optional(),
        })
        .strict()
        .parse(await c.req.json());

      // Turning OFF remote proposals (kill switch) is one-click (session + CSRF);
      // turning ON or editing allowlist requires step-up owner password (+2FA if enabled).
      if (body.allowRemoteProposals || body.allowedSlugs !== undefined) {
        if (!body.passphrase) {
          return c.json(
            {
              error:
                "Confirm your owner password to enable or configure remote proposals.",
            },
            403,
          );
        }
        const stepUp = await requireStepUpOwnerAuth(c, {
          passphrase: body.passphrase,
          totpCode: body.totpCode,
        });
        if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      }

      const policy = fleetService.updateMemberProposalPolicy({
        allowRemoteProposals: body.allowRemoteProposals,
        ...(body.allowedSlugs !== undefined
          ? { allowedSlugs: body.allowedSlugs }
          : {}),
      });
      store.recordAudit({
        actor: "user",
        action: body.allowRemoteProposals
          ? "fleet.remote_proposals_enabled"
          : "fleet.remote_proposals_paused",
        summary: body.allowRemoteProposals
          ? `Enabled locally approved remote restart proposals (${policy.allowedSlugs.length > 0 ? `allowlist: ${policy.allowedSlugs.join(", ")}` : "none allowlisted — blocks all apps"}).`
          : "Paused remote restart proposals on this server.",
        riskLevel: body.allowRemoteProposals ? "medium" : "low",
      });
      return c.json({ policy });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/member/proposals/:operationId/approve", async (c) => {
    try {
      const operationId = c.req.param("operationId");
      const proposal = await fleetService.approveMemberProposal(
        operationId,
        executor,
      );
      store.recordAudit({
        actor: "user",
        action: "fleet.proposal_approved",
        targetSlug: proposal.slug,
        summary: `Approved remote restart proposal ${proposal.operationId} for "${proposal.slug}" (outcome: ${proposal.status}).`,
        riskLevel: "low",
      });
      return c.json({ proposal });
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  app.post("/api/fleet/member/proposals/:operationId/reject", async (c) => {
    try {
      const operationId = c.req.param("operationId");
      const res = await fleetService.rejectMemberProposal(operationId);
      store.recordAudit({
        actor: "user",
        action: "fleet.proposal_rejected",
        targetSlug: res.proposal.slug,
        summary: `Rejected remote restart proposal ${res.proposal.operationId} for "${res.proposal.slug}" (consecutive rejections: ${res.consecutiveRejections}).`,
        riskLevel: "low",
      });
      return c.json(res);
    } catch (err) {
      return handleFleetError(c, err);
    }
  });

  // Tab 2 — Apps
  app.get("/api/apps", async (c) => {
    const apps = await getCoalescedAppStatuses();
    return c.json({ apps });
  });

  app.post("/api/apps", async (c) => {
    try {
      const body = DeployAppInputSchema.parse(await c.req.json());
      const runAsync = c.req.query("async") === "true";
      if (runAsync) {
        const started = await executor.startDeployApp(body, "user", {
          waitMs: 0,
        });
        return c.json(started, 202);
      }
      const result = await executor.deployApp(body, "user");
      return c.json(result, 201);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/apps/:slug", (c) => {
    const appRecord = store.getApp(c.req.param("slug"));
    if (!appRecord) {
      return c.json({ error: "App not found." }, 404);
    }
    return c.json({
      app: appRecord,
      envVars: store.listAppEnvVars(appRecord.slug),
      envRequest: store.getAppEnvRequest(appRecord.slug),
    });
  });

  app.post("/api/apps/:slug/start", async (c) => {
    try {
      const updated = await executor.lifecycleApp(
        c.req.param("slug"),
        "start",
        "user",
      );
      return c.json({ app: updated });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/stop", async (c) => {
    try {
      const updated = await executor.lifecycleApp(
        c.req.param("slug"),
        "stop",
        "user",
      );
      return c.json({ app: updated });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/restart", async (c) => {
    try {
      const updated = await executor.lifecycleApp(
        c.req.param("slug"),
        "restart",
        "user",
      );
      return c.json({ app: updated });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/rebuild", async (c) => {
    try {
      const runAsync = c.req.query("async") === "true";
      if (runAsync) {
        const started = await executor.startRebuildApp(
          c.req.param("slug"),
          "user",
          { waitMs: 0 },
        );
        return c.json(started, 202);
      }
      const updated = await executor.rebuildApp(c.req.param("slug"), "user");
      return c.json({ app: updated });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.patch("/api/apps/:slug", async (c) => {
    try {
      const body = UpdateAppSettingsInputSchema.parse(await c.req.json());
      const res = await executor.updateAppSettings(
        c.req.param("slug"),
        body,
        "user",
      );
      return c.json(res);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // Owner-only (requireOwner on /api/apps/*): mints a one-time T3 Code pairing link.
  // Never exposed over MCP; the credential is shown once in the dashboard and not stored.
  app.post("/api/apps/:slug/t3-pairing-link", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      const raw = (await c.req.json().catch(() => ({}))) as { ttlMinutes?: unknown };
      const ttlMinutes =
        typeof raw.ttlMinutes === "number" && Number.isFinite(raw.ttlMinutes)
          ? raw.ttlMinutes
          : undefined;
      const res = await executor.createT3PairingLink(c.req.param("slug"), {
        ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
      });
      return c.json(res);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/rollback", async (c) => {
    try {
      const res = await executor.rollbackApp(c.req.param("slug"), "user");
      return c.json(res);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/webhook", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      const slug = validateAppSlug(c.req.param("slug"));
      const existing = store.getApp(slug);
      if (!existing) {
        return c.json({ error: `App "${slug}" not found.` }, 404);
      }
      const { app: updated, rawSecret } = store.enableAppWebhook(slug);
      const setup = store.getSetupState();
      const publicDomainReady = Boolean(
        setup.domain && setup.httpsActive && setup.tlsStatus === "active",
      );
      const baseHost =
        setup.domain ||
        getRequestHost(c, trustProxy) ||
        "vps.yourdomain.com";
      const webhookUrl = `https://${baseHost}/api/webhooks/github/${slug}`;
      store.recordAudit({
        actor: "user",
        action: "app.webhook_enabled",
        targetSlug: slug,
        summary: `Enabled GitHub push auto-deploy webhook for "${slug}"`,
        riskLevel: "medium",
      });
      return c.json({
        app: updated,
        webhookUrl,
        rawSecret,
        branch: updated.gitBranch ?? "default",
        publicDomainReady,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.delete("/api/apps/:slug/webhook", (c) => {
    try {
      const slug = validateAppSlug(c.req.param("slug"));
      const updated = store.disableAppWebhook(slug);
      if (!updated) {
        return c.json({ error: `App "${slug}" not found.` }, 404);
      }
      store.recordAudit({
        actor: "user",
        action: "app.webhook_disabled",
        targetSlug: slug,
        summary: `Disabled GitHub push auto-deploy webhook for "${slug}"`,
        riskLevel: "low",
      });
      return c.json({ app: updated });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/backup", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    let backupHoldId: string | null = null;
    let backupActiveIncremented = false;
    let backupFinalized = false;
    const finalizeBackupHold = (outcome: "success" | "failure", slugForHold: string) => {
      if (backupFinalized) return;
      backupFinalized = true;
      if (backupActiveIncremented) {
        backupActiveIncremented = false;
        manualBackupDownloadsActive = Math.max(0, manualBackupDownloadsActive - 1);
      }
      if (backupHoldId) {
        const holdId = backupHoldId;
        backupHoldId = null;
        if (outcome === "success") {
          admissionController.settleAfterSuccess(
            holdId,
            `Settled dashboard backup download for "${slugForHold}".`,
          );
        } else {
          void admissionController
            .releaseAfterFailure(holdId, {
              slug: slugForHold,
              existedBefore: true,
              detail: `Released dashboard backup download hold for "${slugForHold}" after failure.`,
            })
            .catch(() => {});
        }
      }
    };
    let slug = "";
    try {
      slug = validateAppSlug(c.req.param("slug"));
      if (!store.getApp(slug)) {
        return c.json({ error: `App "${slug}" not found.` }, 404);
      }
      if (
        !bridge.downloadAppBackup &&
        !bridge.downloadAppBackupStream
      ) {
        return c.json(
          {
            error:
              "The host Runtime Bridge needs a one-time update before dashboard backups can run.",
          },
          501,
        );
      }
      if (admissionController.isEnforced()) {
        const acquired = await admissionController.acquireAdmission({
          slug,
          action: "backup",
          additionalCpuMcpu: 0,
          additionalMemoryMb: 0,
          diskRequirements: [
            { role: "backup_staging", peakGrowthMb: 256, peakInodes: 500 },
          ],
          requiresHeavyWork: true,
        });
        backupHoldId = acquired.hold?.id ?? null;
        if (backupHoldId) {
          await admissionController.dispatchHoldWithPressureRecheck(
            backupHoldId,
            null,
          );
        }
      }
      manualBackupDownloadsActive += 1;
      backupActiveIncremented = true;

      // Prefer the streaming bridge download (flat ~64 KB RAM); the buffered
      // method stays as a fallback for older bridges and test stubs.
      const reqSignal = c.req.raw.signal;
      const streamed = bridge.downloadAppBackupStream
        ? await bridge.downloadAppBackupStream(slug, { signal: reqSignal })
        : null;
      if (streamed) {
        // Pre-reads the first chunk so a bridge failure before any data
        // becomes a proper error status instead of a fake `200` empty body.
        const response = await createSafeStreamedBackupResponse(
          streamed,
          reqSignal,
          () => finalizeBackupHold("success", slug),
        );
        try {
          store.recordAudit({
            actor: "user",
            action: "app.backup_downloaded",
            targetSlug: slug,
            summary: `Downloaded backup archive for "${slug}" (${streamed.filename}, excludes secrets)`,
            riskLevel: "medium",
          });
        } catch (auditErr) {
          await response.body?.cancel(auditErr).catch(() => {});
          finalizeBackupHold("failure", slug);
          throw auditErr;
        }
        return response;
      }
      const bak = await bridge.downloadAppBackup!(slug);
      store.recordAudit({
        actor: "user",
        action: "app.backup_downloaded",
        targetSlug: slug,
        summary: `Downloaded backup archive for "${slug}" (${bak.filename}, excludes secrets)`,
        riskLevel: "medium",
      });
      finalizeBackupHold("success", slug);
      return c.body(Buffer.from(bak.bytes), 200, {
        "Content-Type": bak.contentType,
        "Content-Disposition": `attachment; filename="${bak.filename}"`,
        "X-VPSAgent-Backup-Filename": bak.filename,
        "Cache-Control": "no-store",
      });
    } catch (err) {
      finalizeBackupHold("failure", slug || "unknown");
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.delete("/api/apps/:slug", async (c) => {
    try {
      const removeFiles = c.req.query("removeFiles") !== "false";
      const res = await executor.deleteApp(
        c.req.param("slug"),
        removeFiles,
        "user",
      );
      return c.json(res);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/apps/:slug/logs", async (c) => {
    try {
      const rawTail = Number.parseInt(c.req.query("tail") ?? "100", 10);
      const tail = Number.isFinite(rawTail)
        ? Math.min(Math.max(rawTail, 1), 500)
        : 100;
      const slug = c.req.param("slug");
      const detailed = bridge.getLogsDetailed
        ? await bridge.getLogsDetailed(slug, tail)
        : { slug, lines: await bridge.getLogs(slug, tail), truncated: false };
      const appSecrets = store.getAppSecretValuesForScrubbing(slug);
      return c.json({
        ...detailed,
        lines: scrubAppLogLines(detailed.lines, appSecrets),
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/apps/:slug/inspect", async (c) => {
    try {
      const slug = c.req.param("slug");
      const appRecord = store.getApp(slug);
      const rawInspect = await bridge.inspectWorkload(slug, {
        probeHttp:
          c.req.query("probe") === "false"
            ? false
            : (appRecord?.probeHttp ?? true),
        internalPort: appRecord?.internalPort ?? 8080,
        probePath: appRecord?.probePath ?? "/",
      });
      const inspect = scrubAppInspectResult(
        rawInspect,
        store.getAppSecretValuesForScrubbing(slug),
      );
      return c.json({ inspect });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/apps/:slug/self-healing", (c) => {
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    return c.json({ selfHealing: store.selfHealing.get(slug) });
  });

  app.put("/api/apps/:slug/self-healing", async (c) => {
    const input = z.object({ enabled: z.boolean() }).strict().safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "Set enabled to true or false." }, 400);
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    const { enabled } = input.data;
    const selfHealing = store.selfHealing.setEnabled(slug, enabled);
    store.recordAudit({
      actor: "user",
      action: "set_self_healing",
      targetSlug: slug,
      summary: `${enabled ? "Enabled" : "Disabled"} self-healing for "${slug}".`,
      riskLevel: "medium",
    });
    return c.json({ selfHealing });
  });

  app.put("/api/apps/:slug/domain", async (c) => {
    try {
      const body = SetAppDomainBodySchema.parse(await c.req.json());
      const updated = await executor.setAppDomain(
        c.req.param("slug"),
        body.domain,
        "user",
      );
      return c.json({ app: updated });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/apps/:slug/env", (c) => {
    const slug = c.req.param("slug");
    const appRecord = store.getApp(slug);
    if (!appRecord) {
      return c.json({ error: "App not found." }, 404);
    }
    return c.json({
      envVars: store.listAppEnvVars(slug),
      missingEnvKeys: executor.getMissingEnvKeys(slug, appRecord),
      envRequest: store.getAppEnvRequest(slug),
    });
  });

  app.put("/api/apps/:slug/env", async (c) => {
    try {
      const slug = c.req.param("slug");
      const body = UpdateAppEnvInputSchema.parse(await c.req.json());
      const updated = await executor.updateAppEnv(slug, body, "user");
      const changedKeys = [
        ...body.vars.map((v) => v.key),
        ...body.deleteKeys,
      ];
      const changedBuildTimeKeys = Array.from(
        new Set(changedKeys.filter((k) => isBuildTimePublicEnvKey(k))),
      );
      const needsRebuild =
        updated.sourceType === "git" && changedBuildTimeKeys.length > 0;
      return c.json({
        app: updated,
        envVars: store.listAppEnvVars(slug),
        missingEnvKeys: executor.getMissingEnvKeys(slug, updated),
        envRequest: store.getAppEnvRequest(slug),
        needsRebuild,
        changedBuildTimeKeys,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.delete("/api/apps/:slug/env/:key", async (c) => {
    try {
      const slug = c.req.param("slug");
      const key = c.req.param("key");
      const updated = await executor.updateAppEnv(
        slug,
        { vars: [], deleteKeys: [key] },
        "user",
      );
      const changedBuildTimeKeys = isBuildTimePublicEnvKey(key) ? [key] : [];
      const needsRebuild =
        updated.sourceType === "git" && changedBuildTimeKeys.length > 0;
      return c.json({
        app: updated,
        envVars: store.listAppEnvVars(slug),
        missingEnvKeys: executor.getMissingEnvKeys(slug, updated),
        envRequest: store.getAppEnvRequest(slug),
        needsRebuild,
        changedBuildTimeKeys,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.patch("/api/apps/:slug/env/:key/visibility", async (c) => {
    try {
      const slug = c.req.param("slug");
      const key = c.req.param("key");
      const { isSecret } = z
        .object({ isSecret: z.boolean() })
        .parse(await c.req.json());
      const { app: appRecord, needsRebuild, changedBuildTimeKeys } =
        await executor.setAppEnvVisibility(slug, key, isSecret, "user");
      return c.json({
        app: appRecord,
        envVars: store.listAppEnvVars(slug),
        missingEnvKeys: executor.getMissingEnvKeys(slug),
        envRequest: store.getAppEnvRequest(slug),
        needsRebuild,
        changedBuildTimeKeys,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.delete("/api/apps/:slug/env-request", (c) => {
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) {
      return c.json({ error: "App not found." }, 404);
    }
    store.clearAppEnvRequest(slug);
    return c.json({ ok: true, envRequest: null });
  });

  // Temporary Preview Links
  app.get("/api/apps/:slug/previews", (c) => {
    try {
      const slug = validateAppSlug(c.req.param("slug"));
      if (!store.getApp(slug)) {
        return c.json({ error: "App not found." }, 404);
      }
      return c.json({ previews: store.listPreviewsForApp(slug) });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/previews", async (c) => {
    try {
      const parentSlug = validateAppSlug(c.req.param("slug"));
      const raw = (await c.req.json()) as Record<string, unknown>;
      const input = CreatePreviewInputSchema.parse({
        ...raw,
        parentSlug,
      });
      const res = await executor.createPreview(input, "user");
      const secrets = store.getAppSecretValuesForScrubbing(res.app.slug);
      return c.json(
        {
          ok: true,
          app: res.app,
          deployment: scrubAppDeploymentRecord(res.deployment, secrets),
        },
        201,
      );
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/preview/extend", async (c) => {
    try {
      const slug = validateAppSlug(c.req.param("slug"));
      const raw = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const input = ExtendPreviewInputSchema.parse({
        slug,
        ttlHours: raw.ttlHours ?? 24,
      });
      const appRecord = executor.extendPreview(
        input.slug,
        input.ttlHours,
        "user",
      );
      return c.json({ ok: true, app: appRecord });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/preview/promote", async (c) => {
    try {
      const slug = validateAppSlug(c.req.param("slug"));
      const raw = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const input = PromotePreviewInputSchema.parse({
        slug,
        deletePreviewAfter: raw.deletePreviewAfter === true,
      });
      const res = await executor.promotePreview(
        input.slug,
        { deletePreviewAfter: input.deletePreviewAfter },
        "user",
      );
      return c.json(res);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // Tab 3 — Approvals & History
  app.get("/api/approvals", (c) => {
    const rawStatus = c.req.query("status");
    const status =
      rawStatus &&
      ["pending", "approved", "rejected", "executed", "failed"].includes(
        rawStatus,
      )
        ? (rawStatus as
            | "pending"
            | "approved"
            | "rejected"
            | "executed"
            | "failed")
        : undefined;
    const rawApprovals = status
      ? store.listApprovals({ status, limit: 100 })
      : listApprovalsWithPending(store).approvals;
    const approvals = attachOwnerApprovalExecutionReviews(store, rawApprovals);
    return c.json({
      approvals,
      pendingApprovals: store.countPendingApprovals(),
    });
  });

  app.post("/api/approvals/:id/approve", async (c) => {
    try {
      const id = c.req.param("id");
      let note: string | undefined;
      let asyncDeploy = c.req.query("async") === "true";
      let expectedPayloadSha256: string | undefined;
      const rawBody = await c.req.text();
      if (rawBody.trim().length > 0) {
        let jsonBody: unknown;
        try {
          jsonBody = JSON.parse(rawBody);
        } catch {
          return c.json({ error: "Invalid JSON body." }, 400);
        }
        const parsed = DecisionBodySchema.parse(jsonBody);
        note = parsed.note;
        if (parsed.async) {
          asyncDeploy = true;
        }
        expectedPayloadSha256 = parsed.expectedPayloadSha256;
      }

      const decided = store.decideApproval(
        id,
        "approved",
        "owner",
        note,
        expectedPayloadSha256 ? { expectedPayloadSha256 } : undefined,
      );
      if (!decided) {
        return c.json({ error: "Approval request not found." }, 404);
      }

      store.recordAudit({
        actor: "user",
        actorTokenId: decided.tokenId,
        action: "approval.approved",
        targetSlug: decided.targetSlug,
        summary: `Approved ${decided.action} (${decided.id}) requested by ${decided.requestedBy}`,
        riskLevel: decided.riskLevel,
      });

      const execution = await executor.executeApprovedRequest(id, {
        asyncDeploy,
        ...(expectedPayloadSha256 ? { expectedPayloadSha256 } : {}),
      });
      const finalRecord = store.getApproval(id);
      return c.json(
        {
          ok: execution.ok,
          approval: finalRecord,
          summary: execution.summary,
          ...(execution.deployment ? { deployment: execution.deployment } : {}),
          ...(execution.ok ? {} : { error: execution.summary }),
        },
        execution.ok ? 200 : 502,
      );
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/approvals/:id/reject", async (c) => {
    try {
      const id = c.req.param("id");
      let note: string | undefined;
      try {
        const parsed = DecisionBodySchema.parse(await c.req.json());
        note = parsed.note;
      } catch {
        // Optional body
      }

      const decided = store.decideApproval(id, "rejected", "owner", note);
      if (!decided) {
        return c.json({ error: "Approval request not found." }, 404);
      }
      store.recordAudit({
        actor: "user",
        actorTokenId: decided.tokenId,
        action: "approval.rejected",
        targetSlug: decided.targetSlug,
        summary: `Rejected ${decided.action} (${decided.id}) requested by ${decided.requestedBy}`,
        riskLevel: "low",
      });
      return c.json({ ok: true, approval: decided });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/audit", (c) => {
    const query = c.req.query("query")?.trim() || undefined;
    const targetSlug = c.req.query("targetSlug")?.trim() || undefined;
    const rawLimit = Number.parseInt(c.req.query("limit") ?? "100", 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 500)
      : 100;
    const events = store.listAuditEvents({
      limit,
      ...(query ? { query } : {}),
      ...(targetSlug ? { targetSlug } : {}),
    });
    return c.json({ events });
  });

  // Tab 4 — AI Keys & Settings (creating raw keys requires HTTPS or genuine local loopback)
  app.get("/api/mcp/tokens", async (c) => {
    const hostAdminEnabled = await isHostAdminEnabled(bridge);
    return c.json({
      tokens: store.listMcpTokens(),
      hostAdminEnabled,
      serverNow: new Date().toISOString(),
    });
  });

  app.post("/api/mcp/tokens", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    try {
      const input = CreateMcpTokenInputSchema.parse(await c.req.json());
      if (input.scope === "host-admin" && !(await isHostAdminEnabled(bridge))) {
        return c.json(
          {
            error: `Cannot create a "Full admin (root)" access key because ${buildHostAdminDisabledError()}`,
          },
          403,
        );
      }
      const { record, rawToken } = store.createMcpToken(input);
      store.recordAudit({
        actor: "user",
        actorTokenId: record.id,
        action: "mcp.token_created",
        summary: `Created ${record.scope} AI pass "${record.name}" (${record.tokenPrefix}...)${record.expiresAt ? `, expires ${record.expiresAt}` : ""}`,
        riskLevel:
          record.scope === "host-admin" || record.scope === "auto-approve"
            ? "high"
            : "medium",
      });
      return c.json({ token: record, rawToken }, 201);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.delete("/api/mcp/tokens/:id", (c) => {
    const id = c.req.param("id");
    const revoked = store.revokeMcpToken(id);
    if (!revoked) {
      return c.json({ error: "Token not found, expired or already revoked." }, 404);
    }
    store.recordAudit({
      actor: "user",
      actorTokenId: id,
      action: "mcp.token_revoked",
      summary: `Revoked AI pass (${id})`,
      riskLevel: "medium",
    });
    return c.json({ ok: true });
  });

  app.get("/api/mcp/snippets", (c) => {
    const setup = store.getSetupState();
    const domainHttpsReady = Boolean(
      setup.domain && setup.httpsActive && setup.tlsStatus === "active",
    );
    const tailscaleHttpsReady = Boolean(
      setup.tailscaleDomain && setup.tailscaleServeEnabled,
    );
    const domainMcpUrl = setup.domain ? `https://${setup.domain}/mcp` : null;
    const tailscaleMcpUrl = tailscaleHttpsReady
      ? `https://${setup.tailscaleDomain}/mcp`
      : null;
    const primarySource: "domain" | "tailscale" | "local" = domainHttpsReady
      ? "domain"
      : tailscaleHttpsReady
        ? "tailscale"
        : "local";
    const httpsReady = domainHttpsReady || tailscaleHttpsReady;
    const host = getRequestHost(c, trustProxy) || "localhost:3002";
    const mcpUrl = domainHttpsReady
      ? domainMcpUrl!
      : tailscaleHttpsReady
        ? tailscaleMcpUrl!
        : `http://${host}/mcp`;
    return c.json({
      ...buildMcpSetupSnippets(mcpUrl, httpsReady),
      primarySource,
      customDomain: domainMcpUrl
        ? {
            url: domainMcpUrl,
            httpsReady: domainHttpsReady,
            snippets: buildMcpSetupSnippets(domainMcpUrl, domainHttpsReady),
          }
        : null,
      tailscale: tailscaleMcpUrl
        ? {
            url: tailscaleMcpUrl,
            httpsReady: true,
            snippets: buildMcpSetupSnippets(tailscaleMcpUrl, true),
          }
        : null,
    });
  });

  app.post("/api/mcp/test", async (c) => {
    const setup = store.getSetupState();
    const domainHttpsReady = Boolean(
      setup.domain && setup.httpsActive && setup.tlsStatus === "active",
    );
    const tailscaleHttpsReady = Boolean(
      setup.tailscaleDomain && setup.tailscaleServeEnabled,
    );
    const domainMcpUrl = setup.domain ? `https://${setup.domain}/mcp` : null;
    const tailscaleMcpUrl = tailscaleHttpsReady
      ? `https://${setup.tailscaleDomain}/mcp`
      : null;
    const httpsReady = domainHttpsReady || tailscaleHttpsReady;
    const host = getRequestHost(c, trustProxy) || "localhost:3002";
    const mcpUrl = domainHttpsReady
      ? domainMcpUrl!
      : tailscaleHttpsReady
        ? tailscaleMcpUrl!
        : `http://${host}/mcp`;

    let bridgeOk = false;
    try {
      bridgeOk = (await bridge.health()).ok;
    } catch {
      bridgeOk = false;
    }

    const activeTokens = store.countActiveMcpTokens();
    const ok = bridgeOk && activeTokens > 0;
    const message = !bridgeOk
      ? "The server handyman (Runtime Bridge) is not responding right now."
      : activeTokens === 0
        ? "Gateway is healthy, but you haven't created an AI visitor pass yet."
        : domainHttpsReady && tailscaleHttpsReady
          ? `Server-side gateway check OK: bridge healthy, HTTPS active on both your custom domain and Tailscale, ${MCP_TOOLS.length} tools loaded, ${activeTokens} active pass(es). Use the Curl tab to run a live client handshake.`
          : domainHttpsReady
            ? `Server-side gateway check OK: bridge healthy, HTTPS active, ${MCP_TOOLS.length} tools loaded, ${activeTokens} active pass(es). Use the Curl Test tab to run a live client handshake.`
            : tailscaleHttpsReady
              ? `Server-side gateway check OK: bridge healthy, Tailscale private HTTPS active (${tailscaleMcpUrl}), ${MCP_TOOLS.length} tools loaded, ${activeTokens} active pass(es). Use the Curl tab to run a live client handshake from a device on your tailnet.`
              : `Server-side gateway check OK locally (${MCP_TOOLS.length} tools loaded, ${activeTokens} active pass(es)). Connect a domain or enable Tailscale private HTTPS below for remote access.`;

    return c.json({
      ok,
      mcpUrl,
      domainMcpUrl,
      tailscaleMcpUrl,
      httpsReady,
      bridgeOk,
      toolCount: MCP_TOOLS.length,
      activeTokens,
      protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSIONS[0],
      message,
    });
  });

  // ---------------------------------------------------------------------------
  // Tailscale Private HTTPS Access (Owner-only + strict CSRF/HTTPS guards)
  // ---------------------------------------------------------------------------

  const unavailableTailscaleDetail =
    "The host Runtime Bridge needs a one-time update before Tailscale management can run. Re-run the installer once on your server.";

  const unavailableTailscaleStatus: RuntimeTailscaleStatus = {
    installed: false,
    serviceActive: false,
    connected: false,
    backendState: "not_installed",
    tailscaleIp: null,
    tailscaleIps: [],
    hostname: null,
    dnsName: null,
    tailnetName: null,
    magicDnsEnabled: false,
    httpsCertsAvailable: false,
    loginUrl: null,
    serveEnabled: false,
    serveTarget: null,
    serveUrl: null,
    mcpUrl: null,
    serveConflict: null,
    serveConflictDetails: null,
    cliVersion: null,
    detail: unavailableTailscaleDetail,
  };

  const syncSetupWithTailscaleStatus = (
    tsStatus: RuntimeTailscaleStatus,
  ): SetupState => {
    const nextDomain = tsStatus.dnsName || null;
    const nextEnabled = Boolean(tsStatus.serveEnabled && tsStatus.dnsName);
    const current = store.getSetupState();
    if (
      current.tailscaleDomain === nextDomain &&
      current.tailscaleServeEnabled === nextEnabled
    ) {
      return current;
    }
    return store.updateSetupState({
      tailscaleDomain: nextDomain,
      tailscaleServeEnabled: nextEnabled,
    });
  };

  app.get("/api/tailscale/status", async (c) => {
    try {
      if (!bridge.getTailscaleStatus) {
        return c.json({
          status: unavailableTailscaleStatus,
          bridgeSupported: false,
          setup: store.getSetupState(),
        });
      }
      const status = await bridge.getTailscaleStatus();
      const setup = syncSetupWithTailscaleStatus(status);
      return c.json({
        status,
        bridgeSupported: true,
        setup,
      });
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({
          status: unavailableTailscaleStatus,
          bridgeSupported: false,
          setup: store.getSetupState(),
        });
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/tailscale/serve", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      const body = TailscaleServeBodySchema.parse(await c.req.json());
      if (!bridge.setTailscaleServe) {
        return c.json({ error: unavailableTailscaleDetail }, 501);
      }
      const res = await bridge.setTailscaleServe({
        enabled: body.enabled,
        ...(body.force !== undefined ? { force: body.force } : {}),
      });
      const setup = syncSetupWithTailscaleStatus(res.status);
      store.recordAudit({
        actor: "user",
        action: body.enabled
          ? "tailscale.serve_enabled"
          : "tailscale.serve_disabled",
        summary: body.enabled
          ? `Enabled Tailscale private HTTPS access (${res.status.serveUrl || res.status.dnsName || "port 443"})`
          : "Disabled Tailscale private HTTPS access",
        riskLevel: "medium",
      });
      return c.json({
        ok: res.ok,
        status: res.status,
        actionUrl: res.actionUrl,
        setup,
      });
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ error: unavailableTailscaleDetail }, 501);
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/tailscale/connect", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }

    let rawAuthKey: string | undefined;
    try {
      const body = TailscaleConnectBodySchema.parse(await c.req.json());
      if (body.mode === "authkey") {
        if (!body.authKey) {
          return c.json(
            { error: "A Tailscale auth key (tskey-auth-...) is required." },
            400,
          );
        }
        rawAuthKey = validateTailscaleAuthKey(body.authKey);
      }
      if (!bridge.connectTailscale) {
        return c.json({ error: unavailableTailscaleDetail }, 501);
      }
      const res = await bridge.connectTailscale({
        mode: body.mode,
        ...(rawAuthKey !== undefined ? { authKey: rawAuthKey } : {}),
      });
      const setup = syncSetupWithTailscaleStatus(res.status);
      store.recordAudit({
        actor: "user",
        action: res.status.connected
          ? "tailscale.connected"
          : "tailscale.login_started",
        summary: res.status.connected
          ? `Connected Tailscale (${res.status.dnsName || res.status.tailscaleIp || "tailnet"})`
          : "Started Tailscale interactive sign-in",
        riskLevel: "medium",
      });
      return c.json({
        ok: res.ok,
        status: res.status,
        loginUrl: res.loginUrl,
        setup,
      });
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ error: unavailableTailscaleDetail }, 501);
      }
      const { status, error } = handleError(err);
      return c.json({ error: scrubTokenFromText(error, rawAuthKey) }, status);
    }
  });

  // ---------------------------------------------------------------------------
  // VPSAgent Self-Update (Owner-only + strict same-origin CSRF guard)
  // ---------------------------------------------------------------------------

  const installedVersion = readInstalledPackageVersion();
  const unavailableUpdateStatus = {
    state: "idle" as const,
    phase: null,
    canUpdate: false,
    unavailableReason:
      "The host Runtime Bridge needs a one-time update before dashboard updates can run. Re-run the installer once on your server.",
    repoDir: null,
    branch: null,
    updateSource: "none" as const,
    releaseRepo: null,
    releaseStatus: "unchecked" as const,
    releaseNote: null,
    installedFrom: "unknown" as const,
    currentVersion: installedVersion,
    currentReleaseTag: null,
    currentCommit: null,
    latestVersion: null,
    latestReleaseTag: null,
    latestReleaseName: null,
    latestReleaseUrl: null,
    latestReleaseNotes: null,
    latestReleasePublishedAt: null,
    latestReleasePrerelease: false,
    latestReleaseAssetName: null,
    checksumAvailable: false,
    checksumStatus: "none" as const,
    checksumSha256: null,
    latestCommit: null,
    latestCommitSubject: null,
    latestCommitDate: null,
    commitsBehind: 0,
    updateAvailable: false,
    dirtyWorkingTree: false,
    checkedAt: null,
    startedAt: null,
    finishedAt: null,
    message: null,
    error: null,
    logs: [] as string[],
  };

  app.get("/api/system/update/status", async (c) => {
    try {
      if (!bridge.getCoreUpdateStatus) {
        return c.json({ status: unavailableUpdateStatus });
      }
      const status = await bridge.getCoreUpdateStatus();
      selfUpdatingActive = status.state === "updating";
      return c.json({
        status: {
          ...status,
          currentVersion: status.currentVersion ?? installedVersion,
        },
      });
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ status: unavailableUpdateStatus });
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/system/update/check", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (!bridge.checkCoreUpdate) {
        return c.json({ status: unavailableUpdateStatus });
      }
      const status = await bridge.checkCoreUpdate();
      selfUpdatingActive = status.state === "updating";
      return c.json({
        status: {
          ...status,
          currentVersion: status.currentVersion ?? installedVersion,
        },
      });
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ status: unavailableUpdateStatus });
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/system/restart/status", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ status: executor.restartRecovery.status() });
  });

  app.post("/api/system/restart", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    try {
      if (!(await isHostAdminEnabled(bridge))) {
        return c.json({ error: buildHostAdminDisabledError("restart_vps") }, 403);
      }
      const body = await c.req.json().catch(() => null);
      return c.json(await executor.restartVps(body, "user"), 202);
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ error: "Update the Runtime Bridge before restarting the VPS." }, 501);
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/system/update/apply", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (!bridge.applyCoreUpdate) {
        return c.json(
          { error: unavailableUpdateStatus.unavailableReason },
          501,
        );
      }
      let applyInput: { source?: "auto" | "release" | "git" | undefined } | undefined;
      const rawBody = await c.req.text();
      if (rawBody.trim()) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody);
        } catch {
          return c.json({ error: "Invalid JSON body." }, 400);
        }
        const parsedBody = ApplySystemUpdateBodySchema.parse(parsedJson);
        if (parsedBody.source !== undefined) {
          applyInput = { source: parsedBody.source };
        }
      }
      const result = await bridge.applyCoreUpdate(applyInput);
      selfUpdatingActive = result.status.state === "updating";
      const releaseSummary =
        result.status.updateSource === "release" &&
        result.status.latestReleaseTag
          ? `Started VPSAgent self-update to release ${result.status.latestReleaseTag}`
          : null;
      store.recordAudit({
        actor: "user",
        action: "system.update_started",
        summary:
          releaseSummary ??
          (result.status.branch
            ? `Started VPSAgent self-update from branch ${result.status.branch}`
            : "Started VPSAgent self-update"),
        riskLevel: "high",
      });
      return c.json(result, 202);
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json(
          { error: unavailableUpdateStatus.unavailableReason },
          501,
        );
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // ---------------------------------------------------------------------------
  // Server-Wide Backup & Instant Alerts
  // ---------------------------------------------------------------------------

  app.post("/api/system/backup", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    let backupHoldId: string | null = null;
    let backupActiveIncremented = false;
    let backupFinalized = false;
    const finalizeSystemBackupHold = (outcome: "success" | "failure") => {
      if (backupFinalized) return;
      backupFinalized = true;
      if (backupActiveIncremented) {
        backupActiveIncremented = false;
        manualBackupDownloadsActive = Math.max(0, manualBackupDownloadsActive - 1);
      }
      if (backupHoldId) {
        const holdId = backupHoldId;
        backupHoldId = null;
        if (outcome === "success") {
          admissionController.settleAfterSuccess(
            holdId,
            "Settled server backup download hold.",
          );
        } else {
          void admissionController
            .releaseAfterFailure(holdId, {
              slug: null,
              existedBefore: true,
              detail: "Released server backup download hold after failure.",
            })
            .catch(() => {});
        }
      }
    };
    try {
      let includeAppData = false;
      const rawBody = await c.req.text();
      if (rawBody.trim()) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody);
        } catch {
          return c.json({ error: "Invalid JSON body." }, 400);
        }
        includeAppData = Boolean(
          SystemBackupBodySchema.parse(parsedJson).includeAppData,
        );
      }
      if (
        !bridge.downloadCoreBackup &&
        !bridge.downloadCoreBackupStream
      ) {
        return c.json(
          {
            error:
              "The host Runtime Bridge needs a one-time update before server backups can run.",
          },
          501,
        );
      }
      if (admissionController.isEnforced()) {
        const acquired = await admissionController.acquireAdmission({
          slug: null,
          action: "backup",
          additionalCpuMcpu: 0,
          additionalMemoryMb: 0,
          diskRequirements: [
            {
              role: "backup_staging",
              peakGrowthMb: includeAppData ? 512 : 256,
              peakInodes: 500,
            },
          ],
          requiresHeavyWork: true,
        });
        backupHoldId = acquired.hold?.id ?? null;
        if (backupHoldId) {
          await admissionController.dispatchHoldWithPressureRecheck(
            backupHoldId,
            null,
          );
        }
      }
      manualBackupDownloadsActive += 1;
      backupActiveIncremented = true;

      // Prefer the streaming bridge download (flat ~64 KB RAM); the buffered
      // method stays as a fallback for older bridges and test stubs.
      const reqSignal = c.req.raw.signal;
      const streamed = bridge.downloadCoreBackupStream
        ? await bridge.downloadCoreBackupStream({
            includeAppData,
            signal: reqSignal,
          })
        : null;
      if (streamed) {
        // Pre-reads the first chunk so a bridge failure before any data
        // becomes a proper error status instead of a fake `200` empty body.
        const response = await createSafeStreamedBackupResponse(
          streamed,
          reqSignal,
          () => finalizeSystemBackupHold("success"),
        );
        try {
          store.recordAudit({
            actor: "user",
            action: "system.backup_downloaded",
            summary: `Downloaded server backup (${streamed.filename}, includeAppData=${String(includeAppData)}, excludes secrets)`,
            riskLevel: "high",
          });
        } catch (auditErr) {
          await response.body?.cancel(auditErr).catch(() => {});
          finalizeSystemBackupHold("failure");
          throw auditErr;
        }
        return response;
      }
      const bak = await bridge.downloadCoreBackup!({ includeAppData });
      store.recordAudit({
        actor: "user",
        action: "system.backup_downloaded",
        summary: `Downloaded server backup (${bak.filename}, includeAppData=${String(includeAppData)}, excludes secrets)`,
        riskLevel: "high",
      });
      finalizeSystemBackupHold("success");
      return c.body(Buffer.from(bak.bytes), 200, {
        "Content-Type": bak.contentType,
        "Content-Disposition": `attachment; filename="${bak.filename}"`,
        "X-VPSAgent-Backup-Filename": bak.filename,
        "Cache-Control": "no-store",
      });
    } catch (err) {
      finalizeSystemBackupHold("failure");
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  // ---------------------------------------------------------------------------
  // Scheduled Off-Server Backups & Owner-Only One-Click Restore
  // ---------------------------------------------------------------------------

  app.get("/api/system/backups/settings", (c) => {
    return c.json({
      settings: store.getBackupStorageSettings(),
      runs: store.listBackupRuns(15),
    });
  });

  app.put("/api/system/backups/settings", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    try {
      const input = UpdateBackupStorageInputSchema.parse(await c.req.json());
      if (input.endpoint) {
        validateHttpBaseUrl(input.endpoint, { allowPrivateNetwork: false });
        if (!input.endpoint.toLowerCase().startsWith("https://")) {
          return c.json(
            { error: "External backup storage endpoint must use https://." },
            400,
          );
        }
      }
      if (backupScheduler.isRunning()) {
        return c.json({ error: "Wait for the current backup, check or restore to finish before changing storage." }, 409);
      }
      const settings = store.updateBackupStorageSettings(input);
      backupScheduler.reschedule();
      store.recordAudit({
        actor: "user",
        action: "backup.settings_updated",
        summary: `Updated automatic backup settings (enabled=${String(settings.enabled)}, bucket=${settings.bucket || "unset"}, schedule=${String(settings.scheduleHourUtc).padStart(2, "0")}:00 UTC, keep=${settings.retentionCount})`,
        riskLevel: "medium",
      });
      return c.json({ settings });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/system/backups/test", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    try {
      const rawBody = await c.req.text();
      const override = rawBody.trim()
        ? UpdateBackupStorageInputSchema.parse(JSON.parse(rawBody))
        : undefined;
      await backupScheduler.testConnection(override);
      return c.json({ ok: true });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/system/backups/run", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    try {
      const run = await backupScheduler.runAllAppsBackup("manual");
      return c.json({
        run,
        settings: store.getBackupStorageSettings(),
        runs: store.listBackupRuns(15),
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/system/backups/runs", (c) => {
    return c.json({ runs: store.listBackupRuns(25) });
  });

  app.get("/api/apps/:slug/recovery-points", (c) => {
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    const settings = store.getBackupStorageSettings();
    return c.json({
      recoveryPoints: store.listRecoveryPoints({ slug, limit: 30 }),
      storageConfigured: Boolean(
        settings.endpoint &&
          settings.bucket &&
          settings.accessKeyId &&
          settings.hasSecretAccessKey,
      ),
    });
  });

  app.post("/api/apps/:slug/recovery-points", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    try {
      const recoveryPoint = await backupScheduler.backupApp(slug, "manual");
      return c.json(
        {
          recoveryPoint,
          recoveryPoints: store.listRecoveryPoints({ slug, limit: 30 }),
        },
        201,
      );
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/recovery-points/:id/verify", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    try {
      const recoveryPoint = await backupScheduler.verifyRecoveryPoint(slug, c.req.param("id"));
      return c.json({ verified: recoveryPoint.checkResult === "verified", recoveryPoint });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/recovery-points/:id/restore", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    try {
      const result = await backupScheduler.restoreRecoveryPoint(slug, id);
      return c.json(result);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.delete("/api/apps/:slug/recovery-points/:id", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    try {
      await backupScheduler.deleteRecoveryPoint(slug, id);
      return c.json({
        ok: true,
        recoveryPoints: store.listRecoveryPoints({ slug, limit: 30 }),
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/notifications", (c) => {
    return c.json({ settings: store.getNotificationSettings() });
  });

  app.put("/api/notifications", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      const body = UpdateNotificationsBodySchema.parse(await c.req.json());
      const current = store.getNotificationSettings();
      const targetChannel = body.channel ?? current.channel;
      const isWebhookChannel = (ch: typeof targetChannel) =>
        ch === "discord" || ch === "slack" || ch === "webhook";
      const webhookProviderChanged =
        isWebhookChannel(targetChannel) && targetChannel !== current.channel;
      const normalized = await notifier.validateAndNormalizeTarget({
        channel: targetChannel,
        webhookUrl: body.webhookUrl,
        telegramBotToken: body.telegramBotToken,
        telegramChatId: body.telegramChatId,
      });
      const clearStaleWebhookUrl =
        webhookProviderChanged && normalized.webhookUrl === undefined;

      const willEnable =
        targetChannel === "none" ? false : (body.enabled ?? current.enabled);
      if (willEnable) {
        const runtimeBefore = store.getNotificationConfigForRuntime();
        if (targetChannel === "telegram") {
          const effectiveToken =
            normalized.telegramBotToken !== undefined
              ? normalized.telegramBotToken
              : runtimeBefore.telegramBotToken;
          const effectiveChatId =
            normalized.telegramChatId !== undefined
              ? normalized.telegramChatId
              : runtimeBefore.telegramChatId;
          if (!effectiveToken || !effectiveChatId) {
            return c.json(
              {
                error:
                  "Enter both a Telegram bot token and chat ID before enabling Telegram alerts.",
              },
              400,
            );
          }
        } else {
          const effectiveUrl =
            normalized.webhookUrl !== undefined
              ? normalized.webhookUrl
              : clearStaleWebhookUrl
                ? null
                : runtimeBefore.webhookUrl;
          if (!effectiveUrl) {
            return c.json(
              {
                error: webhookProviderChanged
                  ? "Enter a webhook URL for the selected alert channel before enabling alerts."
                  : "Enter a webhook URL before enabling alerts.",
              },
              400,
            );
          }
        }
      }

      const nextWebhookUrl =
        normalized.webhookUrl !== undefined
          ? normalized.webhookUrl
          : clearStaleWebhookUrl
            ? null
            : undefined;

      const settings = store.updateNotificationSettings({
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.channel !== undefined ? { channel: body.channel } : {}),
        ...(nextWebhookUrl !== undefined ? { webhookUrl: nextWebhookUrl } : {}),
        ...(normalized.telegramBotToken !== undefined
          ? { telegramBotToken: normalized.telegramBotToken }
          : {}),
        ...(normalized.telegramChatId !== undefined
          ? { telegramChatId: normalized.telegramChatId }
          : {}),
        ...(body.notifyOnApproval !== undefined
          ? { notifyOnApproval: body.notifyOnApproval }
          : {}),
        ...(body.notifyOnAppDown !== undefined
          ? { notifyOnAppDown: body.notifyOnAppDown }
          : {}),
        ...(body.notifyOnDeployFailure !== undefined
          ? { notifyOnDeployFailure: body.notifyOnDeployFailure }
          : {}),
      });
      store.recordAudit({
        actor: "user",
        action: "notifications.updated",
        summary: settings.enabled
          ? `Updated instant alerts (${settings.channel})`
          : `Paused instant alerts (channel: ${settings.channel})`,
        riskLevel: "medium",
      });
      return c.json({ settings });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/notifications/test", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    const result = await notifier.sendMessage({
      kind: "test",
      title: "VPSAgent Test Alert",
      body: "Your instant alerts are connected and working.",
    });
    return c.json({
      ok: result.ok,
      error: result.error ?? null,
      settings: store.getNotificationSettings(),
    });
  });

  // ---------------------------------------------------------------------------
  // Static Dashboard Serving (production single-container bundle)
  // ---------------------------------------------------------------------------

  const assetCache =
    options.shared?.assetCache ?? new Map<string, CachedStaticAsset>();
  const webDistDir = options.webDistDir
    ? path.resolve(options.webDistDir)
    : undefined;
  if (webDistDir && fs.existsSync(webDistDir)) {
    const indexPath = path.join(webDistDir, "index.html");

    const loadStaticAsset = async (
      filePath: string,
    ): Promise<CachedStaticAsset | null> => {
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) return null;
      } catch {
        return null;
      }
      const signature = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
      const existing = assetCache.get(filePath);
      if (existing && existing.signature === signature) {
        return existing;
      }
      const raw = await fs.promises.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
      const compressible =
        COMPRESSIBLE_EXTS.has(ext) && raw.length >= 1024;
      const gzip = compressible ? zlib.gzipSync(raw, { level: 6 }) : null;
      const br = compressible
        ? zlib.brotliCompressSync(raw, {
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
          })
        : null;
      const entry: CachedStaticAsset = {
        signature,
        etag: `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`,
        contentType,
        raw: compressible ? null : raw,
        gzip,
        br,
      };
      if (assetCache.size >= STATIC_CACHE_MAX_ENTRIES) {
        const oldestKey = assetCache.keys().next().value;
        if (oldestKey) assetCache.delete(oldestKey);
      }
      assetCache.set(filePath, entry);
      return entry;
    };

    app.get("*", async (c) => {
      const reqPath = c.req.path;
      if (reqPath.startsWith("/api/") || reqPath === "/mcp") {
        return c.json({ error: "Not found." }, 404);
      }

      const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
      const candidate = path.resolve(webDistDir, rel);
      const isInside =
        candidate === webDistDir ||
        candidate.startsWith(`${webDistDir}${path.sep}`);

      let asset = isInside ? await loadStaticAsset(candidate) : null;
      let servedPath = candidate;
      if (!asset) {
        servedPath = indexPath;
        asset = await loadStaticAsset(indexPath);
      }
      if (!asset) {
        return c.text("Dashboard build not found.", 404);
      }

      const isHashedAsset =
        servedPath !== indexPath && reqPath.startsWith("/assets/");
      const cacheControl =
        servedPath === indexPath
          ? "no-cache"
          : isHashedAsset
            ? "public, max-age=31536000, immutable"
            : "public, max-age=3600";

      const ifNoneMatch = c.req.header("if-none-match");
      if (ifNoneMatch && ifNoneMatch.includes(asset.etag)) {
        return c.body(null, 304, {
          ETag: asset.etag,
          "Cache-Control": cacheControl,
          Vary: "Accept-Encoding",
        });
      }

      const preferredEncoding = selectStaticEncoding(
        c.req.header("accept-encoding"),
        asset,
      );
      if (preferredEncoding === "br" && asset.br) {
        return c.body(new Uint8Array(asset.br), 200, {
          "Content-Type": asset.contentType,
          "Content-Encoding": "br",
          "Cache-Control": cacheControl,
          ETag: asset.etag,
          Vary: "Accept-Encoding",
        });
      }
      if (preferredEncoding === "gzip" && asset.gzip) {
        return c.body(new Uint8Array(asset.gzip), 200, {
          "Content-Type": asset.contentType,
          "Content-Encoding": "gzip",
          "Cache-Control": cacheControl,
          ETag: asset.etag,
          Vary: "Accept-Encoding",
        });
      }

      const plainBytes =
        asset.raw ??
        (asset.gzip
          ? zlib.gunzipSync(asset.gzip)
          : zlib.brotliDecompressSync(asset.br!));
      return c.body(new Uint8Array(plainBytes), 200, {
        "Content-Type": asset.contentType,
        "Cache-Control": cacheControl,
        ETag: asset.etag,
        Vary: "Accept-Encoding",
      });
    });
  }

  const previewSweeper =
    options.previewSweeper ?? new PreviewExpirySweeper(executor);

  return {
    app,
    sessions,
    executor,
    mcpSessions,
    assetCache,
    notifier,
    healthAlerter,
    telemetryCollector,
    previewSweeper,
    backupScheduler,
    admissionController,
    fleetService,
    generatedClaimToken,
  };
}
