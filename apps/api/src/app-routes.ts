import {
  type AppRecord,
  isTailscaleDomain,
  type RegistryStore,
  type RuntimeBridge,
  scrubAppInspectResult,
  scrubAppLogLines,
  validateAppSlug,
} from "@vpsagent/shared";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AdmissionController } from "./admission-controller.js";
import { LogFollowGate, readAppLogsSince, TOO_MANY_LOG_READERS } from "./app-logs.js";
import { assertSecureTransport, getRequestHost, type TransportContextOptions } from "./auth.js";
import {
  type AppExecutor,
  DeployAppInputSchema,
  UpdateAppSettingsInputSchema,
} from "./executor.js";
import type { FleetService } from "./fleet-service.js";
import { createSafeStreamedBackupResponse, handleError } from "./route-helpers.js";
import { keepInstalledTemplateValues } from "./template-apps.js";
import { registerTemplateRoutes } from "./template-routes.js";

export interface AppRoutesDeps {
  getCoalescedAppStatuses: () => Promise<AppRecord[]>;
  store: RegistryStore;
  executor: AppExecutor;
  transportOptions: TransportContextOptions;
  assertSameOriginPost: (c: Context) => Response | null;
  trustProxy: boolean;
  fleetService: FleetService;
  serverWork: { selfUpdating: boolean; manualBackupDownloads: number };
  admissionController: AdmissionController;
  bridge: RuntimeBridge;
}

/** Creating, running, backing up and deleting apps. */
export function registerAppRoutes(
  app: Hono,
  {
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
  }: AppRoutesDeps,
): void {
  // Tab 2 — Apps
  app.get("/api/apps", async (c) => {
    const apps = await getCoalescedAppStatuses();
    return c.json({ apps });
  });

  app.post("/api/apps", async (c) => {
    try {
      const body = DeployAppInputSchema.parse(
        keepInstalledTemplateValues(store, await c.req.json()),
      );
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

  registerTemplateRoutes(app, { store, handleError });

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

  // Owner-only (default-deny check on /api/*): mints a one-time T3 Code pairing link.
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
      const baseHost =
        setup.domain ||
        getRequestHost(c, trustProxy) ||
        "vps.yourdomain.com";
      // GitHub must call the main server: this one may have no public address.
      const managed = fleetService.getManagedIdentity();
      const webhookUrl = managed
        ? `${managed.link.hubOrigin}/api/webhooks/servers/${managed.key.serverId}/github/${slug}`
        : `https://${baseHost}/api/webhooks/github/${slug}`;
      const publicDomainReady = managed
        ? !isTailscaleDomain(new URL(managed.link.hubOrigin).hostname)
        : Boolean(setup.domain && setup.httpsActive && setup.tlsStatus === "active");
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
        serverWork.manualBackupDownloads = Math.max(0, serverWork.manualBackupDownloads - 1);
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
      const appRecord = store.getApp(slug);
      if (!appRecord) {
        return c.json({ error: `App "${slug}" not found.` }, 404);
      }
      const startDatabase = executor.needsDatabaseForBackup(appRecord);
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
      serverWork.manualBackupDownloads += 1;
      backupActiveIncremented = true;

      // Prefer the streaming bridge download (flat ~64 KB RAM); the buffered
      // method stays as a fallback for older bridges and test stubs.
      const reqSignal = c.req.raw.signal;
      const streamed = bridge.downloadAppBackupStream
        ? await bridge.downloadAppBackupStream(slug, { startDatabase, signal: reqSignal })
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
      const bak = await bridge.downloadAppBackup!(slug, { startDatabase });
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

  const logFollowGate = new LogFollowGate();

  app.get("/api/apps/:slug/logs", async (c) => {
    try {
      const rawTail = Number.parseInt(c.req.query("tail") ?? "100", 10);
      const tail = Number.isFinite(rawTail)
        ? Math.min(Math.max(rawTail, 1), 500)
        : 100;
      const slug = c.req.param("slug");
      const since = c.req.query("since");
      if (since !== undefined) {
        const news = await logFollowGate.run("local", () =>
          readAppLogsSince(store, bridge, slug, tail, since),
        );
        return news ? c.json(news) : c.json(TOO_MANY_LOG_READERS, 429);
      }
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
}
