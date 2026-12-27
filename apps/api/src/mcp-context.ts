import path from "node:path";
import {
  type AppRecord,
  isAsleep,
  type ApprovalActionType,
  type McpTokenRecord,
  type RegistryStore,
  type RiskLevel,
  type RuntimeBridge,
  type TelemetryRange,
  analyzePerformanceInsights,
  buildHostAdminDisabledError,
  canScopeMutate,
  getBridgeHostAppsRoot,
  isHostAdminAction,
  isHostAdminEnabled,
  isSlugAllowedForToken,
  redactStructuredValue,
  requiresApprovalForScope,
  scrubSecretValuesFromText,
  syncAppStatuses,
} from "@vpsagent/shared";
import type { DashboardLinks } from "./dashboard-links.js";
import type { AppExecutor } from "./executor.js";
import {
  type JsonRpcId,
  type McpToolResult,
  buildSafeApprovalPreview,
  toolErr,
  toolOk,
} from "./mcp-results.js";
import type { NotificationService } from "./notifications.js";
import { TelemetryCollector, getCoalescedHostPerformance } from "./telemetry.js";
import { firstPublicationAdminTemplate, hasConfirmedHostPassword } from "./template-apps.js";

const DEFAULT_MCP_DEPLOY_GRACE_MS = 10_000;
export const TAILSCALE_RECONCILE_COOLDOWN_MS = 5_000;

export interface McpToolDeps {
  store: RegistryStore;
  bridge: RuntimeBridge;
  /** This server's own public IP address. */
  serverIp: string | null;
  executor: AppExecutor;
  links: DashboardLinks;
  appVersion: string | null;
  appsRoot?: string | undefined;
  /** Host-side apps directory when different from container mount `appsRoot`. */
  hostAppsRoot?: string | undefined;
  mcpDeployGraceMs?: number | undefined;
  notifier?: NotificationService | undefined;
  telemetryCollector?: TelemetryCollector | undefined;
}

function isPathWithinDir(candidatePath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// --- syncAppStatuses singleflight -------------------------------------------
// 0ms in-flight coalescing (WeakMap keyed on store + bridge) so concurrent
// list_apps / get_host_health calls from AI agents share ONE host Docker
// status query instead of each issuing its own. The slot clears the moment
// the sync settles, so no staleness is introduced between calls.
const statusSyncInFlight = new WeakMap<
  RegistryStore,
  WeakMap<RuntimeBridge, Promise<AppRecord[]>>
>();

function getCoalescedSyncAppStatuses(
  store: RegistryStore,
  bridge: RuntimeBridge,
): Promise<AppRecord[]> {
  let byBridge = statusSyncInFlight.get(store);
  if (!byBridge) {
    byBridge = new WeakMap<RuntimeBridge, Promise<AppRecord[]>>();
    statusSyncInFlight.set(store, byBridge);
  }
  const inFlight = byBridge.get(bridge);
  if (inFlight) {
    return inFlight;
  }
  const slot = byBridge;
  const started = syncAppStatuses(store, bridge).finally(() => {
    slot.delete(bridge);
  });
  slot.set(bridge, started);
  return started;
}

// --- resolveFileReadRestrictions appsRoot memo ------------------------------
// Caches the bridge-reported apps root for 60s (WeakMap keyed on the bridge,
// per AI pass) so repeated list_files / read_file calls with the same pass
// don't call bridge.health() on every call. Keying on the pass keeps a fresh
// pass's first file operation on the live health() path so a pass revoked
// while that call is in flight is still caught by the post-await revocation
// check below. Only successful non-empty lookups are cached.
const BRIDGE_APPS_ROOT_TTL_MS = 60_000;
const BRIDGE_APPS_ROOT_MAX_ENTRIES = 500;
const bridgeAppsRootMemo = new WeakMap<
  RuntimeBridge,
  Map<string, { at: number; value: string }>
>();

async function getMemoizedBridgeHostAppsRoot(
  bridge: RuntimeBridge,
  tokenKey: string,
): Promise<string | undefined> {
  let perToken = bridgeAppsRootMemo.get(bridge);
  if (!perToken) {
    perToken = new Map();
    bridgeAppsRootMemo.set(bridge, perToken);
  }
  const now = Date.now();
  const memo = perToken.get(tokenKey);
  if (memo && now - memo.at < BRIDGE_APPS_ROOT_TTL_MS) {
    return memo.value;
  }
  if (memo) {
    perToken.delete(tokenKey);
  }
  const value = await getBridgeHostAppsRoot(bridge);
  if (value) {
    if (perToken.size >= BRIDGE_APPS_ROOT_MAX_ENTRIES) {
      for (const [k, entry] of perToken) {
        if (now - entry.at >= BRIDGE_APPS_ROOT_TTL_MS) {
          perToken.delete(k);
        }
      }
      while (perToken.size >= BRIDGE_APPS_ROOT_MAX_ENTRIES) {
        const oldest = perToken.keys().next().value;
        if (oldest === undefined) break;
        perToken.delete(oldest);
      }
    }
    perToken.set(tokenKey, { at: Date.now(), value });
  }
  return value;
}

/** Longer than any id a client may send, for answers whose final envelope is built elsewhere. */
export const RESERVED_WIRE_ID = "x".repeat(512);

export interface McpToolCall {
  token: McpTokenRecord;
  toolName: string;
  /** `arguments` exactly as the AI sent them. */
  rawArgs: unknown;
  /** JSON-RPC id, counted when an answer must stay under a size limit. */
  wireId: JsonRpcId;
}

/** Null when this handler does not know the tool. */
export type McpToolHandler = (call: McpToolCall) => Promise<McpToolResult | null>;

export const toolArguments = (rawArgs: unknown): Record<string, unknown> =>
  rawArgs && typeof rawArgs === "object" ? (rawArgs as Record<string, unknown>) : {};

export const passExpiresAtMs = (token: McpTokenRecord): number =>
  token.expiresAt ? Date.parse(token.expiresAt) : Infinity;

export function normalizeGitUrlForComparison(rawUrl: string): string {
  return rawUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

export function isRepoBoundToAllowedApp(
  store: RegistryStore,
  token: McpTokenRecord,
  rawRepoUrl: string,
): boolean {
  const target = normalizeGitUrlForComparison(rawRepoUrl);
  for (const allowedSlug of token.allowedSlugs) {
    const existing = store.getApp(allowedSlug);
    if (
      existing?.gitRepoUrl &&
      normalizeGitUrlForComparison(existing.gitRepoUrl) === target
    ) {
      return true;
    }
  }
  return false;
}

export type McpContext = ReturnType<typeof createMcpContext>;

/**
 * AI tools read "asleep" instead of "stopped": nothing is wrong with the app, and it must not
 * be started just to look at it.
 */
export function withSleepStatus(app: AppRecord): Omit<AppRecord, "status"> & { status: string } {
  return isAsleep(app) ? { ...app, status: "asleep" } : app;
}

/** What every tool and resource shares: pass-scoped views, access checks and the approval gate. */
export function createMcpContext(deps: McpToolDeps) {
  const { store, bridge, executor, links, appsRoot, hostAppsRoot } = deps;
  const deployGraceMs = deps.mcpDeployGraceMs ?? DEFAULT_MCP_DEPLOY_GRACE_MS;
  const telemetryCollector =
    deps.telemetryCollector ?? new TelemetryCollector({ store, bridge });

  async function confirmLiveAppPassword(
    app: AppRecord,
  ): Promise<{ app: AppRecord; unconfirmed: boolean }> {
    if (!app.passwordProtected) return { app, unconfirmed: false };
    if (!bridge.appPassword) {
      return { app: { ...app, passwordProtected: false }, unconfirmed: true };
    }
    try {
      const status = await bridge.appPassword({ action: "status", slug: app.slug });
      if (status.passwordProtected === true) {
        return { app, unconfirmed: false };
      }
      return { app: { ...app, passwordProtected: false }, unconfirmed: true };
    } catch {
      return { app: { ...app, passwordProtected: false }, unconfirmed: true };
    }
  }

  async function listVisibleApps(
    token: McpTokenRecord,
    options?: { confirmPasswords?: boolean },
  ) {
    const allApps = await getCoalescedSyncAppStatuses(store, bridge);
    const visible = allApps.filter((a) => isSlugAllowedForToken(token, a.slug));
    if (options?.confirmPasswords === false) {
      return visible;
    }
    return Promise.all(visible.map(async (app) => (await confirmLiveAppPassword(app)).app));
  }

  function listVisibleApprovals(
    token: McpTokenRecord,
    options: {
      status?: "pending" | "approved" | "rejected" | "executed" | "failed";
      limit?: number;
    } = {},
  ) {
    const limit = options.limit ?? 50;
    return store
      .listApprovals(
        options.status ? { status: options.status, limit } : { limit },
      )
      .filter((a) =>
        token.allowedSlugs.length > 0
          ? Boolean(a.targetSlug && isSlugAllowedForToken(token, a.targetSlug))
          : true,
      );
  }

  function listVisibleAuditEvents(
    token: McpTokenRecord,
    options: {
      limit: number;
      query?: string;
      targetSlug?: string;
    },
  ) {
    return store.listAuditEvents({
      limit: options.limit,
      ...(options.query ? { query: options.query } : {}),
      ...(options.targetSlug ? { targetSlug: options.targetSlug } : {}),
      ...(token.allowedSlugs.length > 0
        ? { allowedSlugs: token.allowedSlugs }
        : {}),
    });
  }

  async function buildHostHealthSummary(token: McpTokenRecord) {
    const [stats, apps] = await Promise.all([
      bridge.getHostStats(),
      listVisibleApps(token, { confirmPasswords: false }),
    ]);
    telemetryCollector.recordFromStats(stats);
    const insights = analyzePerformanceInsights({
      metrics: stats.metrics,
      disk: stats.disk,
    });
    return {
      ...stats,
      insights,
      appCount: apps.length,
      runningApps: apps.filter((a) => a.status === "running").length,
    };
  }

  async function buildHostPerformanceSummary(
    token: McpTokenRecord,
    range: TelemetryRange = "1h",
  ) {
    const perf = await getCoalescedHostPerformance(bridge);
    telemetryCollector.recordFromStats({
      metrics: perf.metrics,
      disk: perf.disk,
      ...(perf.filesystems ? { filesystems: perf.filesystems } : {}),
    });
    const isAppLocked = token.allowedSlugs.length > 0;
    const registeredSlugs = isAppLocked
      ? new Set(store.listApps().map((a) => a.slug))
      : null;
    const visibleContainers = isAppLocked
      ? perf.containers.filter(
          (c) =>
            c.appSlug !== null &&
            (c.role === "app" || c.role === "companion") &&
            registeredSlugs!.has(c.appSlug) &&
            isSlugAllowedForToken(token, c.appSlug),
        )
      : perf.containers;
    const visibleProcesses = isAppLocked ? [] : perf.topProcesses;
    const insights = analyzePerformanceInsights({
      metrics: perf.metrics,
      disk: perf.disk,
      containers: visibleContainers,
    }).filter(
      (i) => i.appSlug === null || isSlugAllowedForToken(token, i.appSlug),
    );
    const { summary } = telemetryCollector.getHistory(range, 120);
    return {
      metrics: perf.metrics,
      disk: perf.disk,
      containers: visibleContainers,
      topProcesses: visibleProcesses,
      ...(isAppLocked ? { processesHiddenForAppScope: true } : {}),
      dockerStatsAvailable: perf.dockerStatsAvailable,
      range,
      summary,
      insights,
      collectedAt: perf.collectedAt,
    };
  }

  function buildScopedSetupView(token: McpTokenRecord) {
    const setup = store.getSetupState();
    if (token.allowedSlugs.length > 0) {
      return {
        appsBaseDomain: setup.appsBaseDomain,
        httpsActive: setup.httpsActive,
        tlsStatus: setup.tlsStatus,
      };
    }
    return setup;
  }

  function checkSlugAccess(
    token: McpTokenRecord,
    slug: string,
    toolName: string,
  ): McpToolResult | null {
    if (isSlugAllowedForToken(token, slug)) {
      return null;
    }
    store.recordAudit({
      actor: "agent",
      actorTokenId: token.id,
      action: "mcp.blocked_app_scope",
      targetSlug: slug,
      summary: `Blocked AI pass "${token.name}" from running ${toolName} on app "${slug}" (allowed: ${token.allowedSlugs.join(", ")})`,
      riskLevel: "high",
    });
    return toolErr(
      `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot access app "${slug}".`,
    );
  }

  function checkHostToolAccess(
    token: McpTokenRecord,
    toolName: string,
  ): McpToolResult | null {
    if (token.allowedSlugs.length === 0) {
      return null;
    }
    store.recordAudit({
      actor: "agent",
      actorTokenId: token.id,
      action: "mcp.blocked_app_scope",
      targetSlug: null,
      summary: `Blocked app-locked AI pass "${token.name}" from running host tool ${toolName} (allowed apps: ${token.allowedSlugs.join(", ")})`,
      riskLevel: "high",
    });
    return toolErr(
      `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot run host-level tool "${toolName}".`,
    );
  }

  async function resolveFileReadRestrictions(
    token: McpTokenRecord,
    targetPath: string,
    toolName: "list_files" | "read_file",
  ): Promise<
    | { ok: true; restrictToSlugs?: string[]; restrictToAppsRoot?: boolean }
    | { ok: false; error: McpToolResult }
  > {
    const canReadHostRoots =
      token.scope === "auto-approve" || token.scope === "host-admin";
    if (token.allowedSlugs.length === 0 && canReadHostRoots) {
      return { ok: true };
    }

    const bridgeAppsRoot = await getMemoizedBridgeHostAppsRoot(
      bridge,
      token.id,
    );
    // Re-verify pass status after awaiting the bridge apps-root lookup so a
    // pass revoked mid-request cannot proceed to read or list host files.
    if (!store.isMcpTokenActive(token.id)) {
      const expired = token.expiresAt && Date.parse(token.expiresAt) <= Date.now();
      store.recordAudit({
        actor: "agent",
        actorTokenId: token.id,
        action: expired ? "mcp.blocked_expired_token" : "mcp.blocked_revoked_token",
        targetSlug: null,
        summary: `Blocked ${expired ? "expired" : "revoked"} AI pass "${token.name}" from running ${toolName}`,
        riskLevel: "high",
      });
      return {
        ok: false,
        error: toolErr(
          `Permission denied: AI pass "${token.name}" has expired or been revoked.`,
        ),
      };
    }

    // Recognize both the canonical apps root reported by the bridge and the
    // configured host apps root (in case an ancestor directory is a symlink,
    // e.g. /var/lib/vpsagent -> /mnt/vpsagent). Pass restrictions are still
    // forwarded to the bridge so it enforces the real filesystem boundaries.
    const configuredAppsRoot = hostAppsRoot ?? appsRoot;
    const recognizedAppsRoots = Array.from(
      new Set(
        [bridgeAppsRoot, configuredAppsRoot]
          .filter((root): root is string => Boolean(root))
          .map((root) => path.resolve(root)),
      ),
    );

    if (token.allowedSlugs.length > 0) {
      if (recognizedAppsRoots.length > 0) {
        const withinAllowedApp = recognizedAppsRoots.some((resolvedAppsRoot) =>
          token.allowedSlugs.some((slug) =>
            isPathWithinDir(targetPath, path.join(resolvedAppsRoot, slug)),
          ),
        );
        if (!withinAllowedApp) {
          store.recordAudit({
            actor: "agent",
            actorTokenId: token.id,
            action: "mcp.blocked_app_scope",
            targetSlug: null,
            summary: `Blocked app-locked AI pass "${token.name}" from running ${toolName} outside allowed app folders (${token.allowedSlugs.join(", ")})`,
            riskLevel: "high",
          });
          return {
            ok: false,
            error: toolErr(
              `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and can only access files inside those app folders.`,
            ),
          };
        }
      }
      return { ok: true, restrictToSlugs: token.allowedSlugs };
    }

    if (
      recognizedAppsRoots.length > 0 &&
      !recognizedAppsRoots.some((root) => isPathWithinDir(targetPath, root))
    ) {
      store.recordAudit({
        actor: "agent",
        actorTokenId: token.id,
        action: "mcp.blocked_host_scope",
        targetSlug: null,
        summary: `Blocked ${token.scope} AI pass "${token.name}" from running ${toolName} outside apps root`,
        riskLevel: "high",
      });
      return {
        ok: false,
        error: toolErr(
          `Permission denied: "${token.scope}" passes can only read or list files inside the apps directory. Reading host folders (/srv, /opt/apps, /tmp/vpsagent-work) requires an "auto-approve" or "host-admin" pass.`,
        ),
      };
    }
    return { ok: true, restrictToAppsRoot: true };
  }

  async function handleMutation(
    token: McpTokenRecord,
    input: {
      action: ApprovalActionType;
      targetSlug: string | null;
      summary: string;
      payload: Record<string, unknown>;
      riskLevel: RiskLevel;
      run: () => Promise<unknown>;
    },
  ) {
    if (isHostAdminAction(input.action) || !input.targetSlug) {
      const hostDenied = checkHostToolAccess(token, input.action);
      if (hostDenied) {
        return hostDenied;
      }
    }
    if (input.targetSlug) {
      const denied = checkSlugAccess(token, input.targetSlug, input.action);
      if (denied) {
        return denied;
      }
    }

    if (!canScopeMutate(token.scope)) {
      store.recordAudit({
        actor: "agent",
        actorTokenId: token.id,
        action: "mcp.blocked_mutation",
        targetSlug: input.targetSlug,
        summary: `Blocked read-only key "${token.name}" from running ${input.action}`,
        riskLevel: "high",
      });
      return toolErr(
        `Permission denied: key "${token.name}" is read-only and cannot perform or queue "${input.action}".`,
      );
    }

    if (isHostAdminAction(input.action) && !(await isHostAdminEnabled(bridge))) {
      store.recordAudit({
        actor: "agent",
        actorTokenId: token.id,
        action: "mcp.blocked_host_admin_disabled",
        targetSlug: null,
        summary: `Blocked AI pass "${token.name}" from running ${input.action} because host administration is turned off on this server`,
        riskLevel: "medium",
      });
      return toolErr(buildHostAdminDisabledError(input.action));
    }

    let firstPubAdminTemplateName: string | null = null;
    if (
      (input.action === "set_domain" ||
        input.action === "deploy_app" ||
        input.action === "update_app_settings" ||
        input.action === "rollback_app") &&
      input.targetSlug
    ) {
      const existingForPub = store.getApp(input.targetSlug);
      const effectiveDomain =
        input.action === "set_domain"
          ? typeof input.payload.domain === "string" && input.payload.domain.trim()
            ? input.payload.domain.trim()
            : null
          : input.action === "deploy_app"
            ? typeof input.payload.domain === "string" && input.payload.domain.trim()
              ? input.payload.domain.trim()
              : existingForPub?.domain ??
                (input.payload.noDomain !== true && store.getSetupState().appsBaseDomain
                  ? `${input.targetSlug}.${store.getSetupState().appsBaseDomain}`
                  : null)
            : (existingForPub?.domain ?? null);
      const requestedTemplate =
        typeof input.payload.template === "string" ? input.payload.template : null;
      const requestedImage =
        input.action === "rollback_app"
          ? (existingForPub?.previousImage ?? null)
          : typeof input.payload.image === "string"
            ? input.payload.image
            : null;
      const firstPub = firstPublicationAdminTemplate(
        existingForPub,
        requestedTemplate,
        effectiveDomain,
        requestedImage,
      );
      if (firstPub && !(await hasConfirmedHostPassword(bridge, input.targetSlug))) {
        firstPubAdminTemplateName = firstPub.name;
      }
    }

    // Re-verify pass status after any async check (such as isHostAdminEnabled)
    // so a pass revoked mid-request cannot queue approvals or run mutations.
    if (!store.isMcpTokenActive(token.id)) {
      return toolErr(
        `Permission denied: AI pass "${token.name}" has expired or been revoked.`,
      );
    }

    if (
      firstPubAdminTemplateName !== null ||
      requiresApprovalForScope(token.scope, input.action) ||
      (token.scope === "safe-auto-deploy" &&
        input.action === "promote_preview" &&
        input.payload.deletePreviewAfter === true)
    ) {
      const appSecrets = input.targetSlug
        ? store.getAppSecretValuesForScrubbing(input.targetSlug)
        : [];
      const safeSummary = scrubSecretValuesFromText(input.summary, appSecrets);
      const safePreview = buildSafeApprovalPreview(input.action, input.payload, appSecrets);
      const approval = store.createApproval({
        action: input.action,
        targetSlug: input.targetSlug,
        summary: safeSummary,
        payload: safePreview,
        executionPayload: input.payload,
        requestedBy: token.name,
        tokenId: token.id,
        tokenScope: token.scope,
        riskLevel: input.riskLevel,
      });
      store.recordAudit({
        actor: "agent",
        actorTokenId: token.id,
        action: "approval.requested",
        targetSlug: input.targetSlug,
        summary: `AI key "${token.name}" requested approval (${approval.id}): ${safeSummary}`,
        riskLevel: input.riskLevel,
      });
      deps.notifier?.notifyApprovalPending(approval);
      const dashboardUrl = links.approvals();
      return toolOk({
        status: "pending_approval",
        approvalId: approval.id,
        action: approval.action,
        targetSlug: approval.targetSlug,
        dashboardUrl,
        message:
          firstPubAdminTemplateName !== null
            ? `${firstPubAdminTemplateName} lets the first visitor create the administrator account, so publishing it for the first time requires owner approval (or an app password gate first). Ask the server owner to review and click Approve in the VPSAgent dashboard${dashboardUrl ? ` (${dashboardUrl})` : ""} — you can call wait_for_approval with approvalId "${approval.id}".`
            : input.action === "delete_app" && token.scope === "safe-auto-deploy"
              ? `Deleting an app always requires human confirmation under Safe Auto-Deploy. Ask the server owner to review and click Approve in the VPSAgent dashboard${dashboardUrl ? ` (${dashboardUrl})` : ""} — you can call wait_for_approval with approvalId "${approval.id}".`
              : `Action queued for human approval. Ask the server owner to click Approve in the VPSAgent dashboard${dashboardUrl ? ` (${dashboardUrl})` : ""} — you can call wait_for_approval with approvalId "${approval.id}" to wait for their decision.`,
      });
    }

    const result = await input.run();
    if (
      result &&
      typeof result === "object" &&
      "status" in result &&
      (result as { status: unknown }).status === "deploying"
    ) {
      return toolOk(result);
    }
    const failedExit =
      result &&
      typeof result === "object" &&
      "exitCode" in result &&
      typeof (result as { exitCode: unknown }).exitCode === "number" &&
      (result as { exitCode: number }).exitCode !== 0;
    const failedOk =
      result &&
      typeof result === "object" &&
      "ok" in result &&
      (result as { ok: unknown }).ok === false;
    if (failedExit || failedOk) {
      const safe = redactStructuredValue({ status: "failed", result });
      return {
        content: [{ type: "text", text: JSON.stringify(safe) }],
        isError: true,
      };
    }
    return toolOk({ status: "executed", result });
  }

  return {
    store,
    bridge,
    serverIp: deps.serverIp,
    executor,
    links,
    appVersion: deps.appVersion,
    deployGraceMs,
    telemetryCollector,
    confirmLiveAppPassword,
    listVisibleApps,
    listVisibleApprovals,
    listVisibleAuditEvents,
    buildHostHealthSummary,
    buildHostPerformanceSummary,
    buildScopedSetupView,
    checkSlugAccess,
    checkHostToolAccess,
    resolveFileReadRestrictions,
    handleMutation,
  };
}
