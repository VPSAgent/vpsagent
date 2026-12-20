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
import {
  type AdmissionController,
  CapacityAdmissionError,
} from "./admission-controller.js";
import { AppBusyError, type AppExecutor } from "./executor.js";
import type { NotificationService } from "./notifications.js";
import {
  BackupIntegrityError,
  S3CompatibleClient,
  type S3TargetConfig,
  decryptStreamToFile,
  encryptStreamToFile,
  parseS3Endpoint,
  verifyBackupStream,
} from "./s3-client.js";

const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_CLEANUP_MS = 10_000;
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

function storageLocation({ endpoint, bucket }: Pick<S3TargetConfig, "endpoint" | "bucket">) {
  if (!endpoint) return ["", bucket];
  const { url, basePath } = parseS3Endpoint(endpoint);
  return [url.origin + basePath, bucket];
}

function cleanupQueueKey(target: S3TargetConfig, prefix: string, slug: string | null): string {
  const location = JSON.stringify([...storageLocation(target), prefix, slug]);
  return `backup_cleanup_${crypto.createHash("sha256").update(location).digest("hex")}`;
}

// The prefix is already part of each object key. Credentials can rotate.
function storageId(target: Pick<S3TargetConfig, "endpoint" | "bucket">): string {
  return crypto.createHash("sha256").update(JSON.stringify(storageLocation(target))).digest("hex");
}

function assertArchiveMatches(
  expected: Pick<RecoveryPointRecord, "sizeBytes" | "plaintextSha256">,
  actual: { plaintextBytes: number; plaintextSha256: string },
): void {
  if (
    actual.plaintextBytes === 0 ||
    actual.plaintextBytes !== expected.sizeBytes ||
    actual.plaintextSha256 !== expected.plaintextSha256
  ) {
    throw new BackupIntegrityError("Backup integrity check failed (size or checksum mismatch).");
  }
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
  private activeOpsCount = 0;
  private deferredRetryAtMs: number | null = null;
  private deferredSlugsForDay: { dateUtc: string; slugs: Set<string> } | null = null;

  /** Read-only indicator for capacity summaries (true while any backup or restore is active). */
  isRunning(): boolean {
    return this.runInFlight || this.activeOpsCount > 0;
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
    let waitMs = Math.min(
      MAX_SLEEP_MS,
      msUntilNextBackup(
        this.nowFn(),
        settings.scheduleHourUtc,
        settings.lastScheduledDateUtc,
      ),
    );
    if (this.deferredRetryAtMs !== null) {
      const remainingMs = this.deferredRetryAtMs - this.nowFn().getTime();
      if (remainingMs > 0) {
        waitMs = Math.max(waitMs, remainingMs);
      } else {
        this.deferredRetryAtMs = null;
      }
    }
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

  listAppRecoveryPoints(slug: string): RecoveryPointRecord[] {
    return this.store.listRecoveryPoints({
      slug,
      destinationId: storageId(this.store.getBackupStorageSettings()),
      includeUnassigned: true,
      limit: 100,
    });
  }

  private getConfiguredTarget(point?: RecoveryPointRecord): {
    settings: ReturnType<RegistryStore["getBackupStorageSettings"]>;
    target: S3TargetConfig;
    encryptionKey: Buffer;
    destinationId: string;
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
    const destinationId = storageId(settings);
    if (point?.destinationId && point.destinationId !== destinationId) {
      throw new Error("Cannot use this recovery point with a different endpoint or bucket. Reconnect its original storage in Settings.");
    }
    return {
      destinationId,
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

  private queueCleanup(key: string, objectKey: string): void {
    const pending = this.store.getSetting<string[]>(key) ?? [];
    this.store.setSetting(key, [...pending, objectKey]);
  }

  private async retryCleanup(target: S3TargetConfig, key: string, deadline?: number): Promise<void> {
    // Limit each pass to one object. Rotate a blocked item so it cannot stall
    // the queue, and preserve any concurrent additions from connection tests.
    const next = this.store.getSetting<string[]>(key)?.[0];
    if (!next || (deadline !== undefined && performance.now() >= deadline)) return;
    const removed = await this.s3.deleteObject(target, next, deadline).then(() => true, () => false);
    const pending = this.store.getSetting<string[]>(key) ?? [];
    if (pending[0] !== next) return;
    pending.shift();
    if (!removed) pending.push(next);
    this.store.setSetting(key, pending);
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
    const target = { endpoint, region, bucket, accessKeyId, secretAccessKey: resolvedSecret };
    const probeQueue = cleanupQueueKey(target, prefix, null);
    await this.s3.testConnection(target, prefix, (key) => this.queueCleanup(probeQueue, key));
    await this.retryCleanup(target, probeQueue);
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

    const { settings, target, encryptionKey, destinationId } = this.getConfiguredTarget();

    return this.executor.runExclusiveForApp(slug, async () => {
      this.activeOpsCount += 1;
      const id = `rp_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const objectKey = buildObjectKey(settings.prefix, slug, id, this.nowFn());
      const tmpEncrypted = path.join(os.tmpdir(), `vpsagent-enc-${id}.vpb`);
      let holdId: string | null = null;
      try {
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
            await this.admissionController.dispatchHoldWithPressureRecheck(
              holdId,
              null,
            );
          }
        }

        const streamed = await this.bridge.downloadRecoveryPointStream!(slug);
        // Single-pass stream: bridge -> SHA-256 + AES-256-GCM -> temp file (~64 KB RAM)
        const enc = await encryptStreamToFile({
          source: streamed.stream,
          destPath: tmpEncrypted,
          key: encryptionKey,
          aad: buildAad(slug, id),
          maxPlaintextBytes: MAX_ARCHIVE_BYTES,
        });

        const point = {
          id,
          slug,
          objectKey,
          sizeBytes: enc.plaintextBytes,
          plaintextSha256: enc.plaintextSha256,
        };
        // Keep unverified uploads out of retention and never retry a deletion
        // against a different storage location after a settings change.
        const cleanupKey = cleanupQueueKey(target, settings.prefix, slug);

        // Even a lost PUT response can leave a stored copy. Only the unique
        // key generated above is eligible for cleanup on either failure.
        let connected = false;
        let uploaded = false;
        try {
          await this.s3.putObjectFromFile(
            target,
            objectKey,
            tmpEncrypted,
            enc.ciphertextBytes,
            enc.ciphertextSha256,
            undefined,
            () => { connected = true; },
          );
          uploaded = true;
          await this.checkStoredArchive(point, target, encryptionKey);
        } catch {
          const cleanupFailed = (connected || uploaded) && await this.s3.deleteObject(target, objectKey)
            .then(() => false, () => true);
          if (cleanupFailed) this.queueCleanup(cleanupKey, objectKey);
          const summary = `Could not ${uploaded ? "verify" : "upload"} the new backup for "${slug}". Previous backups were kept.${
            cleanupFailed ? ` Storage cleanup failed for ${id}.` : ""
          }`;
          this.store.recordAudit({
            actor: trigger === "scheduled" ? "system" : "user",
            action: uploaded ? "backup.verification_failed" : "backup.upload_failed",
            targetSlug: slug,
            summary,
            riskLevel: "medium",
          });
          throw new Error(summary);
        }

        const created = this.store.createRecoveryPoint({
          ...point,
          includesPostgres: app.companions.some((c) => c.type === "postgres"),
          trigger,
          verifiedDestinationId: destinationId,
        });

        this.store.recordAudit({
          actor: trigger === "scheduled" ? "system" : "user",
          action: "backup.recovery_point_created",
          targetSlug: slug,
          summary: `Created and verified encrypted ${trigger} recovery point for "${slug}" (${Math.max(1, Math.round(enc.plaintextBytes / 1024))} KB)`,
          riskLevel: "low",
        });

        // Each retry queue gets at most a quarter of the total budget. Leave
        // room for at least two retention attempts even if both queues stall.
        const budget = Math.min(MAX_CLEANUP_MS, this.s3.timeoutMs);
        const deadline = performance.now() + budget;
        const attemptDeadline = () => Math.min(deadline, performance.now() + budget / 4);
        await this.retryCleanup(target, cleanupKey, attemptDeadline());
        await this.retryCleanup(target, cleanupQueueKey(target, settings.prefix, null), attemptDeadline());

        for (const old of this.store.listExpiredRecoveryPoints(created, settings.retentionCount)) {
          if (performance.now() >= deadline) break;
          try {
            await this.s3.deleteObject(target, old.objectKey, attemptDeadline());
          } catch {
            this.store.deferRecoveryPointCleanup(old.id);
            this.store.recordAudit({
              actor: "system",
              action: "backup.cleanup_failed",
              targetSlug: slug,
              summary: `Could not remove expired recovery point ${old.id}. Will retry after the next verified backup.`,
              riskLevel: "medium",
            });
            continue;
          }
          this.store.deleteRecoveryPoint(old.id);
        }

        this.admissionController?.settleAfterSuccess(
          holdId,
          `Settled backup hold for "${slug}".`,
        );
        return created;
      } catch (err) {
        await this.admissionController
          ?.releaseAfterFailure(holdId, {
            slug,
            existedBefore: true,
            detail: `Released backup hold for "${slug}" after failure.`,
          })
          .catch(() => {});
        throw err;
      } finally {
        this.activeOpsCount = Math.max(0, this.activeOpsCount - 1);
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
    const deferredSlugs = new Set<string>();
    const failedSlugs: string[] = [];

    try {
      const persistedDeferred = this.store.getSetting<{
        dateUtc?: unknown;
        slugs?: unknown;
      }>("scheduled_backup_deferred_slugs");
      if (
        !this.deferredSlugsForDay &&
        persistedDeferred &&
        persistedDeferred.dateUtc === todayUtc &&
        Array.isArray(persistedDeferred.slugs)
      ) {
        this.deferredSlugsForDay = {
          dateUtc: todayUtc,
          slugs: new Set(
            persistedDeferred.slugs.filter((s): s is string => typeof s === "string"),
          ),
        };
      }
      const retryOnlySlugs =
        trigger === "scheduled" &&
        this.deferredSlugsForDay?.dateUtc === todayUtc &&
        this.deferredSlugsForDay.slugs.size > 0
          ? this.deferredSlugsForDay.slugs
          : null;
      const allApps = this.store.listApps();
      const eligible = allApps.filter((app) => {
        if (retryOnlySlugs && !retryOnlySlugs.has(app.slug)) {
          return false;
        }
        if (app.status === "building" || app.status === "provisioning") {
          if (trigger === "scheduled") {
            deferredSlugs.add(app.slug);
          }
          return false;
        }
        return true;
      });

      for (const app of eligible) {
        attempted += 1;
        try {
          await this.backupApp(app.slug, trigger);
          succeeded += 1;
        } catch (err) {
          failed += 1;
          if (
            err instanceof AppBusyError ||
            (err instanceof CapacityAdmissionError &&
              (err.statusCode === 409 || err.statusCode === 503))
          ) {
            deferredSlugs.add(app.slug);
          }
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

      // Retry only apps blocked by a busy app or server in 15 minutes. Repeating
      // successful backups would prune older recovery points early.
      const shouldDeferScheduledDay =
        trigger === "scheduled" && deferredSlugs.size > 0;
      if (shouldDeferScheduledDay) {
        this.deferredRetryAtMs = this.nowFn().getTime() + 15 * 60_000;
        this.deferredSlugsForDay = { dateUtc: todayUtc, slugs: deferredSlugs };
        this.store.setSetting("scheduled_backup_deferred_slugs", {
          dateUtc: todayUtc,
          slugs: Array.from(deferredSlugs),
        });
      } else if (trigger === "scheduled") {
        this.deferredRetryAtMs = null;
        this.deferredSlugsForDay = null;
        this.store.setSetting("scheduled_backup_deferred_slugs", null);
      }

      this.store.recordBackupRunStatus({
        lastRunAt: finished.finishedAt ?? now.toISOString(),
        lastRunStatus: status,
        lastRunSummary: summary,
        ...(trigger === "scheduled" && !shouldDeferScheduledDay
          ? { lastScheduledDateUtc: todayUtc }
          : {}),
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

  private async checkStoredArchive(
    point: Pick<RecoveryPointRecord, "slug" | "id" | "objectKey" | "sizeBytes" | "plaintextSha256">,
    target: S3TargetConfig,
    encryptionKey: Buffer,
  ): Promise<void> {
    const downloaded = await this.s3.getObjectStream(target, point.objectKey, (source) =>
      verifyBackupStream({
        source,
        key: encryptionKey,
        aad: buildAad(point.slug, point.id),
      }),
    );
    assertArchiveMatches(point, downloaded);
  }

  async verifyRecoveryPoint(
    slugRaw: string,
    recoveryPointId: string,
  ): Promise<RecoveryPointRecord> {
    const slug = validateAppSlug(slugRaw);
    return this.executor.runExclusiveForApp(slug, async () => {
      const rp = this.store.getRecoveryPoint(recoveryPointId);
      if (!rp || rp.slug !== slug) {
        throw new Error("Recovery point not found for this app.");
      }
      const { target, encryptionKey, destinationId } = this.getConfiguredTarget(rp);
      this.activeOpsCount += 1;
      let verified = false;
      try {
        await this.checkStoredArchive(rp, target, encryptionKey);
        verified = true;
      } catch {
        // Unavailable storage and damaged files both mean we cannot verify.
        // Do not publish provider errors or delete anything on a recheck.
      } finally {
        this.activeOpsCount -= 1;
      }
      const checked = this.store.recordRecoveryPointCheck(
        rp.id, verified ? "verified" : "failed", destinationId,
      );
      this.store.recordAudit({
        actor: "user",
        action: verified ? "backup.recovery_point_verified" : "backup.verification_failed",
        targetSlug: slug,
        summary: `${verified ? "Verified" : "Could not verify"} recovery point ${rp.id} for "${slug}".`,
        riskLevel: verified ? "low" : "medium",
      });
      return verified && checked.archived
        ? this.store.resumeRecoveryPointRetention(rp.id, destinationId)
        : checked;
    });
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

    const { target, encryptionKey, destinationId } = this.getConfiguredTarget(rp);

    return this.executor.runExclusiveForApp(slug, async () => {
      this.activeOpsCount += 1;
      const transfer = crypto.randomBytes(16).toString("hex");
      const transferPath = path.join(this.appsRoot, `.restore-${transfer}`);
      let holdId: string | null = null;
      let restoreDispatchedToBridge = false;

      try {
        fs.mkdirSync(this.appsRoot, { recursive: true });

        if (this.admissionController?.isEnforced()) {
          // Account conservatively for both the downloaded archive and its
          // extracted/restored footprint on app_data (compressed archives often
          // expand 2-3x on disk and unpack thousands of files).
          const archiveMb = rp.sizeBytes / (1024 * 1024);
          const peakMb = Math.max(512, Math.ceil(archiveMb * 3.5));
          const peakInodes = Math.max(10_000, Math.ceil(archiveMb * 500));
          const acquired = await this.admissionController.acquireAdmission({
            slug,
            action: "restore",
            additionalCpuMcpu: 0,
            additionalMemoryMb: 0,
            diskRequirements: [
              { role: "app_data", peakGrowthMb: peakMb, peakInodes },
            ],
            requiresHeavyWork: true,
          });
          holdId = acquired.hold?.id ?? null;
        }

        // Single-pass stream: S3 -> AES-256-GCM decrypt + SHA-256 -> .restore-<transfer> (~64 KB RAM)
        // Refresh the unstarted hold periodically so slow downloads > 60s never expire mid-transfer,
        // and abort the download if renewal fails so we never download without an active reservation.
        let renewalFailed = false;
        let activeDownloadStream: NodeJS.ReadableStream | null = null;
        const holdRefreshTimer =
          holdId && this.admissionController
            ? setInterval(() => {
                let renewed = false;
                try {
                  renewed =
                    this.admissionController?.refreshUnstartedHold(holdId!) ?? false;
                } catch {
                  renewed = false;
                }
                if (!renewed) {
                  renewalFailed = true;
                  const destroyable = activeDownloadStream as {
                    destroy?: (err?: Error) => void;
                  } | null;
                  destroyable?.destroy?.(
                    new Error(
                      "Restore reservation could not be renewed; download cancelled.",
                    ),
                  );
                }
              }, 20_000)
            : null;
        holdRefreshTimer?.unref?.();
        try {
          const downloaded = await this.s3.getObjectStream(
            target,
            rp.objectKey,
            (stream) => {
              activeDownloadStream = stream;
              if (renewalFailed) {
                throw new Error(
                  "Restore reservation could not be renewed; download cancelled.",
                );
              }
              return decryptStreamToFile({
                source: stream,
                destPath: transferPath,
                key: encryptionKey,
                aad: buildAad(slug, rp.id),
              });
            },
          );
          if (renewalFailed) {
            throw new Error(
              "Restore reservation could not be renewed; download cancelled.",
            );
          }
          assertArchiveMatches(rp, downloaded);
        } catch (err) {
          if (err instanceof BackupIntegrityError) {
            this.store.recordRecoveryPointCheck(rp.id, "failed", destinationId);
          }
          throw err;
        } finally {
          activeDownloadStream = null;
          if (holdRefreshTimer) clearInterval(holdRefreshTimer);
        }
        const checked = this.store.recordRecoveryPointCheck(rp.id, "verified", destinationId);
        // Mark restore hold dispatched right before invoking the host Runtime Bridge,
        // so a crash during S3 download leaves an unstarted hold that expires cleanly.
        if (holdId && this.admissionController) {
          await this.admissionController.dispatchHoldWithPressureRecheck(
            holdId,
            null,
          );
        }

        this.onIntentionalStop?.(slug);
        try {
          restoreDispatchedToBridge = true;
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
        // Valid bytes alone do not mean the recreated app accepted the archive.
        const recoveryPoint = checked.archived
          ? this.store.resumeRecoveryPointRetention(rp.id, destinationId)
          : checked;
        return { restored: true, recoveryPoint };
      } catch (err) {
        const isPostDispatchTimeout =
          restoreDispatchedToBridge &&
          ((err as { statusCode?: number } | null)?.statusCode === 504 ||
            (err instanceof Error &&
              /timeout|timed out|abort/i.test(err.message)));
        if (isPostDispatchTimeout && holdId) {
          this.admissionController?.markHoldUncertain(
            holdId,
            `Restore bridge request timed out for "${slug}"; retaining hold conservatively while host restore may still be finishing.`,
          );
        } else {
          await this.admissionController
            ?.releaseAfterFailure(holdId, {
              slug,
              existedBefore: true,
              detail: `Released restore hold for "${slug}" after failure.`,
            })
            .catch(() => {});
        }
        throw err;
      } finally {
        this.activeOpsCount = Math.max(0, this.activeOpsCount - 1);
        fs.rmSync(transferPath, { force: true });
      }
    });
  }

  async deleteRecoveryPoint(
    slugRaw: string,
    recoveryPointId: string,
  ): Promise<void> {
    const slug = validateAppSlug(slugRaw);
    return this.executor.runExclusiveForApp(slug, async () => {
      const rp = this.store.getRecoveryPoint(recoveryPointId);
      if (!rp || rp.slug !== slug) {
        throw new Error("Recovery point not found for this app.");
      }
      if (!rp.destinationId) {
        throw new Error("Verify this recovery point in its original bucket before deleting it.");
      }
      const { target } = this.getConfiguredTarget(rp);
      await this.s3.deleteObject(target, rp.objectKey);
      this.store.deleteRecoveryPoint(rp.id);
      this.store.recordAudit({
        actor: "user",
        action: "backup.recovery_point_deleted",
        targetSlug: slug,
        summary: `Deleted recovery point ${rp.id} for "${slug}"`,
        riskLevel: "medium",
      });
    });
  }
}
