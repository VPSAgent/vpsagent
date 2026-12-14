import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type BackupRunRecord,
  type BackupRunTrigger,
  type HostLookupFn,
  type RecoveryPointRecord,
  type RegistryStore,
  type RuntimeBridge,
  type UpdateBackupStorageInput,
  redactSecrets,
  validateAppSlug,
} from "@vpsagent/shared";
import type { AdmissionController } from "./admission-controller.js";
import type { AppExecutor } from "./executor.js";
import type { NotificationService } from "./notifications.js";
import {
  S3CompatibleClient,
  type S3TargetConfig,
  decryptStreamToFile,
  encryptStreamToFile,
} from "./s3-client.js";

const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_SLEEP_MS = 6 * 60 * 60_000; // Re-check at most every 6h to handle clock shifts

export interface BackupSchedulerOptions {
  store: RegistryStore;
  bridge: RuntimeBridge;
  executor: AppExecutor;
  appsRoot: string;
  notifier?: NotificationService | undefined;
  admissionController?: AdmissionController | undefined;
  s3Client?: S3CompatibleClient | undefined;
  lookupFn?: HostLookupFn | undefined;
  onIntentionalStop?: ((slug: string) => void) | undefined;
  onAppStarted?: ((slug: string) => void) | undefined;
  nowFn?: (() => Date) | undefined;
}

function buildAad(slug: string, id: string): string {
  return `vpsagent-recovery-v1:${slug}:${id}`;
}

function buildObjectKey(prefix: string, slug: string, id: string, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "");
  return [cleanPrefix, "apps", slug, `${stamp}-${id}.vpb`]
    .filter(Boolean)
    .join("/");
}

/** Computes exact ms until the next scheduled daily UTC run (0 if due now). */
function msUntilNextBackup(
  now: Date,
  scheduleHourUtc: number,
  lastScheduledDateUtc: string | null,
): number {
  const todayUtc = now.toISOString().slice(0, 10);
  if (lastScheduledDateUtc !== todayUtc && now.getUTCHours() >= scheduleHourUtc) {
    return 0;
  }
  const target = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + (lastScheduledDateUtc === todayUtc ? 1 : 0),
      scheduleHourUtc,
      0,
      5,
    ),
  );
  return Math.max(1_000, target.getTime() - now.getTime());
}

export class BackupScheduler {
  private readonly store: RegistryStore;
  private readonly bridge: RuntimeBridge;
  private readonly executor: AppExecutor;
  private readonly appsRoot: string;
  private readonly notifier?: NotificationService | undefined;
  private readonly admissionController?: AdmissionController | undefined;
  private readonly s3: S3CompatibleClient;
  private readonly onIntentionalStop?: ((slug: string) => void) | undefined;
  private readonly onAppStarted?: ((slug: string) => void) | undefined;
  private readonly nowFn: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private runInFlight = false;

  /** Read-only indicator for capacity summaries (true while a backup run is staging/uploading). */
  isRunning(): boolean {
    return this.runInFlight;
  }

  constructor(options: BackupSchedulerOptions) {
    this.store = options.store;
    this.bridge = options.bridge;
    this.executor = options.executor;
    this.appsRoot = options.appsRoot;
    this.notifier = options.notifier;
    this.admissionController = options.admissionController;
    this.s3 =
      options.s3Client ??
      new S3CompatibleClient({ lookupFn: options.lookupFn });
    this.onIntentionalStop = options.onIntentionalStop;
    this.onAppStarted = options.onAppStarted;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  start(): void {
    this.started = true;
    this.reschedule();
  }

  /** Arms a single timeout for the exact next UTC backup window; zero idle wakeups when disabled. */
  reschedule(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.started) return;
    let settings;
    try {
      settings = this.store.getBackupStorageSettings();
    } catch {
      return;
    }
    if (!settings.enabled || !settings.hasSecretAccessKey || !settings.hasEncryptionKey) {
      return;
    }
    const waitMs = Math.min(
      MAX_SLEEP_MS,
      msUntilNextBackup(
        this.nowFn(),
        settings.scheduleHourUtc,
        settings.lastScheduledDateUtc,
      ),
    );
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick()
        .catch(() => {})
        .finally(() => this.reschedule());
    }, Math.max(1_000, waitMs));
    this.timer.unref();
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private getConfiguredTarget(): {
    settings: ReturnType<RegistryStore["getBackupStorageSettings"]>;
    target: S3TargetConfig;
    encryptionKey: Buffer;
  } {
    const { settings, secretAccessKey, encryptionKey } =
      this.store.getBackupStorageSecrets();
    if (
      !settings.endpoint ||
      !settings.bucket ||
      !settings.accessKeyId ||
      !secretAccessKey ||
      !encryptionKey
    ) {
      throw new Error(
        "External backup storage is not configured yet. Configure it in Settings → Backups first.",
      );
    }
    return {
      settings,
      target: {
        endpoint: settings.endpoint,
        region: settings.region,
        bucket: settings.bucket,
        accessKeyId: settings.accessKeyId,
        secretAccessKey,
      },
      encryptionKey,
    };
  }

  async testConnection(
    override?: Partial<UpdateBackupStorageInput>,
  ): Promise<{ ok: true }> {
    const { settings, secretAccessKey } = this.store.getBackupStorageSecrets();
    const endpoint = (override?.endpoint ?? settings.endpoint).trim().replace(/\/+$/, "");
    const region = (override?.region ?? settings.region).trim() || "auto";
    const bucket = (override?.bucket ?? settings.bucket).trim();
    const prefix = (override?.prefix ?? settings.prefix).trim().replace(/^\/+|\/+$/g, "");
    const accessKeyId = (override?.accessKeyId ?? settings.accessKeyId).trim();
    const resolvedSecret =
      override?.secretAccessKey !== undefined && override.secretAccessKey !== null
        ? override.secretAccessKey.trim()
        : (secretAccessKey ?? "");

    if (!endpoint || !bucket || !accessKeyId || !resolvedSecret) {
      throw new Error(
        "External backup storage is not fully configured. Add your endpoint, bucket, and access keys in Settings → Backups.",
      );
    }
    await this.s3.testConnection(
      { endpoint, region, bucket, accessKeyId, secretAccessKey: resolvedSecret },
      prefix,
    );
    return { ok: true };
  }

  async backupApp(
    slugRaw: string,
    trigger: BackupRunTrigger,
  ): Promise<RecoveryPointRecord> {
    const slug = validateAppSlug(slugRaw);
    if (!this.bridge.downloadRecoveryPointStream) {
      throw new Error("Update the Runtime Bridge before creating recovery points.");
    }
    const app = this.store.getApp(slug);
    if (!app) {
      throw new Error(`App "${slug}" not found.`);
    }
    if (app.status === "building" || app.status === "provisioning") {
      throw new Error(
        `App "${slug}" is currently ${app.status}. Wait until it finishes before backing up.`,
      );
    }

    const { settings, target, encryptionKey } = this.getConfiguredTarget();

    return this.executor.runExclusiveForApp(slug, async () => {
      let holdId: string | null = null;
      if (this.admissionController?.isEnforced()) {
        const acquired = await this.admissionController.acquireAdmission({
          slug,
          action: "backup",
          additionalCpuMcpu: 0,
          additionalMemoryMb: 0,
          diskRequirements: [
            { role: "backup_staging", peakGrowthMb: 256, peakInodes: 500 },
          ],
          requiresHeavyWork: true,
        });
        holdId = acquired.hold?.id ?? null;
        if (holdId) {
          this.admissionController.dispatchHold(holdId, null);
        }
      }
      const id = `rp_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const objectKey = buildObjectKey(settings.prefix, slug, id, this.nowFn());
      const tmpEncrypted = path.join(os.tmpdir(), `vpsagent-enc-${id}.vpb`);

      try {
        const streamed = await this.bridge.downloadRecoveryPointStream!(slug);
        // Single-pass stream: bridge -> SHA-256 + AES-256-GCM -> temp file (~64 KB RAM)
        const enc = await encryptStreamToFile({
          source: streamed.stream,
          destPath: tmpEncrypted,
          key: encryptionKey,
          aad: buildAad(slug, id),
          maxPlaintextBytes: MAX_ARCHIVE_BYTES,
        });

        // Stream temp file directly to S3 with precomputed SigV4 hash (~64 KB RAM)
        await this.s3.putObjectFromFile(
          target,
          objectKey,
          tmpEncrypted,
          enc.ciphertextBytes,
          enc.ciphertextSha256,
        );

        const created = this.store.createRecoveryPoint({
          id,
          slug,
          objectKey,
          sizeBytes: enc.plaintextBytes,
          plaintextSha256: enc.plaintextSha256,
          includesPostgres: app.companions.some((c) => c.type === "postgres"),
          trigger,
        });

        this.store.recordAudit({
          actor: trigger === "scheduled" ? "system" : "user",
          action: "backup.recovery_point_created",
          targetSlug: slug,
          summary: `Created encrypted ${trigger} recovery point for "${slug}" (${Math.max(1, Math.round(enc.plaintextBytes / 1024))} KB)`,
          riskLevel: "low",
        });

        // Prune oldest recovery points beyond retention limit
        const existing = this.store.listRecoveryPoints({ slug, limit: 100 });
        for (const old of existing.slice(settings.retentionCount)) {
          await this.s3.deleteObject(target, old.objectKey).catch(() => {});
          this.store.deleteRecoveryPoint(old.id);
        }

        this.admissionController?.settleAfterSuccess(
          holdId,
          `Settled backup hold for "${slug}".`,
        );
        return created;
      } catch (err) {
        await this.admissionController?.releaseAfterFailure(holdId, {
          slug,
          existedBefore: true,
          detail: `Released backup hold for "${slug}" after failure.`,
        });
        throw err;
      } finally {
        fs.rmSync(tmpEncrypted, { force: true });
      }
    });
  }

  async runAllAppsBackup(trigger: BackupRunTrigger): Promise<BackupRunRecord> {
    if (this.runInFlight) {
      throw new Error("A backup run is already in progress.");
    }
    this.getConfiguredTarget();

    this.runInFlight = true;
    const run = this.store.createBackupRun(trigger);
    const now = this.nowFn();
    const todayUtc = now.toISOString().slice(0, 10);
    let attempted = 0;
    let succeeded = 0;
    let failed = 0;
    const failedSlugs: string[] = [];

    try {
      const eligible = this.store
        .listApps()
        .filter(
          (app) => app.status !== "building" && app.status !== "provisioning",
        );

      for (const app of eligible) {
        attempted += 1;
        try {
          await this.backupApp(app.slug, trigger);
          succeeded += 1;
        } catch (err) {
          failed += 1;
          const reason = err instanceof Error ? redactSecrets(err.message) : "failed";
          failedSlugs.push(`${app.slug} (${reason.slice(0, 80)})`);
        }
      }

      const status: "succeeded" | "partial" | "failed" =
        attempted === 0 || failed === 0
          ? "succeeded"
          : succeeded > 0
            ? "partial"
            : "failed";

      const summary =
        attempted === 0
          ? "No apps needed a backup."
          : failed === 0
            ? `Backed up all ${succeeded} ${succeeded === 1 ? "app" : "apps"} to encrypted external storage.`
            : `Backed up ${succeeded} of ${attempted} apps. Failed: ${failedSlugs.join("; ")}`;

      const finished = this.store.finishBackupRun(run.id, {
        status,
        appsAttempted: attempted,
        appsSucceeded: succeeded,
        appsFailed: failed,
        summary,
      })!;

      this.store.recordBackupRunStatus({
        lastRunAt: finished.finishedAt ?? now.toISOString(),
        lastRunStatus: status,
        lastRunSummary: summary,
        ...(trigger === "scheduled" ? { lastScheduledDateUtc: todayUtc } : {}),
      });

      this.store.recordAudit({
        actor: trigger === "scheduled" ? "system" : "user",
        action:
          status === "succeeded" ? "backup.run_succeeded" : "backup.run_failed",
        summary,
        riskLevel: status === "succeeded" ? "low" : "medium",
      });

      if (status !== "succeeded") {
        void this.notifier
          ?.sendMessage({
            kind: "backup_failed",
            title: `VPSAgent: ${trigger === "scheduled" ? "Daily" : "Manual"} backup ${status === "partial" ? "partially failed" : "failed"}`,
            body: summary,
            linkPath: "/#/settings/backups",
          })
          .catch(() => {});
      }

      return finished;
    } catch (err) {
      const msg =
        err instanceof Error ? redactSecrets(err.message) : "Backup run failed.";
      const finished = this.store.finishBackupRun(run.id, {
        status: "failed",
        appsAttempted: attempted,
        appsSucceeded: succeeded,
        appsFailed: Math.max(1, failed),
        summary: msg,
      });
      this.store.recordBackupRunStatus({
        lastRunAt: this.nowFn().toISOString(),
        lastRunStatus: "failed",
        lastRunSummary: msg,
        ...(trigger === "scheduled" ? { lastScheduledDateUtc: todayUtc } : {}),
      });
      throw err instanceof Error ? err : new Error(finished?.summary ?? msg);
    } finally {
      this.runInFlight = false;
    }
  }

  async tick(): Promise<BackupRunRecord | null> {
    if (this.runInFlight) return null;
    const settings = this.store.getBackupStorageSettings();
    if (!settings.enabled || !settings.hasSecretAccessKey || !settings.hasEncryptionKey) {
      return null;
    }
    const waitMs = msUntilNextBackup(
      this.nowFn(),
      settings.scheduleHourUtc,
      settings.lastScheduledDateUtc,
    );
    if (waitMs > 0) return null;
    return this.runAllAppsBackup("scheduled");
  }

  async restoreRecoveryPoint(
    slugRaw: string,
    recoveryPointId: string,
  ): Promise<{ restored: true; recoveryPoint: RecoveryPointRecord }> {
    const slug = validateAppSlug(slugRaw);
    if (!this.bridge.restoreRecoveryPoint) {
      throw new Error("Update the Runtime Bridge before restoring apps from backups.");
    }
    const existingApp = this.store.getApp(slug);
    if (!existingApp) {
      throw new Error(`App "${slug}" not found.`);
    }
    const wasRunning = existingApp.status === "running";
    const rp = this.store.getRecoveryPoint(recoveryPointId);
    if (!rp || rp.slug !== slug) {
      throw new Error("Recovery point not found for this app.");
    }

    const { target, encryptionKey } = this.getConfiguredTarget();

    return this.executor.runExclusiveForApp(slug, async () => {
      let holdId: string | null = null;
      if (this.admissionController?.isEnforced()) {
        const peakMb = Math.max(
          256,
          Math.ceil((rp.sizeBytes * 2) / (1024 * 1024)),
        );
        const acquired = await this.admissionController.acquireAdmission({
          slug,
          action: "restore",
          additionalCpuMcpu: 0,
          additionalMemoryMb: 0,
          diskRequirements: [
            { role: "app_data", peakGrowthMb: peakMb, peakInodes: 2_000 },
          ],
          requiresHeavyWork: true,
        });
        holdId = acquired.hold?.id ?? null;
        if (holdId) {
          this.admissionController.dispatchHold(holdId, null);
        }
      }
      const transfer = crypto.randomBytes(16).toString("hex");
      const transferPath = path.join(this.appsRoot, `.restore-${transfer}`);
      fs.mkdirSync(this.appsRoot, { recursive: true });

      try {
        // Single-pass stream: S3 -> AES-256-GCM decrypt + SHA-256 -> .restore-<transfer> (~64 KB RAM)
        const { plaintextSha256 } = await this.s3.getObjectStream(
          target,
          rp.objectKey,
          (stream) =>
            decryptStreamToFile({
              source: stream,
              destPath: transferPath,
              key: encryptionKey,
              aad: buildAad(slug, rp.id),
            }),
        );
        if (plaintextSha256 !== rp.plaintextSha256) {
          throw new Error(
            "Backup integrity check failed (checksum mismatch). Restore was cancelled before touching your app.",
          );
        }

        this.onIntentionalStop?.(slug);
        try {
          await this.bridge.restoreRecoveryPoint!({
            slug,
            transfer,
            sha256: rp.plaintextSha256,
          });
        } catch (err) {
          if (wasRunning) {
            this.onAppStarted?.(slug);
          }
          throw err;
        }
        this.store.updateAppStatus(slug, "running");
        this.onAppStarted?.(slug);
        this.store.recordAudit({
          actor: "user",
          action: "app.restored",
          targetSlug: slug,
          summary: `Restored "${slug}" from recovery point ${rp.id} (${rp.createdAt})`,
          riskLevel: "high",
        });
        this.admissionController?.settleAfterSuccess(
          holdId,
          `Settled restore hold for "${slug}".`,
        );
        return { restored: true, recoveryPoint: rp };
      } catch (err) {
        await this.admissionController?.releaseAfterFailure(holdId, {
          slug,
          existedBefore: true,
          detail: `Released restore hold for "${slug}" after failure.`,
        });
        throw err;
      } finally {
        fs.rmSync(transferPath, { force: true });
      }
    });
  }

  async deleteRecoveryPoint(
    slugRaw: string,
    recoveryPointId: string,
  ): Promise<void> {
    const slug = validateAppSlug(slugRaw);
    const rp = this.store.getRecoveryPoint(recoveryPointId);
    if (!rp || rp.slug !== slug) {
      throw new Error("Recovery point not found for this app.");
    }
    const { settings, secretAccessKey } = this.store.getBackupStorageSecrets();
    if (
      settings.endpoint &&
      settings.bucket &&
      settings.accessKeyId &&
      secretAccessKey
    ) {
      await this.s3
        .deleteObject(
          {
            endpoint: settings.endpoint,
            region: settings.region,
            bucket: settings.bucket,
            accessKeyId: settings.accessKeyId,
            secretAccessKey,
          },
          rp.objectKey,
        )
        .catch(() => {});
    }
    this.store.deleteRecoveryPoint(rp.id);
    this.store.recordAudit({
      actor: "user",
      action: "backup.recovery_point_deleted",
      targetSlug: slug,
      summary: `Deleted recovery point ${rp.id} for "${slug}"`,
      riskLevel: "medium",
    });
  }
}
