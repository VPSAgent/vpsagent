import {
  type RegistryStore,
  type RuntimeBridge,
  UpdateBackupStorageInputSchema,
  validateHttpBaseUrl,
} from "@vpsagent/shared";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AdmissionController } from "./admission-controller.js";
import { assertSecureTransport, type TransportContextOptions } from "./auth.js";
import { createSafeStreamedBackupResponse, handleError } from "./route-helpers.js";
import type { AppExecutor } from "./executor.js";
import type { BackupScheduler } from "./scheduled-backups.js";

const SystemBackupBodySchema = z.object({
  includeAppData: z.boolean().optional(),
});

export interface BackupRoutesDeps {
  assertSameOriginPost: (c: Context) => Response | null;
  serverWork: { selfUpdating: boolean; manualBackupDownloads: number };
  admissionController: AdmissionController;
  bridge: RuntimeBridge;
  store: RegistryStore;
  transportOptions: TransportContextOptions;
  backupScheduler: BackupScheduler;
  executor: AppExecutor;
}

/** Server backups, backup storage and recovery points. */
export function registerBackupRoutes(
  app: Hono,
  {
    assertSameOriginPost,
    serverWork,
    admissionController,
    bridge,
    store,
    transportOptions,
    backupScheduler,
    executor,
  }: BackupRoutesDeps,
): void {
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
        serverWork.manualBackupDownloads = Math.max(0, serverWork.manualBackupDownloads - 1);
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
      const startDatabases = includeAppData
        ? store
            .listApps()
            .filter((record) => executor.needsDatabaseForBackup(record))
            .map((record) => record.slug)
        : [];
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
      serverWork.manualBackupDownloads += 1;
      backupActiveIncremented = true;

      // Prefer the streaming bridge download (flat ~64 KB RAM); the buffered
      // method stays as a fallback for older bridges and test stubs.
      const reqSignal = c.req.raw.signal;
      const streamed = bridge.downloadCoreBackupStream
        ? await bridge.downloadCoreBackupStream({
            includeAppData,
            startDatabases,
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
      const bak = await bridge.downloadCoreBackup!({ includeAppData, startDatabases });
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

  app.get("/api/apps/:slug/backup-size", async (c) => {
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    try {
      const estimate = await backupScheduler.measureAppBackup(slug);
      return c.json(estimate);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/apps/:slug/recovery-points", async (c) => {
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    const settings = store.getBackupStorageSettings();
    const bigBackupsSupported = await backupScheduler.supportsBigBackups();
    return c.json({
      recoveryPoints: backupScheduler.listAppRecoveryPoints(slug),
      storageConfigured: Boolean(
        settings.endpoint &&
          settings.bucket &&
          settings.accessKeyId &&
          settings.hasSecretAccessKey,
      ),
      includeWorkspace: store.getAppBackupIncludeWorkspace(slug),
      bigBackupsSupported,
      activeJob: backupScheduler.getActiveBackupJob(slug),
      recentJob: backupScheduler.getLatestBackupJob(slug),
    });
  });

  app.put("/api/apps/:slug/recovery-points/settings", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    try {
      const body = z
        .object({ includeWorkspace: z.boolean() })
        .parse(await c.req.json());
      const includeWorkspace = store.setAppBackupIncludeWorkspace(
        slug,
        body.includeWorkspace,
      );
      return c.json({ includeWorkspace });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/recovery-points", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    try {
      const raw = await c.req.text();
      const body = raw.trim()
        ? z
            .object({
              includeWorkspace: z.boolean().optional(),
              async: z.boolean().optional(),
            })
            .parse(JSON.parse(raw))
        : {};
      if (body.includeWorkspace !== undefined) {
        store.setAppBackupIncludeWorkspace(slug, body.includeWorkspace);
      }
      if (body.async && (await backupScheduler.supportsBigBackups())) {
        const { job } = await backupScheduler.startBackupAppJob(slug, "manual", {
          includeWorkspace: body.includeWorkspace,
        });
        return c.json({ job }, 202);
      }
      const recoveryPoint = await backupScheduler.backupApp(slug, "manual", {
        includeWorkspace: body.includeWorkspace,
      });
      return c.json(
        {
          recoveryPoint,
          recoveryPoints: backupScheduler.listAppRecoveryPoints(slug),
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
      const raw = await c.req.text();
      const body = raw.trim()
        ? z.object({ async: z.boolean().optional() }).parse(JSON.parse(raw))
        : {};
      if (body.async) {
        const { job } = backupScheduler.startVerifyRecoveryPointJob(
          slug,
          c.req.param("id"),
        );
        return c.json({ job }, 202);
      }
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
      const raw = await c.req.text();
      const body = raw.trim()
        ? z.object({ async: z.boolean().optional() }).parse(JSON.parse(raw))
        : {};
      const rp = store.getRecoveryPoint(id);
      if (body.async && rp?.details?.format === 3) {
        const { job } = await backupScheduler.startRestoreRecoveryPointJob(slug, id);
        return c.json({ job }, 202);
      }
      const result = await backupScheduler.restoreRecoveryPoint(slug, id);
      return c.json(result);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/apps/:slug/backup-jobs/:jobId", (c) => {
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    const job = backupScheduler.getBackupJob(c.req.param("jobId"));
    if (!job || job.slug !== slug) return c.json({ error: "Backup job not found." }, 404);
    return c.json({ job });
  });

  app.post("/api/apps/:slug/backup-jobs/:jobId/cancel", (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) return c.json({ error: "App not found." }, 404);
    try {
      const job = backupScheduler.cancelBackupJob(slug, c.req.param("jobId"));
      return c.json({ job });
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
        recoveryPoints: backupScheduler.listAppRecoveryPoints(slug),
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });
}
