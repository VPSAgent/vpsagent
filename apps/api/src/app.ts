import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FLEET_MAX_REPORT_BYTES,
  FleetKeyFileStore,
  type HostLookupFn,
  isHostAdminEnabled,
  type RegistryStore,
  type RuntimeBridge,
  syncAppStatuses,
} from "@vpsagent/shared";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { registerAccountRoutes } from "./account-routes.js";
import { type AgentScreensOptions, AgentScreenViewers } from "./agent-screens.js";
import { AdmissionController } from "./admission-controller.js";
import { registerAiPassRoutes } from "./ai-pass-routes.js";
import { registerAppAccessRoutes } from "./app-access-routes.js";
import { AppAccess } from "./app-access.js";
import { registerAppRoutes } from "./app-routes.js";
import { registerAppSettingsRoutes } from "./app-settings-routes.js";
import { listOwnerApprovals } from "./approval-list.js";
import { registerApprovalRoutes } from "./approval-routes.js";
import {
  getClientKey,
  getRequestHost,
  getRequestProtocol,
  normalizeHostWithoutDefaultPort,
  SessionManager,
  type TransportContextOptions,
} from "./auth.js";
import { registerBackupRoutes } from "./backup-routes.js";
import { createDashboardLinks } from "./dashboard-links.js";
import { registerDeploymentRoutes } from "./deployment-routes.js";
import { AppExecutor, PreviewExpirySweeper } from "./executor.js";
import { registerFleetRoutes } from "./fleet-routes.js";
import { type FleetHttpTransport, FleetService, FleetServiceError } from "./fleet-service.js";
import { registerGitRoutes } from "./git-routes.js";
import { registerGithubWebhookRoutes } from "./github-webhook-routes.js";
import { ManagedServerAlerts } from "./managed-alerts.js";
import { McpSessionStore } from "./mcp-clients.js";
import { createMcpContext } from "./mcp-context.js";
import { createMcpToolRunner } from "./mcp-dispatch.js";
import { createMcpPostHandler, enforceMcpBoundary } from "./mcp-gateway.js";
import { createMirroredPassHooks } from "./mcp-mirrored.js";
import { McpServerRouter } from "./mcp-servers.js";
import { registerNotificationRoutes } from "./notification-routes.js";
import { AppHealthAlerter, NotificationService } from "./notifications.js";
import { registerOverviewRoutes } from "./overview-routes.js";
import { PassSync } from "./pass-coverage.js";
import { isPublicApiPath } from "./public-api-routes.js";
import { RelayClient } from "./relay-client.js";
import { createRelayExecutor } from "./relay-executor.js";
import { RelayHub } from "./relay-hub.js";
import { currentAuditNote, getRelayPrincipal } from "./relay-principal.js";
import { createManagedCheck, registerRelayRoutes } from "./relay-routes.js";
import {
  type CachedStaticAsset,
  gzipAsync,
  handleError,
  MAX_GITHUB_WEBHOOK_BYTES,
  parseAcceptEncodingQualities,
  zstdAsync,
} from "./route-helpers.js";
import type { S3CompatibleClient } from "./s3-client.js";
import { BackupScheduler } from "./scheduled-backups.js";
import { ScreenRelay } from "./screen-relay.js";
import { registerScreenRoutes } from "./screen-routes.js";
import { ServerDirectory } from "./server-directory.js";
import { registerSessionRoutes } from "./session-routes.js";
import { SignInAlerts } from "./sign-in-alerts.js";
import { registerSetupRoutes } from "./setup-routes.js";
import { registerStaticDashboard } from "./static-dashboard.js";
import { registerTailscaleRoutes } from "./tailscale-routes.js";
import { registerTaskRoutes } from "./task-routes.js";
import { TelemetryCollector } from "./telemetry.js";
import { ServerWaker } from "./server-waker.js";
import { registerUpdateRoutes } from "./update-routes.js";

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
  /** How long a managed server may be unreachable before the owner is alerted. */
  serverOfflineAlertMs?: number | undefined;
  /** Wait before an owner alert about such a server that could not be sent is tried again. */
  serverOfflineAlertRetryMs?: number | undefined;
  relayOfflineGraceMs?: number | undefined;
  /** Waits between attempts to hand an alert to the main server. */
  alertRetryDelaysMs?: readonly number[] | undefined;
  s3Client?: S3CompatibleClient | undefined;
  agentScreens?: AgentScreensOptions | undefined;
  executor?: AppExecutor | undefined;
  /** Optional shared instances when running both primary and local-setup listeners in one process. */
  shared?: {
    sessions?: SessionManager | undefined;
    signInAlerts?: SignInAlerts | undefined;
    executor?: AppExecutor | undefined;
    mcpSessions?: McpSessionStore | undefined;
    assetCache?: Map<string, CachedStaticAsset> | undefined;
    relayHub?: RelayHub | undefined;
    relayClient?: RelayClient | undefined;
    serverDirectory?: ServerDirectory | undefined;
    passSync?: PassSync | undefined;
    screenViewers?: AgentScreenViewers | undefined;
    screenRelay?: ScreenRelay | undefined;
  } | undefined;
}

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

function selectApiEncoding(
  acceptEncoding: string | undefined,
): "zstd" | "gzip" | null {
  const qualities = parseAcceptEncodingQualities(acceptEncoding);
  const gzipQuality =
    qualities.gzip !== null ? qualities.gzip : (qualities.wildcard ?? 0);
  const zstdQuality = qualities.zstd ?? 0;
  if (zstdAsync && zstdQuality > 0 && zstdQuality >= gzipQuality) {
    return "zstd";
  }
  if (gzipQuality > 0) {
    return "gzip";
  }
  return null;
}

const NO_STORE_API_PREFIXES = [
  "/api/approvals",
  "/api/auth/",
  "/api/audit",
  "/api/git/credentials",
  "/api/notifications",
  "/api/mcp/tokens",
];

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
  relayHub: RelayHub;
  relayClient: RelayClient;
  serverDirectory: ServerDirectory;
  passSync: PassSync;
  screenViewers: AgentScreenViewers;
  screenRelay: ScreenRelay;
  /** Null for a second listener that shares the first one's relay. */
  managedAlerts: ManagedServerAlerts | null;
  signInAlerts: SignInAlerts;
  generatedClaimToken: string | null;
} {
  const { store, bridge } = options;
  const installedVersion = readInstalledPackageVersion();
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

  const links = createDashboardLinks(store, () => fleetService.getManagedIdentity());
  const notifier =
    options.notifier ??
    new NotificationService({
      store,
      lookupFn: options.lookupFn,
      fetchFn: options.notificationFetchFn,
      telegramApiBaseUrl: options.telegramApiBaseUrl,
      links,
      mainServer: {
        isManaged: () => fleetService.getManagedIdentity() !== null,
        send: (alert) => relayClient.sendAlert(alert),
      },
    });

  const signInAlerts = options.shared?.signInAlerts ?? new SignInAlerts({ notifier });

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

  const noteAppStarted = (slug: string) => {
    healthAlerter.clearIntentionalStop(slug);
    store.sleeping.noteActive(slug);
  };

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
      onAppStarted: noteAppStarted,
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
      onAppStarted: noteAppStarted,
    });
  if (!options.executor && !options.shared?.executor) {
    executor.setBackupActiveCheck((slug) => backupScheduler.hasActiveJobForApp(slug));
  }

  /** Stops two claims or password changes from running at once. */
  const signInWork = { claiming: false, changingPassword: false };
  const serverWork = { selfUpdating: false, manualBackupDownloads: 0 };
  const isHeavyWorkActive = () =>
    backupScheduler.isRunning() || serverWork.manualBackupDownloads > 0;
  const isSelfUpdating = () => serverWork.selfUpdating;

  const fleetService: FleetService =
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

  const relayHub =
    options.shared?.relayHub ??
    new RelayHub(fleetService, store, { offlineGraceMs: options.relayOfflineGraceMs });
  const serverDirectory =
    options.shared?.serverDirectory ?? new ServerDirectory(store, relayHub);
  const passSync = options.shared?.passSync ?? new PassSync(store, relayHub);
  const managedAlerts = options.shared?.relayHub
    ? null
    : new ManagedServerAlerts(store, relayHub, fleetService, notifier, {
        offlineAfterMs: options.serverOfflineAlertMs,
        offlineRetryMs: options.serverOfflineAlertRetryMs,
      });
  const serverWaker = new ServerWaker(store, relayHub, bridge);
  if (!options.shared?.relayHub) serverWaker.watch();
  const screenViewers =
    options.shared?.screenViewers ?? new AgentScreenViewers(store, bridge, options.agentScreens);
  const createScreenRelay = () => {
    const relay = new ScreenRelay(store, relayHub, options.agentScreens?.checkAccessMs);
    fleetService.onMemberChanged(() => relay.checkAccess());
    return relay;
  };
  const screenRelay = options.shared?.screenRelay ?? createScreenRelay();
  const appAccess = new AppAccess(store, bridge, options.publicIp);
  const mcpContext = createMcpContext({
    store,
    bridge,
    serverIp: appAccess.serverIp,
    executor,
    links,
    appVersion: installedVersion,
    appsRoot: options.appsRoot,
    hostAppsRoot: options.hostAppsRoot,
    mcpDeployGraceMs: options.mcpDeployGraceMs,
    notifier,
    telemetryCollector,
  });
  const runMcpTool = createMcpToolRunner(mcpContext);

  const createRelayClient = () => {
    const client = new RelayClient({
      fleet: fleetService,
      describe: async () => ({
        appVersion: installedVersion ?? "unknown",
        hostAdminEnabled: await isHostAdminEnabled(bridge),
      }),
      execute: createRelayExecutor(app.fetch, createMirroredPassHooks(store, runMcpTool)),
      alertRetryDelaysMs: options.alertRetryDelaysMs,
      onStop: () => screenViewers.checkAccess(),
    });
    store.onDataChanged((what) => client.notifyChanged(what));
    store.setAuditNote(currentAuditNote);
    // Restarted, because after joining another main server they may still wait for the old one.
    fleetService.onLinkActivated(() => {
      fleetService.stopMemberReporter();
      fleetService.startMemberReporter();
      client.stop();
      client.sync();
    });
    return client;
  };
  const relayClient: RelayClient = options.shared?.relayClient ?? createRelayClient();

  // Security headers + gzip compression for JSON API / MCP responses (>= 1 KiB)
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Content-Security-Policy", DASHBOARD_CSP);
    c.header("Cross-Origin-Opener-Policy", "same-origin");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    if (forwardedProto === "https" || c.req.url.startsWith("https://")) {
      c.header("Strict-Transport-Security", "max-age=31536000");
    }

    const res = c.res;
    if (
      res &&
      !res.headers.has("cache-control") &&
      NO_STORE_API_PREFIXES.some((prefix) => c.req.path.startsWith(prefix))
    ) {
      res.headers.set("cache-control", "no-store");
    }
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
    const encoding = selectApiEncoding(c.req.header("accept-encoding"));
    if (!encoding) {
      appendVaryAcceptEncoding(res.headers);
      return;
    }
    const declaredLen = res.headers.get("content-length");
    if (declaredLen !== null) {
      const parsedLen = Number.parseInt(declaredLen, 10);
      if (Number.isFinite(parsedLen) && parsedLen < 1024) {
        appendVaryAcceptEncoding(res.headers);
        return;
      }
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
    // Async zstd (preferred, smaller & faster on Node 24) or gzip so large JSON
    // responses never block the event loop for concurrent MCP calls / webhooks.
    const compressed =
      encoding === "zstd" && zstdAsync
        ? await zstdAsync(rawBuf)
        : await gzipAsync(rawBuf, { level: 5 });
    const headers = new Headers(res.headers);
    headers.set("content-encoding", encoding);
    headers.set("content-length", String(compressed.length));
    appendVaryAcceptEncoding(headers);
    c.res = new Response(new Uint8Array(compressed), {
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
  app.use("/api/setup/join", authBodyLimit);
  app.use("/api/setup/join/*", authBodyLimit);
  app.use("/api/fleet/ingress/*", (c, next) =>
    // Relay messages have their own limits, applied after their signature is checked.
    c.req.path.startsWith("/api/fleet/ingress/relay-")
      ? next()
      : fleetIngressBodyLimit(c, next),
  );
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

  // Default-deny: every `/api/*` path needs the owner, except the list in public-api-routes.ts.
  // Stays above all routes, because Hono only applies it to what is registered after it.
  app.use("/api/*", async (c, next) => {
    if (
      !isPublicApiPath(c.req.path) &&
      !getRelayPrincipal(c) &&
      !sessions.isAuthenticatedRequest(c)
    ) {
      return c.json({ error: "Authentication required." }, 401);
    }
    await next();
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

  registerSessionRoutes(app, {
    store,
    sessions,
    signInAlerts,
    fleetService,
    options,
    transportOptions,
    signInWork,
    trustProxy,
  });

  // ---------------------------------------------------------------------------
  // Remote MCP Gateway (`POST /mcp` — bearer token auth + HTTPS/Host/Origin)
  // ---------------------------------------------------------------------------

  const mcpSessions = options.shared?.mcpSessions ?? new McpSessionStore();

  app.post(
    "/mcp",
    createMcpPostHandler({
      context: mcpContext,
      servers: new McpServerRouter({
        store,
        hub: relayHub,
        directory: serverDirectory,
        fleet: fleetService,
        runLocal: runMcpTool,
        listLocalApps: () => getCoalescedAppStatuses(),
      }),
      transportOptions,
      sessions: mcpSessions,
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

  registerGithubWebhookRoutes(app, { transportOptions, store, webhookHitsBySlug, executor });

  registerAccountRoutes(app, {
    transportOptions,
    assertSameOriginPost,
    signInWork,
    store,
    sessions,
    trustProxy,
  });

  registerSetupRoutes(app, { bridge, store });

  registerGitRoutes(app, { executor, store, transportOptions, assertSameOriginPost, options });

  registerDeploymentRoutes(app, { store, executor });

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

  registerOverviewRoutes(app, {
    getCoalescedHostStats,
    getCoalescedAppStatuses,
    telemetryCollector,
    store,
    bridge,
    executor,
    isHeavyWorkActive,
    isSelfUpdating,
  });

  const requireStepUpOwnerAuth = async (
    c: Context,
    params: {
      passphrase?: string | undefined;
      totpCode?: string | undefined;
    },
  ): Promise<{ ok: true } | { ok: false; status: ContentfulStatusCode; error: string }> => {
    const relayed = getRelayPrincipal(c);
    if (relayed) {
      return relayed.ownerConfirmed
        ? { ok: true }
        : {
            ok: false,
            status: 401,
            error: "Confirm your owner password to perform this security action.",
          };
    }
    if (!params.passphrase || !params.passphrase.trim()) {
      return {
        ok: false,
        status: 401,
        error: "Confirm your owner password to perform this security action.",
      };
    }
    const clientKey = getClientKey(c, transportOptions);
    if (!sessions.tryAcquireLoginSlot(clientKey)) {
      return {
        ok: false,
        status: 429,
        error: "Too many wrong passwords or codes. Please wait 5 minutes.",
      };
    }
    try {
      if (!(await store.verifyAdminPassphraseAsync(params.passphrase))) {
        sessions.recordLoginFailure(clientKey);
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
          sessions.recordLoginFailure(clientKey);
          return { ok: false, status: 401, error: "Invalid 2FA verification code." };
        }
      }
      return { ok: true };
    } finally {
      sessions.releaseLoginSlot(clientKey);
    }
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
  // Main server / managed servers (docs/07-multi-vps-design.md)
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

  registerFleetRoutes(app, {
    store,
    fleet: fleetService,
    relayHub,
    relayClient,
    directory: serverDirectory,
    sessions,
    transportOptions,
    requireStepUp: requireStepUpOwnerAuth,
    handleFleetError,
    appVersion: installedVersion,
    isHostAdminEnabled: () => isHostAdminEnabled(bridge),
    listLocalApps: getCoalescedAppStatuses,
    listLocalApprovals: () => listOwnerApprovals(store),
  });
  // Before the relay routes, which would pass on everything below /api/servers/ as it is.
  registerScreenRoutes(app, {
    store,
    sessions,
    viewers: screenViewers,
    relay: screenRelay,
    relayHub,
    relayClient,
    transportOptions,
    blockOtherSites: (c) => assertSameOriginRequest(c, { requireJsonContentType: false }),
    refuseUnmanaged: createManagedCheck(store),
    handleFleetError,
  });
  registerRelayRoutes(app, {
    store,
    hub: relayHub,
    directory: serverDirectory,
    passSync,
    waker: serverWaker,
    transportOptions,
    requireStepUp: requireStepUpOwnerAuth,
    handleFleetError,
    maxWebhookBytes: MAX_GITHUB_WEBHOOK_BYTES,
  });

  registerAppAccessRoutes(app, { store, bridge, access: appAccess, executor, handleError });

  registerAppRoutes(app, {
    getCoalescedAppStatuses,
    store,
    executor,
    transportOptions,
    assertSameOriginPost,
    trustProxy,
    fleetService,
    serverWork,
    admissionController,
    bridge,
  });

  registerTaskRoutes(app, { tasks: executor.tasks, handleError });

  registerAppSettingsRoutes(app, { executor, store });

  registerApprovalRoutes(app, { store, executor });

  registerAiPassRoutes(app, { bridge, store, transportOptions, passSync, trustProxy });

  registerTailscaleRoutes(app, { store, bridge, assertSameOriginPost, transportOptions });

  registerUpdateRoutes(app, {
    installedVersion,
    bridge,
    serverWork,
    assertSameOriginPost,
    executor,
    store,
  });

  registerBackupRoutes(app, {
    assertSameOriginPost,
    serverWork,
    admissionController,
    bridge,
    store,
    transportOptions,
    backupScheduler,
    executor,
  });

  registerNotificationRoutes(app, { store, transportOptions, assertSameOriginPost, notifier });

  // ---------------------------------------------------------------------------
  // Static Dashboard Serving (production single-container bundle)
  // ---------------------------------------------------------------------------

  const assetCache =
    options.shared?.assetCache ?? new Map<string, CachedStaticAsset>();

  registerStaticDashboard(app, { options, assetCache });

  const previewSweeper =
    options.previewSweeper ?? new PreviewExpirySweeper(executor);

  return {
    app,
    sessions,
    signInAlerts,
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
    relayHub,
    relayClient,
    serverDirectory,
    passSync,
    screenViewers,
    screenRelay,
    managedAlerts,
    generatedClaimToken,
  };
}
