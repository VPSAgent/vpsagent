import { z } from "zod";
import {
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  type RuntimeTailscaleStatus,
  TelemetryRangeSchema,
  canScopeMutate,
  isHostAdminEnabled,
  isSlugAllowedForToken,
  redactStructuredValue,
  scrubAppDeploymentRecord,
  scrubAppInspectResult,
  scrubAppLogLines,
  validateAppSlug,
} from "@vpsagent/shared";
import { checkAddresses } from "./address-check.js";
import { readAppLogsSince } from "./app-logs.js";
import { InspectGitInputSchema } from "./executor.js";
import {
  type McpContext,
  type McpToolHandler,
  TAILSCALE_RECONCILE_COOLDOWN_MS,
  isRepoBoundToAllowedApp,
  passExpiresAtMs,
  toolArguments,
} from "./mcp-context.js";
import { diagnoseApp, diagnoseServer } from "./mcp-diagnostics.js";
import {
  type McpToolResult,
  budgetWireLogsResponse,
  toolErr,
  toolOk,
} from "./mcp-results.js";
import { templateFollowUp } from "./template-apps.js";
import { LAUNCHABLE_KINDS } from "./project-kinds.js";

// --- get_setup_status tailscale memo ---------------------------------------
// Caches bridge.getTailscaleStatus() for TAILSCALE_RECONCILE_COOLDOWN_MS keyed
// on the store plus the setup state's tailscale fingerprint, so a connect/serve
// flow that updates setup state always triggers an immediate refetch. Errors
// are never cached (rejections propagate and clear the in-flight slot).
const tailscaleStatusMemo = new WeakMap<
  RegistryStore,
  { key: string; at: number; value: RuntimeTailscaleStatus }
>();
const tailscaleStatusInFlight = new WeakMap<
  RegistryStore,
  Promise<RuntimeTailscaleStatus>
>();

function tailscaleMemoKey(store: RegistryStore): string {
  const setup = store.getSetupState();
  return `${setup.tailscaleDomain ?? ""}:${setup.tailscaleServeEnabled ? 1 : 0}`;
}

async function getMemoizedTailscaleStatus(
  store: RegistryStore,
  bridge: RuntimeBridge,
): Promise<RuntimeTailscaleStatus> {
  const key = tailscaleMemoKey(store);
  const memo = tailscaleStatusMemo.get(store);
  const now = Date.now();
  if (memo && memo.key === key && now - memo.at < TAILSCALE_RECONCILE_COOLDOWN_MS) {
    return memo.value;
  }
  let inFlight = tailscaleStatusInFlight.get(store);
  if (!inFlight) {
    inFlight = bridge
      .getTailscaleStatus!()
      .then((value) => {
        tailscaleStatusMemo.set(store, { key, at: Date.now(), value });
        return value;
      })
      .finally(() => {
        tailscaleStatusInFlight.delete(store);
      });
    tailscaleStatusInFlight.set(store, inFlight);
  }
  return inFlight;
}

/** Tools that never change anything. */
export function createReadTools(context: McpContext): McpToolHandler {
  const {
    store,
    bridge,
    serverIp,
    executor,
    links,
    telemetryCollector,
    listVisibleApps,
    listVisibleApprovals,
    listVisibleAuditEvents,
    buildHostHealthSummary,
    buildHostPerformanceSummary,
    checkSlugAccess,
    checkHostToolAccess,
    resolveFileReadRestrictions,
  } = context;

  return async ({ token, toolName, rawArgs, wireId }) => {
    const args = toolArguments(rawArgs);
    let callResult: McpToolResult;
    switch (toolName) {
      case "get_server_info": {
        const [stats, visibleApps, hostAdminEnabled] = await Promise.all([
          bridge.getHostStats(),
          listVisibleApps(token),
          isHostAdminEnabled(bridge),
        ]);
        const setup = store.getSetupState();
        const gitCredentials = store.listGitCredentials();
        const isAppLocked = token.allowedSlugs.length > 0;
        const canRunHostAdminActions =
          hostAdminEnabled && !isAppLocked && canScopeMutate(token.scope);
        callResult = toolOk({
          server: {
            vpsagentVersion: context.appVersion,
            dashboardUrl: links.home(),
            appsBaseDomain: setup.appsBaseDomain,
            httpsActive: setup.httpsActive,
            tlsStatus: setup.tlsStatus,
            tailscaleDomain: setup.tailscaleDomain,
            tailscaleServeEnabled: setup.tailscaleServeEnabled,
            tailscaleUrl:
              setup.tailscaleServeEnabled && setup.tailscaleDomain
                ? `https://${setup.tailscaleDomain}`
                : null,
            hostAdminEnabled,
            hostAdminStatus: hostAdminEnabled
              ? "enabled"
              : "disabled_by_default",
            publicReposSupported: true,
            privateReposSupported: true,
            githubConnected: gitCredentials.length > 0,
            githubCredentials: isAppLocked
              ? []
              : gitCredentials.map((c) => ({
                  id: c.id,
                  label: c.label,
                  accountLogin: c.accountLogin,
                  isDefault: c.isDefault,
                })),
            githubSettingsUrl: links.page("keys/github"),
            autoDetectedRuntimes: LAUNCHABLE_KINDS,
            supportedCompanions: ["postgres", "redis"],
            defaultLimits: { cpuLimit: "0.5", memoryLimitMb: 512 },
          },
          visitorPass: {
            name: token.name,
            scope: token.scope,
            allowedSlugs: token.allowedSlugs,
            restrictedToSpecificApps: token.allowedSlugs.length > 0,
            deleteRequiresApproval:
              token.scope === "approval-required" ||
              token.scope === "safe-auto-deploy",
            canRunHostAdminActions,
            hostAdminRequiresApproval:
              canRunHostAdminActions && token.scope !== "host-admin",
          },
          host: stats,
          apps: {
            totalVisible: visibleApps.length,
            running: visibleApps.filter((a) => a.status === "running").length,
          },
        });
        break;
      }

      case "diagnose": {
        const input = z.strictObject({ slug: z.string().optional() })
          .default({})
          .safeParse(rawArgs);
        if (!input.success) {
          callResult = toolErr("Expected an object with an optional app slug.");
          break;
        }
        let slug: string | undefined;
        try {
          if (input.data.slug !== undefined) slug = validateAppSlug(input.data.slug);
        } catch {
          callResult = toolErr("Invalid app slug.");
          break;
        }
        const denied = slug
          ? checkSlugAccess(token, slug, toolName)
          : checkHostToolAccess(token, toolName);
        if (denied) {
          callResult = denied;
          break;
        }
        try {
          const report = slug
            ? await diagnoseApp(store, bridge, slug)
            : await diagnoseServer(store, bridge);
          callResult = report ? toolOk(report) : toolErr("App not found.");
        } catch {
          callResult = toolErr("Could not read diagnostic data. Please retry.");
        }
        break;
      }

      case "get_host_health": {
        callResult = toolOk(await buildHostHealthSummary(token));
        break;
      }

      case "get_host_performance": {
        const rawRange =
          typeof args.range === "string" && args.range.trim()
            ? args.range.trim()
            : "1h";
        const parsedRange = TelemetryRangeSchema.safeParse(rawRange);
        if (!parsedRange.success) {
          callResult = toolErr(
            'Invalid range. Use one of: "15m", "1h", "6h", "24h".',
          );
          break;
        }
        callResult = toolOk(
          await buildHostPerformanceSummary(token, parsedRange.data),
        );
        break;
      }

      case "get_telemetry_history": {
        const rawRange =
          typeof args.range === "string" && args.range.trim()
            ? args.range.trim()
            : "1h";
        const parsedRange = TelemetryRangeSchema.safeParse(rawRange);
        if (!parsedRange.success) {
          callResult = toolErr(
            'Invalid range. Use one of: "15m", "1h", "6h", "24h".',
          );
          break;
        }
        const maxPoints =
          typeof args.maxPoints === "number" && Number.isFinite(args.maxPoints)
            ? Math.min(Math.max(Math.trunc(args.maxPoints), 10), 120)
            : 60;
        // Ensure at least one fresh sample exists if history is currently empty
        const existing = telemetryCollector.getHistory(
          parsedRange.data,
          maxPoints,
        );
        if (existing.history.length === 0) {
          await telemetryCollector.sampleNow();
        }
        const result = telemetryCollector.getHistory(
          parsedRange.data,
          maxPoints,
        );
        callResult = toolOk({
          range: result.range,
          summary: result.summary,
          samples: result.history,
        });
        break;
      }

      case "list_github_repos": {
        if (token.allowedSlugs.length > 0) {
          store.recordAudit({
            actor: "agent",
            actorTokenId: token.id,
            action: "mcp.blocked_app_scope",
            targetSlug: null,
            summary: `Blocked AI pass "${token.name}" from listing GitHub repos (locked to ${token.allowedSlugs.join(", ")})`,
            riskLevel: "high",
          });
          callResult = toolErr(
            `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot list the owner's GitHub repositories.`,
          );
          break;
        }
        const query =
          typeof args.query === "string" && args.query.trim()
            ? args.query.trim()
            : undefined;
        const credentialId =
          typeof args.credentialId === "string" && args.credentialId.trim()
            ? args.credentialId.trim()
            : undefined;
        const limit =
          typeof args.limit === "number"
            ? Math.min(Math.max(Math.trunc(args.limit), 1), 100)
            : 30;
        const res = await executor.listGithubRepos({
          ...(credentialId ? { credentialId } : {}),
          ...(query ? { query } : {}),
          limit,
        });
        const githubSettingsUrl = links.page("keys/github");
        if (!res.connected) {
          callResult = toolOk({
            connected: false,
            repos: [],
            githubSettingsUrl,
            message:
              "No GitHub access token is connected yet. Share githubSettingsUrl with the owner so they can paste a Read-only Contents token directly into the encrypted VPSAgent dashboard.",
          });
          break;
        }
        callResult = toolOk({
          connected: true,
          repos: res.repos,
          hasMore: res.hasMore,
          errors: res.errors,
          githubSettingsUrl,
        });
        break;
      }

      case "inspect_git_repo": {
        const parsedInput = InspectGitInputSchema.parse(args);
        const allowSavedGitCredentials =
          token.allowedSlugs.length === 0 ||
          isRepoBoundToAllowedApp(store, token, parsedInput.gitRepoUrl);
        if (!allowSavedGitCredentials && parsedInput.gitCredentialId) {
          store.recordAudit({
            actor: "agent",
            actorTokenId: token.id,
            action: "mcp.blocked_app_scope",
            targetSlug: null,
            summary: `Blocked app-locked pass "${token.name}" from inspecting unrelated repo with saved GitHub credentials`,
            riskLevel: "high",
          });
          callResult = toolErr(
            `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot use saved GitHub credentials for an unrelated repository.`,
          );
          break;
        }
        try {
          const inspected = await executor.inspectGitRepo(parsedInput, {
            allowSavedGitCredentials,
          });
          callResult = toolOk({
            ...inspected,
            canDeployWithCurrentPass:
              canScopeMutate(token.scope) &&
              isSlugAllowedForToken(token, inspected.suggestedSlug),
            secretHandlingHint:
              inspected.envExampleKeys.length > 0
                ? "This repository lists settings in .env.example. After deploying, share the returned envSettingsUrl with the server owner so they can enter private API keys directly in the encrypted dashboard instead of pasting secrets into chat."
                : null,
          });
        } catch (err) {
          if (err instanceof RuntimeBridgeError && err.statusCode === 401) {
            if (!allowSavedGitCredentials) {
              callResult = toolErr(
                `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot access unrelated private repositories using the owner's saved GitHub credentials.`,
              );
              break;
            }
            callResult = toolErr(
              `${err.message} Connect or update a GitHub token at ${links.page("keys/github")}.`,
            );
            break;
          }
          throw err;
        }
        break;
      }

      case "list_apps": {
        const rawApps = await listVisibleApps(token);
        const apps = await Promise.all(
          rawApps.map(async (entry) => {
            if (!entry.passwordProtected || !bridge.appPassword) return entry;
            try {
              const hostPw = await bridge.appPassword({ action: "status", slug: entry.slug });
              return hostPw.passwordProtected === true
                ? entry
                : { ...entry, passwordProtected: false };
            } catch {
              return { ...entry, passwordProtected: false };
            }
          }),
        );
        callResult = toolOk({ apps });
        break;
      }

      case "get_deployment": {
        const deploymentId = String(args.deploymentId ?? "").trim();
        if (!deploymentId) {
          callResult = toolErr("Field 'deploymentId' is required.");
          break;
        }
        const deployment = store.getDeployment(deploymentId);
        if (!deployment) {
          callResult = toolErr(`Deployment "${deploymentId}" not found.`);
          break;
        }
        const denied = checkSlugAccess(token, deployment.slug, toolName);
        if (denied) {
          callResult = denied;
          break;
        }
        const app = store.getApp(deployment.slug);
        const missingEnvKeys = executor.getMissingEnvKeys(
          deployment.slug,
          app,
        );
        const scrubbedDeployment = scrubAppDeploymentRecord(
          deployment,
          store.getAppSecretValuesForScrubbing(deployment.slug),
        );
        callResult = toolOk({
          deployment: scrubbedDeployment,
          app,
          liveUrl: app?.domain ? `https://${app.domain}` : null,
          missingEnvKeys,
          envSettingsUrl:
            missingEnvKeys.length > 0
              ? links.app(deployment.slug, "env")
              : null,
          deploymentsUrl: links.app(deployment.slug, "deployments"),
        });
        break;
      }

      case "list_deployments": {
        const rawSlug =
          typeof args.slug === "string" && args.slug.trim()
            ? validateAppSlug(args.slug.trim())
            : undefined;
        if (rawSlug) {
          const denied = checkSlugAccess(token, rawSlug, toolName);
          if (denied) {
            callResult = denied;
            break;
          }
        }
        const rawLimit =
          typeof args.limit === "number"
            ? Math.min(Math.max(Math.trunc(args.limit), 1), 50)
            : 10;
        const secretCache = new Map<string, string[]>();
        const deployments = store
          .listDeployments({
            ...(rawSlug ? { slug: rawSlug } : {}),
            limit: rawLimit,
          })
          .filter((d) => isSlugAllowedForToken(token, d.slug))
          .map((d) => {
            let secrets = secretCache.get(d.slug);
            if (!secrets) {
              secrets = store.getAppSecretValuesForScrubbing(d.slug);
              secretCache.set(d.slug, secrets);
            }
            return scrubAppDeploymentRecord(d, secrets);
          });
        callResult = toolOk({ deployments });
        break;
      }

      case "get_app_logs": {
        const slug = validateAppSlug(String(args.slug ?? ""));
        const denied = checkSlugAccess(token, slug, toolName);
        if (denied) {
          callResult = denied;
          break;
        }
        const tail =
          typeof args.tail === "number"
            ? Math.min(Math.max(Math.trunc(args.tail), 1), 500)
            : 100;
        if (args.since !== undefined) {
          const { lines, truncated, restartAt, ...news } = await readAppLogsSince(
            store,
            bridge,
            slug,
            tail,
            String(args.since),
          );
          const kept = budgetWireLogsResponse(wireId, slug, lines, Boolean(truncated), 46 * 1024);
          callResult = toolOk({
            ...news,
            ...kept,
            skipped: Boolean(news.skipped) || kept.lines.length < lines.length,
            restarted: typeof restartAt === "number",
          });
          break;
        }
        const detailed = bridge.getLogsDetailed
          ? await bridge.getLogsDetailed(slug, tail)
          : { slug, lines: await bridge.getLogs(slug, tail), truncated: false };
        const appSecrets = store.getAppSecretValuesForScrubbing(slug);
        const scrubbedLines = scrubAppLogLines(detailed.lines, appSecrets);
        const budgeted = budgetWireLogsResponse(
          wireId,
          slug,
          scrubbedLines,
          Boolean(detailed.truncated),
        );
        callResult = toolOk(budgeted);
        break;
      }

      case "inspect_app": {
        const slug = validateAppSlug(String(args.slug ?? ""));
        const denied = checkSlugAccess(token, slug, toolName);
        if (denied) {
          callResult = denied;
          break;
        }
        const app = store.getApp(slug);
        const rawInspect = await bridge.inspectWorkload(slug, {
          probeHttp:
            typeof args.probeHttp === "boolean"
              ? args.probeHttp
              : (app?.probeHttp ?? false),
          internalPort: app?.internalPort ?? 8080,
          probePath:
            typeof args.probePath === "string"
              ? args.probePath
              : (app?.probePath ?? "/"),
        });
        const appSecrets = store.getAppSecretValuesForScrubbing(slug);
        const inspect = scrubAppInspectResult(rawInspect, appSecrets);
        const envVars = store.listAppEnvVars(slug);
        const missingEnvKeys = executor.getMissingEnvKeys(slug, app);
        const envRequest = store.getAppEnvRequest(slug);
        const recentDeployments = store
          .listDeployments({ slug, limit: 5 })
          .map((d) => scrubAppDeploymentRecord(d, appSecrets));
        const addressCheck =
          app && args.checkAddresses === true
            ? await checkAddresses(store, bridge, slug, serverIp)
            : null;
        let appForInspect = app;
        let passwordProtectionUnconfirmed = false;
        if (app?.passwordProtected && bridge.appPassword) {
          try {
            const hostPw = await bridge.appPassword({ action: "status", slug });
            if (hostPw.passwordProtected !== true) {
              appForInspect = { ...app, passwordProtected: false };
              passwordProtectionUnconfirmed = true;
            }
          } catch {
            appForInspect = { ...app, passwordProtected: false };
            passwordProtectionUnconfirmed = true;
          }
        }
        callResult = toolOk({
          app: appForInspect,
          ...(passwordProtectionUnconfirmed
            ? {
                passwordProtectionUnconfirmed: true,
                passwordWarning:
                  "A password is saved for this app, but live host protection could not be confirmed — visitors may currently have access.",
              }
            : {}),
          inspect,
          ...(addressCheck ? { addressCheck } : {}),
          envVars,
          liveUrl: app?.domain ? `https://${app.domain}` : null,
          missingEnvKeys,
          envRequest,
          envSettingsUrl:
            missingEnvKeys.length > 0 || envRequest !== null
              ? links.app(slug, "env")
              : null,
          recentDeployments,
        });
        break;
      }

      case "list_approvals": {
        const status =
          typeof args.status === "string"
            ? (args.status as
                | "pending"
                | "approved"
                | "rejected"
                | "executed"
                | "failed")
            : undefined;
        const approvals = listVisibleApprovals(token, {
          ...(status ? { status } : {}),
          limit: 50,
        });
        callResult = toolOk({ approvals });
        break;
      }

      case "list_previews": {
        const parentSlugRaw =
          typeof args.parentSlug === "string" && args.parentSlug.trim()
            ? validateAppSlug(args.parentSlug.trim())
            : null;
        if (parentSlugRaw) {
          const denied = checkSlugAccess(
            token,
            parentSlugRaw,
            "list_previews",
          );
          if (denied) {
            callResult = denied;
            break;
          }
          const previews = store.listPreviewsForApp(parentSlugRaw);
          callResult = toolOk({ previews });
        } else {
          const previews = store
            .listApps()
            .filter(
              (a) =>
                a.previewOfSlug !== null &&
                isSlugAllowedForToken(token, a.previewOfSlug),
            );
          callResult = toolOk({ previews });
        }
        break;
      }

      case "get_audit_history": {
        const query =
          typeof args.query === "string" && args.query.trim()
            ? args.query.trim()
            : undefined;
        const targetSlug =
          typeof args.targetSlug === "string" && args.targetSlug.trim()
            ? validateAppSlug(args.targetSlug.trim())
            : undefined;
        if (targetSlug) {
          const denied = checkSlugAccess(
            token,
            targetSlug,
            "get_audit_history",
          );
          if (denied) {
            callResult = denied;
            break;
          }
        }
        const limit =
          typeof args.limit === "number"
            ? Math.min(Math.max(Math.trunc(args.limit), 1), 200)
            : 50;
        const events = listVisibleAuditEvents(token, {
          limit,
          ...(query ? { query } : {}),
          ...(targetSlug ? { targetSlug } : {}),
        });
        callResult = toolOk({ events });
        break;
      }

      case "get_setup_status": {
        let setup = store.getSetupState();
        if (args.recheckTls === true && setup.domain && bridge.checkCoreTls) {
          const checked = await bridge.checkCoreTls(setup.domain);
          setup = store.updateSetupState({
            httpsActive: checked.httpsActive,
            tlsStatus: checked.tlsStatus,
            tlsError: checked.tlsError,
          });
        }
        let tailscale = null;
        if (bridge.getTailscaleStatus) {
          try {
            const rawTs = await getMemoizedTailscaleStatus(store, bridge);
            const nextDomain = rawTs.dnsName || null;
            const nextEnabled = Boolean(
              rawTs.serveEnabled && rawTs.dnsName,
            );
            if (
              setup.tailscaleDomain !== nextDomain ||
              setup.tailscaleServeEnabled !== nextEnabled
            ) {
              setup = store.updateSetupState({
                tailscaleDomain: nextDomain,
                tailscaleServeEnabled: nextEnabled,
              });
            }
            tailscale = {
              ...rawTs,
              loginUrl: null,
            };
          } catch {
            tailscale = null;
          }
        }
        callResult = toolOk({ setup, tailscale });
        break;
      }

      case "list_files": {
        const targetPath = z.string().trim().min(1).max(1024).parse(args.path);
        const restriction = await resolveFileReadRestrictions(
          token,
          targetPath,
          "list_files",
        );
        if (!restriction.ok) {
          callResult = restriction.error;
          break;
        }
        const res = await bridge.listHostFiles({
          path: targetPath,
          showHidden:
            typeof args.showHidden === "boolean"
              ? args.showHidden
              : undefined,
          maxEntries:
            typeof args.maxEntries === "number"
              ? Math.min(Math.max(Math.trunc(args.maxEntries), 1), 500)
              : undefined,
          ...(restriction.restrictToAppsRoot
            ? { restrictToAppsRoot: true }
            : {}),
          ...(restriction.restrictToSlugs
            ? { restrictToSlugs: restriction.restrictToSlugs }
            : {}),
        });
        callResult = toolOk(res);
        break;
      }

      case "read_file": {
        const targetPath = z.string().trim().min(1).max(1024).parse(args.path);
        const restriction = await resolveFileReadRestrictions(
          token,
          targetPath,
          "read_file",
        );
        if (!restriction.ok) {
          callResult = restriction.error;
          break;
        }
        const res = await bridge.readHostFile({
          path: targetPath,
          startLine:
            typeof args.startLine === "number"
              ? Math.max(Math.trunc(args.startLine), 1)
              : undefined,
          endLine:
            typeof args.endLine === "number"
              ? Math.max(Math.trunc(args.endLine), 1)
              : undefined,
          maxBytes:
            typeof args.maxBytes === "number"
              ? Math.min(Math.max(Math.trunc(args.maxBytes), 256), 131072)
              : undefined,
          ...(restriction.restrictToAppsRoot
            ? { restrictToAppsRoot: true }
            : {}),
          ...(restriction.restrictToSlugs
            ? { restrictToSlugs: restriction.restrictToSlugs }
            : {}),
        });
        callResult = toolOk(res);
        break;
      }

      case "list_services": {
        const hostDenied = checkHostToolAccess(token, "list_services");
        if (hostDenied) {
          callResult = hostDenied;
          break;
        }
        const res = await bridge.listHostServices({
          filter: typeof args.filter === "string" ? args.filter : undefined,
          state:
            args.state === "running" ||
            args.state === "failed" ||
            args.state === "all"
              ? args.state
              : undefined,
          limit:
            typeof args.limit === "number"
              ? Math.min(Math.max(Math.trunc(args.limit), 1), 300)
              : undefined,
        });
        callResult = toolOk(res);
        break;
      }

      case "get_vps_restart_status": {
        z.object({}).strict().parse(args);
        callResult = toolOk({ status: executor.restartRecovery.status(token) });
        break;
      }

      case "wait_for_approval": {
        const approvalId = z.string().trim().min(1).max(128).parse(args.approvalId);
        const timeoutSeconds =
          typeof args.timeoutSeconds === "number"
            ? Math.min(Math.max(Math.trunc(args.timeoutSeconds), 1), 60)
            : 30;
        const deadline = Math.min(Date.now() + timeoutSeconds * 1000, passExpiresAtMs(token));
        const initialApproval = store.getApproval(approvalId);
        if (!initialApproval || initialApproval.tokenId !== token.id) {
          callResult = toolErr(`Approval request "${approvalId}" not found.`);
          break;
        }
        let approval = initialApproval;
        const isTerminal = (status: string): boolean =>
          status === "executed" || status === "rejected" || status === "failed";
        if (!isTerminal(approval.status)) {
          approval = await new Promise<typeof initialApproval>((resolve) => {
            let settled = false;
            let unsubscribe: (() => void) | null = null;
            let timer: ReturnType<typeof setTimeout> | null = null;
            let latestKnown = initialApproval;

            const finish = (latest: typeof initialApproval) => {
              if (settled) return;
              settled = true;
              if (unsubscribe) unsubscribe();
              if (timer) clearTimeout(timer);
              resolve(latest);
            };

            unsubscribe = store.onApprovalUpdated(approvalId, (updated) => {
              if (updated.tokenId !== token.id) {
                finish(latestKnown);
                return;
              }
              latestKnown = updated;
              if (isTerminal(updated.status)) {
                finish(updated);
              }
            });

            // Re-check immediately after subscribing so a concurrent transition is never missed
            const rechecked = store.getApproval(approvalId);
            if (!rechecked || rechecked.tokenId !== token.id) {
              finish(latestKnown);
              return;
            }
            latestKnown = rechecked;
            if (isTerminal(rechecked.status)) {
              finish(rechecked);
              return;
            }

            const remainingMs = Math.max(0, deadline - Date.now());
            timer = setTimeout(() => {
              const latest = store.getApproval(approvalId);
              finish(latest && latest.tokenId === token.id ? latest : latestKnown);
            }, remainingMs);
            timer.unref();
          });
        }
        const done = isTerminal(approval.status);
        const safeOutcome = redactStructuredValue({
          done,
          status: approval.status,
          approvalId: approval.id,
          action: approval.action,
          targetSlug: approval.targetSlug,
          resultSummary: approval.resultSummary,
          decisionNote: approval.decisionNote,
          message: done
            ? `Approval ${approval.id} finished with status "${approval.status}": ${approval.resultSummary ?? approval.decisionNote ?? approval.summary}`
            : `Approval ${approval.id} is still "${approval.status}" after waiting ${timeoutSeconds}s. Ask the server owner to approve it in the dashboard and call wait_for_approval again.`,
        });
        // Approved template deploys get the same credential-free follow-up data as
        // direct deploys (setup still waits for the deployment to succeed).
        const approvedTemplateApp =
          approval.action === "deploy_app" &&
          approval.status === "executed" &&
          approval.targetSlug
            ? store.getApp(approval.targetSlug)
            : null;
        const approvedTemplate = approvedTemplateApp?.runtimeOptions.template ?? null;
        const outcome =
          approvedTemplate && approvedTemplateApp
            ? {
                ...(safeOutcome as Record<string, unknown>),
                ...templateFollowUp(
                  links,
                  approvedTemplate,
                  approvedTemplateApp.slug,
                  approvedTemplateApp.domain,
                ),
                deploymentsUrl: links.app(approvedTemplateApp.slug, "deployments"),
                nextStep:
                  "Wait until the latest deployment for this app (list_deployments / get_deployment) has status 'succeeded', then follow afterDeploySteps.",
              }
            : safeOutcome;
        callResult = {
          content: [{ type: "text", text: JSON.stringify(outcome) }],
          isError: approval.status === "failed",
        };
        break;
      }

      default:
        return null;
    }
    return callResult;
  };
}
