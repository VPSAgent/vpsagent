import crypto from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  FLEET_INVITE_MAX_ATTEMPTS,
  FLEET_MAX_AUDIT_EVENTS,
  FLEET_MAX_MEMBERS_DEFAULT,
  type FleetInviteStatus,
  type FleetManagementMode,
  type FleetMemberLinkStatus,
  type FleetMemberReportPayload,
  type FleetMemberStatus,
  type FleetQuarantineReason,
  type FleetStateEventType,
} from "./fleet.js";

export interface FleetInviteRecord {
  id: string;
  hubServerId: string;
  label: string;
  /** Empty when the server joined with a join code and has no dashboard address of its own. */
  dashboardOrigin: string;
  inviteSalt: string;
  inviteHash: string;
  hubNonce: string;
  memberServerId: string | null;
  memberPublicKey: string | null;
  memberNonce: string | null;
  sasCode: string | null;
  status: FleetInviteStatus;
  failedAttempts: number;
  genesisAckToken: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface FleetLastAckCache {
  seq: number;
  bootNonce: string;
  prevAckHash: string;
  bodyDigest: string;
  nextAckToken: string;
  signedResponseJson: string;
}

export interface FleetMemberRecord {
  serverId: string;
  label: string;
  dashboardOrigin: string;
  status: FleetMemberStatus;
  quarantineReason: FleetQuarantineReason | null;
  pairingGeneration: number;
  memberPublicKey: string;
  previousPublicKey: string | null;
  previousKeyExpiresAt: string | null;
  lastSeq: number;
  lastBootNonce: string | null;
  expectedAckHash: string;
  lastAckCache: FleetLastAckCache | null;
  latestReport: FleetMemberReportPayload | null;
  latestReportCollectedAtMs: number | null;
  latestReportReceivedAtMs: number | null;
  hubRestartedStale: boolean;
  /** When this server last opened a relay in its current pairing. Null: watch only. */
  relayOpenedAt: string | null;
  relayAppVersion: string | null;
  relayHostAdminEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FleetPendingMemberExchange {
  seq: number;
  pairingGeneration: number;
  hubServerId: string;
  operation: string;
  path: string;
  bootNonce: string;
  prevAckHash: string;
  bodyDigest: string;
  body: unknown;
  createdAtMs: number;
}

export interface FleetMemberLinkRecord {
  hubServerId: string;
  hubOrigin: string;
  hubPublicKey: string;
  pairingGeneration: number;
  status: FleetMemberLinkStatus;
  managementMode: FleetManagementMode;
  inviteId: string | null;
  sasCode: string | null;
  memberNonce: string | null;
  hubNonce: string | null;
  /** Until when this server finishes joining by itself. Null: its owner confirms here. */
  autoConfirmUntil?: string | null;
  lastSeq: number;
  nextAckToken: string | null;
  pendingExchange?: FleetPendingMemberExchange | null;
  allowPrivateEndpoint: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FleetStateEventRecord {
  id: number;
  serverId: string;
  eventType: FleetStateEventType;
  detail: string;
  createdAt: string;
}

/**
 * The pairing that management was allowed for. Every pairing has a new nonce. Version 0.1.0
 * replaces the link but leaves `management_mode` alone, so the mode by itself proves nothing.
 */
const managedPairing = (hubServerId: string, memberNonce: string | null) =>
  `${hubServerId}:${memberNonce ?? ""}`;

export const ALREADY_CONNECTED_MESSAGE =
  "This server is already connected. Disconnect it on the main server first, then join again.";

/** A server in this state may not be replaced by one that joins with the same id. */
export const isConnectedStatus = (status: FleetMemberStatus): boolean =>
  status === "active" || status === "paused";

/**
 * Bounded, additive SQLite storage for multi-VPS fleet state (hub & member).
 *
 * Security invariant: NEVER stores Ed25519 private keys in SQLite. Private keys
 * live strictly in the excluded `0600` `fleet-link.key` file (`FleetKeyFileStore`),
 * and `create_core_backup` additionally scrubs these fleet link tables from backup copies.
 */
export class FleetStore {
  private readonly stmts = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS fleet_invites (
        id TEXT PRIMARY KEY,
        hub_server_id TEXT NOT NULL,
        label TEXT NOT NULL,
        dashboard_origin TEXT NOT NULL,
        invite_salt TEXT NOT NULL,
        invite_hash TEXT NOT NULL,
        hub_nonce TEXT NOT NULL,
        member_server_id TEXT,
        member_public_key TEXT,
        member_nonce TEXT,
        sas_code TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'pending_confirmation', 'consumed', 'expired', 'locked')),
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        genesis_ack_token TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_members (
        server_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        dashboard_origin TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'quarantined', 'revoked')),
        quarantine_reason TEXT,
        pairing_generation INTEGER NOT NULL DEFAULT 1,
        member_public_key TEXT NOT NULL,
        previous_public_key TEXT,
        previous_key_expires_at TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        last_boot_nonce TEXT,
        expected_ack_hash TEXT NOT NULL,
        last_ack_cache_json TEXT,
        latest_report_json TEXT,
        latest_report_collected_at_ms INTEGER,
        latest_report_received_at_ms INTEGER,
        hub_restarted_stale INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_member_link (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        hub_server_id TEXT NOT NULL,
        hub_origin TEXT NOT NULL,
        hub_public_key TEXT NOT NULL,
        pairing_generation INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('pending_confirmation', 'active', 'revoked', 'repair_required')),
        invite_id TEXT,
        sas_code TEXT,
        member_nonce TEXT,
        hub_nonce TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        next_ack_token TEXT,
        pending_exchange_json TEXT,
        allow_private_endpoint INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_state_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      DROP INDEX IF EXISTS idx_fleet_state_events_created;
      CREATE INDEX IF NOT EXISTS idx_fleet_invites_member_genesis
        ON fleet_invites (member_server_id) WHERE genesis_ack_token IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_fleet_invites_status_expires
        ON fleet_invites (status, expires_at);

    `);
    // Additive column migrations for existing databases
    this.ensureColumn("fleet_member_link", "pending_exchange_json", "TEXT");
    // Links made before management existed must never become controllable by an upgrade.
    this.ensureColumn(
      "fleet_member_link",
      "management_mode",
      "TEXT NOT NULL DEFAULT 'monitor'",
    );
    this.ensureColumn("fleet_member_link", "managed_pairing", "TEXT");
    this.ensureColumn("fleet_member_link", "auto_confirm_until", "TEXT");
    this.ensureColumn("fleet_members", "relay_opened_at", "TEXT");
    this.ensureColumn("fleet_members", "relay_app_version", "TEXT");
    this.ensureColumn(
      "fleet_members",
      "relay_host_admin_enabled",
      "INTEGER NOT NULL DEFAULT 0",
    );
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmts.set(sql, cached);
    }
    return cached;
  }

  runInImmediateTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  // --- Fleet State Transition Events (bounded ring buffer) ---

  recordStateEvent(
    serverId: string,
    eventType: FleetStateEventType,
    detail: string,
    nowIso = new Date().toISOString(),
  ): void {
    this.stmt(
      `INSERT INTO fleet_state_events (server_id, event_type, detail, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run(serverId, eventType, detail.slice(0, 240), nowIso);

    this.stmt(
      `DELETE FROM fleet_state_events
       WHERE id <= (
         SELECT id FROM fleet_state_events ORDER BY id DESC LIMIT 1 OFFSET ?
       )`,
    ).run(FLEET_MAX_AUDIT_EVENTS);
  }

  listStateEvents(limit = 50): FleetStateEventRecord[] {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), FLEET_MAX_AUDIT_EVENTS);
    const rows = this.stmt(
      `SELECT id, server_id, event_type, detail, created_at
       FROM fleet_state_events ORDER BY id DESC LIMIT ?`,
    ).all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      serverId: String(row.server_id),
      eventType: String(row.event_type) as FleetStateEventType,
      detail: String(row.detail),
      createdAt: String(row.created_at),
    }));
  }

  // --- Hub Pairing Invites ---

  private mapInvite(row: Record<string, unknown>): FleetInviteRecord {
    return {
      id: String(row.id),
      hubServerId: String(row.hub_server_id),
      label: String(row.label),
      dashboardOrigin: String(row.dashboard_origin),
      inviteSalt: String(row.invite_salt),
      inviteHash: String(row.invite_hash),
      hubNonce: String(row.hub_nonce),
      memberServerId:
        row.member_server_id === null ? null : String(row.member_server_id),
      memberPublicKey:
        row.member_public_key === null ? null : String(row.member_public_key),
      memberNonce: row.member_nonce === null ? null : String(row.member_nonce),
      sasCode: row.sas_code === null ? null : String(row.sas_code),
      status: String(row.status) as FleetInviteStatus,
      failedAttempts: Number(row.failed_attempts),
      genesisAckToken:
        row.genesis_ack_token === null ? null : String(row.genesis_ack_token),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
    };
  }

  expireStaleInvites(nowIso = new Date().toISOString()): number {
    const res = this.stmt(
      `UPDATE fleet_invites
       SET status = 'expired', genesis_ack_token = NULL
       WHERE status IN ('open', 'pending_confirmation') AND expires_at <= ?`,
    ).run(nowIso);
    return Number(res.changes ?? 0);
  }

  createInvite(
    invite: Omit<
      FleetInviteRecord,
      | "memberServerId"
      | "memberPublicKey"
      | "memberNonce"
      | "sasCode"
      | "status"
      | "failedAttempts"
      | "genesisAckToken"
    >,
    maxMembers = FLEET_MAX_MEMBERS_DEFAULT,
  ): FleetInviteRecord {
    return this.runInImmediateTransaction(() => {
      this.expireStaleInvites(invite.createdAt);
      const activeCount = this.countNonRevokedMembers();
      if (activeCount >= maxMembers) {
        throw new Error(
          `Fleet member limit reached (${maxMembers}). Disconnect a server before adding another.`,
        );
      }
      this.stmt(
        `INSERT INTO fleet_invites (
          id, hub_server_id, label, dashboard_origin, invite_salt, invite_hash,
          hub_nonce, status, failed_attempts, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 0, ?, ?)`,
      ).run(
        invite.id,
        invite.hubServerId,
        invite.label,
        invite.dashboardOrigin,
        invite.inviteSalt,
        invite.inviteHash,
        invite.hubNonce,
        invite.createdAt,
        invite.expiresAt,
      );
      return this.getInvite(invite.id)!;
    });
  }

  getInvite(id: string): FleetInviteRecord | null {
    const row = this.stmt("SELECT * FROM fleet_invites WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapInvite(row) : null;
  }

  listInvites(): FleetInviteRecord[] {
    const rows = this.stmt(
      "SELECT * FROM fleet_invites ORDER BY created_at DESC LIMIT 50",
    ).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapInvite(r));
  }

  /** Cancels an invite that has not become a server yet. */
  deleteOpenInvite(id: string): boolean {
    const res = this.stmt(
      "DELETE FROM fleet_invites WHERE id = ? AND status != 'consumed'",
    ).run(id);
    return Number(res.changes) === 1;
  }

  recordInviteFailedAttempt(id: string): {
    failedAttempts: number;
    locked: boolean;
  } {
    return this.runInImmediateTransaction(() => {
      const invite = this.getInvite(id);
      if (!invite) {
        return { failedAttempts: 0, locked: false };
      }
      const nextAttempts = invite.failedAttempts + 1;
      const locked = nextAttempts >= FLEET_INVITE_MAX_ATTEMPTS;
      this.stmt(
        `UPDATE fleet_invites
         SET failed_attempts = ?, status = CASE WHEN ? = 1 THEN 'locked' ELSE status END
         WHERE id = ? AND status = 'open'`,
      ).run(nextAttempts, locked ? 1 : 0, id);
      return { failedAttempts: nextAttempts, locked };
    });
  }

  markInvitePendingConfirmation(params: {
    id: string;
    memberServerId: string;
    memberPublicKey: string;
    memberNonce: string;
    sasCode: string;
  }): FleetInviteRecord | null {
    return this.runInImmediateTransaction(() => {
      const res = this.stmt(
        `UPDATE fleet_invites
         SET member_server_id = ?, member_public_key = ?, member_nonce = ?,
             sas_code = ?, status = 'pending_confirmation'
         WHERE id = ? AND status = 'open'`,
      ).run(
        params.memberServerId,
        params.memberPublicKey,
        params.memberNonce,
        params.sasCode,
        params.id,
      );
      if (Number(res.changes ?? 0) !== 1) return null;
      return this.getInvite(params.id);
    });
  }

  consumeInviteAndActivateMember(params: {
    inviteId: string;
    genesisAckToken: string;
    expectedAckHash: string;
    nowIso: string;
    maxMembers?: number;
  }): FleetMemberRecord {
    const maxMembers = params.maxMembers ?? FLEET_MAX_MEMBERS_DEFAULT;
    return this.runInImmediateTransaction(() => {
      this.expireStaleInvites(params.nowIso);
      const invite = this.getInvite(params.inviteId);
      if (!invite) {
        throw new Error("Pairing invite not found.");
      }
      if (invite.status !== "pending_confirmation") {
        throw new Error(
          `Pairing invite cannot be confirmed (current state: ${invite.status}).`,
        );
      }
      if (!invite.memberServerId || !invite.memberPublicKey) {
        throw new Error("Pairing invite is missing member identity.");
      }

      const existing = this.getMember(invite.memberServerId);
      // Checked again here: another invite may have connected this server in the meantime.
      if (existing && isConnectedStatus(existing.status)) {
        throw new Error(ALREADY_CONNECTED_MESSAGE);
      }
      const addsNonRevokedMember = !existing || existing.status === "revoked";
      if (addsNonRevokedMember && this.countNonRevokedMembers() >= maxMembers) {
        throw new Error(`Fleet member limit reached (${maxMembers}).`);
      }

      const nextGen = existing ? existing.pairingGeneration + 1 : 1;
      const updateRes = this.stmt(
        `UPDATE fleet_invites
         SET status = 'consumed', genesis_ack_token = ?
         WHERE id = ? AND status = 'pending_confirmation'`,
      ).run(params.genesisAckToken, params.inviteId);
      if (Number(updateRes.changes ?? 0) !== 1) {
        throw new Error("Pairing invite was already consumed or expired.");
      }

      this.stmt(
        `INSERT INTO fleet_members (
          server_id, label, dashboard_origin, status, quarantine_reason,
          pairing_generation, member_public_key, previous_public_key, previous_key_expires_at,
          last_seq, last_boot_nonce, expected_ack_hash, last_ack_cache_json,
          latest_report_json, latest_report_collected_at_ms, latest_report_received_at_ms,
          hub_restarted_stale, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', NULL, ?, ?, NULL, NULL, 0, NULL, ?, NULL, NULL, NULL, NULL, 0, ?, ?)
        ON CONFLICT(server_id) DO UPDATE SET
          label = excluded.label,
          dashboard_origin = excluded.dashboard_origin,
          status = 'active',
          quarantine_reason = NULL,
          pairing_generation = excluded.pairing_generation,
          member_public_key = excluded.member_public_key,
          previous_public_key = NULL,
          previous_key_expires_at = NULL,
          last_seq = 0,
          last_boot_nonce = NULL,
          expected_ack_hash = excluded.expected_ack_hash,
          last_ack_cache_json = NULL,
          latest_report_json = NULL,
          latest_report_collected_at_ms = NULL,
          latest_report_received_at_ms = NULL,
          hub_restarted_stale = 0,
          relay_opened_at = NULL,
          relay_app_version = NULL,
          relay_host_admin_enabled = 0,
          updated_at = excluded.updated_at`,
      ).run(
        invite.memberServerId,
        invite.label,
        invite.dashboardOrigin,
        nextGen,
        invite.memberPublicKey,
        params.expectedAckHash,
        params.nowIso,
        params.nowIso,
      );

      this.recordStateEvent(
        invite.memberServerId,
        "paired",
        `Paired server "${invite.label}" (generation ${nextGen}).`,
        params.nowIso,
      );

      return this.getMember(invite.memberServerId)!;
    });
  }

  /**
   * Returns the genesis ack token for an activated pairing invite so a lost activation
   * reply can be retried cleanly until the member's first authenticated exchange
   * (`last_seq >= 1`) advances the chain and clears the genesis token.
   */
  claimInviteGenesisToken(inviteId: string, memberServerId: string): string | null {
    return this.runInImmediateTransaction(() => {
      const invite = this.getInvite(inviteId);
      if (
        !invite ||
        invite.status !== "consumed" ||
        invite.memberServerId !== memberServerId ||
        !invite.genesisAckToken
      ) {
        return null;
      }
      const member = this.getMember(memberServerId);
      if (!member || member.status === "revoked" || member.lastSeq > 0) {
        this.stmt(
          "UPDATE fleet_invites SET genesis_ack_token = NULL WHERE id = ?",
        ).run(inviteId);
        return null;
      }
      return invite.genesisAckToken;
    });
  }

  private clearMemberGenesisTokensLocked(memberServerId: string): void {
    this.stmt(
      "UPDATE fleet_invites SET genesis_ack_token = NULL WHERE member_server_id = ? AND genesis_ack_token IS NOT NULL",
    ).run(memberServerId);
  }

  // --- Hub Members (bounded latest-row cache) ---

  private mapMember(row: Record<string, unknown>): FleetMemberRecord {
    return {
      serverId: String(row.server_id),
      label: String(row.label),
      dashboardOrigin: String(row.dashboard_origin),
      status: String(row.status) as FleetMemberStatus,
      quarantineReason:
        row.quarantine_reason === null
          ? null
          : (String(row.quarantine_reason) as FleetQuarantineReason),
      pairingGeneration: Number(row.pairing_generation),
      memberPublicKey: String(row.member_public_key),
      previousPublicKey:
        row.previous_public_key === null ? null : String(row.previous_public_key),
      previousKeyExpiresAt:
        row.previous_key_expires_at === null
          ? null
          : String(row.previous_key_expires_at),
      lastSeq: Number(row.last_seq),
      lastBootNonce:
        row.last_boot_nonce === null ? null : String(row.last_boot_nonce),
      expectedAckHash: String(row.expected_ack_hash),
      lastAckCache:
        row.last_ack_cache_json === null
          ? null
          : (JSON.parse(String(row.last_ack_cache_json)) as FleetLastAckCache),
      latestReport:
        row.latest_report_json === null
          ? null
          : (JSON.parse(
              String(row.latest_report_json),
            ) as FleetMemberReportPayload),
      latestReportCollectedAtMs:
        row.latest_report_collected_at_ms === null
          ? null
          : Number(row.latest_report_collected_at_ms),
      latestReportReceivedAtMs:
        row.latest_report_received_at_ms === null
          ? null
          : Number(row.latest_report_received_at_ms),
      hubRestartedStale: Number(row.hub_restarted_stale) === 1,
      relayOpenedAt: row.relay_opened_at === null ? null : String(row.relay_opened_at),
      relayAppVersion:
        row.relay_app_version === null ? null : String(row.relay_app_version),
      relayHostAdminEnabled: Number(row.relay_host_admin_enabled) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  countNonRevokedMembers(): number {
    const row = this.stmt(
      "SELECT COUNT(*) AS cnt FROM fleet_members WHERE status != 'revoked'",
    ).get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  getMember(serverId: string): FleetMemberRecord | null {
    const row = this.stmt(
      "SELECT * FROM fleet_members WHERE server_id = ?",
    ).get(serverId) as Record<string, unknown> | undefined;
    return row ? this.mapMember(row) : null;
  }

  /** Lightweight auth, label, and relay check without deserializing telemetry/ack JSON blobs. */
  getMemberAuth(serverId: string): {
    label: string;
    status: FleetMemberStatus;
    pairingGeneration: number;
    memberPublicKey: string;
    relayOpenedAt: string | null;
  } | null {
    const row = this.stmt(
      `SELECT label, status, pairing_generation, member_public_key, relay_opened_at
       FROM fleet_members WHERE server_id = ?`,
    ).get(serverId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      label: String(row.label),
      status: String(row.status) as FleetMemberStatus,
      pairingGeneration: Number(row.pairing_generation),
      memberPublicKey: String(row.member_public_key),
      relayOpenedAt: row.relay_opened_at === null ? null : String(row.relay_opened_at),
    };
  }

  /** Lightweight relay metadata for all non-revoked members (avoids N+1 full row deserialization). */
  listMemberRelayMeta(): Map<
    string,
    {
      relayOpenedAt: string | null;
      relayAppVersion: string | null;
      relayHostAdminEnabled: boolean;
    }
  > {
    const rows = this.stmt(
      `SELECT server_id, relay_opened_at, relay_app_version, relay_host_admin_enabled
       FROM fleet_members WHERE status != 'revoked'`,
    ).all() as Array<Record<string, unknown>>;
    const map = new Map<
      string,
      {
        relayOpenedAt: string | null;
        relayAppVersion: string | null;
        relayHostAdminEnabled: boolean;
      }
    >();
    for (const row of rows) {
      map.set(String(row.server_id), {
        relayOpenedAt: row.relay_opened_at === null ? null : String(row.relay_opened_at),
        relayAppVersion:
          row.relay_app_version === null ? null : String(row.relay_app_version),
        relayHostAdminEnabled: Number(row.relay_host_admin_enabled) === 1,
      });
    }
    return map;
  }

  recordRelayOpened(
    serverId: string,
    info: { appVersion: string; hostAdminEnabled: boolean },
    nowIso: string,
  ): void {
    this.stmt(
      `UPDATE fleet_members
       SET relay_opened_at = ?, relay_app_version = ?, relay_host_admin_enabled = ?
       WHERE server_id = ?`,
    ).run(nowIso, info.appVersion, info.hostAdminEnabled ? 1 : 0, serverId);
  }

  clearRelayOpened(serverId: string): void {
    this.stmt("UPDATE fleet_members SET relay_opened_at = NULL WHERE server_id = ?").run(
      serverId,
    );
  }

  listMembers(): FleetMemberRecord[] {
    const rows = this.stmt(
      "SELECT * FROM fleet_members ORDER BY created_at ASC",
    ).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMember(r));
  }

  updateMemberOwnerMeta(
    serverId: string,
    patch: { label?: string; dashboardOrigin?: string; status?: "active" | "paused" },
    nowIso = new Date().toISOString(),
  ): FleetMemberRecord | null {
    return this.runInImmediateTransaction(() => {
      const member = this.getMember(serverId);
      if (!member) return null;
      if (
        patch.status &&
        (member.status === "quarantined" || member.status === "revoked")
      ) {
        throw new Error(
          `Cannot change status of ${member.status} server "${member.label}" without re-pairing.`,
        );
      }
      const nextLabel = patch.label ?? member.label;
      const nextOrigin = patch.dashboardOrigin ?? member.dashboardOrigin;
      const nextStatus = patch.status ?? member.status;
      this.stmt(
        `UPDATE fleet_members
         SET label = ?, dashboard_origin = ?, status = ?, updated_at = ?
         WHERE server_id = ?`,
      ).run(nextLabel, nextOrigin, nextStatus, nowIso, serverId);

      if (patch.status && patch.status !== member.status) {
        this.recordStateEvent(
          serverId,
          patch.status === "paused" ? "paused" : "resumed",
          patch.status === "paused"
            ? `Paused placements on "${nextLabel}".`
            : `Resumed placements on "${nextLabel}".`,
          nowIso,
        );
      }
      return this.getMember(serverId);
    });
  }

  quarantineMember(
    serverId: string,
    reason: FleetQuarantineReason,
    detail: string,
    nowIso = new Date().toISOString(),
  ): FleetMemberRecord | null {
    return this.runInImmediateTransaction(() => {
      const member = this.getMember(serverId);
      if (!member) return null;
      this.stmt(
        `UPDATE fleet_members
         SET status = 'quarantined', quarantine_reason = ?, last_ack_cache_json = NULL, updated_at = ?
         WHERE server_id = ?`,
      ).run(reason, nowIso, serverId);
      this.recordStateEvent(
        serverId,
        "quarantined_clone",
        detail,
        nowIso,
      );
      return this.getMember(serverId);
    });
  }

  revokeMember(
    serverId: string,
    nowIso = new Date().toISOString(),
  ): FleetMemberRecord | null {
    return this.runInImmediateTransaction(() => {
      const member = this.getMember(serverId);
      if (!member) return null;
      this.stmt(
        `UPDATE fleet_members
         SET status = 'revoked', expected_ack_hash = '', last_ack_cache_json = NULL,
             previous_public_key = NULL, previous_key_expires_at = NULL, updated_at = ?
         WHERE server_id = ?`,
      ).run(nowIso, serverId);
      this.recordStateEvent(
        serverId,
        "revoked",
        `Disconnected server "${member.label}".`,
        nowIso,
      );
      return this.getMember(serverId);
    });
  }

  markAllMembersRestartStale(nowIso = new Date().toISOString()): number {
    const res = this.stmt(
      `UPDATE fleet_members
       SET hub_restarted_stale = 1, updated_at = ?
       WHERE status IN ('active', 'paused') AND latest_report_json IS NOT NULL`,
    ).run(nowIso);
    return Number(res.changes ?? 0);
  }

  commitMemberReport(params: {
    serverId: string;
    seq: number;
    bootNonce: string;
    nextExpectedAckHash: string;
    lastAckCache: FleetLastAckCache;
    report: FleetMemberReportPayload;
    receivedAtMs: number;
    nowIso: string;
  }): FleetMemberRecord {
    return this.runInImmediateTransaction(() => {
      const member = this.getMember(params.serverId);
      if (!member) {
        throw new Error("Member not found.");
      }
      this.stmt(
        `UPDATE fleet_members
         SET last_seq = ?,
             last_boot_nonce = ?,
             expected_ack_hash = ?,
             last_ack_cache_json = ?,
             latest_report_json = ?,
             latest_report_collected_at_ms = ?,
             latest_report_received_at_ms = ?,
             hub_restarted_stale = 0,
             updated_at = ?
         WHERE server_id = ?`,
      ).run(
        params.seq,
        params.bootNonce,
        params.nextExpectedAckHash,
        JSON.stringify(params.lastAckCache),
        JSON.stringify(params.report),
        params.report.collectedAtMs,
        params.receivedAtMs,
        params.nowIso,
        params.serverId,
      );
      this.clearMemberGenesisTokensLocked(params.serverId);
      return this.getMember(params.serverId)!;
    });
  }

  /** Moves the acknowledgement chain on for a message that carries no report. */
  commitMemberExchange(params: {
    serverId: string;
    seq: number;
    bootNonce: string;
    nextExpectedAckHash: string;
    lastAckCache: FleetLastAckCache;
    nowIso: string;
  }): FleetMemberRecord {
    return this.runInImmediateTransaction(() => {
      this.stmt(
        `UPDATE fleet_members
         SET last_seq = ?, last_boot_nonce = ?, expected_ack_hash = ?,
             last_ack_cache_json = ?, updated_at = ?
         WHERE server_id = ?`,
      ).run(
        params.seq,
        params.bootNonce,
        params.nextExpectedAckHash,
        JSON.stringify(params.lastAckCache),
        params.nowIso,
        params.serverId,
      );
      this.clearMemberGenesisTokensLocked(params.serverId);
      return this.getMember(params.serverId)!;
    });
  }

  commitMemberKeyRotation(params: {
    serverId: string;
    seq: number;
    bootNonce: string;
    newPublicKey: string;
    previousPublicKey: string;
    previousKeyExpiresAt: string;
    nextExpectedAckHash: string;
    lastAckCache: FleetLastAckCache;
    nowIso: string;
  }): FleetMemberRecord {
    return this.runInImmediateTransaction(() => {
      const member = this.getMember(params.serverId);
      if (!member) throw new Error("Member not found.");
      const nextGen = member.pairingGeneration + 1;
      this.stmt(
        `UPDATE fleet_members
         SET pairing_generation = ?,
             member_public_key = ?,
             previous_public_key = ?,
             previous_key_expires_at = ?,
             last_seq = ?,
             last_boot_nonce = ?,
             expected_ack_hash = ?,
             last_ack_cache_json = ?,
             updated_at = ?
         WHERE server_id = ?`,
      ).run(
        nextGen,
        params.newPublicKey,
        params.previousPublicKey,
        params.previousKeyExpiresAt,
        params.seq,
        params.bootNonce,
        params.nextExpectedAckHash,
        JSON.stringify(params.lastAckCache),
        params.nowIso,
        params.serverId,
      );
      this.recordStateEvent(
        params.serverId,
        "key_rotated",
        `Rotated signing key for "${member.label}" (generation ${nextGen}).`,
        params.nowIso,
      );
      return this.getMember(params.serverId)!;
    });
  }

  // --- Member-side Link State (singleton: at most 1 hub per member) ---

  private mapMemberLink(row: Record<string, unknown>): FleetMemberLinkRecord {
    let pendingExchange: FleetPendingMemberExchange | null = null;
    if (row.pending_exchange_json) {
      try {
        pendingExchange = JSON.parse(
          String(row.pending_exchange_json),
        ) as FleetPendingMemberExchange;
      } catch {
        pendingExchange = null;
      }
    }
    return {
      hubServerId: String(row.hub_server_id),
      hubOrigin: String(row.hub_origin),
      hubPublicKey: String(row.hub_public_key),
      pairingGeneration: Number(row.pairing_generation),
      status: String(row.status) as FleetMemberLinkStatus,
      managementMode:
        row.management_mode === "managed" &&
        row.managed_pairing ===
          managedPairing(
            String(row.hub_server_id),
            row.member_nonce === null ? null : String(row.member_nonce),
          )
          ? "managed"
          : "monitor",
      inviteId: row.invite_id === null ? null : String(row.invite_id),
      sasCode: row.sas_code === null ? null : String(row.sas_code),
      memberNonce: row.member_nonce === null ? null : String(row.member_nonce),
      hubNonce: row.hub_nonce === null ? null : String(row.hub_nonce),
      autoConfirmUntil:
        row.auto_confirm_until === null ? null : String(row.auto_confirm_until),
      lastSeq: Number(row.last_seq),
      nextAckToken:
        row.next_ack_token === null ? null : String(row.next_ack_token),
      pendingExchange,
      allowPrivateEndpoint: Number(row.allow_private_endpoint) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getMemberLink(): FleetMemberLinkRecord | null {
    const row = this.stmt(
      "SELECT * FROM fleet_member_link WHERE id = 1",
    ).get() as Record<string, unknown> | undefined;
    return row ? this.mapMemberLink(row) : null;
  }

  saveMemberLink(link: FleetMemberLinkRecord): FleetMemberLinkRecord {
    this.stmt(
      `INSERT INTO fleet_member_link (
        id, hub_server_id, hub_origin, hub_public_key, pairing_generation,
        status, management_mode, managed_pairing, invite_id, sas_code, member_nonce, hub_nonce,
        auto_confirm_until, last_seq, next_ack_token, pending_exchange_json,
        allow_private_endpoint, created_at, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        hub_server_id = excluded.hub_server_id,
        hub_origin = excluded.hub_origin,
        hub_public_key = excluded.hub_public_key,
        pairing_generation = excluded.pairing_generation,
        status = excluded.status,
        management_mode = excluded.management_mode,
        managed_pairing = excluded.managed_pairing,
        invite_id = excluded.invite_id,
        sas_code = excluded.sas_code,
        member_nonce = excluded.member_nonce,
        hub_nonce = excluded.hub_nonce,
        auto_confirm_until = excluded.auto_confirm_until,
        last_seq = excluded.last_seq,
        next_ack_token = excluded.next_ack_token,
        pending_exchange_json = excluded.pending_exchange_json,
        allow_private_endpoint = excluded.allow_private_endpoint,
        updated_at = excluded.updated_at`,
    ).run(
      link.hubServerId,
      link.hubOrigin,
      link.hubPublicKey,
      link.pairingGeneration,
      link.status,
      link.managementMode,
      link.managementMode === "managed"
        ? managedPairing(link.hubServerId, link.memberNonce)
        : null,
      link.inviteId,
      link.sasCode,
      link.memberNonce,
      link.hubNonce,
      link.autoConfirmUntil ?? null,
      link.lastSeq,
      link.nextAckToken,
      link.pendingExchange ? JSON.stringify(link.pendingExchange) : null,
      link.allowPrivateEndpoint ? 1 : 0,
      link.createdAt,
      link.updatedAt,
    );
    return this.getMemberLink()!;
  }

  setMemberManagementMode(
    mode: FleetManagementMode,
    nowIso = new Date().toISOString(),
  ): FleetMemberLinkRecord | null {
    const link = this.getMemberLink();
    return link && this.saveMemberLink({ ...link, managementMode: mode, updatedAt: nowIso });
  }

  /** Leaves `updated_at` alone: for a waiting link it is the time the join started. */
  setMemberAutoConfirmUntil(until: string | null): void {
    this.stmt("UPDATE fleet_member_link SET auto_confirm_until = ? WHERE id = 1").run(until);
  }

  setPendingMemberExchange(
    pending: FleetPendingMemberExchange | null,
    fence?: { expectedHubServerId: string; expectedPairingGeneration: number },
    nowIso = new Date().toISOString(),
  ): boolean {
    if (fence) {
      const res = this.stmt(
        `UPDATE fleet_member_link
         SET pending_exchange_json = ?, updated_at = ?
         WHERE id = 1 AND hub_server_id = ? AND pairing_generation = ?`,
      ).run(
        pending ? JSON.stringify(pending) : null,
        nowIso,
        fence.expectedHubServerId,
        fence.expectedPairingGeneration,
      );
      return Number(res.changes) === 1;
    }
    const res = this.stmt(
      `UPDATE fleet_member_link
       SET pending_exchange_json = ?, updated_at = ?
       WHERE id = 1`,
    ).run(pending ? JSON.stringify(pending) : null, nowIso);
    return Number(res.changes) === 1;
  }

  updateMemberLinkStatus(
    status: FleetMemberLinkStatus,
    nowIso = new Date().toISOString(),
    fence?: { expectedHubServerId: string; expectedPairingGeneration: number },
  ): FleetMemberLinkRecord | null {
    const current = this.getMemberLink();
    if (!current) return null;
    if (
      fence &&
      (current.hubServerId !== fence.expectedHubServerId ||
        current.pairingGeneration !== fence.expectedPairingGeneration)
    ) {
      // Stale response from an older pairing — never overwrite replacement link
      return current;
    }
    this.stmt(
      `UPDATE fleet_member_link
       SET status = ?,
           next_ack_token = CASE WHEN ? IN ('revoked', 'repair_required') THEN NULL ELSE next_ack_token END,
           pending_exchange_json = CASE WHEN ? IN ('revoked', 'repair_required') THEN NULL ELSE pending_exchange_json END,
           updated_at = ?
       WHERE id = 1`,
    ).run(status, status, status, nowIso);
    return this.getMemberLink();
  }

  advanceMemberLinkAck(params: {
    seq: number;
    nextAckToken: string;
    pairingGeneration?: number;
    expectedHubServerId?: string;
    expectedPairingGeneration?: number;
    nowIso?: string;
  }): FleetMemberLinkRecord {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const current = this.getMemberLink();
    if (!current) throw new Error("No member link configured.");
    if (
      params.expectedHubServerId !== undefined &&
      current.hubServerId !== params.expectedHubServerId
    ) {
      throw new Error("Member link hub changed before acknowledgement committed.");
    }
    if (
      params.expectedPairingGeneration !== undefined &&
      current.pairingGeneration !== params.expectedPairingGeneration
    ) {
      throw new Error(
        "Member link pairing generation changed before acknowledgement committed.",
      );
    }
    this.stmt(
      `UPDATE fleet_member_link
       SET last_seq = ?,
           next_ack_token = ?,
           pairing_generation = ?,
           pending_exchange_json = NULL,
           updated_at = ?
       WHERE id = 1`,
    ).run(
      params.seq,
      params.nextAckToken,
      params.pairingGeneration ?? current.pairingGeneration,
      nowIso,
    );
    return this.getMemberLink()!;
  }
}
