import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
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
import { AdmissionStore } from "./admission-store.js";
import { FleetStore } from "./fleet-store.js";
import { AppPasswordStore } from "./app-passwords.js";
import { parseRuntimeOptionsJson, runtimeOptionsToJson } from "./runtime-options-json.js";
import { SelfHealingStore } from "./self-healing.js";
import { TaskStore } from "./task-store.js";
import {
  type CreateMcpTokenInput,
  type McpTokenRecord,
  type McpTokenScope,
  McpTokenRecordSchema,
  type PassServerAccess,
  canScopeMutate,
  generateMcpToken,
  hashMcpToken,
} from "./mcp.js";
import { MAIN_SERVER_ID, type RelayPass } from "./relay.js";
import {
  collectScrubbableSecretValues,
  formatGitTokenHint,
  isBuildTimePublicEnvKey,
  isForbiddenAppEnvKey,
  redactSecrets,
  redactStructuredValue,
  scrubSecretValuesFromText,
  keepExtraDomains,
  validateAppSlug,
  validateDomain,
  validateEnvKey,
  validateExtraDomains,
  validateGitAccessToken,
} from "./safety.js";
import { verifyRecoveryCode, verifyTotpCode } from "./totp.js";
import {
  type Actor,
  type AppEnvEntry,
  type AppEnvRequest,
  AppEnvRequestSchema,
  type AppRecord,
  AppRecordSchema,
  type AppRuntimeOptions,
  AppRuntimeOptionsSchema,
  type AppStatus,
  type ApprovalActionType,
  type ApprovalRequest,
  type ApprovalStatus,
  type AuditEvent,
  AuditEventSchema,
  type CompanionService,
  type DeploymentAction,
  type DeploymentRecord,
  DeploymentRecordSchema,
  type DeploymentStatus,
  type ExtraDomain,
  ExtraDomainsSchema,
  type GitCredentialRecord,
  type GitProvider,
  type NotificationChannel,
  NotificationChannelSchema,
  type NotificationRuntimeConfig,
  type NotificationSettings,
  NotificationSettingsSchema,
  type RequestedEnvKey,
  type RiskLevel,
  type SetupState,
  SetupStateSchema,
  type TelemetrySample,
  TelemetrySampleSchema,
  DEFAULT_APP_RUNTIME_OPTIONS,
} from "./types.js";

function parseRecoveryPointDetails(raw: unknown): RecoveryPointDetails | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = RecoveryPointDetailsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
function parseExtraDomainsJson(
  raw: string | null | undefined,
  mainDomain: string | null,
): ExtraDomain[] {
  if (!raw || raw === "[]") return [];
  try {
    const parsed = ExtraDomainsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? keepExtraDomains(parsed.data, mainDomain) : [];
  } catch {
    return [];
  }
}

interface AppRow {
  slug: string;
  name: string;
  source_type: AppRecord["sourceType"];
  image: string | null;
  git_repo_url: string | null;
  git_branch: string | null;
  dockerfile_path: string;
  domain: string | null;
  extra_domains_json: string | null;
  folder_path: string;
  internal_port: number;
  probe_http: number;
  probe_path: string;
  status: AppStatus;
  cpu_limit: string;
  memory_limit_mb: number;
  companions_json: string;
  last_commit_sha: string | null;
  detected_runtime: string | null;
  env_example_keys_json: string;
  git_credential_id: string | null;
  webhook_enabled: number;
  webhook_secret_enc: string | null;
  webhook_last_triggered_at: string | null;
  previous_commit_sha: string | null;
  previous_image: string | null;
  rollback_available: number;
  preview_of_slug: string | null;
  preview_branch: string | null;
  preview_expires_at: string | null;
  runtime_options_json: string | null;
  created_at: string;
  updated_at: string;
  password_user?: string | null;
}

interface GitCredentialRow {
  id: string;
  provider: GitProvider;
  label: string;
  account_login: string | null;
  token_enc: string;
  token_hint: string;
  is_default: number;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}

interface DeploymentRow {
  id: string;
  slug: string;
  action: DeploymentAction;
  status: DeploymentStatus;
  actor: Actor;
  actor_token_id: string | null;
  source_type: AppRecord["sourceType"];
  git_repo_url: string | null;
  git_branch: string | null;
  commit_sha: string | null;
  detected_runtime: string | null;
  used_auto_dockerfile: number;
  domain: string | null;
  phase_detail: string | null;
  build_logs_json: string;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

interface AppEnvRow {
  app_slug: string;
  key: string;
  value_enc: string;
  is_secret: number;
  updated_at: string;
}

interface ApprovalRow {
  id: string;
  action: ApprovalActionType;
  target_slug: string | null;
  summary: string;
  payload_json: string;
  requested_by: string;
  token_id: string | null;
  token_expires_at?: string | null;
  token_scope: McpTokenScope;
  status: ApprovalStatus;
  risk_level: RiskLevel;
  decided_by: string | null;
  decision_note: string | null;
  result_summary: string | null;
  created_at: string;
  decided_at: string | null;
  executed_at: string | null;
  execution_payload_sha256: string | null;
}

interface AuditRow {
  id: string;
  actor: Actor;
  actor_token_id: string | null;
  action: string;
  target_slug: string | null;
  summary: string;
  risk_level: RiskLevel;
  created_at: string;
}

interface McpTokenRow {
  id: string;
  name: string;
  scope: McpTokenScope;
  allowed_slugs_json: string;
  server_access_json: string;
  origin: string | null;
  token_hash: string;
  token_prefix: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface RegistryStoreOptions {
  /** Optional secret used to derive an AES-256-GCM key for encrypting app `.env` values at rest. */
  encryptionSecret?: string;
  /** How long a pending approval stays decidable before it auto-expires (default 24 hours). */
  approvalTtlMs?: number;
}

/** Thrown when someone tries to decide an approval that already auto-expired. */
export class ApprovalExpiredError extends Error {
  constructor(readonly approvalId: string, passExpired = false) {
    super(
      passExpired
        ? `Approval "${approvalId}" was cancelled because its AI pass expired.`
        : `Approval "${approvalId}" expired before a decision was made. Ask the agent to request it again.`,
    );
    this.name = "ApprovalExpiredError";
  }
}

/** Thrown when an approval's sealed execution payload does not match its recorded SHA-256 checksum. */
export class ApprovalPayloadMismatchError extends Error {
  constructor(readonly approvalId: string) {
    super(
      `Approval "${approvalId}" payload checksum mismatch — refusing to execute because the request does not match what was reviewed.`,
    );
    this.name = "ApprovalPayloadMismatchError";
  }
}

function hashLegacyExecutionPayload(serializedJson: string): string {
  return crypto.createHash("sha256").update(serializedJson, "utf8").digest("hex");
}

function hashExecutionPayload(
  serializedJson: string,
  encryptionKey: Buffer | null,
): string {
  if (encryptionKey) {
    return crypto
      .createHmac("sha256", encryptionKey)
      .update("vpsagent-approval-mac-v1:", "utf8")
      .update(serializedJson, "utf8")
      .digest("hex");
  }
  return hashLegacyExecutionPayload(serializedJson);
}

function timingSafeHexMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), "utf8");
  const bufB = Buffer.from(b.toLowerCase(), "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function scryptAsync(
  passphrase: string,
  salt: string,
  keylen: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, keylen, (err, derivedKey) => {
      if (err) {
        reject(err);
      } else {
        resolve(derivedKey);
      }
    });
  });
}

/** Thrown when someone tries to decide or execute an approval whose AI pass was revoked or removed. */
export class ApprovalTokenRevokedError extends Error {
  constructor(readonly approvalId: string) {
    super(
      `Approval "${approvalId}" was cancelled because the AI pass that requested it has been revoked.`,
    );
    this.name = "ApprovalTokenRevokedError";
  }
}

export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const APPROVAL_EXPIRED_NOTE =
  "Expired automatically: no decision was made in time. Ask the agent to request it again.";
export const APPROVAL_TOKEN_REVOKED_NOTE =
  "Cancelled: AI pass was revoked.";
export const TASK_PASS_REVOKED_NOTE =
  "Switched off: the AI pass that saved this task was revoked. Check the command, then switch it on again if you want to keep it.";
const APPROVAL_TOKEN_EXPIRED_NOTE = "Cancelled: AI pass expired.";
const APPROVAL_SELECT = `SELECT a.*, t.expires_at AS token_expires_at
  FROM approval_requests a LEFT JOIN mcp_tokens t ON t.id = a.token_id`;
/** Mirrored passes belong to the main server. Their ids can never equal a local pass id. */
const MIRRORED_PASS_ORIGIN = "main";
const mirroredPassId = (id: string) => `${MIRRORED_PASS_ORIGIN}:${id}`;
/**
 * Put before the token hash of a pass that does not cover the main server. Version 0.1.0 does not
 * know which servers a pass covers; after a rollback it must not accept such a pass at all.
 */
const NOT_MAIN_HASH_PREFIX = "not-main:";
const ACTIVE_TOKEN_SQL = "revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)";

const DEFAULT_SETUP_STATE: SetupState = {
  claimed: false,
  domain: null,
  appsBaseDomain: null,
  acmeEmail: null,
  httpsActive: false,
  tlsStatus: "inactive",
  tlsError: null,
  claimedAt: null,
  tailscaleDomain: null,
  tailscaleServeEnabled: false,
};

const ENV_SECRET_KEY_HINT =
  /(?:key|token|secret|password|passwd|pass|passphrase|credential|auth|private|database_url|redis_url)/i;

function deriveEncryptionKey(secret: string): Buffer {
  return crypto.createHash("sha256").update(secret, "utf8").digest();
}

function encryptValue(plaintext: string, key: Buffer | null): string {
  if (!key) {
    return `plain:${Buffer.from(plaintext, "utf8").toString("base64")}`;
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `gcm:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

function decryptValue(stored: string, key: Buffer | null): string {
  if (stored.startsWith("plain:")) {
    return Buffer.from(stored.slice("plain:".length), "base64").toString("utf8");
  }
  if (stored.startsWith("gcm:")) {
    if (!key) {
      throw new Error(
        "Cannot decrypt encrypted environment variable without encryptionSecret.",
      );
    }
    const parts = stored.split(":");
    if (parts.length !== 4) {
      throw new Error("Corrupted encrypted environment variable payload.");
    }
    const iv = Buffer.from(parts[1]!, "base64");
    const tag = Buffer.from(parts[2]!, "base64");
    const ciphertext = Buffer.from(parts[3]!, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      "utf8",
    );
  }
  throw new Error("Unknown environment variable storage format.");
}

function maskEnvValue(plaintext: string, isSecret: boolean): string {
  if (isSecret) {
    return "••••••••";
  }
  if (plaintext.length <= 4) {
    return "••••";
  }
  return `${plaintext.slice(0, 2)}••••${plaintext.slice(-2)}`;
}

export type StoreChange = "apps" | "approvals";

/**
 * SQLite WAL-backed Registry Store for VPSAgent v2.
 * Uses Node.js built-in `node:sqlite` with WAL mode and foreign keys enabled.
 */
export class RegistryStore {
  readonly selfHealing: SelfHealingStore;
  readonly appPasswords: AppPasswordStore;
  readonly fleet: FleetStore;
  readonly admission: AdmissionStore;
  readonly tasks: TaskStore;
  private readonly db: DatabaseSync;
  private readonly encryptionKey: Buffer | null;
  private readonly stmts = new Map<string, StatementSync>();
  private setupStateCache: { dataVersion: number; value: SetupState } | null =
    null;
  private sessionVersionMemo: { dataVersion: number; value: number } | null =
    null;
  private readonly appSecretScrubCache = new Map<
    string,
    { fingerprint: string; dataVersion: number; value: string[] }
  >();
  private telemetryWriteVersion = 0;
  private auditWriteCount = 0;
  private lastExpireStaleApprovalsAtMs = 0;
  private readonly approvalListeners = new Map<
    string,
    Set<(approval: ApprovalRequest) => void>
  >();
  private readonly dataListeners = new Set<(what: StoreChange) => void>();
  private auditNote: () => string | null = () => null;
  private readonly approvalTtlMs: number;

  constructor(dbPath: string, options?: RegistryStoreOptions) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.encryptionKey = options?.encryptionSecret
      ? deriveEncryptionKey(options.encryptionSecret)
      : null;
    this.approvalTtlMs = Math.max(
      options?.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS,
      1000,
    );
    this.db = new DatabaseSync(dbPath);
    this.db.function("unicode_lower", { deterministic: true }, (value) =>
      typeof value === "string" ? value.toLowerCase() : "",
    );
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA journal_size_limit = 67108864;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA cache_size = -8000;");
    this.db.exec("PRAGMA mmap_size = 67108864;");
    this.migrate();
    this.selfHealing = new SelfHealingStore(this.db);
    this.appPasswords = new AppPasswordStore(this.db, () => this.emitDataChanged("apps"));
    this.fleet = new FleetStore(this.db);
    this.admission = new AdmissionStore(this.db);
    this.tasks = new TaskStore(this.db, {
      encrypt: (value) => encryptValue(value, this.encryptionKey),
      decrypt: (stored) => decryptValue(stored, this.encryptionKey),
    });
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmts.set(sql, cached);
    }
    return cached;
  }

  /**
   * Forces synchronous = FULL around critical security mutations (pass revocation,
   * session version bumps, approval decisions/claims) so a sudden host power cut
   * cannot roll back security changes, while high-frequency telemetry/deploy writes
   * stay on fast WAL NORMAL sync. Must be called outside any active transaction.
   */
  private withDurableSync<T>(fn: () => T): T {
    this.db.exec("PRAGMA synchronous = FULL;");
    try {
      return fn();
    } finally {
      try {
        this.db.exec("PRAGMA synchronous = NORMAL;");
      } catch {
        // Ignore if db is closing.
      }
    }
  }

  private migrate(): void {
    this.db.exec(`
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
    `);
    this.migrateRecoveryPoints();
    this.ensureColumn("apps", "probe_http", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("apps", "probe_path", "TEXT NOT NULL DEFAULT '/'");
    this.ensureColumn("apps", "last_commit_sha", "TEXT");
    this.ensureColumn("apps", "detected_runtime", "TEXT");
    this.ensureColumn(
      "apps",
      "env_example_keys_json",
      "TEXT NOT NULL DEFAULT '[]'",
    );
    this.ensureColumn("apps", "git_credential_id", "TEXT");
    this.ensureColumn("apps", "webhook_enabled", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("apps", "webhook_secret_enc", "TEXT");
    this.ensureColumn("apps", "webhook_last_triggered_at", "TEXT");
    this.ensureColumn("apps", "previous_commit_sha", "TEXT");
    this.ensureColumn("apps", "previous_image", "TEXT");
    this.ensureColumn("apps", "rollback_available", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("apps", "preview_of_slug", "TEXT");
    this.ensureColumn("apps", "preview_branch", "TEXT");
    this.ensureColumn("apps", "preview_expires_at", "TEXT");
    this.ensureColumn("apps", "runtime_options_json", "TEXT");
    this.ensureColumn("apps", "extra_domains_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("approval_requests", "token_id", "TEXT");
    this.ensureColumn("audit_events", "actor_token_id", "TEXT");
    this.ensureColumn(
      "mcp_tokens",
      "allowed_slugs_json",
      "TEXT NOT NULL DEFAULT '[]'",
    );
    this.migrateScopeCheckConstraints();
    this.ensureColumn("mcp_tokens", "expires_at", "TEXT");
    this.ensureColumn("mcp_tokens", "server_access_json", `TEXT NOT NULL DEFAULT '"main"'`);
    // NULL: created here and usable for sign-in. Otherwise a mirrored pass.
    this.ensureColumn("mcp_tokens", "origin", "TEXT");
    this.ensureColumn(
      "approval_requests",
      "execution_payload_sha256",
      "TEXT",
    );
    this.backfillApprovalPayloadChecksums();
    this.migrateDeploymentActionConstraint();
    this.db.exec(`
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
  }

  private static readonly APPROVAL_HMAC_MIGRATION_KEY =
    "migration.approval_payload_hmac_v1";

  private backfillApprovalPayloadChecksums(): void {
    const BATCH_SIZE = 16;
    const update = this.db.prepare(
      "UPDATE approval_requests SET execution_payload_sha256 = ? WHERE id = ?",
    );

    // 1. Backfill any rows missing a checksum in bounded cursor batches so
    //    startup memory stays bounded regardless of queue size.
    const selectMissing = this.db.prepare(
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
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of batch) {
          lastMissingId = row.id;
          try {
            const serialized = decryptValue(row.payload_enc, this.encryptionKey);
            update.run(hashExecutionPayload(serialized, this.encryptionKey), row.id);
          } catch {
            // Leave NULL so execution refuses to run an undecryptable legacy payload.
          }
        }
        this.db.exec("COMMIT;");
      } catch (err) {
        try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
        throw err;
      }
    }

    // 2. One-time upgrade from legacy unkeyed SHA-256 to keyed HMAC-SHA256
    //    when an encryption key is configured. Processes rows in bounded cursor
    //    batches and records completion so later startups never reload payloads
    //    that already use keyed checksums.
    if (!this.encryptionKey) {
      return;
    }
    const migrationDone = this.db
      .prepare("SELECT value_json FROM system_settings WHERE key = ?")
      .get(RegistryStore.APPROVAL_HMAC_MIGRATION_KEY) as
      | { value_json: string }
      | undefined;
    if (migrationDone) {
      return;
    }

    const selectLegacy = this.db.prepare(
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
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        for (const row of batch) {
          lastLegacyId = row.id;
          try {
            const serialized = decryptValue(row.payload_enc, this.encryptionKey);
            const currentMac = hashExecutionPayload(serialized, this.encryptionKey);
            if (
              !timingSafeHexMatch(row.execution_payload_sha256, currentMac) &&
              timingSafeHexMatch(
                row.execution_payload_sha256,
                hashLegacyExecutionPayload(serialized),
              )
            ) {
              update.run(currentMac, row.id);
            }
          } catch {
            // Leave row untouched so undecryptable/tampered payloads remain rejected.
          }
        }
        this.db.exec("COMMIT;");
      } catch (err) {
        try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
        throw err;
      }
    }

    this.db
      .prepare(
        `INSERT INTO system_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(
        RegistryStore.APPROVAL_HMAC_MIGRATION_KEY,
        JSON.stringify({ completed: true }),
        new Date().toISOString(),
      );
  }

  private migrateRecoveryPoints(): void {
    // Recovery points belong to the original slug, not the lifetime of a
    // workload. Reusing a slug must not make old backups eligible for pruning.
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const hasCascade = this.db.prepare("PRAGMA foreign_key_list(recovery_points)").all()
        .some((fk) => fk.table === "apps" && fk.from === "slug" && fk.on_delete === "CASCADE");
      if (hasCascade) {
        this.ensureColumn("recovery_points", "checked_at", "TEXT");
        this.ensureColumn("recovery_points", "check_result", "TEXT");
        this.ensureColumn("recovery_points", "destination_id", "TEXT");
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
      this.ensureColumn("recovery_points", "cleanup_attempted_at", "TEXT");
      this.ensureColumn("recovery_points", "details_json", "TEXT");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS backup_multipart_uploads (
          upload_id TEXT PRIMARY KEY,
          destination_id TEXT NOT NULL,
          object_key TEXT NOT NULL,
          slug TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      this.ensureColumn("backup_multipart_uploads", "completed_at", "TEXT");
      this.migrateBackupStorageKeys(this.readStoredBackupStorage());
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_recovery_points_slug_created
          ON recovery_points (slug, created_at DESC);
        CREATE TRIGGER IF NOT EXISTS archive_app_recovery_points AFTER DELETE ON apps
        BEGIN
          UPDATE recovery_points SET archived = 1 WHERE slug = OLD.slug;
        END;
        COMMIT;
      `);
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  private migrateDeploymentActionConstraint(): void {
    const depTable = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'deployments'",
      )
      .get() as { sql?: string } | undefined;
    if (depTable?.sql && !depTable.sql.includes("rollback_app")) {
      this.db.exec("PRAGMA foreign_keys = OFF;");
      try {
        this.db.exec(`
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
        this.db.exec("ROLLBACK;");
        throw err;
      } finally {
        this.db.exec("PRAGMA foreign_keys = ON;");
      }
    }
  }

  private migrateScopeCheckConstraints(): void {
    const tokenTable = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mcp_tokens'",
      )
      .get() as { sql?: string } | undefined;
    if (tokenTable?.sql && !tokenTable.sql.includes("host-admin")) {
      this.db.exec("PRAGMA foreign_keys = OFF;");
      try {
        this.db.exec(`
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
        this.db.exec("ROLLBACK;");
        throw err;
      } finally {
        this.db.exec("PRAGMA foreign_keys = ON;");
      }
    }

    const approvalTable = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approval_requests'",
      )
      .get() as { sql?: string } | undefined;
    if (approvalTable?.sql && !approvalTable.sql.includes("host-admin")) {
      this.db.exec("PRAGMA foreign_keys = OFF;");
      try {
        this.db.exec(`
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
        this.db.exec("ROLLBACK;");
        throw err;
      } finally {
        this.db.exec("PRAGMA foreign_keys = ON;");
      }
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as unknown as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  close(): void {
    this.setupStateCache = null;
    this.sessionVersionMemo = null;
    this.appSecretScrubCache.clear();
    this.approvalListeners.clear();
    this.stmts.clear();
    try {
      // Best-effort query-planner refresh on shutdown; harmless if the DB is
      // already closed or unhealthy.
      this.db.exec("PRAGMA optimize;");
    } catch {
      // Ignore — shutdown must stay non-throwing.
    }
    this.db.close();
  }

  /**
   * Monotonic counter bumped by every telemetry history write (record + prune)
   * so cache holders (e.g. TelemetryCollector) can invalidate instantly and
   * direct `recordTelemetrySample` calls are always visible on the next read.
   */
  getTelemetryWriteVersion(): number {
    return this.telemetryWriteVersion;
  }

  /** Subscribes to status updates for a specific approval ID; returns an unsubscribe callback. */
  onApprovalUpdated(
    approvalId: string,
    listener: (approval: ApprovalRequest) => void,
  ): () => void {
    let set = this.approvalListeners.get(approvalId);
    if (!set) {
      set = new Set();
      this.approvalListeners.set(approvalId, set);
    }
    set.add(listener);
    return () => {
      const current = this.approvalListeners.get(approvalId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.approvalListeners.delete(approvalId);
      }
    };
  }

  private emitApprovalUpdated(approval: ApprovalRequest | null): void {
    if (!approval) return;
    const listeners = this.approvalListeners.get(approval.id);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        listener(approval);
      } catch {
        // Listener errors must never disrupt store writes
      }
    }
  }

  /** Subscribes to "something changed" hints for the app list and the approvals list. */
  onDataChanged(listener: (what: StoreChange) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  private emitDataChanged(what: StoreChange): void {
    for (const listener of this.dataListeners) {
      try {
        listener(what);
      } catch {
        // Listener errors must never disrupt store writes
      }
    }
  }

  /** Lets the API say where an owner action came from when it was not this dashboard. */
  setAuditNote(note: () => string | null): void {
    this.auditNote = note;
  }

  private getDataVersion(): number {
    const row = this.stmt("PRAGMA data_version").get() as
      | { data_version: number }
      | undefined;
    return Number(row?.data_version ?? 0);
  }

  // ---------------------------------------------------------------------------
  // Apps
  // ---------------------------------------------------------------------------

  upsertApp(
    input: Omit<
      AppRecord,
      | "createdAt"
      | "updatedAt"
      | "probeHttp"
      | "probePath"
      | "lastCommitSha"
      | "detectedRuntime"
      | "envExampleKeys"
      | "gitCredentialId"
      | "webhookEnabled"
      | "webhookLastTriggeredAt"
      | "previousCommitSha"
      | "previousImage"
      | "rollbackAvailable"
      | "previewOfSlug"
      | "previewBranch"
      | "previewExpiresAt"
      | "runtimeOptions"
      | "extraDomains"
      | "passwordProtected"
    > & {
      extraDomains?: ExtraDomain[];
      probeHttp?: boolean;
      probePath?: string;
      lastCommitSha?: string | null;
      detectedRuntime?: string | null;
      envExampleKeys?: string[];
      gitCredentialId?: string | null;
      webhookEnabled?: boolean;
      webhookLastTriggeredAt?: string | null;
      previousCommitSha?: string | null;
      previousImage?: string | null;
      rollbackAvailable?: boolean;
      previewOfSlug?: string | null;
      previewBranch?: string | null;
      previewExpiresAt?: string | null;
      runtimeOptions?: AppRuntimeOptions;
      createdAt?: string;
      updatedAt?: string;
    },
  ): AppRecord {
    const safeSlug = validateAppSlug(input.slug);
    const safeDomain = input.domain ? validateDomain(input.domain) : null;
    const now = new Date().toISOString();
    const existing = this.getApp(safeSlug);

    const record = AppRecordSchema.parse({
      ...input,
      slug: safeSlug,
      domain: safeDomain,
      extraDomains: input.extraDomains
        ? validateExtraDomains(safeDomain, input.extraDomains)
        : keepExtraDomains(existing?.extraDomains ?? [], safeDomain),
      passwordProtected: this.appPasswords.getUser(safeSlug) !== null,
      probeHttp: input.probeHttp ?? existing?.probeHttp ?? true,
      probePath: input.probePath ?? existing?.probePath ?? "/",
      lastCommitSha:
        input.lastCommitSha !== undefined
          ? input.lastCommitSha
          : (existing?.lastCommitSha ?? null),
      detectedRuntime:
        input.detectedRuntime !== undefined
          ? input.detectedRuntime
          : (existing?.detectedRuntime ?? null),
      envExampleKeys:
        input.envExampleKeys !== undefined
          ? input.envExampleKeys
          : (existing?.envExampleKeys ?? []),
      gitCredentialId:
        input.gitCredentialId !== undefined
          ? input.gitCredentialId
          : (existing?.gitCredentialId ?? null),
      webhookEnabled: input.webhookEnabled ?? existing?.webhookEnabled ?? false,
      webhookLastTriggeredAt:
        input.webhookLastTriggeredAt !== undefined
          ? input.webhookLastTriggeredAt
          : (existing?.webhookLastTriggeredAt ?? null),
      previousCommitSha:
        input.previousCommitSha !== undefined
          ? input.previousCommitSha
          : (existing?.previousCommitSha ?? null),
      previousImage:
        input.previousImage !== undefined
          ? input.previousImage
          : (existing?.previousImage ?? null),
      rollbackAvailable:
        input.rollbackAvailable ?? existing?.rollbackAvailable ?? false,
      previewOfSlug:
        input.previewOfSlug !== undefined
          ? input.previewOfSlug
          : (existing?.previewOfSlug ?? null),
      previewBranch:
        input.previewBranch !== undefined
          ? input.previewBranch
          : (existing?.previewBranch ?? null),
      previewExpiresAt:
        input.previewExpiresAt !== undefined
          ? input.previewExpiresAt
          : (existing?.previewExpiresAt ?? null),
      runtimeOptions: input.runtimeOptions ??
        existing?.runtimeOptions ?? { ...DEFAULT_APP_RUNTIME_OPTIONS },
      createdAt: existing?.createdAt ?? input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
    });

    this.stmt(
      `INSERT INTO apps (
          slug, name, source_type, image, git_repo_url, git_branch, dockerfile_path,
          domain, extra_domains_json, folder_path, internal_port, probe_http, probe_path,
          status, cpu_limit, memory_limit_mb, companions_json, last_commit_sha, detected_runtime,
          env_example_keys_json, git_credential_id, webhook_enabled,
          webhook_last_triggered_at, previous_commit_sha, previous_image,
          rollback_available, preview_of_slug, preview_branch, preview_expires_at,
          runtime_options_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET
          name = excluded.name,
          source_type = excluded.source_type,
          image = excluded.image,
          git_repo_url = excluded.git_repo_url,
          git_branch = excluded.git_branch,
          dockerfile_path = excluded.dockerfile_path,
          domain = excluded.domain,
          extra_domains_json = excluded.extra_domains_json,
          folder_path = excluded.folder_path,
          internal_port = excluded.internal_port,
          probe_http = excluded.probe_http,
          probe_path = excluded.probe_path,
          status = excluded.status,
          cpu_limit = excluded.cpu_limit,
          memory_limit_mb = excluded.memory_limit_mb,
          companions_json = excluded.companions_json,
          last_commit_sha = excluded.last_commit_sha,
          detected_runtime = excluded.detected_runtime,
          env_example_keys_json = excluded.env_example_keys_json,
          git_credential_id = excluded.git_credential_id,
          webhook_enabled = excluded.webhook_enabled,
          webhook_last_triggered_at = excluded.webhook_last_triggered_at,
          previous_commit_sha = excluded.previous_commit_sha,
          previous_image = excluded.previous_image,
          rollback_available = excluded.rollback_available,
          preview_of_slug = excluded.preview_of_slug,
          preview_branch = excluded.preview_branch,
          preview_expires_at = excluded.preview_expires_at,
          runtime_options_json = excluded.runtime_options_json,
          updated_at = excluded.updated_at`,
    ).run(
        record.slug,
        record.name,
        record.sourceType,
        record.image,
        record.gitRepoUrl,
        record.gitBranch,
        record.dockerfilePath,
        record.domain,
        JSON.stringify(record.extraDomains),
        record.folderPath,
        record.internalPort,
        record.probeHttp ? 1 : 0,
        record.probePath,
        record.status,
        record.cpuLimit,
        record.memoryLimitMb,
        JSON.stringify(record.companions),
        record.lastCommitSha,
        record.detectedRuntime,
        JSON.stringify(record.envExampleKeys),
        record.gitCredentialId,
        record.webhookEnabled ? 1 : 0,
        record.webhookLastTriggeredAt,
        record.previousCommitSha,
        record.previousImage,
        record.rollbackAvailable ? 1 : 0,
        record.previewOfSlug,
        record.previewBranch,
        record.previewExpiresAt,
        runtimeOptionsToJson(record.runtimeOptions),
        record.createdAt,
        record.updatedAt,
      );

    this.emitDataChanged("apps");
    return record;
  }

  getApp(slug: string): AppRecord | null {
    const row = this.stmt(
      `SELECT a.*, p.username AS password_user
       FROM apps a
       LEFT JOIN app_passwords p ON p.slug = a.slug
       WHERE a.slug = ?`,
    ).get(slug) as AppRow | undefined;
    return row ? this.mapAppRow(row) : null;
  }

  listApps(): AppRecord[] {
    const rows = this.stmt(
      `SELECT a.*, p.username AS password_user
       FROM apps a
       LEFT JOIN app_passwords p ON p.slug = a.slug
       ORDER BY a.created_at DESC`,
    ).all() as unknown as AppRow[];
    return rows.map((row) => this.mapAppRow(row));
  }

  updateAppStatus(slug: string, status: AppStatus): AppRecord | null {
    const now = new Date().toISOString();
    const res = this.stmt(
      "UPDATE apps SET status = ?, updated_at = ? WHERE slug = ?",
    ).run(status, now, slug);
    if (res.changes === 0) {
      return null;
    }
    this.emitDataChanged("apps");
    return this.getApp(slug);
  }

  updateAppStatuses(
    updates: ReadonlyArray<{ slug: string; status: AppStatus }>,
  ): boolean {
    if (updates.length === 0) {
      return false;
    }
    const now = new Date().toISOString();
    const stmt = this.stmt(
      "UPDATE apps SET status = ?, updated_at = ? WHERE slug = ?",
    );
    let changed = false;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      for (const item of updates) {
        const res = stmt.run(item.status, now, item.slug);
        if (Number(res.changes) > 0) {
          changed = true;
        }
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
    if (changed) {
      this.emitDataChanged("apps");
    }
    return changed;
  }

  /** Replaces an app's runtime options (used to roll back a failed settings change). */
  updateAppRuntimeOptions(
    slug: string,
    options: AppRuntimeOptions,
  ): AppRecord | null {
    const safe = AppRuntimeOptionsSchema.parse(options);
    const now = new Date().toISOString();
    const res = this.stmt(
      "UPDATE apps SET runtime_options_json = ?, updated_at = ? WHERE slug = ?",
    ).run(runtimeOptionsToJson(safe), now, slug);
    if (res.changes === 0) {
      return null;
    }
    return this.getApp(slug);
  }

  /** Replaces every web address of an app: the main one and the extra ones. */
  updateAppDomain(
    slug: string,
    domain: string | null,
    extraDomains: readonly ExtraDomain[] = [],
  ): AppRecord | null {
    const safeDomain = domain ? validateDomain(domain) : null;
    const safeExtras = validateExtraDomains(safeDomain, extraDomains);
    const now = new Date().toISOString();
    const res = this.stmt(
      "UPDATE apps SET domain = ?, extra_domains_json = ?, updated_at = ? WHERE slug = ?",
    ).run(safeDomain, JSON.stringify(safeExtras), now, slug);
    if (res.changes === 0) {
      return null;
    }
    this.emitDataChanged("apps");
    return this.getApp(slug);
  }

  updateAppBuildMetadata(
    slug: string,
    patch: {
      lastCommitSha?: string | null;
      detectedRuntime?: string | null;
      envExampleKeys?: string[];
      internalPort?: number;
      gitCredentialId?: string | null;
    },
  ): AppRecord | null {
    const existing = this.getApp(slug);
    if (!existing) {
      return null;
    }
    const now = new Date().toISOString();
    const nextCommitSha =
      patch.lastCommitSha !== undefined
        ? patch.lastCommitSha
        : existing.lastCommitSha;
    const nextRuntime =
      patch.detectedRuntime !== undefined
        ? patch.detectedRuntime
        : existing.detectedRuntime;
    const nextEnvKeys =
      patch.envExampleKeys !== undefined
        ? patch.envExampleKeys
        : existing.envExampleKeys;
    const nextPort =
      patch.internalPort !== undefined
        ? patch.internalPort
        : existing.internalPort;
    const nextCredentialId =
      patch.gitCredentialId !== undefined
        ? patch.gitCredentialId
        : existing.gitCredentialId;
    this.stmt(
      `UPDATE apps
         SET last_commit_sha = ?, detected_runtime = ?, env_example_keys_json = ?,
             internal_port = ?, git_credential_id = ?, updated_at = ?
         WHERE slug = ?`,
    ).run(
        nextCommitSha,
        nextRuntime,
        JSON.stringify(nextEnvKeys),
        nextPort,
        nextCredentialId,
        now,
        slug,
      );
    this.emitDataChanged("apps");
    return this.getApp(slug);
  }

  deleteApp(slug: string): boolean {
    const res = this.stmt("DELETE FROM apps WHERE slug = ?").run(slug);
    const deleted = Number(res.changes) > 0;
    // Evict any memoized secret values immediately (RAM + secret hygiene).
    this.appSecretScrubCache.delete(slug);
    if (deleted) {
      this.pruneOrphanedCompletedDeployments();
    }
    this.emitDataChanged("apps");
    return deleted;
  }

  updateAppGitBranch(slug: string, gitBranch: string): AppRecord | null {
    const now = new Date().toISOString();
    this.stmt(
      "UPDATE apps SET git_branch = ?, updated_at = ? WHERE slug = ?",
    ).run(gitBranch, now, slug);
    return this.getApp(slug);
  }

  listPreviewsForApp(parentSlug: string): AppRecord[] {
    const safeParent = validateAppSlug(parentSlug);
    const rows = this.stmt(
      `SELECT a.*, p.username AS password_user
       FROM apps a
       LEFT JOIN app_passwords p ON p.slug = a.slug
       WHERE a.preview_of_slug = ?
       ORDER BY a.created_at DESC`,
    ).all(safeParent) as unknown as AppRow[];
    return rows.map((row) => this.mapAppRow(row));
  }

  listExpiredPreviews(nowIso = new Date().toISOString()): AppRecord[] {
    const rows = this.stmt(
      `SELECT a.*, p.username AS password_user
       FROM apps a
       LEFT JOIN app_passwords p ON p.slug = a.slug
       WHERE a.preview_of_slug IS NOT NULL
         AND a.preview_expires_at IS NOT NULL
         AND a.preview_expires_at <= ?
       ORDER BY a.preview_expires_at ASC`,
    ).all(nowIso) as unknown as AppRow[];
    return rows.map((row) => this.mapAppRow(row));
  }

  updatePreviewMetadata(
    slug: string,
    patch: {
      previewOfSlug?: string | null;
      previewBranch?: string | null;
      previewExpiresAt?: string | null;
    },
  ): AppRecord | null {
    const existing = this.getApp(slug);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextParent =
      patch.previewOfSlug !== undefined
        ? patch.previewOfSlug
        : existing.previewOfSlug;
    const nextBranch =
      patch.previewBranch !== undefined
        ? patch.previewBranch
        : existing.previewBranch;
    const nextExpires =
      patch.previewExpiresAt !== undefined
        ? patch.previewExpiresAt
        : existing.previewExpiresAt;
    this.stmt(
      `UPDATE apps
       SET preview_of_slug = ?, preview_branch = ?, preview_expires_at = ?, updated_at = ?
       WHERE slug = ?`,
    ).run(nextParent, nextBranch, nextExpires, now, slug);
    this.emitDataChanged("apps");
    return this.getApp(slug);
  }

  copyAppEnvVars(
    sourceSlug: string,
    targetSlug: string,
    skipKeys?: ReadonlySet<string>,
  ): number {
    const safeSource = validateAppSlug(sourceSlug);
    const safeTarget = validateAppSlug(targetSlug);
    const rows = this.stmt(
      "SELECT key, value_enc, is_secret FROM app_env_vars WHERE app_slug = ? ORDER BY key ASC",
    ).all(safeSource) as unknown as Array<{
      key: string;
      value_enc: string;
      is_secret: number;
    }>;
    if (rows.length === 0) {
      return 0;
    }
    const now = new Date().toISOString();
    let copied = 0;
    const upsertStmt = this.stmt(
      `INSERT INTO app_env_vars (app_slug, key, value_enc, is_secret, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(app_slug, key) DO UPDATE SET
         value_enc = excluded.value_enc,
         is_secret = excluded.is_secret,
         updated_at = excluded.updated_at`,
    );
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      for (const row of rows) {
        if (skipKeys?.has(row.key)) {
          continue;
        }
        upsertStmt.run(safeTarget, row.key, row.value_enc, row.is_secret, now);
        copied++;
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
    return copied;
  }

  private mapAppRow(row: AppRow): AppRecord {
    const companions =
      row.companions_json && row.companions_json !== "[]"
        ? (JSON.parse(row.companions_json) as CompanionService[])
        : [];
    const envExampleKeys =
      row.env_example_keys_json && row.env_example_keys_json !== "[]"
        ? (JSON.parse(row.env_example_keys_json) as string[])
        : [];
    return {
      slug: row.slug,
      name: row.name,
      sourceType: row.source_type,
      image: row.image,
      gitRepoUrl: row.git_repo_url,
      gitBranch: row.git_branch,
      dockerfilePath: row.dockerfile_path,
      domain: row.domain,
      extraDomains: parseExtraDomainsJson(row.extra_domains_json, row.domain),
      passwordProtected:
        row.password_user !== undefined
          ? row.password_user !== null
          : this.appPasswords.getUser(row.slug) !== null,
      folderPath: row.folder_path,
      internalPort: row.internal_port,
      probeHttp: row.probe_http !== 0,
      probePath: row.probe_path || "/",
      status: row.status,
      cpuLimit: row.cpu_limit,
      memoryLimitMb: row.memory_limit_mb,
      companions,
      lastCommitSha: row.last_commit_sha ?? null,
      detectedRuntime: row.detected_runtime ?? null,
      envExampleKeys,
      gitCredentialId: row.git_credential_id ?? null,
      webhookEnabled: (row.webhook_enabled ?? 0) !== 0,
      webhookLastTriggeredAt: row.webhook_last_triggered_at ?? null,
      previousCommitSha: row.previous_commit_sha ?? null,
      previousImage: row.previous_image ?? null,
      rollbackAvailable: (row.rollback_available ?? 0) !== 0,
      previewOfSlug: row.preview_of_slug ?? null,
      previewBranch: row.preview_branch ?? null,
      previewExpiresAt: row.preview_expires_at ?? null,
      runtimeOptions: parseRuntimeOptionsJson(row.runtime_options_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // ---------------------------------------------------------------------------
  // Deployments (live progress, commit tracking, and persisted redacted build logs)
  // ---------------------------------------------------------------------------

  createDeployment(input: {
    slug: string;
    action: DeploymentAction;
    actor: Actor;
    actorTokenId?: string | null;
    sourceType: AppRecord["sourceType"];
    gitRepoUrl?: string | null;
    gitBranch?: string | null;
    domain?: string | null;
    phaseDetail?: string | null;
  }): DeploymentRecord {
    const id = `dep_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const record = DeploymentRecordSchema.parse({
      id,
      slug: validateAppSlug(input.slug),
      action: input.action,
      status: "queued",
      actor: input.actor,
      actorTokenId: input.actorTokenId ?? null,
      sourceType: input.sourceType,
      gitRepoUrl: input.gitRepoUrl ?? null,
      gitBranch: input.gitBranch ?? null,
      commitSha: null,
      detectedRuntime: null,
      usedAutoDockerfile: false,
      domain: input.domain ?? null,
      phaseDetail: input.phaseDetail ? redactSecrets(input.phaseDetail) : null,
      buildLogs: [],
      error: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    });

    this.db
      .prepare(
        `INSERT INTO deployments (
          id, slug, action, status, actor, actor_token_id, source_type,
          git_repo_url, git_branch, commit_sha, detected_runtime,
          used_auto_dockerfile, domain, phase_detail, build_logs_json,
          error_message, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.slug,
        record.action,
        record.status,
        record.actor,
        record.actorTokenId,
        record.sourceType,
        record.gitRepoUrl,
        record.gitBranch,
        record.commitSha,
        record.detectedRuntime,
        record.usedAutoDockerfile ? 1 : 0,
        record.domain,
        record.phaseDetail,
        JSON.stringify(record.buildLogs),
        record.error,
        record.createdAt,
        record.updatedAt,
        record.finishedAt,
      );

    if (record.status === "succeeded" || record.status === "failed") {
      this.pruneCompletedDeploymentsForApp(record.slug);
    }

    return record;
  }

  private pruneCompletedDeploymentsForApp(slug: string, keep = 50): void {
    this.stmt(
      `DELETE FROM deployments
       WHERE slug = ?
         AND status IN ('succeeded', 'failed')
         AND id NOT IN (
           SELECT id FROM deployments
           WHERE slug = ?
             AND status IN ('succeeded', 'failed')
           ORDER BY COALESCE(finished_at, updated_at, created_at) DESC, rowid DESC
           LIMIT ?
         )`,
    ).run(slug, slug, keep);
  }

  private pruneOrphanedCompletedDeployments(keep = 50): void {
    this.stmt(
      `DELETE FROM deployments
       WHERE status IN ('succeeded', 'failed')
         AND NOT EXISTS (SELECT 1 FROM apps WHERE apps.slug = deployments.slug)
         AND id NOT IN (
           SELECT id FROM deployments
           WHERE status IN ('succeeded', 'failed')
             AND NOT EXISTS (SELECT 1 FROM apps WHERE apps.slug = deployments.slug)
           ORDER BY COALESCE(finished_at, updated_at, created_at) DESC, rowid DESC
           LIMIT ?
         )`,
    ).run(keep);
  }

  updateDeployment(
    id: string,
    patch: {
      status?: DeploymentStatus;
      commitSha?: string | null;
      detectedRuntime?: string | null;
      usedAutoDockerfile?: boolean;
      domain?: string | null;
      phaseDetail?: string | null;
      buildLogs?: string[];
      error?: string | null;
      finishedAt?: string | null;
    },
  ): DeploymentRecord | null {
    const existing = this.getDeployment(id);
    if (!existing) {
      return null;
    }
    const now = new Date().toISOString();
    const appSecrets = this.getAppSecretValuesForScrubbing(existing.slug);
    const nextLogs =
      patch.buildLogs !== undefined
        ? patch.buildLogs
            .slice(-120)
            .map((line) =>
              scrubSecretValuesFromText(line, appSecrets).slice(0, 1000),
            )
        : existing.buildLogs;
    const nextStatus = patch.status ?? existing.status;
    const nextFinishedAt =
      patch.finishedAt !== undefined
        ? patch.finishedAt
        : nextStatus === "succeeded" || nextStatus === "failed"
          ? (existing.finishedAt ?? now)
          : existing.finishedAt;

    this.stmt(
      `UPDATE deployments
         SET status = ?, commit_sha = ?, detected_runtime = ?,
             used_auto_dockerfile = ?, domain = ?, phase_detail = ?,
             build_logs_json = ?, error_message = ?, updated_at = ?,
             finished_at = ?
         WHERE id = ?`,
    ).run(
        nextStatus,
        patch.commitSha !== undefined ? patch.commitSha : existing.commitSha,
        patch.detectedRuntime !== undefined
          ? patch.detectedRuntime
          : existing.detectedRuntime,
        (patch.usedAutoDockerfile ?? existing.usedAutoDockerfile) ? 1 : 0,
        patch.domain !== undefined ? patch.domain : existing.domain,
        patch.phaseDetail !== undefined
          ? patch.phaseDetail
            ? scrubSecretValuesFromText(patch.phaseDetail, appSecrets).slice(
                0,
                500,
              )
            : null
          : existing.phaseDetail,
        JSON.stringify(nextLogs),
        patch.error !== undefined
          ? patch.error
            ? scrubSecretValuesFromText(patch.error, appSecrets).slice(0, 1000)
            : null
          : existing.error,
        now,
        nextFinishedAt,
        id,
      );

    if (nextStatus === "succeeded" || nextStatus === "failed") {
      this.pruneCompletedDeploymentsForApp(existing.slug);
    }

    return this.getDeployment(id);
  }

  getDeployment(id: string): DeploymentRecord | null {
    const row = this.stmt("SELECT * FROM deployments WHERE id = ?").get(id) as
      | DeploymentRow
      | undefined;
    return row ? this.mapDeploymentRow(row) : null;
  }

  listDeployments(options?: {
    slug?: string;
    limit?: number;
  }): DeploymentRecord[] {
    const limit = Math.min(Math.max(options?.limit ?? 20, 1), 100);
    const rows = options?.slug
      ? (this.stmt(
          "SELECT * FROM deployments WHERE slug = ? ORDER BY created_at DESC LIMIT ?",
        ).all(options.slug, limit) as unknown as DeploymentRow[])
      : (this.stmt(
          "SELECT * FROM deployments ORDER BY created_at DESC LIMIT ?",
        ).all(limit) as unknown as DeploymentRow[]);
    return rows.map((row) => this.mapDeploymentRow(row));
  }

  private mapDeploymentRow(row: DeploymentRow): DeploymentRecord {
    const buildLogs = row.build_logs_json
      ? (JSON.parse(row.build_logs_json) as string[])
      : [];
    return {
      id: row.id,
      slug: row.slug,
      action: row.action,
      status: row.status,
      actor: row.actor,
      actorTokenId: row.actor_token_id ?? null,
      sourceType: row.source_type,
      gitRepoUrl: row.git_repo_url ?? null,
      gitBranch: row.git_branch ?? null,
      commitSha: row.commit_sha ?? null,
      detectedRuntime: row.detected_runtime ?? null,
      usedAutoDockerfile: row.used_auto_dockerfile !== 0,
      domain: row.domain ?? null,
      phaseDetail: row.phase_detail ?? null,
      buildLogs,
      error: row.error_message ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at ?? null,
    };
  }

  // ---------------------------------------------------------------------------
  // App Environment Variables (encrypted at rest, masked in list views)
  // ---------------------------------------------------------------------------

  setAppEnvVars(
    slug: string,
    vars: Array<{ key: string; value: string; isSecret?: boolean }>,
  ): AppEnvEntry[] {
    const app = this.getApp(slug);
    if (!app) {
      throw new Error(`App "${slug}" not found.`);
    }
    if (vars.length === 0) {
      return this.listAppEnvVars(slug);
    }
    const now = new Date().toISOString();
    const stmt = this.stmt(
      `INSERT INTO app_env_vars (app_slug, key, value_enc, is_secret, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(app_slug, key) DO UPDATE SET
         value_enc = excluded.value_enc,
         is_secret = excluded.is_secret,
         updated_at = excluded.updated_at`,
    );

    const prepared = vars.map((item) => {
      const safeKey = validateEnvKey(item.key);
      const isSecret =
        item.isSecret ??
        (!isBuildTimePublicEnvKey(safeKey) && ENV_SECRET_KEY_HINT.test(safeKey));
      const encrypted = encryptValue(item.value, this.encryptionKey);
      return { safeKey, isSecret, encrypted };
    });

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      for (const item of prepared) {
        stmt.run(slug, item.safeKey, item.encrypted, item.isSecret ? 1 : 0, now);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    // Evict immediately: a same-millisecond rotation would leave an identical
    // COUNT/MAX(updated_at) fingerprint but must never serve stale secrets.
    this.appSecretScrubCache.delete(slug);

    return this.listAppEnvVars(slug);
  }

  deleteAppEnvVar(slug: string, key: string): boolean {
    const safeKey = validateEnvKey(key);
    const res = this.stmt(
      "DELETE FROM app_env_vars WHERE app_slug = ? AND key = ?",
    ).run(slug, safeKey);
    const deleted = Number(res.changes) > 0;
    if (deleted) {
      this.appSecretScrubCache.delete(slug);
    }
    return deleted;
  }

  /** Returns configured env variable names without decrypting values. */
  listAppEnvKeys(slug: string): string[] {
    const rows = this.stmt(
      "SELECT key FROM app_env_vars WHERE app_slug = ? ORDER BY key ASC",
    ).all(slug) as unknown as Array<{ key: string }>;
    return rows.map((row) => row.key);
  }

  /**
   * Updates only the `is_secret` flag of an existing saved env var without exposing
   * or altering its encrypted value (used e.g. to opt an upgraded `NEXT_PUBLIC_*`
   * key into build-time forwarding with explicit owner consent).
   */
  setAppEnvVarSecretFlag(
    slug: string,
    key: string,
    isSecret: boolean,
  ): boolean {
    const safeKey = validateEnvKey(key);
    const now = new Date().toISOString();
    const res = this.stmt(
      "UPDATE app_env_vars SET is_secret = ?, updated_at = ? WHERE app_slug = ? AND key = ?",
    ).run(isSecret ? 1 : 0, now, slug, safeKey);
    const updated = Number(res.changes) > 0;
    if (updated) {
      this.appSecretScrubCache.delete(slug);
    }
    return updated;
  }

  /** Returns masked env metadata safe for Dashboard and MCP responses (never plaintext). */
  listAppEnvVars(slug: string): AppEnvEntry[] {
    const rows = this.stmt(
      "SELECT * FROM app_env_vars WHERE app_slug = ? ORDER BY key ASC",
    ).all(slug) as unknown as AppEnvRow[];
    return rows.map((row) => {
      const isSecret = row.is_secret === 1;
      const maskedValue = isSecret
        ? "••••••••"
        : maskEnvValue(decryptValue(row.value_enc, this.encryptionKey), false);
      return {
        key: row.key,
        isSecret,
        maskedValue,
        updatedAt: row.updated_at,
      };
    });
  }

  /** Internal runtime helper: decrypts app env vars strictly for writing the container `.env` file. */
  getAppEnvMapForRuntime(slug: string): Record<string, string> {
    const rows = this.stmt(
      "SELECT * FROM app_env_vars WHERE app_slug = ? ORDER BY key ASC",
    ).all(slug) as unknown as AppEnvRow[];
    const out: Record<string, string> = {};
    for (const row of rows) {
      out[row.key] = decryptValue(row.value_enc, this.encryptionKey);
    }
    return out;
  }

  /**
   * Internal output-scrubbing helper: returns an app's secret env values (>= 6 chars,
   * plus companion DB/Redis passwords and their URL-encoded forms) sorted longest-first
   * so logs, exec output, inspect output, and build logs never leak app secrets.
   */
  getAppSecretValuesForScrubbing(slug: string): string[] {
    // Memoize the expensive decrypt pass keyed on (slug, COUNT(*), MAX(updated_at),
    // PRAGMA data_version) so any env add/update/delete invalidates the memo on the
    // very next call. `PRAGMA data_version` covers external-connection mutations;
    // the timestamp/count fingerprint alone misses same-millisecond rotations, so
    // every same-connection env mutation also evicts the slug explicitly.
    const fingerprintRow = this.stmt(
      "SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), '') AS max_updated_at FROM app_env_vars WHERE app_slug = ?",
    ).get(slug) as { cnt: number; max_updated_at: string };
    const fingerprint = `${Number(fingerprintRow.cnt)}:${fingerprintRow.max_updated_at}`;
    const dataVersion = this.getDataVersion();
    const cached = this.appSecretScrubCache.get(slug);
    if (
      cached &&
      cached.fingerprint === fingerprint &&
      cached.dataVersion === dataVersion
    ) {
      return cached.value;
    }
    const rows = this.stmt(
      "SELECT key, value_enc, is_secret FROM app_env_vars WHERE app_slug = ?",
    ).all(slug) as unknown as Array<{
      key: string;
      value_enc: string;
      is_secret: number;
    }>;
    const entries: Array<{ key: string; value: string; isSecret: boolean }> = [];
    for (const row of rows) {
      const isSecret = row.is_secret === 1;
      if (
        !isSecret &&
        row.key !== "POSTGRES_PASSWORD" &&
        row.key !== "REDIS_PASSWORD"
      ) {
        continue;
      }
      try {
        entries.push({
          key: row.key,
          value: decryptValue(row.value_enc, this.encryptionKey),
          isSecret,
        });
      } catch {
        // Skip undecryptable rows gracefully
      }
    }
    const value = collectScrubbableSecretValues(entries);
    this.appSecretScrubCache.set(slug, { fingerprint, dataVersion, value });
    return value;
  }

  /**
   * Internal build helper: returns ONLY non-secret (`is_secret = 0`) env vars so
   * any variable explicitly marked as secret is never forwarded as a Docker `--build-arg`.
   */
  getAppPublicEnvMapForBuild(slug: string): Record<string, string> {
    const rows = this.db
      .prepare(
        "SELECT * FROM app_env_vars WHERE app_slug = ? AND is_secret = 0 ORDER BY key ASC",
      )
      .all(slug) as unknown as AppEnvRow[];
    const out: Record<string, string> = {};
    for (const row of rows) {
      out[row.key] = decryptValue(row.value_enc, this.encryptionKey);
    }
    return out;
  }

  /**
   * Stores a pending environment variable checklist requested by an AI agent so the
   * server owner can enter values (especially secrets) directly in the dashboard
   * without ever pasting secret values into chat.
   */
  upsertAppEnvRequest(input: {
    slug: string;
    note?: string | null | undefined;
    keys: Array<{
      key: string;
      description?: string | undefined;
      isSecret?: boolean | undefined;
      required?: boolean | undefined;
    }>;
    rebuildAfterSave?: boolean | undefined;
    requestedBy: string;
  }): AppEnvRequest {
    const slug = validateAppSlug(input.slug);
    const app = this.getApp(slug);
    if (!app) {
      throw new Error(`App "${slug}" not found.`);
    }
    const deduped = new Map<string, RequestedEnvKey>();
    for (const item of input.keys) {
      const safeKey = validateEnvKey(item.key.trim());
      if (isForbiddenAppEnvKey(safeKey)) {
        throw new Error(
          `Environment variable "${safeKey}" is reserved and cannot be requested.`,
        );
      }
      const isPublicBuildVar = isBuildTimePublicEnvKey(safeKey);
      const isSecret =
        item.isSecret ??
        (!isPublicBuildVar && ENV_SECRET_KEY_HINT.test(safeKey));
      const cleanDesc = item.description?.trim()
        ? redactSecrets(item.description.trim()).slice(0, 240)
        : undefined;
      deduped.set(safeKey, {
        key: safeKey,
        ...(cleanDesc ? { description: cleanDesc } : {}),
        isSecret,
        required: item.required ?? true,
      });
    }
    const keys = Array.from(deduped.values()).slice(0, 60);
    if (keys.length === 0) {
      throw new Error("At least one environment variable key is required.");
    }
    const cleanNote = input.note?.trim()
      ? redactSecrets(input.note.trim()).slice(0, 400)
      : null;
    const hasBuildTimeKey = keys.some((k) => isBuildTimePublicEnvKey(k.key));
    const rebuildAfterSave = input.rebuildAfterSave ?? hasBuildTimeKey;
    const requestedBy = input.requestedBy.trim().slice(0, 80) || "agent";
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO app_env_requests (app_slug, note, keys_json, rebuild_after_save, requested_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(app_slug) DO UPDATE SET
           note = excluded.note,
           keys_json = excluded.keys_json,
           rebuild_after_save = excluded.rebuild_after_save,
           requested_by = excluded.requested_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        slug,
        cleanNote,
        JSON.stringify(keys),
        rebuildAfterSave ? 1 : 0,
        requestedBy,
        now,
      );

    return AppEnvRequestSchema.parse({
      slug,
      note: cleanNote,
      keys,
      rebuildAfterSave,
      requestedBy,
      updatedAt: now,
    });
  }

  getAppEnvRequest(slug: string): AppEnvRequest | null {
    const row = this.db
      .prepare("SELECT * FROM app_env_requests WHERE app_slug = ?")
      .get(slug) as
      | {
          app_slug: string;
          note: string | null;
          keys_json: string;
          rebuild_after_save: number;
          requested_by: string;
          updated_at: string;
        }
      | undefined;
    if (!row) {
      return null;
    }
    let keys: RequestedEnvKey[] = [];
    try {
      keys = JSON.parse(row.keys_json) as RequestedEnvKey[];
    } catch {
      keys = [];
    }
    return AppEnvRequestSchema.parse({
      slug: row.app_slug,
      note: row.note ?? null,
      keys,
      rebuildAfterSave: row.rebuild_after_save === 1,
      requestedBy: row.requested_by,
      updatedAt: row.updated_at,
    });
  }

  clearAppEnvRequest(slug: string): boolean {
    const res = this.db
      .prepare("DELETE FROM app_env_requests WHERE app_slug = ?")
      .run(slug);
    return Number(res.changes) > 0;
  }

  /**
   * Removes any requested keys that have just been saved by the user, clearing the
   * pending request completely once all requested keys are fulfilled.
   */
  pruneFulfilledEnvRequestKeys(
    slug: string,
    savedKeys: string[],
  ): AppEnvRequest | null {
    const existing = this.getAppEnvRequest(slug);
    if (!existing || savedKeys.length === 0) {
      return existing;
    }
    const savedSet = new Set(savedKeys);
    const remaining = existing.keys.filter((item) => !savedSet.has(item.key));
    if (remaining.length === 0) {
      this.clearAppEnvRequest(slug);
      return null;
    }
    if (remaining.length === existing.keys.length) {
      return existing;
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE app_env_requests SET keys_json = ?, updated_at = ? WHERE app_slug = ?",
      )
      .run(JSON.stringify(remaining), now, slug);
    return {
      ...existing,
      keys: remaining,
      updatedAt: now,
    };
  }

  // ---------------------------------------------------------------------------
  // Approval Queue (blocks read-only tokens from creating/authorizing mutations)
  // ---------------------------------------------------------------------------

  createApproval(input: {
    action: ApprovalActionType;
    targetSlug?: string | null;
    summary: string;
    payload: Record<string, unknown>;
    /** Optional unredacted payload encrypted at rest strictly for post-approval execution (never returned in list/read views). */
    executionPayload?: Record<string, unknown>;
    requestedBy: string;
    tokenId?: string | null;
    tokenScope: McpTokenScope;
    riskLevel?: RiskLevel;
  }): ApprovalRequest {
    if (!canScopeMutate(input.tokenScope)) {
      throw new Error(
        "Read-only tokens are blocked from creating or authorizing mutation approvals.",
      );
    }

    const id = `apr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const appSecrets = input.targetSlug
      ? this.getAppSecretValuesForScrubbing(input.targetSlug)
      : [];
    const safeSummary = redactSecrets(
      scrubSecretValuesFromText(input.summary, appSecrets),
    ).slice(0, 500);
    const safePayload = redactStructuredValue(input.payload) as Record<
      string,
      unknown
    >;
    const riskLevel = input.riskLevel ?? "medium";
    const serializedExecPayload = input.executionPayload
      ? JSON.stringify(input.executionPayload)
      : null;
    const executionPayloadSha256 = serializedExecPayload
      ? hashExecutionPayload(serializedExecPayload, this.encryptionKey)
      : null;

    this.stmt(
      `INSERT INTO approval_requests (
          id, action, target_slug, summary, payload_json, requested_by, token_id, token_scope,
          status, risk_level, decided_by, decision_note, result_summary,
          created_at, decided_at, executed_at, execution_owner, execution_payload_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, ?, NULL, NULL, NULL, ?)`,
    ).run(
      id,
      input.action,
      input.targetSlug ?? null,
      safeSummary,
      JSON.stringify(safePayload),
      input.requestedBy,
      input.tokenId ?? null,
      input.tokenScope,
      riskLevel,
      now,
      executionPayloadSha256,
    );

    if (serializedExecPayload) {
      const encrypted = encryptValue(
        serializedExecPayload,
        this.encryptionKey,
      );
      this.stmt(
        `INSERT INTO approval_execution_payloads (approval_id, payload_enc, created_at)
           VALUES (?, ?, ?)`,
      ).run(id, encrypted, now);
    }

    this.emitDataChanged("approvals");
    return this.getApprovalRaw(id)!;
  }

  /** Returns the recorded SHA-256 checksum of a request's sealed execution payload, if any. */
  getApprovalExecutionPayloadSha256(id: string): string | null {
    const row = this.stmt(
      "SELECT execution_payload_sha256 FROM approval_requests WHERE id = ?",
    ).get(id) as { execution_payload_sha256: string | null } | undefined;
    return row?.execution_payload_sha256 ?? null;
  }

  /**
   * Non-consuming owner-review helper: decrypts a PENDING approval's sealed execution payload
   * and verifies it against the recorded SHA-256 checksum. Never expose this to AI agents.
   */
  peekApprovalExecutionPayload(
    id: string,
  ): { payload: Record<string, unknown>; sha256: string } | null {
    this.expireStaleApprovalsThrottled();
    const meta = this.stmt(
      "SELECT status, execution_payload_sha256 FROM approval_requests WHERE id = ?",
    ).get(id) as
      | { status: ApprovalStatus; execution_payload_sha256: string | null }
      | undefined;
    if (!meta || meta.status !== "pending") {
      return null;
    }
    const row = this.stmt(
      "SELECT payload_enc FROM approval_execution_payloads WHERE approval_id = ?",
    ).get(id) as { payload_enc: string } | undefined;
    if (!row) {
      return null;
    }
    const serialized = decryptValue(row.payload_enc, this.encryptionKey);
    const actualSha = hashExecutionPayload(serialized, this.encryptionKey);
    if (
      !meta.execution_payload_sha256 ||
      !timingSafeHexMatch(meta.execution_payload_sha256, actualSha)
    ) {
      throw new ApprovalPayloadMismatchError(id);
    }
    return {
      payload: JSON.parse(serialized) as Record<string, unknown>,
      sha256: actualSha,
    };
  }

  /** Internal executor helper: retrieves, verifies SHA-256 integrity, and consumes the encrypted execution payload for an approved request. */
  consumeApprovalExecutionPayload(
    id: string,
    options?: { expectedSha256?: string | null },
  ): Record<string, unknown> | null {
    const meta = this.stmt(
      "SELECT execution_payload_sha256 FROM approval_requests WHERE id = ?",
    ).get(id) as { execution_payload_sha256: string | null } | undefined;
    const row = this.stmt(
      "DELETE FROM approval_execution_payloads WHERE approval_id = ? RETURNING payload_enc",
    ).get(id) as { payload_enc: string } | undefined;
    if (!row) {
      return null;
    }
    const serialized = decryptValue(row.payload_enc, this.encryptionKey);
    const actualSha = hashExecutionPayload(serialized, this.encryptionKey);
    if (
      !meta?.execution_payload_sha256 ||
      !timingSafeHexMatch(meta.execution_payload_sha256, actualSha)
    ) {
      throw new ApprovalPayloadMismatchError(id);
    }
    if (
      options?.expectedSha256 &&
      !timingSafeHexMatch(options.expectedSha256, actualSha)
    ) {
      throw new ApprovalPayloadMismatchError(id);
    }
    return JSON.parse(serialized) as Record<string, unknown>;
  }

  /**
   * ~1s monotonic throttle for read-only expiry checks (list/count paths).
   * `decideApproval` / `consumeApprovalExecutionPayload` (via `getApproval`)
   * and direct `expireStaleApprovals` calls always run the full unthrottled
   * check so the 24h TTL is strictly enforced on every decision.
   */
  private expireStaleApprovalsThrottled(): void {
    const nowMs = Date.now();
    if (nowMs - this.lastExpireStaleApprovalsAtMs < 1000) {
      return;
    }
    this.lastExpireStaleApprovalsAtMs = nowMs;
    this.expireStaleApprovals();
  }

  /** Rejects pending approvals older than the TTL so stale requests can never be approved and run. */
  expireStaleApprovals(now: Date = new Date()): number {
    const cutoff = new Date(now.getTime() - this.approvalTtlMs).toISOString();
    const decidedAt = now.toISOString();
    const stale = this.stmt(
      `SELECT a.id, t.expires_at FROM approval_requests a
       LEFT JOIN mcp_tokens t ON t.id = a.token_id
       WHERE a.status = 'pending' AND (a.created_at <= ? OR t.expires_at <= ?)`,
    ).all(cutoff, decidedAt) as Array<{ id: string; expires_at: string | null }>;
    if (stale.length === 0) {
      return 0;
    }
    const expire = this.stmt(
      `UPDATE approval_requests
       SET status = 'rejected', decided_by = 'system', decision_note = ?, decided_at = ?
       WHERE id = ? AND status = 'pending'`,
    );
    const dropPayload = this.stmt(
      "DELETE FROM approval_execution_payloads WHERE approval_id = ?",
    );
    const expiredIds: string[] = [];
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      for (const { id, expires_at } of stale) {
        const note = expires_at && expires_at <= decidedAt
          ? APPROVAL_TOKEN_EXPIRED_NOTE
          : APPROVAL_EXPIRED_NOTE;
        if (!expire.run(note, decidedAt, id).changes) continue;
        dropPayload.run(id);
        expiredIds.push(id);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
    for (const id of expiredIds) {
      if (this.approvalListeners.has(id)) {
        const row = this.stmt(
          "SELECT * FROM approval_requests WHERE id = ?",
        ).get(id) as ApprovalRow | undefined;
        if (row) this.emitApprovalUpdated(this.mapApprovalRow(row));
      }
    }
    if (expiredIds.length > 0) {
      this.emitDataChanged("approvals");
    }
    return expiredIds.length;
  }

  countPendingApprovals(): number {
    this.expireStaleApprovalsThrottled();
    const row = this.stmt(
      "SELECT COUNT(*) AS cnt FROM approval_requests WHERE status = 'pending'",
    ).get() as { cnt: number };
    return Number(row.cnt);
  }

  private getApprovalRaw(id: string): ApprovalRequest | null {
    const row = this.stmt(`${APPROVAL_SELECT} WHERE a.id = ?`).get(
      id,
    ) as ApprovalRow | undefined;
    return row ? this.mapApprovalRow(row) : null;
  }

  getApproval(id: string): ApprovalRequest | null {
    this.expireStaleApprovals();
    return this.getApprovalRaw(id);
  }

  listApprovals(options?: {
    status?: ApprovalStatus;
    limit?: number;
  }): ApprovalRequest[] {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
    this.expireStaleApprovalsThrottled();
    const rows = options?.status
      ? (this.stmt(
          `${APPROVAL_SELECT} WHERE a.status = ? ORDER BY a.created_at DESC LIMIT ?`,
        ).all(options.status, limit) as unknown as ApprovalRow[])
      : (this.stmt(
          `${APPROVAL_SELECT} ORDER BY a.created_at DESC LIMIT ?`,
        ).all(limit) as unknown as ApprovalRow[]);
    return rows.map((row) => this.mapApprovalRow(row));
  }

  decideApproval(
    id: string,
    decision: "approved" | "rejected",
    decidedBy: string,
    note?: string,
    options?: { expectedPayloadSha256?: string },
  ): ApprovalRequest | null {
    const existing = this.getApproval(id);
    if (!existing) {
      return null;
    }
    if (!canScopeMutate(existing.tokenScope)) {
      throw new Error(
        "Read-only approval records cannot be approved or executed.",
      );
    }
    if (
      existing.status === "rejected" &&
      (existing.decisionNote === APPROVAL_EXPIRED_NOTE ||
        existing.decisionNote === APPROVAL_TOKEN_EXPIRED_NOTE)
    ) {
      throw new ApprovalExpiredError(id, existing.decisionNote === APPROVAL_TOKEN_EXPIRED_NOTE);
    }
    if (
      existing.status === "rejected" &&
      existing.decisionNote === APPROVAL_TOKEN_REVOKED_NOTE
    ) {
      throw new ApprovalTokenRevokedError(id);
    }
    if (existing.status !== "pending") {
      throw new Error(
        `Approval "${id}" is already "${existing.status}" and cannot be decided again.`,
      );
    }
    if (
      decision === "approved" &&
      existing.tokenId &&
      !this.isMcpTokenActive(existing.tokenId)
    ) {
      const now = new Date().toISOString();
      this.stmt(
        `UPDATE approval_requests
           SET status = 'rejected', decided_by = 'system', decision_note = ?, decided_at = ?
           WHERE id = ? AND status = 'pending'`,
      ).run(APPROVAL_TOKEN_REVOKED_NOTE, now, id);
      this.stmt(
        "DELETE FROM approval_execution_payloads WHERE approval_id = ?",
      ).run(id);
      throw new ApprovalTokenRevokedError(id);
    }
    if (decision === "approved" && options?.expectedPayloadSha256) {
      const recordedSha = this.getApprovalExecutionPayloadSha256(id);
      if (
        !recordedSha ||
        !timingSafeHexMatch(recordedSha, options.expectedPayloadSha256)
      ) {
        throw new ApprovalPayloadMismatchError(id);
      }
    }
    const now = new Date().toISOString();
    const safeNote = note ? redactSecrets(note).slice(0, 500) : null;
    this.withDurableSync(() => {
      this.stmt(
        `UPDATE approval_requests
           SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
           WHERE id = ? AND status = 'pending'`,
      ).run(decision, decidedBy, safeNote, now, id);
      if (decision === "rejected") {
        this.stmt(
          "DELETE FROM approval_execution_payloads WHERE approval_id = ?",
        ).run(id);
      }
    });
    const updated = this.getApprovalRaw(id);
    this.emitApprovalUpdated(updated);
    this.emitDataChanged("approvals");
    return updated;
  }

  /** Atomically claims an approved request for execution so it can never run twice. */
  claimApprovalForExecution(id: string, owner: string): ApprovalRequest | null {
    const existing = this.getApproval(id);
    if (!existing || existing.status !== "approved") {
      return null;
    }
    if (!canScopeMutate(existing.tokenScope)) {
      throw new Error("Read-only approval records cannot be executed.");
    }
    if (existing.tokenId && !this.isMcpTokenActive(existing.tokenId)) {
      this.stmt(
        "DELETE FROM approval_execution_payloads WHERE approval_id = ?",
      ).run(id);
      const token = this.stmt(
        "SELECT expires_at FROM mcp_tokens WHERE id = ? AND revoked_at IS NULL",
      ).get(existing.tokenId) as { expires_at: string | null } | undefined;
      if (token?.expires_at && token.expires_at <= new Date().toISOString()) {
        this.completeApprovalExecution(id, "failed", APPROVAL_TOKEN_EXPIRED_NOTE);
        throw new ApprovalExpiredError(id, true);
      }
      this.completeApprovalExecution(id, "failed", APPROVAL_TOKEN_REVOKED_NOTE);
      throw new ApprovalTokenRevokedError(id);
    }
    const res = this.withDurableSync(() =>
      this.stmt(
        `UPDATE approval_requests
           SET execution_owner = ?
           WHERE id = ? AND status = 'approved' AND execution_owner IS NULL`,
      ).run(owner, id),
    );
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.getApprovalRaw(id);
  }

  completeApprovalExecution(
    id: string,
    outcome: "executed" | "failed",
    resultSummary: string,
  ): ApprovalRequest | null {
    const now = new Date().toISOString();
    const existingApproval = this.getApprovalRaw(id);
    const appSecrets = existingApproval?.targetSlug
      ? this.getAppSecretValuesForScrubbing(existingApproval.targetSlug)
      : [];
    const safeSummary = scrubSecretValuesFromText(resultSummary, appSecrets).slice(0, 500);
    const res = this.stmt(
      `UPDATE approval_requests
         SET status = ?, result_summary = ?, executed_at = ?
         WHERE id = ?`,
    ).run(outcome, safeSummary, now, id);
    if (Number(res.changes) === 0) {
      return null;
    }
    const updated = this.getApprovalRaw(id);
    this.emitApprovalUpdated(updated);
    this.emitDataChanged("approvals");
    return updated;
  }

  private mapApprovalRow(row: ApprovalRow): ApprovalRequest {
    return {
      id: row.id,
      action: row.action,
      targetSlug: row.target_slug,
      summary: row.summary,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      requestedBy: row.requested_by,
      tokenId: row.token_id ?? null,
      tokenScope: row.token_scope,
      status: row.status,
      riskLevel: row.risk_level,
      decidedBy: row.decided_by,
      decisionNote: row.decision_note,
      resultSummary: row.result_summary,
      createdAt: row.created_at,
      decidedAt: row.decided_at,
      executedAt: row.executed_at,
      expiresAt:
        row.status === "pending"
          ? new Date(
              Math.min(
                Date.parse(row.created_at) + this.approvalTtlMs,
                row.token_expires_at ? Date.parse(row.token_expires_at) : Infinity,
              ),
            ).toISOString()
          : null,
    };
  }

  // ---------------------------------------------------------------------------
  // Audit Log (always redacts secrets before writing)
  // ---------------------------------------------------------------------------

  recordAudit(input: {
    actor: Actor;
    actorTokenId?: string | null;
    action: string;
    targetSlug?: string | null;
    summary: string;
    riskLevel?: RiskLevel;
  }): AuditEvent {
    const id = `aud_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const createdAt = new Date().toISOString();
    const note = input.actor === "user" ? this.auditNote() : null;
    const suffix = note ? ` (${note})` : "";
    const appSecrets = input.targetSlug
      ? this.getAppSecretValuesForScrubbing(input.targetSlug)
      : [];
    const safeSummary =
      scrubSecretValuesFromText(input.summary, appSecrets).slice(
        0,
        500 - suffix.length,
      ) + suffix;
    const event = AuditEventSchema.parse({
      id,
      actor: input.actor,
      actorTokenId: input.actorTokenId ?? null,
      action: input.action,
      targetSlug: input.targetSlug ?? null,
      summary: safeSummary,
      riskLevel: input.riskLevel ?? "low",
      createdAt,
    });

    this.stmt(
      `INSERT INTO audit_events (id, actor, actor_token_id, action, target_slug, summary, risk_level, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.id,
      event.actor,
      event.actorTokenId,
      event.action,
      event.targetSlug,
      event.summary,
      event.riskLevel,
      event.createdAt,
    );

    this.auditWriteCount++;
    if (this.auditWriteCount % 500 === 0) {
      // Bound only low-risk non-owner noise so agent floods can never push out
      // owner actions or medium/high-risk security events.
      this.stmt(
        `DELETE FROM audit_events
         WHERE actor != 'user'
           AND risk_level = 'low'
           AND rowid <= (
             SELECT rowid FROM audit_events
             WHERE actor != 'user' AND risk_level = 'low'
             ORDER BY rowid DESC LIMIT 1 OFFSET ?
           )`,
      ).run(25_000);
    }

    return event;
  }

  listAuditEvents(options?: {
    limit?: number;
    targetSlug?: string;
    allowedSlugs?: string[];
    query?: string;
  }): AuditEvent[] {
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
    const trimmedQuery = options?.query?.trim().toLowerCase() || "";
    const allowedSlugs =
      options?.allowedSlugs && options.allowedSlugs.length > 0
        ? options.allowedSlugs
        : null;
    if (options?.targetSlug && allowedSlugs && !allowedSlugs.includes(options.targetSlug)) {
      return [];
    }

    let rows: AuditRow[];
    if (trimmedQuery) {
      const escaped = trimmedQuery.replace(/[\\%_]/g, "\\$&");
      const pattern = `%${escaped}%`;
      if (options?.targetSlug) {
        rows = this.stmt(
          `SELECT * FROM audit_events
           WHERE target_slug = ?
             AND (unicode_lower(summary) LIKE ? ESCAPE '\\' OR unicode_lower(action) LIKE ? ESCAPE '\\' OR unicode_lower(COALESCE(target_slug, '')) LIKE ? ESCAPE '\\')
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        ).all(
          options.targetSlug,
          pattern,
          pattern,
          pattern,
          limit,
        ) as unknown as AuditRow[];
      } else if (allowedSlugs) {
        const placeholders = allowedSlugs.map(() => "?").join(", ");
        rows = this.db
          .prepare(
            `SELECT * FROM audit_events
             WHERE target_slug IN (${placeholders})
               AND (unicode_lower(summary) LIKE ? ESCAPE '\\' OR unicode_lower(action) LIKE ? ESCAPE '\\' OR unicode_lower(COALESCE(target_slug, '')) LIKE ? ESCAPE '\\')
             ORDER BY created_at DESC, rowid DESC LIMIT ?`,
          )
          .all(
            ...allowedSlugs,
            pattern,
            pattern,
            pattern,
            limit,
          ) as unknown as AuditRow[];
      } else {
        rows = this.stmt(
          `SELECT * FROM audit_events
           WHERE unicode_lower(summary) LIKE ? ESCAPE '\\'
              OR unicode_lower(action) LIKE ? ESCAPE '\\'
              OR unicode_lower(COALESCE(target_slug, '')) LIKE ? ESCAPE '\\'
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        ).all(pattern, pattern, pattern, limit) as unknown as AuditRow[];
      }
    } else if (options?.targetSlug) {
      rows = this.stmt(
        "SELECT * FROM audit_events WHERE target_slug = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      ).all(options.targetSlug, limit) as unknown as AuditRow[];
    } else if (allowedSlugs) {
      const placeholders = allowedSlugs.map(() => "?").join(", ");
      rows = this.db
        .prepare(
          `SELECT * FROM audit_events WHERE target_slug IN (${placeholders}) ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(...allowedSlugs, limit) as unknown as AuditRow[];
    } else {
      rows = this.stmt(
        "SELECT * FROM audit_events ORDER BY created_at DESC, rowid DESC LIMIT ?",
      ).all(limit) as unknown as AuditRow[];
    }

    return rows.map((row) => ({
      id: row.id,
      actor: row.actor,
      actorTokenId: row.actor_token_id ?? null,
      action: row.action,
      targetSlug: row.target_slug,
      summary: row.summary,
      riskLevel: row.risk_level,
      createdAt: row.created_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // Scoped MCP Tokens
  // ---------------------------------------------------------------------------

  createMcpToken(input: CreateMcpTokenInput): { record: McpTokenRecord; rawToken: string } {
    const id = `mcp_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const { rawToken, tokenHash, tokenPrefix } = generateMcpToken();
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const expiresAt = input.ttlHours == null
      ? null
      : new Date(nowMs + input.ttlHours * 3_600_000).toISOString();
    const allowedSlugs = Array.from(
      new Set((input.allowedSlugs ?? []).map((s) => validateAppSlug(s))),
    );
    const serverAccess = input.serverAccess ?? "main";

    this.db
      .prepare(
        `INSERT INTO mcp_tokens (id, name, scope, allowed_slugs_json, server_access_json, token_hash, token_prefix, created_at, expires_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        id,
        input.name.trim(),
        input.scope,
        JSON.stringify(allowedSlugs),
        JSON.stringify(serverAccess),
        typeof serverAccess === "string" || serverAccess.includes(MAIN_SERVER_ID)
          ? tokenHash
          : `${NOT_MAIN_HASH_PREFIX}${tokenHash}`,
        tokenPrefix,
        now,
        expiresAt,
      );

    const record = McpTokenRecordSchema.parse({
      id,
      name: input.name.trim(),
      scope: input.scope,
      allowedSlugs,
      serverAccess,
      tokenPrefix,
      createdAt: now,
      expiresAt,
      lastUsedAt: null,
      revokedAt: null,
    });

    return { record, rawToken };
  }

  countActiveMcpTokens(): number {
    const row = this.stmt(
      `SELECT COUNT(*) AS cnt FROM mcp_tokens WHERE origin IS NULL AND ${ACTIVE_TOKEN_SQL}`,
    ).get(new Date().toISOString()) as { cnt: number };
    return Number(row.cnt);
  }

  listMcpTokens(): McpTokenRecord[] {
    const rows = this.stmt(
      "SELECT * FROM mcp_tokens WHERE origin IS NULL ORDER BY created_at DESC",
    ).all() as unknown as McpTokenRow[];
    return rows.map((row) => this.mapMcpTokenRow(row));
  }

  /** Active passes created here, newest first. */
  listActiveMcpTokens(): McpTokenRecord[] {
    const rows = this.stmt(
      `SELECT * FROM mcp_tokens WHERE origin IS NULL AND ${ACTIVE_TOKEN_SQL} ORDER BY created_at DESC`,
    ).all(new Date().toISOString()) as unknown as McpTokenRow[];
    return rows.map((row) => this.mapMcpTokenRow(row));
  }

  private mapMcpTokenRow(row: McpTokenRow): McpTokenRecord {
    return {
      id: row.id,
      name: row.name,
      scope: row.scope,
      allowedSlugs: row.allowed_slugs_json
        ? (JSON.parse(row.allowed_slugs_json) as string[])
        : [],
      serverAccess: JSON.parse(row.server_access_json) as PassServerAccess,
      tokenPrefix: row.token_prefix,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
      revokedAt: row.revoked_at,
    };
  }

  /**
   * Saves a pass held by the main server so approvals, history, expiry and revocation work
   * here as for any pass. It has no usable token. The main server vouches for the pass on
   * every call, so a row revoked by an earlier `revokeMirroredPassesExcept` becomes active again.
   */
  upsertMirroredPass(pass: RelayPass): McpTokenRecord {
    const id = mirroredPassId(pass.id);
    const now = new Date().toISOString();
    const row = this.stmt(
      `INSERT INTO mcp_tokens (id, name, scope, allowed_slugs_json, origin, token_hash, token_prefix, created_at, expires_at, last_used_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, 'mirrored', ?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         scope = excluded.scope,
         allowed_slugs_json = excluded.allowed_slugs_json,
         expires_at = excluded.expires_at,
         last_used_at = excluded.last_used_at,
         revoked_at = NULL
       RETURNING *`,
    ).get(
      id,
      pass.name.slice(0, 80),
      pass.scope,
      JSON.stringify(pass.allowedSlugs.map((slug) => validateAppSlug(slug))),
      MIRRORED_PASS_ORIGIN,
      // Real hashes are plain hex, so no token can ever match this.
      `mirrored:${crypto.randomBytes(32).toString("hex")}`,
      now,
      pass.expiresAt,
      now,
    ) as unknown as McpTokenRow;
    return this.mapMcpTokenRow(row);
  }

  /** Revokes mirrored passes whose main-server id is not listed, with their waiting approvals. */
  revokeMirroredPassesExcept(activePassIds: readonly string[]): number {
    const keep = new Set(activePassIds.map(mirroredPassId));
    const rows = this.stmt(
      "SELECT id FROM mcp_tokens WHERE origin IS NOT NULL AND revoked_at IS NULL",
    ).all() as Array<{ id: string }>;
    return rows.filter(({ id }) => !keep.has(id) && this.revokePassRow(id)).length;
  }

  /**
   * Takes a removed server off every pass list and returns how many active passes changed.
   * A list that becomes empty covers nothing.
   */
  removeServerFromPasses(serverId: string): number {
    const rows = this.stmt(
      "SELECT id, server_access_json FROM mcp_tokens WHERE server_access_json LIKE '[%'",
    ).all() as Array<{ id: string; server_access_json: string }>;
    let changed = 0;
    for (const row of rows) {
      const ids = JSON.parse(row.server_access_json) as string[];
      if (!ids.includes(serverId)) continue;
      this.stmt("UPDATE mcp_tokens SET server_access_json = ? WHERE id = ?").run(
        JSON.stringify(ids.filter((id) => id !== serverId)),
        row.id,
      );
      if (this.isMcpTokenActive(row.id)) changed += 1;
    }
    return changed;
  }

  verifyMcpToken(rawToken: string): McpTokenRecord | null {
    const hash = hashMcpToken(rawToken);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const row = this.stmt(
      `SELECT * FROM mcp_tokens WHERE token_hash IN (?, ?) AND origin IS NULL AND ${ACTIVE_TOKEN_SQL}`,
    ).get(hash, `${NOT_MAIN_HASH_PREFIX}${hash}`, now) as McpTokenRow | undefined;
    if (!row) {
      return null;
    }
    const prevMs = row.last_used_at ? Date.parse(row.last_used_at) : Number.NaN;
    let lastUsedAt = row.last_used_at;
    if (!lastUsedAt || !Number.isFinite(prevMs) || nowMs - prevMs >= 30_000) {
      lastUsedAt = now;
      this.stmt("UPDATE mcp_tokens SET last_used_at = ? WHERE id = ?").run(
        lastUsedAt,
        row.id,
      );
    }

    return { ...this.mapMcpTokenRow(row), lastUsedAt };
  }

  isMcpTokenActive(id: string): boolean {
    return Boolean(this.stmt(
      `SELECT 1 FROM mcp_tokens WHERE id = ? AND ${ACTIVE_TOKEN_SQL}`,
    ).get(id, new Date().toISOString()));
  }

  /** Revokes a pass created here. Mirrored passes are only revoked by the main server. */
  revokeMcpToken(id: string): boolean {
    const isLocal = this.stmt("SELECT 1 FROM mcp_tokens WHERE id = ? AND origin IS NULL").get(id);
    return isLocal ? this.revokePassRow(id) : false;
  }

  private revokePassRow(id: string): boolean {
    const now = new Date().toISOString();
    const notifications: ApprovalRequest[] = [];
    let revoked = false;

    this.withDurableSync(() => {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        const res = this.stmt(
          `UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND ${ACTIVE_TOKEN_SQL}`,
        ).run(now, id, now);
        if (Number(res.changes) === 0) {
          this.db.exec("COMMIT;");
          return;
        }
        revoked = true;

        const pendingRows = this.stmt(
          "SELECT id, action, target_slug FROM approval_requests WHERE token_id = ? AND status = 'pending'",
        ).all(id) as Array<{
          id: string;
          action: ApprovalActionType;
          target_slug: string | null;
        }>;

        if (pendingRows.length > 0) {
          const rejectStmt = this.stmt(
            `UPDATE approval_requests
             SET status = 'rejected', decided_by = 'system', decision_note = ?, decided_at = ?
             WHERE id = ? AND status = 'pending'`,
          );
          const dropPayloadStmt = this.stmt(
            "DELETE FROM approval_execution_payloads WHERE approval_id = ?",
          );
          for (const row of pendingRows) {
            rejectStmt.run(APPROVAL_TOKEN_REVOKED_NOTE, now, row.id);
            dropPayloadStmt.run(row.id);
            if (this.approvalListeners.has(row.id)) {
              const updatedRow = this.stmt(
                "SELECT * FROM approval_requests WHERE id = ?",
              ).get(row.id) as ApprovalRow | undefined;
              if (updatedRow) {
                notifications.push(this.mapApprovalRow(updatedRow));
              }
            }
            this.recordAudit({
              actor: "system",
              actorTokenId: id,
              action: "approval.cancelled_token_revoked",
              targetSlug: row.target_slug,
              summary: `Cancelled pending ${row.action} (${row.id}): AI pass was revoked`,
              riskLevel: "medium",
            });
          }
        }

        for (const task of this.tasks.switchOffUnreviewed(
          id,
          TASK_PASS_REVOKED_NOTE,
          Date.parse(now),
        )) {
          this.recordAudit({
            actor: "system",
            actorTokenId: id,
            action: "task.switched_off_pass_revoked",
            targetSlug: task.slug,
            summary: `Switched off the task "${task.name}" of "${task.slug}": the AI pass that saved it was revoked, and you had not looked at the task yet`,
            riskLevel: "medium",
          });
        }

        this.db.exec("COMMIT;");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    });

    if (!revoked) {
      return false;
    }

    // Notify approval listeners strictly AFTER commit
    for (const approval of notifications) {
      this.emitApprovalUpdated(approval);
    }
    this.emitDataChanged("approvals");

    return revoked;
  }

  // ---------------------------------------------------------------------------
  // 2-Step First-Boot Setup & Admin Passphrase
  // ---------------------------------------------------------------------------

  getSetting<T>(key: string): T | null {
    const row = this.stmt(
      "SELECT value_json FROM system_settings WHERE key = ?",
    ).get(key) as { value_json: string } | undefined;
    if (!row) {
      return null;
    }
    return JSON.parse(row.value_json) as T;
  }

  setSetting(key: string, value: unknown): void {
    const now = new Date().toISOString();
    this.stmt(
      `INSERT INTO system_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(key, JSON.stringify(value), now);
    if (key === "setup_state") {
      this.setupStateCache = null;
    }
  }

  getSetupState(): SetupState {
    const dataVersion = this.getDataVersion();
    if (
      this.setupStateCache &&
      this.setupStateCache.dataVersion === dataVersion
    ) {
      return { ...this.setupStateCache.value };
    }
    const row = this.stmt(
      "SELECT value_json FROM system_settings WHERE key = 'setup_state'",
    ).get() as { value_json: string } | undefined;
    const parsed = row
      ? SetupStateSchema.parse(JSON.parse(row.value_json))
      : { ...DEFAULT_SETUP_STATE };
    this.setupStateCache = { dataVersion, value: parsed };
    return { ...parsed };
  }

  updateSetupState(patch: Partial<SetupState>): SetupState {
    const current = this.getSetupState();
    const nextDomain =
      patch.domain === undefined
        ? current.domain
        : patch.domain === null
          ? null
          : validateDomain(patch.domain);
    const nextAppsBaseDomain =
      patch.appsBaseDomain === undefined
        ? current.appsBaseDomain
        : patch.appsBaseDomain === null
          ? null
          : validateDomain(patch.appsBaseDomain);
    const nextTailscaleDomain =
      patch.tailscaleDomain === undefined
        ? current.tailscaleDomain
        : patch.tailscaleDomain === null
          ? null
          : validateDomain(patch.tailscaleDomain);
    const next = SetupStateSchema.parse({
      ...current,
      ...patch,
      domain: nextDomain,
      appsBaseDomain: nextAppsBaseDomain,
      tailscaleDomain: nextTailscaleDomain,
    });
    const now = new Date().toISOString();
    this.stmt(
      `INSERT INTO system_settings (key, value_json, updated_at)
       VALUES ('setup_state', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(JSON.stringify(next), now);
    this.setupStateCache = { dataVersion: this.getDataVersion(), value: next };
    return { ...next };
  }

  setAdminPassphrase(passphrase: string): void {
    if (passphrase.length < 8) {
      throw new Error("Admin passphrase must be at least 8 characters.");
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const derived = crypto.scryptSync(passphrase, salt, 64).toString("hex");
    this.saveAdminPassphraseHash(salt, derived);
  }

  async setAdminPassphraseAsync(passphrase: string): Promise<void> {
    if (passphrase.length < 8) {
      throw new Error("Admin passphrase must be at least 8 characters.");
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const derived = (await scryptAsync(passphrase, salt, 64)).toString("hex");
    this.saveAdminPassphraseHash(salt, derived);
  }

  private saveAdminPassphraseHash(salt: string, hash: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO system_settings (key, value_json, updated_at)
         VALUES ('admin_passphrase', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify({ salt, hash }), now);
  }

  private getStoredAdminPassphrase(): { salt: string; hash: string } | null {
    const row = this.stmt(
      "SELECT value_json FROM system_settings WHERE key = 'admin_passphrase'",
    ).get() as { value_json: string } | undefined;
    if (!row) {
      return null;
    }
    return JSON.parse(row.value_json) as { salt: string; hash: string };
  }

  verifyAdminPassphrase(passphrase: string): boolean {
    const parsed = this.getStoredAdminPassphrase();
    if (!parsed) {
      return false;
    }
    const candidate = crypto.scryptSync(passphrase, parsed.salt, 64);
    const stored = Buffer.from(parsed.hash, "hex");
    if (candidate.length !== stored.length) {
      return false;
    }
    return crypto.timingSafeEqual(candidate, stored);
  }

  async verifyAdminPassphraseAsync(passphrase: string): Promise<boolean> {
    const parsed = this.getStoredAdminPassphrase();
    if (!parsed) {
      return false;
    }
    const candidate = await scryptAsync(passphrase, parsed.salt, 64);
    const current = this.getStoredAdminPassphrase();
    if (
      !current ||
      current.salt !== parsed.salt ||
      current.hash !== parsed.hash
    ) {
      return false;
    }
    const stored = Buffer.from(current.hash, "hex");
    if (candidate.length !== stored.length) {
      return false;
    }
    return crypto.timingSafeEqual(candidate, stored);
  }

  // ---------------------------------------------------------------------------
  // Private GitHub Credentials (encrypted at rest, never returned to callers)
  // ---------------------------------------------------------------------------

  private mapGitCredentialRow(row: GitCredentialRow): GitCredentialRecord {
    return {
      id: row.id,
      provider: row.provider,
      label: row.label,
      accountLogin: row.account_login ?? null,
      tokenHint: row.token_hint,
      isDefault: row.is_default !== 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastUsedAt: row.last_used_at ?? null,
    };
  }

  /** Saves a GitHub token. A token that is already saved is updated instead of added twice. */
  createGitCredential(input: {
    provider?: GitProvider | undefined;
    label: string;
    token: string;
    accountLogin?: string | null | undefined;
    isDefault?: boolean | undefined;
  }): GitCredentialRecord {
    const provider: GitProvider = input.provider ?? "github";
    const safeToken = validateGitAccessToken(input.token);
    const label = input.label.trim().slice(0, 80);
    if (!label) {
      throw new Error("GitHub credential label cannot be empty.");
    }
    const accountLogin = input.accountLogin?.trim()
      ? input.accountLogin.trim().slice(0, 100)
      : null;
    const saved = this.findGitCredentialByToken(safeToken);
    if (saved) {
      this.updateGitCredentialMeta(saved.id, {
        label,
        ...(accountLogin ? { accountLogin } : {}),
      });
      return input.isDefault === true
        ? this.setDefaultGitCredential(saved.id)!
        : this.getGitCredential(saved.id)!;
    }
    const id = `ghc_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const tokenEnc = encryptValue(safeToken, this.encryptionKey);
    const tokenHint = formatGitTokenHint(safeToken);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existingCountRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM git_credentials")
        .get() as { cnt: number };
      const shouldBeDefault =
        Number(existingCountRow.cnt) === 0 || input.isDefault === true;
      if (shouldBeDefault) {
        this.db.prepare("UPDATE git_credentials SET is_default = 0").run();
      }
      this.db
        .prepare(
          `INSERT INTO git_credentials (
            id, provider, label, account_login, token_enc, token_hint,
            is_default, created_at, updated_at, last_used_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          id,
          provider,
          label,
          accountLogin,
          tokenEnc,
          tokenHint,
          shouldBeDefault ? 1 : 0,
          now,
          now,
        );
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    return this.getGitCredential(id)!;
  }

  private findGitCredentialByToken(token: string): GitCredentialRecord | null {
    // The hint narrows it down, so normally at most one token is decrypted.
    const rows = this.stmt("SELECT * FROM git_credentials WHERE token_hint = ?").all(
      formatGitTokenHint(token),
    ) as unknown as GitCredentialRow[];
    const row = rows.find((r) => {
      try {
        return decryptValue(r.token_enc, this.encryptionKey) === token;
      } catch {
        return false; // Unreadable after a key change; it must not block saving the token again.
      }
    });
    return row ? this.mapGitCredentialRow(row) : null;
  }

  hasGitCredentials(): boolean {
    const row = this.stmt("SELECT 1 AS ok FROM git_credentials LIMIT 1").get() as
      | { ok: number }
      | undefined;
    return row !== undefined;
  }

  listGitCredentials(): GitCredentialRecord[] {
    const rows = this.stmt(
      "SELECT * FROM git_credentials ORDER BY is_default DESC, created_at DESC",
    ).all() as unknown as GitCredentialRow[];
    return rows.map((row) => this.mapGitCredentialRow(row));
  }

  getGitCredential(id: string): GitCredentialRecord | null {
    const row = this.stmt("SELECT * FROM git_credentials WHERE id = ?").get(
      id,
    ) as GitCredentialRow | undefined;
    return row ? this.mapGitCredentialRow(row) : null;
  }

  getDefaultGitCredential(): GitCredentialRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM git_credentials ORDER BY is_default DESC, created_at DESC LIMIT 1",
      )
      .get() as GitCredentialRow | undefined;
    return row ? this.mapGitCredentialRow(row) : null;
  }

  /** Internal runtime helper: decrypts a saved GitHub token strictly for bridge/API requests. */
  getGitCredentialSecretForRuntime(
    id: string,
  ): { record: GitCredentialRecord; token: string } | null {
    const row = this.db
      .prepare("SELECT * FROM git_credentials WHERE id = ?")
      .get(id) as GitCredentialRow | undefined;
    if (!row) {
      return null;
    }
    return {
      record: this.mapGitCredentialRow(row),
      token: decryptValue(row.token_enc, this.encryptionKey),
    };
  }

  touchGitCredentialLastUsed(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE git_credentials SET last_used_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(now, now, id);
  }

  setDefaultGitCredential(id: string): GitCredentialRecord | null {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .prepare("SELECT id FROM git_credentials WHERE id = ?")
        .get(id) as { id: string } | undefined;
      if (!existing) {
        this.db.exec("ROLLBACK;");
        return null;
      }
      this.db.prepare("UPDATE git_credentials SET is_default = 0").run();
      this.db
        .prepare(
          "UPDATE git_credentials SET is_default = 1, updated_at = ? WHERE id = ?",
        )
        .run(now, id);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
    return this.getGitCredential(id);
  }

  updateGitCredentialMeta(
    id: string,
    patch: { label?: string | undefined; accountLogin?: string | null | undefined },
  ): GitCredentialRecord | null {
    const existing = this.getGitCredential(id);
    if (!existing) {
      return null;
    }
    const now = new Date().toISOString();
    const nextLabel =
      patch.label !== undefined
        ? patch.label.trim().slice(0, 80) || existing.label
        : existing.label;
    const nextAccountLogin =
      patch.accountLogin !== undefined
        ? patch.accountLogin?.trim()
          ? patch.accountLogin.trim().slice(0, 100)
          : null
        : existing.accountLogin;
    this.db
      .prepare(
        "UPDATE git_credentials SET label = ?, account_login = ?, updated_at = ? WHERE id = ?",
      )
      .run(nextLabel, nextAccountLogin, now, id);
    return this.getGitCredential(id);
  }

  deleteGitCredential(id: string): boolean {
    let deleted = false;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .prepare("SELECT is_default FROM git_credentials WHERE id = ?")
        .get(id) as { is_default: number } | undefined;
      if (!existing) {
        this.db.exec("ROLLBACK;");
        return false;
      }
      const res = this.db
        .prepare("DELETE FROM git_credentials WHERE id = ?")
        .run(id);
      deleted = Number(res.changes) > 0;
      this.db
        .prepare(
          "UPDATE apps SET git_credential_id = NULL WHERE git_credential_id = ?",
        )
        .run(id);
      if (deleted && existing.is_default !== 0) {
        const nextRow = this.db
          .prepare(
            "SELECT id FROM git_credentials ORDER BY created_at DESC LIMIT 1",
          )
          .get() as { id: string } | undefined;
        if (nextRow) {
          this.db
            .prepare(
              "UPDATE git_credentials SET is_default = 1, updated_at = ? WHERE id = ?",
            )
            .run(new Date().toISOString(), nextRow.id);
        }
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
    return deleted;
  }

  // ---------------------------------------------------------------------------
  // Session Versioning (invalidates older cookies on password change / logout all)
  // ---------------------------------------------------------------------------

  getSessionVersion(): number {
    // Memoize against PRAGMA data_version so cross-connection bumps invalidate
    // the memo automatically; bumpSessionVersion() also clears it explicitly
    // so logout-all and password changes take effect instantly in-process.
    const dataVersion = this.getDataVersion();
    if (
      this.sessionVersionMemo &&
      this.sessionVersionMemo.dataVersion === dataVersion
    ) {
      return this.sessionVersionMemo.value;
    }
    const stored = this.getSetting<{ version?: unknown }>("session_version");
    const ver = stored?.version;
    const value =
      typeof ver === "number" && Number.isInteger(ver) && ver >= 1
        ? ver
        : 1;
    this.sessionVersionMemo = { dataVersion, value };
    return value;
  }

  bumpSessionVersion(): number {
    let nextVersion = 2;
    this.withDurableSync(() => {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        const current = this.getSessionVersion();
        nextVersion = Math.max(1, current) + 1;
        const now = new Date().toISOString();
        this.stmt(
          `INSERT INTO system_settings (key, value_json, updated_at)
           VALUES ('session_version', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).run(JSON.stringify({ version: nextVersion }), now);
        this.db.exec("COMMIT;");
      } catch (err) {
        this.db.exec("ROLLBACK;");
        throw err;
      }
    });
    this.sessionVersionMemo = null;
    return nextVersion;
  }

  // ---------------------------------------------------------------------------
  // Two-Factor Authentication (TOTP + One-Time Recovery Codes)
  // ---------------------------------------------------------------------------

  private readRawTwoFactorRecord(): {
    enabled: boolean;
    secretEnc: string | null;
    recoveryCodeHashes: string[];
    lastUsedStep: number | null;
    enabledAt: string | null;
    pendingSecretEnc: string | null;
    pendingCreatedAt: string | null;
  } {
    const raw = this.getSetting<{
      enabled?: unknown;
      secretEnc?: unknown;
      recoveryCodeHashes?: unknown;
      lastUsedStep?: unknown;
      enabledAt?: unknown;
      pendingSecretEnc?: unknown;
      pendingCreatedAt?: unknown;
    }>("owner_totp_v1");
    return {
      enabled: raw?.enabled === true && typeof raw.secretEnc === "string" && raw.secretEnc.length > 0,
      secretEnc: typeof raw?.secretEnc === "string" ? raw.secretEnc : null,
      recoveryCodeHashes: Array.isArray(raw?.recoveryCodeHashes)
        ? raw.recoveryCodeHashes.filter((v): v is string => typeof v === "string")
        : [],
      lastUsedStep:
        typeof raw?.lastUsedStep === "number" && Number.isInteger(raw.lastUsedStep)
          ? raw.lastUsedStep
          : null,
      enabledAt: typeof raw?.enabledAt === "string" ? raw.enabledAt : null,
      pendingSecretEnc:
        typeof raw?.pendingSecretEnc === "string" ? raw.pendingSecretEnc : null,
      pendingCreatedAt:
        typeof raw?.pendingCreatedAt === "string" ? raw.pendingCreatedAt : null,
    };
  }

  getTwoFactorStatus(): {
    enabled: boolean;
    enabledAt: string | null;
    recoveryCodesRemaining: number;
  } {
    const rec = this.readRawTwoFactorRecord();
    return {
      enabled: rec.enabled,
      enabledAt: rec.enabled ? rec.enabledAt : null,
      recoveryCodesRemaining: rec.enabled ? rec.recoveryCodeHashes.length : 0,
    };
  }

  beginTwoFactorSetup(secretBase32: string): void {
    const rec = this.readRawTwoFactorRecord();
    if (rec.enabled) {
      throw new Error("Two-factor authentication is already enabled.");
    }
    this.setSetting("owner_totp_v1", {
      enabled: false,
      secretEnc: null,
      recoveryCodeHashes: [],
      lastUsedStep: null,
      enabledAt: null,
      pendingSecretEnc: encryptValue(secretBase32, this.encryptionKey),
      pendingCreatedAt: new Date().toISOString(),
    });
  }

  getPendingTwoFactorSecret(maxAgeMs = 30 * 60 * 1000): string | null {
    const rec = this.readRawTwoFactorRecord();
    if (rec.enabled || !rec.pendingSecretEnc || !rec.pendingCreatedAt) {
      return null;
    }
    const createdMs = Date.parse(rec.pendingCreatedAt);
    if (!Number.isFinite(createdMs) || Date.now() - createdMs > maxAgeMs) {
      return null;
    }
    return decryptValue(rec.pendingSecretEnc, this.encryptionKey);
  }

  enableTwoFactor(
    secretBase32: string,
    recoveryCodeHashes: string[],
    initialStep: number,
  ): { enabled: boolean; enabledAt: string | null; recoveryCodesRemaining: number } {
    const now = new Date().toISOString();
    this.setSetting("owner_totp_v1", {
      enabled: true,
      secretEnc: encryptValue(secretBase32, this.encryptionKey),
      recoveryCodeHashes,
      lastUsedStep: initialStep,
      enabledAt: now,
      pendingSecretEnc: null,
      pendingCreatedAt: null,
    });
    return {
      enabled: true,
      enabledAt: now,
      recoveryCodesRemaining: recoveryCodeHashes.length,
    };
  }

  verifyTwoFactorCode(
    rawCode: string,
    options?: { allowRecoveryCode?: boolean; timestampMs?: number },
  ): {
    valid: boolean;
    usedRecoveryCode: boolean;
    recoveryCodesRemaining: number;
  } {
    const rec = this.readRawTwoFactorRecord();
    if (!rec.enabled || !rec.secretEnc) {
      return { valid: false, usedRecoveryCode: false, recoveryCodesRemaining: 0 };
    }
    const secret = decryptValue(rec.secretEnc, this.encryptionKey);
    const totpCheck = verifyTotpCode(secret, rawCode, {
      timestampMs: options?.timestampMs,
      lastUsedStep: rec.lastUsedStep,
    });
    if (totpCheck.valid && totpCheck.matchedStep !== null) {
      this.setSetting("owner_totp_v1", {
        ...rec,
        lastUsedStep: totpCheck.matchedStep,
      });
      return {
        valid: true,
        usedRecoveryCode: false,
        recoveryCodesRemaining: rec.recoveryCodeHashes.length,
      };
    }

    if (options?.allowRecoveryCode !== false) {
      const matchedIdx = verifyRecoveryCode(rawCode, rec.recoveryCodeHashes);
      if (matchedIdx !== -1) {
        const remaining = rec.recoveryCodeHashes.filter((_, idx) => idx !== matchedIdx);
        this.setSetting("owner_totp_v1", {
          ...rec,
          recoveryCodeHashes: remaining,
        });
        return {
          valid: true,
          usedRecoveryCode: true,
          recoveryCodesRemaining: remaining.length,
        };
      }
    }

    return {
      valid: false,
      usedRecoveryCode: false,
      recoveryCodesRemaining: rec.recoveryCodeHashes.length,
    };
  }

  replaceTwoFactorRecoveryCodes(recoveryCodeHashes: string[]): {
    enabled: boolean;
    enabledAt: string | null;
    recoveryCodesRemaining: number;
  } {
    const rec = this.readRawTwoFactorRecord();
    if (!rec.enabled || !rec.secretEnc) {
      throw new Error("Two-factor authentication is not enabled.");
    }
    this.setSetting("owner_totp_v1", {
      ...rec,
      recoveryCodeHashes,
    });
    return {
      enabled: true,
      enabledAt: rec.enabledAt,
      recoveryCodesRemaining: recoveryCodeHashes.length,
    };
  }

  disableTwoFactor(): void {
    this.db.prepare("DELETE FROM system_settings WHERE key = 'owner_totp_v1'").run();
  }

  // ---------------------------------------------------------------------------
  // App Webhooks & Rollback Metadata
  // ---------------------------------------------------------------------------

  enableAppWebhook(slug: string): { app: AppRecord; rawSecret: string } {
    const safeSlug = validateAppSlug(slug);
    const existing = this.getApp(safeSlug);
    if (!existing) {
      throw new Error(`App "${safeSlug}" not found.`);
    }
    if (existing.sourceType !== "git") {
      throw new Error(
        `App "${safeSlug}" uses a Docker image and does not support GitHub push webhooks.`,
      );
    }
    const rawSecret = `whsec_${crypto.randomBytes(24).toString("hex")}`;
    const secretEnc = encryptValue(rawSecret, this.encryptionKey);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE apps
         SET webhook_enabled = 1, webhook_secret_enc = ?, updated_at = ?
         WHERE slug = ?`,
      )
      .run(secretEnc, now, safeSlug);
    return { app: this.getApp(safeSlug)!, rawSecret };
  }

  disableAppWebhook(slug: string): AppRecord | null {
    const safeSlug = validateAppSlug(slug);
    const existing = this.getApp(safeSlug);
    if (!existing) {
      return null;
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE apps
         SET webhook_enabled = 0, webhook_secret_enc = NULL, updated_at = ?
         WHERE slug = ?`,
      )
      .run(now, safeSlug);
    return this.getApp(safeSlug);
  }

  /** Internal runtime helper: decrypts webhook secret strictly for HMAC-SHA256 verification. */
  getAppWebhookSecretForRuntime(slug: string): string | null {
    const safeSlug = validateAppSlug(slug);
    const row = this.db
      .prepare(
        "SELECT webhook_enabled, webhook_secret_enc FROM apps WHERE slug = ?",
      )
      .get(safeSlug) as
      | { webhook_enabled: number; webhook_secret_enc: string | null }
      | undefined;
    if (!row || row.webhook_enabled === 0 || !row.webhook_secret_enc) {
      return null;
    }
    return decryptValue(row.webhook_secret_enc, this.encryptionKey);
  }

  touchAppWebhookTriggered(slug: string): void {
    const safeSlug = validateAppSlug(slug);
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE apps SET webhook_last_triggered_at = ?, updated_at = ? WHERE slug = ?",
      )
      .run(now, now, safeSlug);
  }

  updateAppRollbackState(
    slug: string,
    patch: {
      previousCommitSha?: string | null;
      previousImage?: string | null;
      rollbackAvailable?: boolean;
    },
  ): AppRecord | null {
    const safeSlug = validateAppSlug(slug);
    const existing = this.getApp(safeSlug);
    if (!existing) {
      return null;
    }
    const nextPrevSha =
      patch.previousCommitSha !== undefined
        ? patch.previousCommitSha
        : existing.previousCommitSha;
    const nextPrevImage =
      patch.previousImage !== undefined
        ? patch.previousImage
        : existing.previousImage;
    const nextAvailable =
      patch.rollbackAvailable !== undefined
        ? patch.rollbackAvailable
        : existing.rollbackAvailable;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE apps
         SET previous_commit_sha = ?, previous_image = ?, rollback_available = ?, updated_at = ?
         WHERE slug = ?`,
      )
      .run(nextPrevSha, nextPrevImage, nextAvailable ? 1 : 0, now, safeSlug);
    return this.getApp(safeSlug);
  }

  // ---------------------------------------------------------------------------
  // Encrypted Alert / Notification Settings
  // ---------------------------------------------------------------------------

  private readStoredNotificationSettings(): {
    enabled: boolean;
    channel: NotificationChannel;
    webhookUrlEnc: string | null;
    webhookHint: string | null;
    telegramBotTokenEnc: string | null;
    telegramHint: string | null;
    telegramChatId: string | null;
    notifyOnApproval: boolean;
    notifyOnAppDown: boolean;
    notifyOnDeployFailure: boolean;
    notifyOnTaskFailure: boolean;
    lastSentAt: string | null;
    lastError: string | null;
  } {
    const raw = this.getSetting<Record<string, unknown>>("notification_settings");
    if (!raw || typeof raw !== "object") {
      return {
        enabled: false,
        channel: "none",
        webhookUrlEnc: null,
        webhookHint: null,
        telegramBotTokenEnc: null,
        telegramHint: null,
        telegramChatId: null,
        notifyOnApproval: true,
        notifyOnAppDown: true,
        notifyOnDeployFailure: true,
        notifyOnTaskFailure: true,
        lastSentAt: null,
        lastError: null,
      };
    }
    const channelParsed = NotificationChannelSchema.safeParse(raw.channel);
    return {
      enabled: Boolean(raw.enabled),
      channel: channelParsed.success ? channelParsed.data : "none",
      webhookUrlEnc:
        typeof raw.webhookUrlEnc === "string" ? raw.webhookUrlEnc : null,
      webhookHint: typeof raw.webhookHint === "string" ? raw.webhookHint : null,
      telegramBotTokenEnc:
        typeof raw.telegramBotTokenEnc === "string"
          ? raw.telegramBotTokenEnc
          : null,
      telegramHint:
        typeof raw.telegramHint === "string" ? raw.telegramHint : null,
      telegramChatId:
        typeof raw.telegramChatId === "string" ? raw.telegramChatId : null,
      notifyOnApproval:
        typeof raw.notifyOnApproval === "boolean" ? raw.notifyOnApproval : true,
      notifyOnAppDown:
        typeof raw.notifyOnAppDown === "boolean" ? raw.notifyOnAppDown : true,
      notifyOnDeployFailure:
        typeof raw.notifyOnDeployFailure === "boolean"
          ? raw.notifyOnDeployFailure
          : true,
      notifyOnTaskFailure:
        typeof raw.notifyOnTaskFailure === "boolean"
          ? raw.notifyOnTaskFailure
          : true,
      lastSentAt: typeof raw.lastSentAt === "string" ? raw.lastSentAt : null,
      lastError: typeof raw.lastError === "string" ? raw.lastError : null,
    };
  }

  private formatWebhookHint(url: string): string {
    try {
      const u = new URL(url);
      const tail = u.pathname.replace(/\/+$/, "").slice(-4);
      return `${u.origin}/...••••${tail || ""}`;
    } catch {
      return "https://...••••";
    }
  }

  private formatTelegramTokenHint(token: string): string {
    const last4 = token.trim().slice(-4);
    return `bot••••${last4}`;
  }

  getNotificationSettings(): NotificationSettings {
    const stored = this.readStoredNotificationSettings();
    const isTelegram = stored.channel === "telegram";
    const isWebhook =
      stored.channel === "discord" ||
      stored.channel === "slack" ||
      stored.channel === "webhook";
    const hasTargetSecret = isTelegram
      ? Boolean(stored.telegramBotTokenEnc && stored.telegramChatId)
      : isWebhook
        ? Boolean(stored.webhookUrlEnc)
        : false;
    const targetHint = isTelegram
      ? stored.telegramHint
      : isWebhook
        ? stored.webhookHint
        : null;
    return NotificationSettingsSchema.parse({
      enabled: stored.enabled,
      channel: stored.channel,
      hasTargetSecret,
      targetHint,
      telegramChatId: stored.telegramChatId,
      notifyOnApproval: stored.notifyOnApproval,
      notifyOnAppDown: stored.notifyOnAppDown,
      notifyOnDeployFailure: stored.notifyOnDeployFailure,
      notifyOnTaskFailure: stored.notifyOnTaskFailure,
      lastSentAt: stored.lastSentAt,
      lastError: stored.lastError,
    });
  }

  /** Internal runtime helper: decrypts webhook URL or Telegram bot token for outbound delivery. */
  getNotificationConfigForRuntime(): NotificationRuntimeConfig {
    const stored = this.readStoredNotificationSettings();
    return {
      enabled: stored.enabled,
      channel: stored.channel,
      webhookUrl: stored.webhookUrlEnc
        ? decryptValue(stored.webhookUrlEnc, this.encryptionKey)
        : null,
      telegramBotToken: stored.telegramBotTokenEnc
        ? decryptValue(stored.telegramBotTokenEnc, this.encryptionKey)
        : null,
      telegramChatId: stored.telegramChatId,
      notifyOnApproval: stored.notifyOnApproval,
      notifyOnAppDown: stored.notifyOnAppDown,
      notifyOnDeployFailure: stored.notifyOnDeployFailure,
      notifyOnTaskFailure: stored.notifyOnTaskFailure,
    };
  }

  updateNotificationSettings(input: {
    enabled?: boolean;
    channel?: NotificationChannel;
    webhookUrl?: string | null;
    telegramBotToken?: string | null;
    telegramChatId?: string | null;
    notifyOnApproval?: boolean;
    notifyOnAppDown?: boolean;
    notifyOnDeployFailure?: boolean;
    notifyOnTaskFailure?: boolean;
  }): NotificationSettings {
    const current = this.readStoredNotificationSettings();
    const nextChannel = input.channel ?? current.channel;
    const nextEnabled =
      nextChannel === "none" ? false : (input.enabled ?? current.enabled);

    let nextWebhookUrlEnc = current.webhookUrlEnc;
    let nextWebhookHint = current.webhookHint;
    if (input.webhookUrl !== undefined) {
      const cleaned = input.webhookUrl?.trim() ?? "";
      if (!cleaned) {
        nextWebhookUrlEnc = null;
        nextWebhookHint = null;
      } else {
        nextWebhookUrlEnc = encryptValue(cleaned, this.encryptionKey);
        nextWebhookHint = this.formatWebhookHint(cleaned);
      }
    }

    let nextTelegramBotTokenEnc = current.telegramBotTokenEnc;
    let nextTelegramHint = current.telegramHint;
    if (input.telegramBotToken !== undefined) {
      const cleaned = input.telegramBotToken?.trim() ?? "";
      if (!cleaned) {
        nextTelegramBotTokenEnc = null;
        nextTelegramHint = null;
      } else {
        nextTelegramBotTokenEnc = encryptValue(cleaned, this.encryptionKey);
        nextTelegramHint = this.formatTelegramTokenHint(cleaned);
      }
    }

    const nextTelegramChatId =
      input.telegramChatId === undefined
        ? current.telegramChatId
        : input.telegramChatId?.trim() || null;

    this.setSetting("notification_settings", {
      enabled: nextEnabled,
      channel: nextChannel,
      webhookUrlEnc: nextWebhookUrlEnc,
      webhookHint: nextWebhookHint,
      telegramBotTokenEnc: nextTelegramBotTokenEnc,
      telegramHint: nextTelegramHint,
      telegramChatId: nextTelegramChatId,
      notifyOnApproval: input.notifyOnApproval ?? current.notifyOnApproval,
      notifyOnAppDown: input.notifyOnAppDown ?? current.notifyOnAppDown,
      notifyOnDeployFailure:
        input.notifyOnDeployFailure ?? current.notifyOnDeployFailure,
      notifyOnTaskFailure:
        input.notifyOnTaskFailure ?? current.notifyOnTaskFailure,
      lastSentAt: current.lastSentAt,
      lastError: null,
    });
    return this.getNotificationSettings();
  }

  recordNotificationDelivery(ok: boolean, error?: string | null): void {
    const current = this.readStoredNotificationSettings();
    const now = new Date().toISOString();
    this.setSetting("notification_settings", {
      ...current,
      lastSentAt: ok ? now : current.lastSentAt,
      lastError: ok
        ? null
        : error
          ? redactSecrets(error).slice(0, 300)
          : "Notification delivery failed.",
    });
  }

  // ---------------------------------------------------------------------------
  // Persistent Host Telemetry History
  // ---------------------------------------------------------------------------

  recordTelemetrySample(sample: TelemetrySample): void {
    const parsed = TelemetrySampleSchema.parse(sample);
    this.stmt(
      `INSERT OR REPLACE INTO telemetry_samples (
          collected_at,
          cpu_percent, cpu_user_percent, cpu_system_percent, cpu_iowait_percent, cpu_steal_percent,
          load_1m, load_5m, load_15m,
          memory_used_mb, memory_total_mb, memory_percent,
          swap_used_mb, swap_total_mb, swap_percent,
          disk_used_gb, disk_total_gb, disk_percent,
          disk_read_kbps, disk_write_kbps, net_rx_kbps, net_tx_kbps,
          psi_cpu_some10, psi_memory_some10, psi_io_some10
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )`,
    ).run(
        parsed.collectedAt,
        parsed.cpuPercent,
        parsed.cpuUserPercent,
        parsed.cpuSystemPercent,
        parsed.cpuIowaitPercent,
        parsed.cpuStealPercent,
        parsed.load1m,
        parsed.load5m,
        parsed.load15m,
        parsed.memoryUsedMb,
        parsed.memoryTotalMb,
        parsed.memoryPercent,
        parsed.swapUsedMb,
        parsed.swapTotalMb,
        parsed.swapPercent,
        parsed.diskUsedGb,
        parsed.diskTotalGb,
        parsed.diskPercent,
        parsed.diskReadKbPerSec,
        parsed.diskWriteKbPerSec,
        parsed.netRxKbPerSec,
        parsed.netTxKbPerSec,
        parsed.psiCpuSome10,
        parsed.psiMemorySome10,
        parsed.psiIoSome10,
      );
    this.telemetryWriteVersion += 1;
  }

  listTelemetrySamples(options?: {
    sinceIso?: string | undefined;
    limit?: number | undefined;
  }): TelemetrySample[] {
    const defaultLimit = options?.sinceIso ? 25_000 : 3_000;
    const limit = Math.min(
      Math.max(Math.trunc(options?.limit ?? defaultLimit), 1),
      25_000,
    );
    const rows = (
      options?.sinceIso
        ? this.stmt(
            `SELECT * FROM (
              SELECT * FROM telemetry_samples
              WHERE collected_at >= ?
              ORDER BY collected_at DESC
              LIMIT ?
            ) ORDER BY collected_at ASC`,
          ).all(options.sinceIso, limit)
        : this.stmt(
            `SELECT * FROM (
              SELECT * FROM telemetry_samples
              ORDER BY collected_at DESC
              LIMIT ?
            ) ORDER BY collected_at ASC`,
          ).all(limit)
    ) as Array<Record<string, unknown>>;

    // Rows are schema-validated on write in recordTelemetrySample, so skip the
    // per-row zod parse and map columns straight into the TelemetrySample shape.
    return rows.map((row) => ({
      collectedAt: String(row.collected_at),
      cpuPercent: Number(row.cpu_percent),
      cpuUserPercent:
        row.cpu_user_percent === null ? null : Number(row.cpu_user_percent),
      cpuSystemPercent:
        row.cpu_system_percent === null ? null : Number(row.cpu_system_percent),
      cpuIowaitPercent:
        row.cpu_iowait_percent === null ? null : Number(row.cpu_iowait_percent),
      cpuStealPercent:
        row.cpu_steal_percent === null ? null : Number(row.cpu_steal_percent),
      load1m: Number(row.load_1m),
      load5m: row.load_5m === null ? null : Number(row.load_5m),
      load15m: row.load_15m === null ? null : Number(row.load_15m),
      memoryUsedMb: Number(row.memory_used_mb),
      memoryTotalMb: Number(row.memory_total_mb),
      memoryPercent: Number(row.memory_percent),
      swapUsedMb: row.swap_used_mb === null ? null : Number(row.swap_used_mb),
      swapTotalMb:
        row.swap_total_mb === null ? null : Number(row.swap_total_mb),
      swapPercent: row.swap_percent === null ? null : Number(row.swap_percent),
      diskUsedGb: Number(row.disk_used_gb),
      diskTotalGb: Number(row.disk_total_gb),
      diskPercent: Number(row.disk_percent),
      diskReadKbPerSec:
        row.disk_read_kbps === null ? null : Number(row.disk_read_kbps),
      diskWriteKbPerSec:
        row.disk_write_kbps === null ? null : Number(row.disk_write_kbps),
      netRxKbPerSec:
        row.net_rx_kbps === null ? null : Number(row.net_rx_kbps),
      netTxKbPerSec:
        row.net_tx_kbps === null ? null : Number(row.net_tx_kbps),
      psiCpuSome10:
        row.psi_cpu_some10 === null ? null : Number(row.psi_cpu_some10),
      psiMemorySome10:
        row.psi_memory_some10 === null ? null : Number(row.psi_memory_some10),
      psiIoSome10:
        row.psi_io_some10 === null ? null : Number(row.psi_io_some10),
    }));
  }

  pruneTelemetrySamples(olderThanIso: string): number {
    const res = this.stmt(
      "DELETE FROM telemetry_samples WHERE collected_at < ?",
    ).run(olderThanIso);
    const pruned = Number(res.changes ?? 0);
    if (pruned > 0) {
      this.telemetryWriteVersion += 1;
    }
    return pruned;
  }

  // ---------------------------------------------------------------------------
  // Scheduled Backups & Recovery Points (encrypted off-server S3 storage)
  // ---------------------------------------------------------------------------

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
    const raw = this.getSetting<Record<string, unknown>>("backup_storage_v1");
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
        const pending = this.getSetting<string[]>(from);
        if (!pending?.length) continue;
        const to = current.cleanupKey(prefix, slug);
        const existing = this.getSetting<string[]>(to) ?? [];
        this.setSetting(to, [...new Set([...existing, ...pending])]);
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
      ? decryptValue(stored.secretAccessKeyEnc, this.encryptionKey)
      : null;
    const encryptionKey = stored.encryptionKeyEnc
      ? Buffer.from(
          decryptValue(stored.encryptionKeyEnc, this.encryptionKey),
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
        ? encryptValue(cleaned, this.encryptionKey)
        : null;
    }

    let nextEncryptionKeyEnc = current.encryptionKeyEnc;
    if (input.encryptionPassphrase !== undefined) {
      const derived = crypto.scryptSync(
        input.encryptionPassphrase,
        "vpsagent-backup-key-v1",
        32,
      );
      nextEncryptionKeyEnc = encryptValue(
        derived.toString("base64"),
        this.encryptionKey,
      );
    } else if (
      !nextEncryptionKeyEnc &&
      nextEndpoint &&
      nextBucket &&
      nextAccessKeyId &&
      nextSecretAccessKeyEnc
    ) {
      const randomKey = crypto.randomBytes(32);
      nextEncryptionKeyEnc = encryptValue(
        randomKey.toString("base64"),
        this.encryptionKey,
      );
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
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        this.migrateBackupStorageKeys(current);
        this.migrateBackupStorageKeys({ endpoint: nextEndpoint, bucket: nextBucket, prefix: nextPrefix });
        this.db.exec("COMMIT;");
      } catch (err) {
        this.db.exec("ROLLBACK;");
        throw err;
      }
    }
    this.setSetting("backup_storage_v1", {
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
    this.setSetting("backup_storage_v1", {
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
    details?: RecoveryPointDetails;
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
    return this.getSetting<boolean>(`backup_workspace_${validateAppSlug(slug)}`) === true;
  }

  setAppBackupIncludeWorkspace(slug: string, includeWorkspace: boolean): boolean {
    const safeSlug = validateAppSlug(slug);
    this.setSetting(`backup_workspace_${safeSlug}`, Boolean(includeWorkspace));
    return Boolean(includeWorkspace);
  }
}
