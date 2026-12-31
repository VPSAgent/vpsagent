import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ensureColumn, runInImmediateTransaction } from "./sqlite-helpers.js";

export interface SchemaMigrationRecord {
  version: number;
  name: string;
  appliedAt: string;
}

export interface SchemaMigrationContext {
  db: DatabaseSync;
  encryptionKey: Buffer | null;
  decryptValue: (stored: string, key: Buffer | null) => string;
  hashExecutionPayload: (serializedJson: string, key: Buffer | null) => string;
  hashLegacyExecutionPayload: (serializedJson: string) => string;
  timingSafeHexMatch: (a: string, b: string) => boolean;
  migrateBackups: () => void;
}

export interface SchemaMigration {
  version: number;
  name: string;
  up: (ctx: SchemaMigrationContext) => void;
}

const APPROVAL_HMAC_MIGRATION_KEY = "migration.approval_payload_hmac_v1";
const MAX_PRE_MIGRATE_BACKUPS = 5;

function backfillApprovalPayloadChecksums(ctx: SchemaMigrationContext): void {
  const BATCH_SIZE = 16;
  const update = ctx.db.prepare(
    "UPDATE approval_requests SET execution_payload_sha256 = ? WHERE id = ?",
  );

  // 1. Backfill any rows missing a checksum in bounded cursor batches so
  //    startup memory stays bounded regardless of queue size.
  const selectMissing = ctx.db.prepare(
    `SELECT a.id, p.payload_enc
     FROM approval_requests a
     JOIN approval_execution_payloads p ON p.approval_id = a.id
     WHERE a.execution_payload_sha256 IS NULL AND a.id > ?
     ORDER BY a.id ASC
     LIMIT ?`,
  );
  let lastMissingId = "";
  for (;;) {
    const batch = selectMissing.all(lastMissingId, BATCH_SIZE) as Array<{
      id: string;
      payload_enc: string;
    }>;
    if (batch.length === 0) {
      break;
    }
    runInImmediateTransaction(ctx.db, () => {
      for (const row of batch) {
        lastMissingId = row.id;
        try {
          const serialized = ctx.decryptValue(row.payload_enc, ctx.encryptionKey);
          update.run(ctx.hashExecutionPayload(serialized, ctx.encryptionKey), row.id);
        } catch {
          // Leave NULL so execution refuses to run an undecryptable legacy payload.
        }
      }
    });
  }

  // 2. One-time upgrade from legacy unkeyed SHA-256 to keyed HMAC-SHA256
  //    when an encryption key is configured. Processes rows in bounded cursor
  //    batches and records completion so later startups never reload payloads
  //    that already use keyed checksums.
  if (!ctx.encryptionKey) {
    return;
  }
  const migrationDone = ctx.db
    .prepare("SELECT value_json FROM system_settings WHERE key = ?")
    .get(APPROVAL_HMAC_MIGRATION_KEY) as { value_json: string } | undefined;
  if (migrationDone) {
    return;
  }

  const selectLegacy = ctx.db.prepare(
    `SELECT a.id, a.execution_payload_sha256, p.payload_enc
     FROM approval_requests a
     JOIN approval_execution_payloads p ON p.approval_id = a.id
     WHERE a.execution_payload_sha256 IS NOT NULL AND a.id > ?
     ORDER BY a.id ASC
     LIMIT ?`,
  );
  let lastLegacyId = "";
  for (;;) {
    const batch = selectLegacy.all(lastLegacyId, BATCH_SIZE) as Array<{
      id: string;
      execution_payload_sha256: string;
      payload_enc: string;
    }>;
    if (batch.length === 0) {
      break;
    }
    runInImmediateTransaction(ctx.db, () => {
      for (const row of batch) {
        lastLegacyId = row.id;
        try {
          const serialized = ctx.decryptValue(row.payload_enc, ctx.encryptionKey);
          const currentMac = ctx.hashExecutionPayload(serialized, ctx.encryptionKey);
          if (
            !ctx.timingSafeHexMatch(row.execution_payload_sha256, currentMac) &&
            ctx.timingSafeHexMatch(
              row.execution_payload_sha256,
              ctx.hashLegacyExecutionPayload(serialized),
            )
          ) {
            update.run(currentMac, row.id);
          }
        } catch {
          // Leave row untouched so undecryptable/tampered payloads remain rejected.
        }
      }
    });
  }

  ctx.db
    .prepare(
      `INSERT INTO system_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run(
      APPROVAL_HMAC_MIGRATION_KEY,
      JSON.stringify({ completed: true }),
      new Date().toISOString(),
    );
}

function migrateDeploymentActionConstraint(db: DatabaseSync): void {
  const depTable = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'deployments'",
    )
    .get() as { sql?: string } | undefined;
  if (depTable?.sql && !depTable.sql.includes("rollback_app")) {
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec(`
        BEGIN;
        CREATE TABLE deployments_new (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('deploy_app', 'rebuild_app', 'rollback_app')),
          status TEXT NOT NULL CHECK (status IN ('queued', 'cloning', 'building', 'starting', 'verifying', 'succeeded', 'failed')),
          actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
          actor_token_id TEXT,
          source_type TEXT NOT NULL CHECK (source_type IN ('image', 'git')),
          git_repo_url TEXT,
          git_branch TEXT,
          commit_sha TEXT,
          detected_runtime TEXT,
          used_auto_dockerfile INTEGER NOT NULL DEFAULT 0,
          domain TEXT,
          phase_detail TEXT,
          build_logs_json TEXT NOT NULL DEFAULT '[]',
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT
        );
        INSERT INTO deployments_new (
          id, slug, action, status, actor, actor_token_id, source_type,
          git_repo_url, git_branch, commit_sha, detected_runtime,
          used_auto_dockerfile, domain, phase_detail, build_logs_json,
          error_message, created_at, updated_at, finished_at
        )
          SELECT
            id, slug, action, status, actor, actor_token_id, source_type,
            git_repo_url, git_branch, commit_sha, detected_runtime,
            used_auto_dockerfile, domain, phase_detail, build_logs_json,
            error_message, created_at, updated_at, finished_at
          FROM deployments;
        DROP TABLE deployments;
        ALTER TABLE deployments_new RENAME TO deployments;
        CREATE INDEX IF NOT EXISTS idx_deployments_slug_created
          ON deployments (slug, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_deployments_created
          ON deployments (created_at DESC);
        COMMIT;
      `);
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }
}

function migrateScopeCheckConstraints(db: DatabaseSync): void {
  const tokenTable = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mcp_tokens'",
    )
    .get() as { sql?: string } | undefined;
  if (tokenTable?.sql && !tokenTable.sql.includes("host-admin")) {
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec(`
        BEGIN;
        CREATE TABLE mcp_tokens_new (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          scope TEXT NOT NULL CHECK (scope IN ('read-only', 'approval-required', 'safe-auto-deploy', 'auto-approve', 'host-admin')),
          allowed_slugs_json TEXT NOT NULL DEFAULT '[]',
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_used_at TEXT,
          revoked_at TEXT
        );
        INSERT INTO mcp_tokens_new (id, name, scope, allowed_slugs_json, token_hash, token_prefix, created_at, last_used_at, revoked_at)
          SELECT id, name, scope, COALESCE(allowed_slugs_json, '[]'), token_hash, token_prefix, created_at, last_used_at, revoked_at FROM mcp_tokens;
        DROP TABLE mcp_tokens;
        ALTER TABLE mcp_tokens_new RENAME TO mcp_tokens;
        CREATE INDEX IF NOT EXISTS idx_mcp_tokens_created
          ON mcp_tokens (created_at DESC);
        COMMIT;
      `);
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }

  const approvalTable = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approval_requests'",
    )
    .get() as { sql?: string } | undefined;
  if (approvalTable?.sql && !approvalTable.sql.includes("host-admin")) {
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec(`
        BEGIN;
        CREATE TABLE approval_requests_new (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          target_slug TEXT,
          summary TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          requested_by TEXT NOT NULL,
          token_id TEXT,
          token_scope TEXT NOT NULL CHECK (token_scope IN ('read-only', 'approval-required', 'safe-auto-deploy', 'auto-approve', 'host-admin')),
          status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'failed')),
          risk_level TEXT NOT NULL CHECK (risk_level IN ('low', 'medium', 'high')),
          decided_by TEXT,
          decision_note TEXT,
          result_summary TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT,
          executed_at TEXT,
          execution_owner TEXT
        );
        INSERT INTO approval_requests_new (id, action, target_slug, summary, payload_json, requested_by, token_id, token_scope, status, risk_level, decided_by, decision_note, result_summary, created_at, decided_at, executed_at, execution_owner)
          SELECT id, action, target_slug, summary, payload_json, requested_by, token_id, token_scope, status, risk_level, decided_by, decision_note, result_summary, created_at, decided_at, executed_at, execution_owner FROM approval_requests;
        DROP TABLE approval_requests;
        ALTER TABLE approval_requests_new RENAME TO approval_requests;
        CREATE INDEX IF NOT EXISTS idx_approvals_status_created
          ON approval_requests (status, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_approvals_created
          ON approval_requests (created_at DESC);
        COMMIT;
      `);
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }
}

function ensurePreScopeConstraintColumns(db: DatabaseSync): void {
  ensureColumn(db, "apps", "probe_http", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "apps", "probe_path", "TEXT NOT NULL DEFAULT '/'");
  ensureColumn(db, "apps", "last_commit_sha", "TEXT");
  ensureColumn(db, "apps", "detected_runtime", "TEXT");
  ensureColumn(
    db,
    "apps",
    "env_example_keys_json",
    "TEXT NOT NULL DEFAULT '[]'",
  );
  ensureColumn(db, "apps", "git_credential_id", "TEXT");
  ensureColumn(db, "apps", "webhook_enabled", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "apps", "webhook_secret_enc", "TEXT");
  ensureColumn(db, "apps", "webhook_last_triggered_at", "TEXT");
  ensureColumn(db, "apps", "previous_commit_sha", "TEXT");
  ensureColumn(db, "apps", "previous_image", "TEXT");
  ensureColumn(db, "apps", "rollback_available", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "apps", "preview_of_slug", "TEXT");
  ensureColumn(db, "apps", "preview_branch", "TEXT");
  ensureColumn(db, "apps", "preview_expires_at", "TEXT");
  ensureColumn(db, "apps", "runtime_options_json", "TEXT");
  ensureColumn(db, "apps", "extra_domains_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "approval_requests", "token_id", "TEXT");
  ensureColumn(db, "audit_events", "actor_token_id", "TEXT");
  ensureColumn(
    db,
    "mcp_tokens",
    "allowed_slugs_json",
    "TEXT NOT NULL DEFAULT '[]'",
  );
}

function ensurePostScopeConstraintColumns(db: DatabaseSync): void {
  ensureColumn(db, "mcp_tokens", "expires_at", "TEXT");
  ensureColumn(
    db,
    "mcp_tokens",
    "server_access_json",
    `TEXT NOT NULL DEFAULT '"main"'`,
  );
  // NULL: created here and usable for sign-in. Otherwise a mirrored pass.
  ensureColumn(db, "mcp_tokens", "origin", "TEXT");
  ensureColumn(
    db,
    "approval_requests",
    "execution_payload_sha256",
    "TEXT",
  );
}

function ensureCoreColumns(db: DatabaseSync): void {
  ensurePreScopeConstraintColumns(db);
  ensurePostScopeConstraintColumns(db);
}

/**
 * Ordered, append-only database schema migrations. Never renumber or remove an
 * existing entry; add a new higher-numbered entry for future schema changes.
 * Only add things the previous release can ignore: a failed update goes back to
 * the old version but keeps the upgraded database.
 */
export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 1,
    name: "initial_core_tables",
    up: (ctx) => {
      ctx.db.exec(`
        CREATE TABLE IF NOT EXISTS apps (
          slug TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          source_type TEXT NOT NULL CHECK (source_type IN ('image', 'git')),
          image TEXT,
          git_repo_url TEXT,
          git_branch TEXT,
          dockerfile_path TEXT NOT NULL DEFAULT 'Dockerfile',
          domain TEXT,
          extra_domains_json TEXT NOT NULL DEFAULT '[]',
          folder_path TEXT NOT NULL,
          internal_port INTEGER NOT NULL,
          probe_http INTEGER NOT NULL DEFAULT 1,
          probe_path TEXT NOT NULL DEFAULT '/',
          status TEXT NOT NULL CHECK (status IN ('provisioning', 'building', 'running', 'stopped', 'error')),
          cpu_limit TEXT NOT NULL,
          memory_limit_mb INTEGER NOT NULL,
          companions_json TEXT NOT NULL DEFAULT '[]',
          last_commit_sha TEXT,
          detected_runtime TEXT,
          env_example_keys_json TEXT NOT NULL DEFAULT '[]',
          git_credential_id TEXT,
          webhook_enabled INTEGER NOT NULL DEFAULT 0,
          webhook_secret_enc TEXT,
          webhook_last_triggered_at TEXT,
          previous_commit_sha TEXT,
          previous_image TEXT,
          rollback_available INTEGER NOT NULL DEFAULT 0,
          preview_of_slug TEXT,
          preview_branch TEXT,
          preview_expires_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_env_vars (
          app_slug TEXT NOT NULL REFERENCES apps(slug) ON DELETE CASCADE,
          key TEXT NOT NULL,
          value_enc TEXT NOT NULL,
          is_secret INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (app_slug, key)
        );

        CREATE TABLE IF NOT EXISTS app_env_requests (
          app_slug TEXT PRIMARY KEY REFERENCES apps(slug) ON DELETE CASCADE,
          note TEXT,
          keys_json TEXT NOT NULL,
          rebuild_after_save INTEGER NOT NULL DEFAULT 0,
          requested_by TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS deployments (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('deploy_app', 'rebuild_app', 'rollback_app')),
          status TEXT NOT NULL CHECK (status IN ('queued', 'cloning', 'building', 'starting', 'verifying', 'succeeded', 'failed')),
          actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
          actor_token_id TEXT,
          source_type TEXT NOT NULL CHECK (source_type IN ('image', 'git')),
          git_repo_url TEXT,
          git_branch TEXT,
          commit_sha TEXT,
          detected_runtime TEXT,
          used_auto_dockerfile INTEGER NOT NULL DEFAULT 0,
          domain TEXT,
          phase_detail TEXT,
          build_logs_json TEXT NOT NULL DEFAULT '[]',
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_deployments_slug_created
          ON deployments (slug, created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_deployments_created
          ON deployments (created_at DESC);

        CREATE TABLE IF NOT EXISTS approval_requests (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          target_slug TEXT,
          summary TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          requested_by TEXT NOT NULL,
          token_id TEXT,
          token_scope TEXT NOT NULL CHECK (token_scope IN ('read-only', 'approval-required', 'safe-auto-deploy', 'auto-approve', 'host-admin')),
          status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'failed')),
          risk_level TEXT NOT NULL CHECK (risk_level IN ('low', 'medium', 'high')),
          decided_by TEXT,
          decision_note TEXT,
          result_summary TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT,
          executed_at TEXT,
          execution_owner TEXT,
          execution_payload_sha256 TEXT
        );

        CREATE TABLE IF NOT EXISTS approval_execution_payloads (
          approval_id TEXT PRIMARY KEY REFERENCES approval_requests(id) ON DELETE CASCADE,
          payload_enc TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_approvals_status_created
          ON approval_requests (status, created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_approvals_created
          ON approval_requests (created_at DESC);

        CREATE TABLE IF NOT EXISTS audit_events (
          id TEXT PRIMARY KEY,
          actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
          actor_token_id TEXT,
          action TEXT NOT NULL,
          target_slug TEXT,
          summary TEXT NOT NULL,
          risk_level TEXT NOT NULL CHECK (risk_level IN ('low', 'medium', 'high')),
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_audit_created_at
          ON audit_events (created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_audit_target_created
          ON audit_events (target_slug, created_at DESC);

        CREATE TABLE IF NOT EXISTS mcp_tokens (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          scope TEXT NOT NULL CHECK (scope IN ('read-only', 'approval-required', 'safe-auto-deploy', 'auto-approve', 'host-admin')),
          allowed_slugs_json TEXT NOT NULL DEFAULT '[]',
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT,
          last_used_at TEXT,
          revoked_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_mcp_tokens_created
          ON mcp_tokens (created_at DESC);

        CREATE TABLE IF NOT EXISTS system_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS backup_runs (
          id TEXT PRIMARY KEY,
          trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
          status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
          started_at TEXT NOT NULL,
          finished_at TEXT,
          apps_attempted INTEGER NOT NULL DEFAULT 0,
          apps_succeeded INTEGER NOT NULL DEFAULT 0,
          apps_failed INTEGER NOT NULL DEFAULT 0,
          summary TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_backup_runs_started
          ON backup_runs (started_at DESC);

        CREATE TABLE IF NOT EXISTS git_credentials (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL CHECK (provider IN ('github')),
          label TEXT NOT NULL,
          account_login TEXT,
          token_enc TEXT NOT NULL,
          token_hint TEXT NOT NULL,
          is_default INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_used_at TEXT
        );

        CREATE TABLE IF NOT EXISTS telemetry_samples (
          collected_at TEXT PRIMARY KEY,
          cpu_percent REAL NOT NULL,
          cpu_user_percent REAL,
          cpu_system_percent REAL,
          cpu_iowait_percent REAL,
          cpu_steal_percent REAL,
          load_1m REAL NOT NULL,
          load_5m REAL,
          load_15m REAL,
          memory_used_mb REAL NOT NULL,
          memory_total_mb REAL NOT NULL,
          memory_percent REAL NOT NULL,
          swap_used_mb REAL,
          swap_total_mb REAL,
          swap_percent REAL,
          disk_used_gb REAL NOT NULL,
          disk_total_gb REAL NOT NULL,
          disk_percent REAL NOT NULL,
          disk_read_kbps REAL,
          disk_write_kbps REAL,
          net_rx_kbps REAL,
          net_tx_kbps REAL,
          psi_cpu_some10 REAL,
          psi_memory_some10 REAL,
          psi_io_some10 REAL
        );

        DROP INDEX IF EXISTS idx_telemetry_collected_at;

        CREATE TABLE IF NOT EXISTS app_passwords (
          slug TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS signed_out_sessions (
          token_hash TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
      `);
      ctx.migrateBackups();
    },
  },
  {
    version: 2,
    name: "legacy_columns_constraints_and_indexes",
    up: (ctx) => {
      ensurePreScopeConstraintColumns(ctx.db);
      migrateScopeCheckConstraints(ctx.db);
      ensurePostScopeConstraintColumns(ctx.db);
      backfillApprovalPayloadChecksums(ctx);
      migrateDeploymentActionConstraint(ctx.db);
      ctx.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_mcp_tokens_created
          ON mcp_tokens (created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_apps_previews
          ON apps (preview_of_slug, preview_expires_at)
          WHERE preview_of_slug IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_recovery_points_created
          ON recovery_points (created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_recovery_points_object_key
          ON recovery_points (object_key);
        CREATE INDEX IF NOT EXISTS idx_backup_multipart_dest_created
          ON backup_multipart_uploads (destination_id, created_at ASC);
      `);
    },
  },
];

export const LATEST_SCHEMA_VERSION =
  SCHEMA_MIGRATIONS[SCHEMA_MIGRATIONS.length - 1]!.version;

function pruneOldMigrationBackups(dbPath: string): void {
  const dir = path.dirname(dbPath);
  const prefix = `${path.basename(dbPath)}.pre-migrate-`;
  try {
    const matches = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".bak"))
      .map((name) => {
        const full = path.join(dir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          // Ignore races with concurrent cleanup.
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of matches.slice(MAX_PRE_MIGRATE_BACKUPS)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // Best-effort cleanup.
      }
    }
  } catch {
    // Non-fatal.
  }
}

function createPreMigrationBackup(
  db: DatabaseSync,
  dbPath: string,
  fromVersion: number,
  toVersion: number,
): string {
  const resolved = path.resolve(dbPath);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = crypto.randomBytes(3).toString("hex");
  const backupPath = `${resolved}.pre-migrate-v${fromVersion}-to-v${toVersion}-${stamp}-${suffix}.bak`;
  // VACUUM INTO produces a single, consistent standalone SQLite file even in WAL mode.
  db.prepare("VACUUM INTO ?").run(backupPath);
  try {
    fs.chmodSync(backupPath, 0o600);
  } catch {
    // Non-fatal on filesystems without POSIX permissions.
  }
  pruneOldMigrationBackups(resolved);
  return backupPath;
}

function restorePreMigrationBackup(
  db: DatabaseSync,
  dbPath: string,
  backupPath: string,
): void {
  try {
    db.close();
  } catch {
    // Ignore close errors during rollback.
  }
  const resolved = path.resolve(dbPath);
  const tmpRestore = `${resolved}.restore-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  fs.copyFileSync(backupPath, tmpRestore);
  try {
    fs.chmodSync(tmpRestore, 0o600);
  } catch {
    // Non-fatal.
  }
  for (const sidecar of [`${resolved}-wal`, `${resolved}-shm`]) {
    try {
      fs.unlinkSync(sidecar);
    } catch {
      // Sidecar may not exist.
    }
  }
  fs.renameSync(tmpRestore, resolved);
}

export function listSchemaMigrations(db: DatabaseSync): SchemaMigrationRecord[] {
  const hasTable = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .get();
  if (!hasTable) {
    return [];
  }
  const rows = db
    .prepare(
      "SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC",
    )
    .all() as Array<{ version: number; name: string; applied_at: string }>;
  return rows.map((row) => ({
    version: Number(row.version),
    name: row.name,
    appliedAt: row.applied_at,
  }));
}

export function getSchemaVersion(db: DatabaseSync): number {
  const records = listSchemaMigrations(db);
  return records.length > 0 ? records[records.length - 1]!.version : 0;
}

/**
 * Applies any pending numbered migrations in order. When an existing on-disk
 * database needs new migrations, first writes a consistent backup copy and
 * restores it automatically if a migration fails.
 */
export function runSchemaMigrations(
  ctx: SchemaMigrationContext,
  dbPath: string,
  migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS,
): { backupPath: string | null; appliedVersions: number[] } {
  // Check whether this DB already holds user tables before creating schema_migrations.
  const existingUserTable = ctx.db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations' LIMIT 1",
    )
    .get();

  ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    (
      ctx.db
        .prepare("SELECT version FROM schema_migrations")
        .all() as Array<{ version: number }>
    ).map((row) => Number(row.version)),
  );
  const pending = migrations.filter((m) => !applied.has(m.version));

  if (pending.length === 0) {
    // Keep columns self-healing (e.g. after downgrades/partial restores) and
    // honor late encryption-key upgrades on an already-migrated database.
    ensureCoreColumns(ctx.db);
    backfillApprovalPayloadChecksums(ctx);
    return { backupPath: null, appliedVersions: [] };
  }

  const fromVersion = applied.size > 0 ? Math.max(...applied) : 0;
  const toVersion = pending[pending.length - 1]!.version;
  let backupPath: string | null = null;
  if (dbPath !== ":memory:" && existingUserTable) {
    backupPath = createPreMigrationBackup(ctx.db, dbPath, fromVersion, toVersion);
  }

  const recordMigration = ctx.db.prepare(
    // Another process may have done the same step meanwhile. That is no failure, and must
    // not put the older copy back over its changes.
    "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
  );
  const appliedVersions: number[] = [];

  try {
    for (const migration of pending) {
      migration.up(ctx);
      recordMigration.run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
      appliedVersions.push(migration.version);
    }
  } catch (err) {
    if (backupPath && dbPath !== ":memory:") {
      try {
        restorePreMigrationBackup(ctx.db, dbPath, backupPath);
      } catch (restoreErr) {
        throw new Error(
          `Database migration failed (${err instanceof Error ? err.message : String(err)}), and restoring the pre-migration backup (${backupPath}) also failed: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
          { cause: err },
        );
      }
      throw new Error(
        `Database migration failed; the previous database was restored from ${path.basename(backupPath)}.`,
        { cause: err },
      );
    }
    throw err;
  }

  return { backupPath, appliedVersions };
}
