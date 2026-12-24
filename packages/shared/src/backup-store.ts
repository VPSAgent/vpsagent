import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type BackupRunRecord,
  BackupRunRecordSchema,
  type BackupRunStatus,
  type BackupRunTrigger,
  type BackupStorageSettings,
  BackupStorageSettingsSchema,
  type RecoveryPointRecord,
  RecoveryPointRecordSchema,
  type UpdateBackupStorageInput,
  backupStorageKeys,
  parseS3Endpoint,
} from "./backups.js";
import {
  type PendingMultipartUpload,
  type RecoveryPointDetails,
  RecoveryPointDetailsSchema,
} from "./big-backups.js";
import { redactSecrets, validateAppSlug } from "./safety.js";
import {
  type StatementCache,
  createStatementCache,
  ensureColumn,
  runInImmediateTransaction,
} from "./sqlite-helpers.js";
import type { TaskValueCipher as ValueCipher } from "./task-store.js";

/** The `system_settings` table, as `RegistryStore` reads and writes it. */
interface SettingsAccess {
  get<T>(key: string): T | null;
  set(key: string, value: unknown): void;
}

function parseRecoveryPointDetails(raw: unknown): RecoveryPointDetails | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = RecoveryPointDetailsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Scheduled backups and recovery points: settings of the encrypted off-server S3 storage, runs,
 * saved points and unfinished uploads. Used through `RegistryStore`.
 */
export class BackupStore {
  private readonly stmt: StatementCache;

  constructor(
    private readonly db: DatabaseSync,
    private readonly cipher: ValueCipher,
    private readonly settings: SettingsAccess,
  ) {
    this.stmt = createStatementCache(db);
  }

  /** Creates or upgrades the backup tables. Needs the `apps` and `system_settings` tables. */
  migrate(): void {
    // Recovery points belong to the original slug, not the lifetime of a
    // workload. Reusing a slug must not make old backups eligible for pruning.
    runInImmediateTransaction(this.db, () => {
      const hasCascade = this.db.prepare("PRAGMA foreign_key_list(recovery_points)").all()
        .some((fk) => fk.table === "apps" && fk.from === "slug" && fk.on_delete === "CASCADE");
      if (hasCascade) {
        ensureColumn(this.db, "recovery_points", "checked_at", "TEXT");
        ensureColumn(this.db, "recovery_points", "check_result", "TEXT");
        ensureColumn(this.db, "recovery_points", "destination_id", "TEXT");
        this.db.exec("ALTER TABLE recovery_points RENAME TO previous_recovery_points;");
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS recovery_points (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL,
          object_key TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          plaintext_sha256 TEXT NOT NULL,
          includes_postgres INTEGER NOT NULL DEFAULT 0,
          trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
          created_at TEXT NOT NULL,
          checked_at TEXT,
          check_result TEXT,
          destination_id TEXT,
          archived INTEGER NOT NULL DEFAULT 0
        );
      `);
      if (hasCascade) {
        this.db.exec(`
          INSERT INTO recovery_points (id, slug, object_key, size_bytes, plaintext_sha256,
            includes_postgres, trigger, created_at, checked_at, check_result, destination_id)
          SELECT id, slug, object_key, size_bytes, plaintext_sha256,
            includes_postgres, trigger, created_at, checked_at, check_result, destination_id
          FROM previous_recovery_points ORDER BY rowid;
          DROP TABLE previous_recovery_points;
        `);
      }
      ensureColumn(this.db, "recovery_points", "cleanup_attempted_at", "TEXT");
      ensureColumn(this.db, "recovery_points", "details_json", "TEXT");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS backup_multipart_uploads (
          upload_id TEXT PRIMARY KEY,
          destination_id TEXT NOT NULL,
          object_key TEXT NOT NULL,
          slug TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      ensureColumn(this.db, "backup_multipart_uploads", "completed_at", "TEXT");
      this.migrateBackupStorageKeys(this.readStoredBackupStorage());
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_recovery_points_slug_created
          ON recovery_points (slug, created_at DESC);
        CREATE TRIGGER IF NOT EXISTS archive_app_recovery_points AFTER DELETE ON apps
        BEGIN
          UPDATE recovery_points SET archived = 1 WHERE slug = OLD.slug;
        END;
      `);
    });
  }

  private readStoredBackupStorage(): {
    enabled: boolean;
    endpoint: string;
    region: string;
    bucket: string;
    prefix: string;
    accessKeyId: string;
    secretAccessKeyEnc: string | null;
    encryptionKeyEnc: string | null;
    scheduleHourUtc: number;
    retentionCount: number;
    lastRunAt: string | null;
    lastRunStatus: "succeeded" | "partial" | "failed" | null;
    lastRunSummary: string | null;
    lastScheduledDateUtc: string | null;
  } {
    const raw = this.settings.get<Record<string, unknown>>("backup_storage_v1");
    const lastStatus =
      raw?.lastRunStatus === "succeeded" ||
      raw?.lastRunStatus === "partial" ||
      raw?.lastRunStatus === "failed"
        ? raw.lastRunStatus
        : null;
    const rawHour =
      typeof raw?.scheduleHourUtc === "number" &&
      Number.isInteger(raw.scheduleHourUtc) &&
      raw.scheduleHourUtc >= 0 &&
      raw.scheduleHourUtc <= 23
        ? raw.scheduleHourUtc
        : 3;
    const rawRetention =
      typeof raw?.retentionCount === "number" &&
      Number.isInteger(raw.retentionCount) &&
      raw.retentionCount >= 1 &&
      raw.retentionCount <= 30
        ? raw.retentionCount
        : 7;
    return {
      enabled: Boolean(raw?.enabled),
      endpoint: typeof raw?.endpoint === "string" ? raw.endpoint : "",
      region: typeof raw?.region === "string" && raw.region ? raw.region : "auto",
      bucket: typeof raw?.bucket === "string" ? raw.bucket : "",
      prefix: typeof raw?.prefix === "string" ? raw.prefix : "vpsagent",
      accessKeyId: typeof raw?.accessKeyId === "string" ? raw.accessKeyId : "",
      secretAccessKeyEnc:
        typeof raw?.secretAccessKeyEnc === "string" ? raw.secretAccessKeyEnc : null,
      encryptionKeyEnc:
        typeof raw?.encryptionKeyEnc === "string" ? raw.encryptionKeyEnc : null,
      scheduleHourUtc: rawHour,
      retentionCount: rawRetention,
      lastRunAt: typeof raw?.lastRunAt === "string" ? raw.lastRunAt : null,
      lastRunStatus: lastStatus,
      lastRunSummary:
        typeof raw?.lastRunSummary === "string" ? raw.lastRunSummary : null,
      lastScheduledDateUtc:
        typeof raw?.lastScheduledDateUtc === "string"
          ? raw.lastScheduledDateUtc
          : null,
    };
  }

  private migrateBackupStorageKeys({ endpoint, bucket, prefix }: Pick<BackupStorageSettings, "endpoint" | "bucket" | "prefix">): void {
    if (!endpoint || !bucket || !URL.canParse(endpoint)) return;
    const { url, basePath, canonical } = parseS3Endpoint(endpoint);
    if (url.protocol !== "https:" && url.protocol !== "http:") return;
    const aliases = new Set([endpoint]);
    if (!url.port) {
      const port = url.protocol === "https:" ? 443 : 80;
      aliases.add(`${url.origin}:${port}${basePath}`);
    }
    aliases.delete(canonical);
    if (!aliases.size) return;

    const current = backupStorageKeys(canonical, bucket);
    const slugs = this.stmt("SELECT slug FROM apps UNION SELECT slug FROM recovery_points").all();
    // A null slug is the connection-test queue. Only move exact old keys;
    // never infer the destination from an object name or a successful read.
    for (const alias of aliases) {
      const old = backupStorageKeys(alias, bucket);
      this.stmt("UPDATE recovery_points SET destination_id = ? WHERE destination_id = ?")
        .run(current.destinationId, old.destinationId);
      for (const slug of [null, ...slugs.map((row) => String(row.slug))]) {
        const from = old.cleanupKey(prefix, slug);
        const pending = this.settings.get<string[]>(from);
        if (!pending?.length) continue;
        const to = current.cleanupKey(prefix, slug);
        const existing = this.settings.get<string[]>(to) ?? [];
        this.settings.set(to, [...new Set([...existing, ...pending])]);
        this.stmt("DELETE FROM system_settings WHERE key = ?").run(from);
      }
    }
  }

  getBackupStorageSettings(): BackupStorageSettings {
    const stored = this.readStoredBackupStorage();
    return BackupStorageSettingsSchema.parse({
      enabled: stored.enabled,
      endpoint: stored.endpoint,
      region: stored.region,
      bucket: stored.bucket,
      prefix: stored.prefix,
      accessKeyId: stored.accessKeyId,
      hasSecretAccessKey: Boolean(stored.secretAccessKeyEnc),
      hasEncryptionKey: Boolean(stored.encryptionKeyEnc),
      scheduleHourUtc: stored.scheduleHourUtc,
      retentionCount: stored.retentionCount,
      lastRunAt: stored.lastRunAt,
      lastRunStatus: stored.lastRunStatus,
      lastRunSummary: stored.lastRunSummary,
      lastScheduledDateUtc: stored.lastScheduledDateUtc,
    });
  }

  getBackupStorageSecrets(): {
    settings: BackupStorageSettings;
    secretAccessKey: string | null;
    encryptionKey: Buffer | null;
  } {
    const stored = this.readStoredBackupStorage();
    const secretAccessKey = stored.secretAccessKeyEnc
      ? this.cipher.decrypt(stored.secretAccessKeyEnc)
      : null;
    const encryptionKey = stored.encryptionKeyEnc
      ? Buffer.from(
          this.cipher.decrypt(stored.encryptionKeyEnc),
          "base64",
        )
      : null;
    return {
      settings: this.getBackupStorageSettings(),
      secretAccessKey,
      encryptionKey:
        encryptionKey && encryptionKey.length === 32 ? encryptionKey : null,
    };
  }

  updateBackupStorageSettings(
    input: UpdateBackupStorageInput,
  ): BackupStorageSettings {
    const current = this.readStoredBackupStorage();
    const nextEndpoint =
      input.endpoint !== undefined ? input.endpoint.trim().replace(/\/+$/, "") : current.endpoint;
    const nextRegion =
      input.region !== undefined ? input.region.trim() || "auto" : current.region;
    const nextBucket =
      input.bucket !== undefined ? input.bucket.trim() : current.bucket;
    const nextPrefix =
      input.prefix !== undefined
        ? input.prefix.trim().replace(/^\/+|\/+$/g, "")
        : current.prefix;
    const nextAccessKeyId =
      input.accessKeyId !== undefined
        ? input.accessKeyId.trim()
        : current.accessKeyId;

    let nextSecretAccessKeyEnc = current.secretAccessKeyEnc;
    if (input.secretAccessKey !== undefined) {
      const cleaned = input.secretAccessKey?.trim() ?? "";
      nextSecretAccessKeyEnc = cleaned
        ? this.cipher.encrypt(cleaned)
        : null;
    }

    let nextEncryptionKeyEnc = current.encryptionKeyEnc;
    if (input.encryptionPassphrase !== undefined) {
      const derived = crypto.scryptSync(
        input.encryptionPassphrase,
        "vpsagent-backup-key-v1",
        32,
      );
      nextEncryptionKeyEnc = this.cipher.encrypt(derived.toString("base64"));
    } else if (
      !nextEncryptionKeyEnc &&
      nextEndpoint &&
      nextBucket &&
      nextAccessKeyId &&
      nextSecretAccessKeyEnc
    ) {
      const randomKey = crypto.randomBytes(32);
      nextEncryptionKeyEnc = this.cipher.encrypt(randomKey.toString("base64"));
    }

    const configured = Boolean(
      nextEndpoint && nextBucket && nextAccessKeyId && nextSecretAccessKeyEnc,
    );
    const nextEnabled =
      input.enabled !== undefined
        ? Boolean(input.enabled && configured)
        : Boolean(current.enabled && configured);

    // Owners can reconnect a previously inactive bucket after upgrading.
    // Reconcile both spellings before replacing the saved endpoint.
    if (nextEndpoint !== current.endpoint || nextBucket !== current.bucket || nextPrefix !== current.prefix) {
      runInImmediateTransaction(this.db, () => {
        this.migrateBackupStorageKeys(current);
        this.migrateBackupStorageKeys({ endpoint: nextEndpoint, bucket: nextBucket, prefix: nextPrefix });
      });
    }
    this.settings.set("backup_storage_v1", {
      enabled: nextEnabled,
      endpoint: nextEndpoint,
      region: nextRegion,
      bucket: nextBucket,
      prefix: nextPrefix,
      accessKeyId: nextAccessKeyId,
      secretAccessKeyEnc: nextSecretAccessKeyEnc,
      encryptionKeyEnc: nextEncryptionKeyEnc,
      scheduleHourUtc: input.scheduleHourUtc ?? current.scheduleHourUtc,
      retentionCount: input.retentionCount ?? current.retentionCount,
      lastRunAt: current.lastRunAt,
      lastRunStatus: current.lastRunStatus,
      lastRunSummary: current.lastRunSummary,
      lastScheduledDateUtc: current.lastScheduledDateUtc,
    });
    return this.getBackupStorageSettings();
  }

  recordBackupRunStatus(update: {
    lastRunAt: string;
    lastRunStatus: "succeeded" | "partial" | "failed";
    lastRunSummary: string;
    lastScheduledDateUtc?: string | null;
  }): void {
    const current = this.readStoredBackupStorage();
    this.settings.set("backup_storage_v1", {
      ...current,
      lastRunAt: update.lastRunAt,
      lastRunStatus: update.lastRunStatus,
      lastRunSummary: redactSecrets(update.lastRunSummary).slice(0, 300),
      lastScheduledDateUtc:
        update.lastScheduledDateUtc !== undefined
          ? update.lastScheduledDateUtc
          : current.lastScheduledDateUtc,
    });
  }

  private mapBackupRunRow(row: Record<string, unknown>): BackupRunRecord {
    return BackupRunRecordSchema.parse({
      id: String(row.id),
      trigger: row.trigger,
      status: row.status,
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
      appsAttempted: Number(row.apps_attempted),
      appsSucceeded: Number(row.apps_succeeded),
      appsFailed: Number(row.apps_failed),
      summary: row.summary ? String(row.summary) : null,
    });
  }

  private mapRecoveryPointRow(row: Record<string, unknown>): RecoveryPointRecord {
    return RecoveryPointRecordSchema.parse({
      id: String(row.id),
      slug: String(row.slug),
      objectKey: String(row.object_key),
      sizeBytes: Number(row.size_bytes),
      plaintextSha256: String(row.plaintext_sha256),
      includesPostgres: Number(row.includes_postgres) === 1,
      trigger: row.trigger,
      createdAt: String(row.created_at),
      checkedAt: row.checked_at,
      checkResult: row.check_result,
      destinationId: row.destination_id,
      archived: Number(row.archived) === 1,
      details: parseRecoveryPointDetails(row.details_json),
    });
  }

  createBackupRun(trigger: BackupRunTrigger): BackupRunRecord {
    const id = `bakrun_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    this.stmt(
      `INSERT INTO backup_runs (id, trigger, status, started_at, finished_at, apps_attempted, apps_succeeded, apps_failed, summary)
       VALUES (?, ?, 'running', ?, NULL, 0, 0, 0, NULL)`,
    ).run(id, trigger, now);
    return BackupRunRecordSchema.parse({
      id,
      trigger,
      status: "running",
      startedAt: now,
      finishedAt: null,
      appsAttempted: 0,
      appsSucceeded: 0,
      appsFailed: 0,
      summary: null,
    });
  }

  finishBackupRun(
    id: string,
    patch: {
      status: Exclude<BackupRunStatus, "running">;
      appsAttempted: number;
      appsSucceeded: number;
      appsFailed: number;
      summary: string;
    },
  ): BackupRunRecord | null {
    const now = new Date().toISOString();
    const safeSummary = redactSecrets(patch.summary).slice(0, 400);
    this.stmt(
      `UPDATE backup_runs
       SET status = ?, finished_at = ?, apps_attempted = ?, apps_succeeded = ?, apps_failed = ?, summary = ?
       WHERE id = ?`,
    ).run(
      patch.status,
      now,
      patch.appsAttempted,
      patch.appsSucceeded,
      patch.appsFailed,
      safeSummary,
      id,
    );
    const row = this.stmt("SELECT * FROM backup_runs WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapBackupRunRow(row) : null;
  }

  /** Forgets the oldest finished runs. The backups themselves are recovery points and stay. */
  pruneBackupRuns(keep: number): number {
    const res = this.stmt(
      `DELETE FROM backup_runs
       WHERE status != 'running' AND id NOT IN (
         SELECT id FROM backup_runs ORDER BY started_at DESC, rowid DESC LIMIT ?
       )`,
    ).run(keep);
    return Number(res.changes ?? 0);
  }

  listBackupRuns(limit = 15): BackupRunRecord[] {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
    const rows = this.stmt(
      "SELECT * FROM backup_runs ORDER BY started_at DESC LIMIT ?",
    ).all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapBackupRunRow(row));
  }

  createRecoveryPoint(input: {
    id?: string;
    slug: string;
    objectKey: string;
    sizeBytes: number;
    plaintextSha256: string;
    includesPostgres: boolean;
    trigger: BackupRunTrigger;
    verifiedDestinationId?: string;
    details?: RecoveryPointDetails | null;
  }): RecoveryPointRecord {
    const id =
      input.id ?? `rp_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const safeSlug = validateAppSlug(input.slug);
    const now = new Date().toISOString();
    this.stmt(
      `INSERT INTO recovery_points (id, slug, object_key, size_bytes, plaintext_sha256, includes_postgres, trigger, created_at, checked_at, check_result, destination_id, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      safeSlug,
      input.objectKey,
      input.sizeBytes,
      input.plaintextSha256,
      input.includesPostgres ? 1 : 0,
      input.trigger,
      now,
      input.verifiedDestinationId ? now : null,
      input.verifiedDestinationId ? "verified" : null,
      input.verifiedDestinationId ?? null,
      input.details ? JSON.stringify(input.details) : null,
    );
    return this.getRecoveryPoint(id)!;
  }

  recordRecoveryPointCheck(
    id: string,
    result: NonNullable<RecoveryPointRecord["checkResult"]>,
    destinationId: string,
  ): RecoveryPointRecord {
    const row = this.stmt(
      `UPDATE recovery_points SET checked_at = ?, check_result = ?,
         destination_id = COALESCE(destination_id, ?)
       WHERE id = ? AND (destination_id IS NULL OR destination_id = ?) RETURNING *`,
    ).get(new Date().toISOString(), result, result === "verified" ? destinationId : null, id, destinationId);
    if (!row) throw new Error("Recovery point not found.");
    return this.mapRecoveryPointRow(row);
  }

  resumeRecoveryPointRetention(id: string, destinationId: string): RecoveryPointRecord {
    const row = this.stmt(
      `UPDATE recovery_points SET archived = 0
       WHERE id = ? AND destination_id = ? AND check_result = 'verified' RETURNING *`,
    ).get(id, destinationId);
    if (!row) throw new Error("Recovery point not found.");
    return this.mapRecoveryPointRow(row);
  }

  listExpiredRecoveryPoints(created: RecoveryPointRecord, retentionCount: number): RecoveryPointRecord[] {
    if (
      created.checkResult !== "verified" ||
      !created.destinationId ||
      (created.details?.unsettledDatabases?.length ?? 0) > 0
    ) {
      return [];
    }
    // Choose what to keep by creation time among currently verified, consistent,
    // non-archived points only. Failed checks and unsettled SQLite backups never
    // take a retention slot away from good backups.
    const rows = this.stmt(`
      SELECT * FROM recovery_points
      WHERE slug = ? AND destination_id = ? AND archived = 0 AND id != ?
        AND check_result = 'verified'
      ORDER BY created_at DESC, rowid DESC
    `).all(created.slug, created.destinationId, created.id) as Array<Record<string, unknown>>;
    const consistent = rows
      .map((row) => ({
        record: this.mapRecoveryPointRow(row),
        cleanupAt:
          typeof row.cleanup_attempted_at === "string"
            ? row.cleanup_attempted_at
            : String(row.created_at),
      }))
      .filter((entry) => (entry.record.details?.unsettledDatabases?.length ?? 0) === 0);
    const expired = consistent.slice(Math.max(0, retentionCount - 1));
    expired.sort((a, b) =>
      a.cleanupAt.localeCompare(b.cleanupAt) || a.record.id.localeCompare(b.record.id),
    );
    return expired.slice(0, 100).map((entry) => entry.record);
  }

  deferRecoveryPointCleanup(id: string): void {
    this.stmt("UPDATE recovery_points SET cleanup_attempted_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
  }

  listRecoveryPoints(options?: {
    slug?: string;
    limit?: number;
    destinationId?: string;
    includeUnassigned?: boolean;
  }): RecoveryPointRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 30)));
    if (options?.slug && options.destinationId) {
      const rows = this.stmt(
        `SELECT * FROM recovery_points WHERE slug = ?
         AND (destination_id = ? OR (? = 1 AND destination_id IS NULL))
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ).all(validateAppSlug(options.slug), options.destinationId, options.includeUnassigned ? 1 : 0, safeLimit);
      return rows.map((row) => this.mapRecoveryPointRow(row));
    }
    const rows = options?.slug
      ? (this.stmt(
          "SELECT * FROM recovery_points WHERE slug = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
        ).all(validateAppSlug(options.slug), safeLimit) as Array<Record<string, unknown>>)
      : (this.stmt(
          "SELECT * FROM recovery_points ORDER BY created_at DESC LIMIT ?",
        ).all(safeLimit) as Array<Record<string, unknown>>);
    return rows.map((row) => this.mapRecoveryPointRow(row));
  }

  getRecoveryPoint(id: string): RecoveryPointRecord | null {
    const row = this.stmt("SELECT * FROM recovery_points WHERE id = ?").get(
      id,
    ) as Record<string, unknown> | undefined;
    return row ? this.mapRecoveryPointRow(row) : null;
  }

  deleteRecoveryPoint(id: string): boolean {
    const res = this.stmt("DELETE FROM recovery_points WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  recordPendingMultipartUpload(input: PendingMultipartUpload): void {
    this.stmt(
      `INSERT OR REPLACE INTO backup_multipart_uploads (upload_id, destination_id, object_key, slug, created_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      input.uploadId,
      input.destinationId,
      input.objectKey,
      validateAppSlug(input.slug),
      input.createdAt,
      input.completedAt ?? null,
    );
  }

  markPendingMultipartUploadCompleted(uploadId: string, completedAt = new Date().toISOString()): void {
    this.stmt(
      `UPDATE backup_multipart_uploads SET completed_at = ? WHERE upload_id = ?`,
    ).run(completedAt, uploadId);
  }

  hasRecoveryPointForObjectKey(objectKey: string): boolean {
    const row = this.stmt(
      `SELECT 1 AS ok FROM recovery_points WHERE object_key = ? LIMIT 1`,
    ).get(objectKey) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  deletePendingMultipartUpload(uploadId: string): void {
    this.stmt("DELETE FROM backup_multipart_uploads WHERE upload_id = ?").run(uploadId);
  }

  listPendingMultipartUploads(destinationId?: string): PendingMultipartUpload[] {
    const rows = (
      destinationId
        ? this.stmt(
            `SELECT upload_id, destination_id, object_key, slug, created_at, completed_at
             FROM backup_multipart_uploads WHERE destination_id = ? ORDER BY created_at ASC LIMIT 100`,
          ).all(destinationId)
        : this.stmt(
            `SELECT upload_id, destination_id, object_key, slug, created_at, completed_at
             FROM backup_multipart_uploads ORDER BY created_at ASC LIMIT 100`,
          ).all()
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      uploadId: String(row.upload_id),
      destinationId: String(row.destination_id),
      objectKey: String(row.object_key),
      slug: String(row.slug),
      createdAt: String(row.created_at),
      completedAt: row.completed_at == null ? null : String(row.completed_at),
    }));
  }

  getAppBackupIncludeWorkspace(slug: string): boolean {
    return this.settings.get<boolean>(`backup_workspace_${validateAppSlug(slug)}`) === true;
  }

  setAppBackupIncludeWorkspace(slug: string, includeWorkspace: boolean): boolean {
    const safeSlug = validateAppSlug(slug);
    this.settings.set(`backup_workspace_${safeSlug}`, Boolean(includeWorkspace));
    return Boolean(includeWorkspace);
  }
}
