import crypto from "node:crypto";
import {
  type BackupJob,
  type BackupRunTrigger,
  type BigBackupSize,
  type FinishedBackup,
  MAX_BIG_BACKUP_BYTES,
  type RecoveryPointRecord,
  type RegistryStore,
  type RestoreDetails,
  type RuntimeBridge,
  RuntimeBridgeError,
  backupStorageKeys,
  parseS3Endpoint,
  redactSecrets,
  validateAppSlug,
} from "@vpsagent/shared";
import {
  type AdmissionController,
} from "./admission-controller.js";
import {
  DEFAULT_VPB3_CHUNK_BYTES,
  Vpb3Encryptor,
  buildVpb3Aad,
  decryptVpb3Chunks,
  verifyAnyBackupStream,
} from "./backup-crypto.js";
import type { AppExecutor } from "./executor.js";
import {
  BackupIntegrityError,
  type S3CompatibleClient,
  type S3TargetConfig,
} from "./s3-client.js";
import {
  type CompletedPart,
  DEFAULT_MULTIPART_PART_BYTES,
  type MultipartRetryOptions,
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  uploadMultipartPart,
} from "./s3-multipart.js";

export class BackupBusyError extends Error {
  readonly statusCode = 409;
  constructor(message = "Another backup, check, or restore is already running. Wait for it to finish or cancel it first.") {
    super(message);
  }
}

export class BackupCancelledError extends Error {
  readonly statusCode = 499;
  constructor(message = "Backup cancelled.") {
    super(message);
  }
}

export interface BigBackupRunnerOptions {
  store: RegistryStore;
  bridge: RuntimeBridge;
  executor: AppExecutor;
  s3: S3CompatibleClient;
  admissionController?: AdmissionController | undefined;
  onIntentionalStop?: ((slug: string) => void) | undefined;
  onAppStarted?: ((slug: string) => void) | undefined;
  nowFn: () => Date;
  getConfiguredTarget: (point?: RecoveryPointRecord) => {
    settings: ReturnType<RegistryStore["getBackupStorageSettings"]>;
    target: S3TargetConfig;
    encryptionKey: Buffer;
    destinationId: string;
  };
  queueCleanup: (key: string, objectKey: string) => void;
  retryCleanup: (target: S3TargetConfig, key: string, deadline?: number) => Promise<void>;
  /** Test-only overrides for faster unit tests. */
  partSizeBytes?: number | undefined;
  chunkSizeBytes?: number | undefined;
  retryOptions?: MultipartRetryOptions | undefined;
}

interface ManagedJob {
  job: BackupJob;
  controller: AbortController;
  promise: Promise<unknown>;
}

const MAX_RECENT_JOBS = 25;
const MAX_CLEANUP_MS = 10_000;

function buildObjectKey(prefix: string, slug: string, id: string, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "");
  return [cleanPrefix, "apps", slug, `${stamp}-${id}.vpb`]
    .filter(Boolean)
    .join("/");
}

function storageKeys({ endpoint, bucket }: Pick<S3TargetConfig, "endpoint" | "bucket">) {
  return backupStorageKeys(endpoint ? parseS3Endpoint(endpoint).canonical : "", bucket);
}

function isAbortLike(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (err instanceof BackupCancelledError) return true;
  if (err instanceof RuntimeBridgeError && err.statusCode === 499) return true;
  return false;
}

export class BigBackupRunner {
  private readonly opts: BigBackupRunnerOptions;
  private readonly partSizeBytes: number;
  private readonly chunkSizeBytes: number;
  private readonly jobs = new Map<string, ManagedJob>();
  private activeJobId: string | null = null;
  private capabilityCache: { checkedAt: number; supported: boolean } | null = null;

  constructor(opts: BigBackupRunnerOptions) {
    this.opts = opts;
    this.partSizeBytes = opts.partSizeBytes ?? DEFAULT_MULTIPART_PART_BYTES;
    this.chunkSizeBytes = opts.chunkSizeBytes ?? DEFAULT_VPB3_CHUNK_BYTES;
  }

  isRunning(): boolean {
    return this.activeJobId !== null;
  }

  getJob(jobId: string): BackupJob | null {
    return this.jobs.get(jobId)?.job ?? null;
  }

  getActiveJobForApp(slug: string): BackupJob | null {
    if (!this.activeJobId) return null;
    const active = this.jobs.get(this.activeJobId);
    return active && active.job.slug === slug ? { ...active.job } : null;
  }

  getLatestJobForApp(slug: string): BackupJob | null {
    const active = this.getActiveJobForApp(slug);
    if (active) return active;
    let latest: BackupJob | null = null;
    for (const entry of this.jobs.values()) {
      if (entry.job.slug === slug) {
        if (!latest || entry.job.startedAt >= latest.startedAt) {
          latest = entry.job;
        }
      }
    }
    return latest ? { ...latest } : null;
  }

  cancelJob(slugRaw: string, jobId: string): BackupJob {
    const slug = validateAppSlug(slugRaw);
    const entry = this.jobs.get(jobId);
    if (!entry || entry.job.slug !== slug) {
      throw new Error("Backup job not found.");
    }
    if (entry.job.status !== "running") {
      return { ...entry.job };
    }
    if (!entry.job.canCancel) {
      throw new Error(
        entry.job.kind === "restore"
          ? "This restore is swapping files right now and cannot be cancelled."
          : "This backup is already finishing and cannot be cancelled.",
      );
    }
    entry.controller.abort();
    return { ...entry.job };
  }

  async probeBigBackupsSupport(
    forceRefresh = false,
  ): Promise<"supported" | "legacy" | "unavailable"> {
    if (!this.opts.bridge.bigBackups) return "legacy";
    const now = Date.now();
    if (!forceRefresh && this.capabilityCache && now - this.capabilityCache.checkedAt < 5_000) {
      return this.capabilityCache.supported ? "supported" : "legacy";
    }
    try {
      const health = await this.opts.bridge.health();
      const supported = typeof health.bigBackups === "number" && health.bigBackups >= 2;
      this.capabilityCache = { checkedAt: now, supported };
      return supported ? "supported" : "legacy";
    } catch {
      return "unavailable";
    }
  }

  async supportsBigBackups(forceRefresh = false): Promise<boolean> {
    return (await this.probeBigBackupsSupport(forceRefresh)) === "supported";
  }

  async measureApp(slugRaw: string): Promise<
    | { supported: true; size: BigBackupSize; maxBytes: number }
    | { supported: false; reason: string; maxBytes: number }
  > {
    const slug = validateAppSlug(slugRaw);
    const app = this.opts.store.getApp(slug);
    if (!app) throw new Error(`App "${slug}" not found.`);
    if (!(await this.supportsBigBackups())) {
      return {
        supported: false,
        reason:
          "Update the Runtime Bridge on this server to see app backup sizes and back up apps larger than 100 MB.",
        maxBytes: MAX_BIG_BACKUP_BYTES,
      };
    }
    const size = await this.opts.bridge.bigBackups!.measure(slug);
    return { supported: true, size, maxBytes: MAX_BIG_BACKUP_BYTES };
  }

  private pruneOldJobs(): void {
    if (this.jobs.size <= MAX_RECENT_JOBS) return;
    for (const [id, entry] of this.jobs) {
      if (id === this.activeJobId) continue;
      if (entry.job.status !== "running") {
        this.jobs.delete(id);
        if (this.jobs.size <= MAX_RECENT_JOBS) break;
      }
    }
  }

  private createManagedJob(params: {
    kind: BackupJob["kind"];
    slug: string;
    trigger: BackupRunTrigger;
    pointId?: string | null;
    totalBytes?: number | null;
  }): ManagedJob {
    if (this.activeJobId !== null) {
      throw new BackupBusyError();
    }
    const id = `bjob_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const job: BackupJob = {
      id,
      kind: params.kind,
      slug: params.slug,
      trigger: params.trigger,
      status: "running",
      phase: "starting",
      doneBytes: 0,
      totalBytes: params.totalBytes ?? null,
      startedAt: this.opts.nowFn().toISOString(),
      finishedAt: null,
      pointId: params.pointId ?? null,
      canCancel: true,
      message: null,
    };
    const controller = new AbortController();
    const managed: ManagedJob = { job, controller, promise: Promise.resolve() };
    this.activeJobId = id;
    this.jobs.set(id, managed);
    this.pruneOldJobs();
    return managed;
  }

  private finishManagedJob(
    managed: ManagedJob,
    status: "succeeded" | "failed" | "cancelled",
    message: string | null,
    pointId?: string | null,
  ): void {
    managed.job.status = status;
    managed.job.phase = "finished";
    managed.job.canCancel = false;
    managed.job.finishedAt = this.opts.nowFn().toISOString();
    managed.job.message = message ? redactSecrets(message).slice(0, 400) : null;
    if (pointId !== undefined) managed.job.pointId = pointId;
    if (this.activeJobId === managed.job.id) {
      this.activeJobId = null;
    }
  }

  /**
   * Aborts any lingering S3 multipart uploads persisted in SQLite for the currently
   * configured destination (for example, after a VPSAgent crash or restart mid-upload).
   */
  async cleanupPendingMultipartUploads(
    target?: S3TargetConfig,
    destinationId?: string,
    deadline?: number,
  ): Promise<void> {
    let resolvedTarget = target;
    let resolvedDest = destinationId;
    if (!resolvedTarget || !resolvedDest) {
      try {
        const cfg = this.opts.getConfiguredTarget();
        resolvedTarget = cfg.target;
        resolvedDest = cfg.destinationId;
      } catch {
        return;
      }
    }
    const pending = this.opts.store.listPendingMultipartUploads(resolvedDest);
    for (const item of pending) {
      if (deadline !== undefined && performance.now() >= deadline) break;
      try {
        if (item.completedAt) {
          // Upload finished before a crash; delete the S3 object if it was never registered.
          if (!this.opts.store.hasRecoveryPointForObjectKey(item.objectKey)) {
            await this.opts.s3.deleteObject(resolvedTarget, item.objectKey, deadline);
          }
          this.opts.store.deletePendingMultipartUpload(item.uploadId);
          continue;
        }
        const abortResult = await abortMultipartUpload(
          this.opts.s3,
          resolvedTarget,
          item.objectKey,
          item.uploadId,
          deadline,
        );
        if (
          abortResult === "not_found" &&
          !this.opts.store.hasRecoveryPointForObjectKey(item.objectKey)
        ) {
          // A lost CompleteMultipartUpload response can leave a completed object behind.
          await this.opts.s3.deleteObject(resolvedTarget, item.objectKey, deadline);
        }
        this.opts.store.deletePendingMultipartUpload(item.uploadId);
      } catch {
        // Leave in SQLite to retry on the next pass.
      }
    }
  }

  startBigBackupJob(
    slugRaw: string,
    trigger: BackupRunTrigger,
    options?: { includeWorkspace?: boolean | undefined },
  ): { job: BackupJob; done: Promise<RecoveryPointRecord> } {
    const slug = validateAppSlug(slugRaw);
    const app = this.opts.store.getApp(slug);
    if (!app) throw new Error(`App "${slug}" not found.`);
    if (app.status === "building" || app.status === "provisioning") {
      throw new Error(
        `App "${slug}" is currently ${app.status}. Wait until it finishes before backing up.`,
      );
    }
    this.opts.getConfiguredTarget();

    const includeWorkspace =
      options?.includeWorkspace ?? this.opts.store.getAppBackupIncludeWorkspace(slug);
    const managed = this.createManagedJob({
      kind: "backup",
      slug,
      trigger,
    });

    const done = this.executeBigBackup(managed, slug, trigger, includeWorkspace)
      .then((created) => {
        const hasUnsettledDb = (created.details?.unsettledDatabases?.length ?? 0) > 0;
        const changedNote =
          created.details && created.details.changed > 0
            ? ` ${created.details.changed} file(s) kept changing while being read.`
            : "";
        this.finishManagedJob(
          managed,
          "succeeded",
          hasUnsettledDb
            ? `Saved recovery point, but a SQLite database kept changing while it was copied, so older recovery points were kept.${changedNote}`
            : `Saved and checked recovery point.${changedNote}`,
          created.id,
        );
        return created;
      })
      .catch((err: unknown) => {
        if (isAbortLike(err, managed.controller.signal)) {
          this.finishManagedJob(managed, "cancelled", "Backup was cancelled. Previous backups were kept.");
          throw new BackupCancelledError("Backup was cancelled. Previous backups were kept.");
        }
        const msg = err instanceof Error ? redactSecrets(err.message) : "Backup failed.";
        this.finishManagedJob(managed, "failed", msg);
        throw err;
      });
    managed.promise = done.catch(() => {});
    return { job: { ...managed.job }, done };
  }

  private async executeBigBackup(
    managed: ManagedJob,
    slug: string,
    trigger: BackupRunTrigger,
    includeWorkspace: boolean,
  ): Promise<RecoveryPointRecord> {
    const { store, bridge, s3 } = this.opts;
    const signal = managed.controller.signal;
    const app = store.getApp(slug);
    if (!app) throw new Error(`App "${slug}" not found.`);
    const originalAppCreatedAt = app.createdAt;
    const { settings, target, encryptionKey, destinationId } = this.opts.getConfiguredTarget();
    const hasPostgres = app.companions.some((c) => c.type === "postgres");
    await this.opts.executor.wakeForBackup(slug);

    // Quick size estimate for progress bar and database restore headroom.
    let databaseBytes = 0;
    try {
      const measured = await bridge.bigBackups!.measure(slug, { seconds: 5 });
      databaseBytes = measured.databaseBytes ?? 0;
      const estimatedTotal =
        (measured.folders.data?.bytes ?? 0) +
        (includeWorkspace ? (measured.folders.workspace?.bytes ?? 0) : 0) +
        databaseBytes;
      if (estimatedTotal > 0) {
        managed.job.totalBytes = estimatedTotal;
      }
      if (estimatedTotal > MAX_BIG_BACKUP_BYTES) {
        throw new Error(
          `This app is larger than the ${Math.round(MAX_BIG_BACKUP_BYTES / 1024 ** 3)} GB backup limit. Exclude /workspace or free space inside the app first.`,
        );
      }
    } catch (err) {
      if (err instanceof Error && /backup limit/i.test(err.message)) throw err;
      // Non-fatal: bridge will still enforce MAX_BIG_BACKUP_BYTES while streaming.
    }

    const id = `rp_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const objectKey = buildObjectKey(settings.prefix, slug, id, this.opts.nowFn());
    const { cleanupKey: queueKey } = storageKeys(target);
    const cleanupKey = queueKey(settings.prefix, slug);

    let uploadId: string | null = null;
    let completed = false;
    let finishedResult: FinishedBackup | null = null;

    const encryptor = new Vpb3Encryptor(
      encryptionKey,
      buildVpb3Aad(slug, id),
      this.chunkSizeBytes,
    );
    const MAX_CONCURRENT_PARTS = 3;
    const parts: CompletedPart[] = [];
    const inFlightParts = new Set<Promise<void>>();
    const partsController = new AbortController();
    const onParentAbort = () => partsController.abort();
    if (signal.aborted) {
      partsController.abort();
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
    let partError: unknown = null;
    let holdLostReason: string | null = null;
    let partNumber = 0;
    let partChunks: Buffer[] = [];
    let partBytes = 0;

    const admission = this.opts.admissionController;
    let holdId: string | null = null;
    if (admission?.isEnforced()) {
      const acquired = await admission.acquireAdmission({
        slug,
        action: "backup",
        additionalCpuMcpu: 0,
        additionalMemoryMb: 0,
        diskRequirements: [],
        requiresHeavyWork: true,
      });
      holdId = acquired.hold?.id ?? null;
    }
    const holdRefreshTimer =
      holdId && admission
        ? setInterval(() => {
            try {
              if (!admission.refreshUnstartedHold(holdId!)) {
                holdLostReason = "The server capacity reservation for this backup expired before upload finished.";
                managed.controller.abort();
              }
            } catch {
              holdLostReason = "Could not renew the server capacity reservation for this backup.";
              managed.controller.abort();
            }
          }, 20_000)
        : null;
    holdRefreshTimer?.unref?.();

    const ensureMultipartStarted = async (): Promise<string> => {
      if (uploadId) return uploadId;
      const created = await createMultipartUpload(s3, target, objectKey, {
        signal,
        retry: this.opts.retryOptions,
      });
      uploadId = created.uploadId;
      store.recordPendingMultipartUpload({
        uploadId,
        destinationId,
        objectKey,
        slug,
        createdAt: this.opts.nowFn().toISOString(),
      });
      return uploadId;
    };

    const flushPart = async (force: boolean): Promise<void> => {
      while (partBytes >= this.partSizeBytes || (force && partBytes > 0)) {
        if (partError !== null) throw partError;
        if (inFlightParts.size >= MAX_CONCURRENT_PARTS) {
          await Promise.race(inFlightParts);
          if (partError !== null) throw partError;
        }
        const take = force && partBytes < this.partSizeBytes ? partBytes : this.partSizeBytes;
        const combined =
          partChunks.length === 1 ? partChunks[0]! : Buffer.concat(partChunks, partBytes);
        const body = combined.length === take ? combined : Buffer.from(combined.subarray(0, take));
        const leftover = combined.length > take ? Buffer.from(combined.subarray(take)) : null;
        partChunks = leftover ? [leftover] : [];
        partBytes = leftover ? leftover.length : 0;

        const currentUploadId = await ensureMultipartStarted();
        partNumber += 1;
        const thisPartNumber = partNumber;
        const task: Promise<void> = uploadMultipartPart(
          s3,
          target,
          objectKey,
          currentUploadId,
          thisPartNumber,
          body,
          { signal: partsController.signal, retry: this.opts.retryOptions },
        )
          .then((completedPart) => {
            parts.push(completedPart);
          })
          .catch((err: unknown) => {
            if (partError === null) {
              partError = err;
              partsController.abort();
            }
          })
          .finally(() => {
            inFlightParts.delete(task);
          });
        inFlightParts.add(task);
      }
      if (force && inFlightParts.size > 0) {
        await Promise.all(inFlightParts);
      }
      if (partError !== null) throw partError;
    };

    try {
      const stream = await bridge.bigBackups!.openBackup(slug, {
        workspace: includeWorkspace,
        signal,
      });
      managed.job.phase = hasPostgres ? "database" : "uploading";

      for await (const frame of stream) {
        if (signal.aborted) throw new BackupCancelledError();
        if (frame.kind === "progress") {
          if (frame.phase === "database") {
            managed.job.phase = "database";
          } else {
            managed.job.phase = "uploading";
          }
          managed.job.doneBytes = frame.bytes;
        } else if (frame.kind === "snapshot") {
          managed.job.phase = "uploading";
        } else if (frame.kind === "data") {
          const encryptedFrames = encryptor.push(frame.data);
          for (const ef of encryptedFrames) {
            partChunks.push(ef);
            partBytes += ef.length;
          }
          if (partBytes >= this.partSizeBytes) {
            await flushPart(false);
          }
        } else if (frame.kind === "finished") {
          finishedResult = frame.result;
        }
      }

      if (!finishedResult) {
        throw new Error("The Runtime Bridge stopped before finishing the backup.");
      }

      const finalEnc = encryptor.finish();
      for (const ef of finalEnc.chunks) {
        partChunks.push(ef);
        partBytes += ef.length;
      }
      await flushPart(true);

      if (
        finalEnc.plaintextBytes === 0 ||
        finalEnc.plaintextBytes !== finishedResult.archiveBytes ||
        finalEnc.plaintextSha256 !== finishedResult.sha256
      ) {
        throw new BackupIntegrityError(
          "Backup stream size or checksum did not match what the Runtime Bridge sent.",
        );
      }

      if (!uploadId || parts.length === 0) {
        throw new Error("Backup upload produced no data.");
      }

      parts.sort((a, b) => a.partNumber - b.partNumber);
      await completeMultipartUpload(s3, target, objectKey, uploadId, parts, {
        signal,
        retry: this.opts.retryOptions,
      });
      completed = true;
      store.markPendingMultipartUploadCompleted(uploadId, this.opts.nowFn().toISOString());

      // Read-back verification before trusting the recovery point or pruning old ones.
      managed.job.phase = "checking";
      managed.job.doneBytes = 0;
      managed.job.totalBytes = finishedResult.archiveBytes;

      const verified = await s3.getObjectStream(
        target,
        objectKey,
        (source) =>
          verifyAnyBackupStream({
            source,
            key: encryptionKey,
            slug,
            id,
            maxPlaintextBytes: Math.max(finishedResult!.archiveBytes + 1024, MAX_BIG_BACKUP_BYTES * 2),
            onProgress: (bytes) => {
              managed.job.doneBytes = bytes;
            },
          }),
        { timeoutMode: "idle", signal },
      );

      if (
        verified.plaintextBytes !== finishedResult.archiveBytes ||
        verified.plaintextSha256 !== finishedResult.sha256
      ) {
        throw new BackupIntegrityError(
          "Backup integrity check failed (size or checksum mismatch).",
        );
      }

      // Ensure the app was not deleted or recreated while upload/verification was running.
      const latestApp = store.getApp(slug);
      if (!latestApp || latestApp.createdAt !== originalAppCreatedAt) {
        throw new Error(`App "${slug}" was deleted or replaced while the backup was running.`);
      }
      if (holdRefreshTimer) clearInterval(holdRefreshTimer);
      signal.removeEventListener("abort", onParentAbort);
    } catch (err) {
      if (holdRefreshTimer) clearInterval(holdRefreshTimer);
      signal.removeEventListener("abort", onParentAbort);
      partsController.abort();
      if (inFlightParts.size > 0) {
        await Promise.allSettled(inFlightParts);
      }
      await admission
        ?.releaseAfterFailure(holdId, {
          slug,
          existedBefore: true,
          detail: `Released backup hold for "${slug}" after failure.`,
        })
        .catch(() => {});
      const wasCancelled = holdLostReason === null && isAbortLike(err, signal);
      let cleanupFailed = false;
      if (!completed && uploadId) {
        const abortResult = await abortMultipartUpload(s3, target, objectKey, uploadId).catch(
          () => null,
        );
        if (abortResult === "aborted") {
          store.deletePendingMultipartUpload(uploadId);
        } else if (abortResult === "not_found") {
          const deleted = await s3.deleteObject(target, objectKey).then(
            () => true,
            () => false,
          );
          if (deleted) {
            store.deletePendingMultipartUpload(uploadId);
          } else {
            cleanupFailed = true;
            this.opts.queueCleanup(cleanupKey, objectKey);
          }
        } else {
          cleanupFailed = true;
        }
      } else if (completed) {
        cleanupFailed = await s3.deleteObject(target, objectKey).then(
          () => false,
          () => true,
        );
        if (!cleanupFailed && uploadId) {
          store.deletePendingMultipartUpload(uploadId);
        } else if (cleanupFailed) {
          this.opts.queueCleanup(cleanupKey, objectKey);
        }
      }

      const reason =
        holdLostReason ?? (err instanceof Error ? redactSecrets(err.message) : "failed");
      const summary = wasCancelled
        ? `Backup for "${slug}" was cancelled. Previous backups were kept.${cleanupFailed ? ` Storage cleanup failed for ${id}.` : ""}`
        : `Could not ${completed ? "verify" : "upload"} the new backup for "${slug}" (${reason.slice(0, 140)}). Previous backups were kept.${cleanupFailed ? ` Storage cleanup failed for ${id}.` : ""}`;
      store.recordAudit({
        actor: trigger === "scheduled" ? "system" : "user",
        action: wasCancelled
          ? "backup.cancelled"
          : completed
            ? "backup.verification_failed"
            : "backup.upload_failed",
        targetSlug: slug,
        summary,
        riskLevel: "medium",
      });
      if (wasCancelled) throw new BackupCancelledError(summary);
      throw new Error(summary);
    }

    managed.job.canCancel = false;
    const archivedFolders = finishedResult.folders;
    const recordedDatabaseBytes = finishedResult.databaseBytes ?? databaseBytes;
    const hasUnsettledDatabase =
      finishedResult.unsettledDatabaseCount > 0 ||
      finishedResult.unsettledDatabases.length > 0;
    const created = store.createRecoveryPoint({
      id,
      slug,
      objectKey,
      sizeBytes: finishedResult.archiveBytes,
      plaintextSha256: finishedResult.sha256,
      includesPostgres: hasPostgres,
      trigger,
      ...(hasUnsettledDatabase ? {} : { verifiedDestinationId: destinationId }),
      details: {
        format: 3,
        unpackedBytes: finishedResult.bytes,
        entries: finishedResult.entries,
        databaseBytes: recordedDatabaseBytes,
        folders: archivedFolders,
        changed: finishedResult.changed,
        changedNames: finishedResult.changedNames.slice(0, 20),
        leftOut: finishedResult.leftOut,
        unsettledDatabases: finishedResult.unsettledDatabases.slice(0, 20),
      },
    });
    if (uploadId) {
      store.deletePendingMultipartUpload(uploadId);
    }
    try {
      admission?.settleAfterSuccess(holdId, `Settled backup hold for "${slug}".`);
    } catch {
      // Never delete a verified backup over a post-commit bookkeeping error.
    }

    store.recordAudit({
      actor: trigger === "scheduled" ? "system" : "user",
      action: "backup.recovery_point_created",
      targetSlug: slug,
      summary: hasUnsettledDatabase
        ? `Created encrypted ${trigger} recovery point for "${slug}" (${Math.max(1, Math.round(finishedResult.archiveBytes / 1024))} KB), but a SQLite database kept changing while copied — left unverified and kept older recovery points`
        : `Created and verified encrypted ${trigger} recovery point for "${slug}" (${Math.max(1, Math.round(finishedResult.archiveBytes / 1024))} KB)`,
      riskLevel: hasUnsettledDatabase ? "medium" : "low",
    });

    managed.job.phase = "cleaning";
    const deadline = performance.now() + Math.min(MAX_CLEANUP_MS, s3.timeoutMs);
    const expired = hasUnsettledDatabase
      ? []
      : store.listExpiredRecoveryPoints(created, settings.retentionCount);
    const prune = async () => {
      while (performance.now() < deadline) {
        const old = expired.shift();
        if (!old) return;
        try {
          await s3.deleteObject(target, old.objectKey, deadline);
        } catch {
          store.deferRecoveryPointCleanup(old.id);
          store.recordAudit({
            actor: "system",
            action: "backup.cleanup_failed",
            targetSlug: slug,
            summary: `Could not remove expired recovery point ${old.id}. Will retry after the next verified backup.`,
            riskLevel: "medium",
          });
          continue;
        }
        store.deleteRecoveryPoint(old.id);
      }
    };
    const results = await Promise.allSettled([
      prune(),
      prune(),
      this.opts.retryCleanup(target, cleanupKey, deadline),
      this.opts.retryCleanup(target, queueKey(settings.prefix, null), deadline),
      this.cleanupPendingMultipartUploads(target, destinationId, deadline),
    ]);
    const failure = results.find((r) => r.status === "rejected");
    if (failure) throw failure.reason;

    return created;
  }

  startVerifyJob(
    slugRaw: string,
    recoveryPointId: string,
  ): { job: BackupJob; done: Promise<RecoveryPointRecord> } {
    const slug = validateAppSlug(slugRaw);
    const rp = this.opts.store.getRecoveryPoint(recoveryPointId);
    if (!rp || rp.slug !== slug) {
      throw new Error("Recovery point not found for this app.");
    }
    this.opts.getConfiguredTarget(rp);
    const managed = this.createManagedJob({
      kind: "check",
      slug,
      trigger: "manual",
      pointId: rp.id,
      totalBytes: rp.sizeBytes,
    });
    managed.job.phase = "checking";

    const done = this.executeVerify(managed, slug, rp)
      .then((checked) => {
        const ok = checked.checkResult === "verified";
        const hasUnsettledDb = (checked.details?.unsettledDatabases?.length ?? 0) > 0;
        this.finishManagedJob(
          managed,
          ok ? "succeeded" : "failed",
          ok
            ? hasUnsettledDb
              ? "The backup file is intact, but a SQLite database kept changing while it was copied — keep a clean backup too. Nothing was restored."
              : "This backup works. Nothing was restored."
            : "This backup could not be checked. Test the storage connection and make sure the backup password is the original one.",
          checked.id,
        );
        return checked;
      })
      .catch((err: unknown) => {
        if (isAbortLike(err, managed.controller.signal)) {
          this.finishManagedJob(managed, "cancelled", "Check was cancelled.");
          throw new BackupCancelledError("Check was cancelled.");
        }
        const msg = err instanceof Error ? redactSecrets(err.message) : "Check failed.";
        this.finishManagedJob(managed, "failed", msg);
        throw err;
      });
    managed.promise = done.catch(() => {});
    return { job: { ...managed.job }, done };
  }

  private async executeVerify(
    managed: ManagedJob,
    slug: string,
    rp: RecoveryPointRecord,
  ): Promise<RecoveryPointRecord> {
    const { store, s3 } = this.opts;
    const { target, encryptionKey, destinationId } = this.opts.getConfiguredTarget(rp);
    const signal = managed.controller.signal;
    const appBefore = store.getApp(slug);
    const wasArchivedBefore = rp.archived;
    let verified = false;
    try {
      const actual = await s3.getObjectStream(
        target,
        rp.objectKey,
        (source) =>
          verifyAnyBackupStream({
            source,
            key: encryptionKey,
            slug,
            id: rp.id,
            onProgress: (bytes) => {
              managed.job.doneBytes = bytes;
            },
          }),
        { timeoutMode: rp.details?.format === 3 ? "idle" : "total", signal },
      );
      if (
        actual.plaintextBytes > 0 &&
        actual.plaintextBytes === rp.sizeBytes &&
        actual.plaintextSha256 === rp.plaintextSha256
      ) {
        verified = true;
      }
    } catch (err) {
      if (isAbortLike(err, signal)) throw new BackupCancelledError("Check was cancelled.");
      verified = false;
    }

    const checked = store.recordRecoveryPointCheck(
      rp.id,
      verified ? "verified" : "failed",
      destinationId,
    );
    const hasUnsettledDb = (checked.details?.unsettledDatabases?.length ?? 0) > 0;
    store.recordAudit({
      actor: "user",
      action: verified ? "backup.recovery_point_verified" : "backup.verification_failed",
      targetSlug: slug,
      summary:
        verified && hasUnsettledDb
          ? `Verified archive bytes of recovery point ${rp.id} for "${slug}", but a SQLite database kept changing while it was copied.`
          : `${verified ? "Verified" : "Could not verify"} recovery point ${rp.id} for "${slug}".`,
      riskLevel: verified && !hasUnsettledDb ? "low" : "medium",
    });
    const appNow = store.getApp(slug);
    const sameAppIdentity =
      appBefore === null
        ? appNow === null
        : appNow !== null && appNow.createdAt === appBefore.createdAt;
    return verified && !hasUnsettledDb && checked.archived && wasArchivedBefore && sameAppIdentity
      ? store.resumeRecoveryPointRetention(rp.id, destinationId)
      : checked;
  }

  startBigRestoreJob(
    slugRaw: string,
    recoveryPointId: string,
  ): { job: BackupJob; done: Promise<{ restored: true; recoveryPoint: RecoveryPointRecord }> } {
    const slug = validateAppSlug(slugRaw);
    const app = this.opts.store.getApp(slug);
    if (!app) throw new Error(`App "${slug}" not found.`);
    const rp = this.opts.store.getRecoveryPoint(recoveryPointId);
    if (!rp || rp.slug !== slug) {
      throw new Error("Recovery point not found for this app.");
    }
    this.opts.getConfiguredTarget(rp);

    const managed = this.createManagedJob({
      kind: "restore",
      slug,
      trigger: "manual",
      pointId: rp.id,
      totalBytes: rp.sizeBytes,
    });

    const done = this.executeBigRestore(managed, slug, rp, app.status === "running")
      .then((res) => {
        this.finishManagedJob(
          managed,
          "succeeded",
          `Restored "${slug}" and verified it is running.`,
          res.recoveryPoint.id,
        );
        return res;
      })
      .catch((err: unknown) => {
        if (isAbortLike(err, managed.controller.signal)) {
          this.finishManagedJob(
            managed,
            "cancelled",
            "Restore was cancelled before any files were changed.",
          );
          throw new BackupCancelledError(
            "Restore was cancelled before any files were changed.",
          );
        }
        const msg = err instanceof Error ? redactSecrets(err.message) : "Restore failed.";
        this.finishManagedJob(managed, "failed", msg);
        throw err;
      });
    managed.promise = done.catch(() => {});
    return { job: { ...managed.job }, done };
  }

  private async executeBigRestore(
    managed: ManagedJob,
    slug: string,
    rp: RecoveryPointRecord,
    wasRunning: boolean,
  ): Promise<{ restored: true; recoveryPoint: RecoveryPointRecord }> {
    const { store, bridge, executor, s3 } = this.opts;
    const signal = managed.controller.signal;
    if (!(await this.supportsBigBackups())) {
      throw new Error(
        "Update the Runtime Bridge on this server before restoring this large recovery point.",
      );
    }
    const detailsMeta = rp.details;
    if (!detailsMeta || detailsMeta.format !== 3) {
      throw new Error("Recovery point metadata is missing for streaming restore.");
    }
    const { target, encryptionKey, destinationId } = this.opts.getConfiguredTarget(rp);
    const transfer = crypto.randomBytes(16).toString("hex");
    const restoreDetails: RestoreDetails = {
      slug,
      transfer,
      folders: detailsMeta.folders,
      sha256: rp.plaintextSha256,
      length: rp.sizeBytes,
      unpackedBytes: detailsMeta.unpackedBytes,
      entries: detailsMeta.entries,
      databaseBytes: detailsMeta.databaseBytes,
    };

    // Fail fast on insufficient disk space, inodes, or mount points BEFORE downloading anything.
    const { neededBytes } = await bridge.bigBackups!.checkRestore(restoreDetails);

    const admission = this.opts.admissionController;
    let holdId: string | null = null;
    if (admission?.isEnforced()) {
      const dbFallback =
        detailsMeta.databaseBytes > 0
          ? Math.ceil(detailsMeta.databaseBytes * 1.2) + 1024 ** 3
          : rp.includesPostgres
            ? Math.max(Math.ceil(detailsMeta.unpackedBytes * 1.2), 512 * 1024 * 1024) + 1024 ** 3
            : 0;
      const peakMb = Math.max(
        64,
        Math.ceil(Math.max(neededBytes, detailsMeta.unpackedBytes + dbFallback) / (1024 * 1024)),
      );
      const acquired = await admission.acquireAdmission({
        slug,
        action: "restore",
        additionalCpuMcpu: 0,
        additionalMemoryMb: 0,
        diskRequirements: [
          { role: "app_data", peakGrowthMb: peakMb, peakInodes: Math.max(500, detailsMeta.entries) },
        ],
        requiresHeavyWork: true,
      });
      holdId = acquired.hold?.id ?? null;
    }

    managed.job.phase = "downloading";
    managed.job.doneBytes = 0;
    managed.job.totalBytes = rp.sizeBytes;
    let prepared = false;
    let restoreDispatchedToBridge = false;
    const holdRefreshTimer =
      holdId && admission
        ? setInterval(() => {
            try {
              if (!admission.refreshUnstartedHold(holdId!)) {
                managed.controller.abort();
              }
            } catch {
              managed.controller.abort();
            }
          }, 20_000)
        : null;
    holdRefreshTimer?.unref?.();

    try {
      try {
        let downloadedStats: { plaintextBytes: number; plaintextSha256: string } | null = null;
        await s3.getObjectStream(
          target,
          rp.objectKey,
          async (source) => {
            const decrypted = decryptVpb3Chunks({
              source,
              key: encryptionKey,
              aad: buildVpb3Aad(slug, rp.id),
              maxPlaintextBytes: rp.sizeBytes,
              onStats: (s) => {
                downloadedStats = s;
              },
            });
            async function* tracked(): AsyncGenerator<Buffer> {
              let sent = 0;
              for await (const chunk of decrypted) {
                sent += chunk.length;
                managed.job.doneBytes = sent;
                yield chunk;
              }
            }
            await bridge.bigBackups!.prepareRestore(restoreDetails, tracked(), { signal });
          },
          { timeoutMode: "idle", signal },
        );

        const finalStats = downloadedStats as { plaintextBytes: number; plaintextSha256: string } | null;
        if (
          !finalStats ||
          finalStats.plaintextBytes !== rp.sizeBytes ||
          finalStats.plaintextSha256 !== rp.plaintextSha256
        ) {
          throw new BackupIntegrityError(
            "Backup integrity check failed (size or checksum mismatch).",
          );
        }
        prepared = true;
      } catch (err) {
        await bridge.bigBackups!.discardRestore(slug, transfer).catch(() => {});
        if (err instanceof BackupIntegrityError) {
          store.recordRecoveryPointCheck(rp.id, "failed", destinationId);
        }
        throw err;
      } finally {
        if (holdRefreshTimer) clearInterval(holdRefreshTimer);
      }

      let checked: RecoveryPointRecord;
      try {
        checked = store.recordRecoveryPointCheck(rp.id, "verified", destinationId);
      } catch (err) {
        await bridge.bigBackups!.discardRestore(slug, transfer).catch(() => {});
        throw err;
      }

      return await executor.runExclusiveForApp(slug, async () => {
        if (signal.aborted) {
          await bridge.bigBackups!.discardRestore(slug, transfer).catch(() => {});
          throw new BackupCancelledError("Restore was cancelled before any files were changed.");
        }
        if (holdId && admission) {
          await admission.dispatchHoldWithPressureRecheck(holdId, null);
        }
        if (signal.aborted) {
          await bridge.bigBackups!.discardRestore(slug, transfer).catch(() => {});
          throw new BackupCancelledError("Restore was cancelled before any files were changed.");
        }
        managed.job.phase = "swapping";
        managed.job.canCancel = false;
        this.opts.onIntentionalStop?.(slug);
        try {
          restoreDispatchedToBridge = true;
          await bridge.bigBackups!.applyRestore(slug, transfer);
        } catch (err) {
          if (wasRunning) {
            this.opts.onAppStarted?.(slug);
          }
          if (prepared) {
            await bridge.bigBackups!.discardRestore(slug, transfer).catch(() => {});
          }
          throw err;
        }

        store.updateAppStatus(slug, "running");
        this.opts.onAppStarted?.(slug);
        store.recordAudit({
          actor: "user",
          action: "app.restored",
          targetSlug: slug,
          summary: `Restored "${slug}" from recovery point ${rp.id} (${rp.createdAt})`,
          riskLevel: "high",
        });
        admission?.settleAfterSuccess(holdId, `Settled restore hold for "${slug}".`);
        const recoveryPoint = checked.archived
          ? store.resumeRecoveryPointRetention(rp.id, destinationId)
          : checked;
        return { restored: true as const, recoveryPoint };
      });
    } catch (err) {
      if (holdRefreshTimer) clearInterval(holdRefreshTimer);
      if (prepared && !restoreDispatchedToBridge) {
        await bridge.bigBackups!.discardRestore(slug, transfer).catch(() => {});
      }
      const isPostDispatchTimeout =
        restoreDispatchedToBridge &&
        ((err as { statusCode?: number } | null)?.statusCode === 504 ||
          (err instanceof Error && /timeout|timed out|abort/i.test(err.message)));
      if (isPostDispatchTimeout && holdId) {
        admission?.markHoldUncertain(
          holdId,
          `Restore bridge request timed out for "${slug}"; retaining hold conservatively while host restore may still be finishing.`,
        );
      } else {
        await admission
          ?.releaseAfterFailure(holdId, {
            slug,
            existedBefore: true,
            detail: `Released restore hold for "${slug}" after failure.`,
          })
          .catch(() => {});
      }
      throw err;
    }
  }
}
