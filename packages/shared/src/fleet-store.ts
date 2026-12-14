import crypto from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  FLEET_INVITE_MAX_ATTEMPTS,
  FLEET_MAX_AUDIT_EVENTS,
  FLEET_MAX_MEMBERS_DEFAULT,
  FLEET_MEMBER_PROPOSAL_MAX_PER_HOUR,
  FLEET_PROPOSAL_MAX_OPEN_PER_APP,
  FLEET_PROPOSAL_MAX_OPEN_PER_SERVER,
  type FleetGrantAppTarget,
  type FleetGrantRecord,
  type FleetHubProposalRecord,
  type FleetInviteStatus,
  type FleetMemberLinkStatus,
  type FleetMemberProposalRecord,
  type FleetMemberReportPayload,
  type FleetMemberStatus,
  type FleetProposalAction,
  type FleetProposalReasonCode,
  type FleetProposalStatus,
  type FleetQuarantineReason,
  type FleetStateEventType,
  computeRejectionCooldownMs,
} from "./fleet.js";

export interface FleetInviteRecord {
  id: string;
  hubServerId: string;
  label: string;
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
  inviteId: string | null;
  sasCode: string | null;
  memberNonce: string | null;
  hubNonce: string | null;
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
      CREATE INDEX IF NOT EXISTS idx_fleet_state_events_created
        ON fleet_state_events (id DESC);

      CREATE TABLE IF NOT EXISTS fleet_grants (
        id TEXT PRIMARY KEY,
        token_id TEXT NOT NULL,
        label TEXT NOT NULL,
        server_read_ids_json TEXT NOT NULL DEFAULT '[]',
        app_targets_json TEXT NOT NULL DEFAULT '[]',
        can_propose_restarts INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_fleet_grants_token
        ON fleet_grants (token_id, revoked_at, expires_at);

      CREATE TABLE IF NOT EXISTS fleet_hub_proposals (
        operation_id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        pairing_generation INTEGER NOT NULL,
        action TEXT NOT NULL CHECK (action = 'restart_app'),
        slug TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        initiator_kind TEXT NOT NULL CHECK (initiator_kind IN ('owner', 'ai_pass')),
        initiator_token_id TEXT,
        initiator_label TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('requested', 'awaiting_approval', 'running', 'succeeded', 'failed', 'rejected', 'expired', 'cancelled', 'unknown')),
        reason_code TEXT NOT NULL DEFAULT 'none',
        delivered_at TEXT,
        confirmed_at TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fleet_hub_proposals_server
        ON fleet_hub_proposals (server_id, status, created_at ASC);

      CREATE TABLE IF NOT EXISTS fleet_member_proposals (
        pairing_generation INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        hub_server_id TEXT NOT NULL,
        hub_origin TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action = 'restart_app'),
        slug TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        captured_app_revision TEXT NOT NULL,
        unverified_initiator_label TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('requested', 'awaiting_approval', 'running', 'succeeded', 'failed', 'rejected', 'expired', 'cancelled', 'unknown')),
        reason_code TEXT NOT NULL DEFAULT 'none',
        claimed_for_execution INTEGER NOT NULL DEFAULT 0,
        status_synced_to_hub INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_at TEXT,
        executed_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (pairing_generation, operation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_fleet_member_proposals_status
        ON fleet_member_proposals (status, status_synced_to_hub, created_at DESC);

      CREATE TABLE IF NOT EXISTS fleet_member_proposal_rate (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        recent_timestamps_json TEXT NOT NULL DEFAULT '[]',
        consecutive_rejections INTEGER NOT NULL DEFAULT 0,
        cooldown_until_ms INTEGER NOT NULL DEFAULT 0
      );
    `);
    // Additive column migration for existing databases
    const linkCols = this.db
      .prepare("PRAGMA table_info(fleet_member_link)")
      .all() as Array<{ name: string }>;
    if (!linkCols.some((c) => c.name === "pending_exchange_json")) {
      this.db.exec(
        "ALTER TABLE fleet_member_link ADD COLUMN pending_exchange_json TEXT;",
      );
    }
    const grantCols = this.db
      .prepare("PRAGMA table_info(fleet_grants)")
      .all() as Array<{ name: string }>;
    if (!grantCols.some((c) => c.name === "can_propose_restarts")) {
      this.db.exec(
        "ALTER TABLE fleet_grants ADD COLUMN can_propose_restarts INTEGER NOT NULL DEFAULT 1;",
      );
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
       WHERE id NOT IN (
         SELECT id FROM fleet_state_events ORDER BY id DESC LIMIT ?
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

  /**
   * Advances a member's sequence/ack chain for non-report authenticated exchanges
   * (e.g. proposal poll, confirmation, status report) without overwriting `latest_report_*`.
   */
  commitMemberExchangeAck(params: {
    serverId: string;
    seq: number;
    bootNonce: string;
    nextExpectedAckHash: string;
    lastAckCache: FleetLastAckCache;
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
             updated_at = ?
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
      inviteId: row.invite_id === null ? null : String(row.invite_id),
      sasCode: row.sas_code === null ? null : String(row.sas_code),
      memberNonce: row.member_nonce === null ? null : String(row.member_nonce),
      hubNonce: row.hub_nonce === null ? null : String(row.hub_nonce),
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
        status, invite_id, sas_code, member_nonce, hub_nonce, last_seq,
        next_ack_token, pending_exchange_json, allow_private_endpoint, created_at, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        hub_server_id = excluded.hub_server_id,
        hub_origin = excluded.hub_origin,
        hub_public_key = excluded.hub_public_key,
        pairing_generation = excluded.pairing_generation,
        status = excluded.status,
        invite_id = excluded.invite_id,
        sas_code = excluded.sas_code,
        member_nonce = excluded.member_nonce,
        hub_nonce = excluded.hub_nonce,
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
      link.inviteId,
      link.sasCode,
      link.memberNonce,
      link.hubNonce,
      link.lastSeq,
      link.nextAckToken,
      link.pendingExchange ? JSON.stringify(link.pendingExchange) : null,
      link.allowPrivateEndpoint ? 1 : 0,
      link.createdAt,
      link.updatedAt,
    );
    return this.getMemberLink()!;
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

  // --- Fleet AI Grants (PR 6) ---

  private mapGrantRow(row: Record<string, unknown>): FleetGrantRecord {
    let serverReadIds: string[] = [];
    let appTargets: FleetGrantAppTarget[] = [];
    try {
      const parsed = JSON.parse(String(row.server_read_ids_json ?? "[]"));
      if (Array.isArray(parsed)) {
        serverReadIds = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      serverReadIds = [];
    }
    try {
      const parsed = JSON.parse(String(row.app_targets_json ?? "[]"));
      if (Array.isArray(parsed)) {
        appTargets = parsed.filter(
          (x): x is FleetGrantAppTarget =>
            Boolean(x) &&
            typeof x === "object" &&
            typeof (x as { serverId?: unknown }).serverId === "string" &&
            typeof (x as { slug?: unknown }).slug === "string",
        );
      }
    } catch {
      appTargets = [];
    }
    return {
      id: String(row.id),
      tokenId: String(row.token_id),
      label: String(row.label),
      serverReadIds,
      appTargets,
      canProposeRestarts:
        row.can_propose_restarts === undefined || row.can_propose_restarts === null
          ? appTargets.length > 0
          : Number(row.can_propose_restarts) === 1,
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    };
  }

  createGrant(input: {
    id?: string;
    tokenId: string;
    label: string;
    serverReadIds: string[];
    appTargets: FleetGrantAppTarget[];
    canProposeRestarts?: boolean;
    createdAt?: string;
    expiresAt: string;
  }): FleetGrantRecord {
    const id = input.id ?? `fgr_${crypto.randomBytes(12).toString("hex")}`;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const dedupServerIds = Array.from(new Set(input.serverReadIds)).sort();
    const seenTargets = new Set<string>();
    const dedupTargets: FleetGrantAppTarget[] = [];
    for (const t of input.appTargets) {
      const key = `${t.serverId}\0${t.slug}`;
      if (!seenTargets.has(key)) {
        seenTargets.add(key);
        dedupTargets.push({ serverId: t.serverId, slug: t.slug });
      }
    }
    dedupTargets.sort((a, b) =>
      a.serverId !== b.serverId
        ? a.serverId.localeCompare(b.serverId)
        : a.slug.localeCompare(b.slug),
    );
    const canProposeRestarts =
      dedupTargets.length > 0 && (input.canProposeRestarts ?? true);

    this.stmt(
      `INSERT INTO fleet_grants (
        id, token_id, label, server_read_ids_json, app_targets_json,
        can_propose_restarts, created_at, expires_at, revoked_at, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(
      id,
      input.tokenId,
      input.label,
      JSON.stringify(dedupServerIds),
      JSON.stringify(dedupTargets),
      canProposeRestarts ? 1 : 0,
      createdAt,
      input.expiresAt,
    );
    return this.getGrant(id)!;
  }

  getGrant(id: string): FleetGrantRecord | null {
    const row = this.stmt(
      `SELECT * FROM fleet_grants WHERE id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapGrantRow(row) : null;
  }

  listGrants(options?: { tokenId?: string; includeRevoked?: boolean }): FleetGrantRecord[] {
    if (options?.tokenId) {
      const rows = (
        options.includeRevoked === false
          ? this.stmt(
              `SELECT * FROM fleet_grants WHERE token_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`,
            ).all(options.tokenId)
          : this.stmt(
              `SELECT * FROM fleet_grants WHERE token_id = ? ORDER BY created_at DESC`,
            ).all(options.tokenId)
      ) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapGrantRow(r));
    }
    const rows = (
      options?.includeRevoked === false
        ? this.stmt(
            `SELECT * FROM fleet_grants WHERE revoked_at IS NULL ORDER BY created_at DESC`,
          ).all()
        : this.stmt(
            `SELECT * FROM fleet_grants ORDER BY created_at DESC`,
          ).all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapGrantRow(r));
  }

  listActiveGrantsForToken(
    tokenId: string,
    nowIso = new Date().toISOString(),
  ): FleetGrantRecord[] {
    const rows = this.stmt(
      `SELECT * FROM fleet_grants
       WHERE token_id = ?
         AND revoked_at IS NULL
         AND expires_at > ?
       ORDER BY created_at DESC`,
    ).all(tokenId, nowIso) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapGrantRow(r));
  }

  touchGrantsUsed(grantIds: readonly string[], nowIso = new Date().toISOString()): void {
    const stmt = this.stmt(
      `UPDATE fleet_grants SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL`,
    );
    for (const id of grantIds) {
      stmt.run(nowIso, id);
    }
  }

  revokeGrant(id: string, nowIso = new Date().toISOString()): FleetGrantRecord | null {
    const existing = this.getGrant(id);
    if (!existing) return null;
    if (existing.revokedAt === null) {
      this.stmt(
        `UPDATE fleet_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
      ).run(nowIso, id);
    }
    return this.getGrant(id);
  }

  revokeGrantsForToken(tokenId: string, nowIso = new Date().toISOString()): number {
    const res = this.stmt(
      `UPDATE fleet_grants SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL`,
    ).run(nowIso, tokenId);
    return Number(res.changes);
  }

  // --- PR 7: Hub-side Remote Restart Proposals ---

  private mapHubProposalRow(row: Record<string, unknown>): FleetHubProposalRecord {
    return {
      operationId: String(row.operation_id),
      serverId: String(row.server_id),
      pairingGeneration: Number(row.pairing_generation),
      action: String(row.action) as FleetProposalAction,
      slug: String(row.slug),
      requestDigest: String(row.request_digest),
      initiatorKind: String(row.initiator_kind) as "owner" | "ai_pass",
      initiatorTokenId: row.initiator_token_id
        ? String(row.initiator_token_id)
        : null,
      initiatorLabel: String(row.initiator_label),
      status: String(row.status) as FleetProposalStatus,
      reasonCode: String(row.reason_code) as FleetProposalReasonCode,
      deliveredAt: row.delivered_at ? String(row.delivered_at) : null,
      confirmedAt: row.confirmed_at ? String(row.confirmed_at) : null,
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      updatedAt: String(row.updated_at),
    };
  }

  expireStaleHubProposals(nowIso = new Date().toISOString()): number {
    const res = this.stmt(
      `UPDATE fleet_hub_proposals
       SET status = 'expired',
           reason_code = CASE WHEN reason_code = 'none' THEN 'expired' ELSE reason_code END,
           updated_at = ?
       WHERE status IN ('requested', 'awaiting_approval')
         AND expires_at <= ?`,
    ).run(nowIso, nowIso);
    return Number(res.changes);
  }

  createHubProposalAtomic(input: {
    operationId: string;
    serverId: string;
    pairingGeneration: number;
    action: FleetProposalAction;
    slug: string;
    requestDigest: string;
    initiatorKind: "owner" | "ai_pass";
    initiatorTokenId: string | null;
    initiatorLabel: string;
    createdAt: string;
    expiresAt: string;
  }):
    | { ok: true; proposal: FleetHubProposalRecord }
    | { ok: false; reason: "app_queue_full" | "server_queue_full" } {
    return this.runInImmediateTransaction(() => {
      this.expireStaleHubProposals(input.createdAt);

      const appOpen = this.stmt(
        `SELECT COUNT(*) AS cnt FROM fleet_hub_proposals
         WHERE server_id = ? AND slug = ?
           AND status IN ('requested', 'awaiting_approval', 'running')`,
      ).get(input.serverId, input.slug) as { cnt: number };
      if (Number(appOpen.cnt) >= FLEET_PROPOSAL_MAX_OPEN_PER_APP) {
        return { ok: false as const, reason: "app_queue_full" as const };
      }

      const serverOpen = this.stmt(
        `SELECT COUNT(*) AS cnt FROM fleet_hub_proposals
         WHERE server_id = ?
           AND status IN ('requested', 'awaiting_approval', 'running')`,
      ).get(input.serverId) as { cnt: number };
      if (Number(serverOpen.cnt) >= FLEET_PROPOSAL_MAX_OPEN_PER_SERVER) {
        return { ok: false as const, reason: "server_queue_full" as const };
      }

      this.stmt(
        `INSERT INTO fleet_hub_proposals (
          operation_id, server_id, pairing_generation, action, slug, request_digest,
          initiator_kind, initiator_token_id, initiator_label, status, reason_code,
          delivered_at, confirmed_at, created_at, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested', 'none', NULL, NULL, ?, ?, ?)`,
      ).run(
        input.operationId,
        input.serverId,
        input.pairingGeneration,
        input.action,
        input.slug,
        input.requestDigest,
        input.initiatorKind,
        input.initiatorTokenId,
        input.initiatorLabel,
        input.createdAt,
        input.expiresAt,
        input.createdAt,
      );

      return {
        ok: true as const,
        proposal: this.getHubProposal(input.operationId)!,
      };
    });
  }

  getHubProposal(operationId: string): FleetHubProposalRecord | null {
    const row = this.stmt(
      `SELECT * FROM fleet_hub_proposals WHERE operation_id = ?`,
    ).get(operationId) as Record<string, unknown> | undefined;
    return row ? this.mapHubProposalRow(row) : null;
  }

  listHubProposals(options?: {
    serverId?: string;
    limit?: number;
  }): FleetHubProposalRecord[] {
    const limit = Math.min(Math.max(1, Math.floor(options?.limit ?? 100)), 500);
    const rows = (
      options?.serverId
        ? this.stmt(
            `SELECT * FROM fleet_hub_proposals WHERE server_id = ? ORDER BY created_at DESC LIMIT ?`,
          ).all(options.serverId, limit)
        : this.stmt(
            `SELECT * FROM fleet_hub_proposals ORDER BY created_at DESC LIMIT ?`,
          ).all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHubProposalRow(r));
  }

  /**
   * Collects at most ONE pending undelivered proposal for a member exchange.
   */
  getNextUndeliveredHubProposal(
    serverId: string,
    pairingGeneration: number,
    nowIso = new Date().toISOString(),
  ): FleetHubProposalRecord | null {
    this.expireStaleHubProposals(nowIso);
    const row = this.stmt(
      `SELECT * FROM fleet_hub_proposals
       WHERE server_id = ?
         AND pairing_generation = ?
         AND status = 'requested'
         AND delivered_at IS NULL
         AND expires_at > ?
       ORDER BY created_at ASC
       LIMIT 1`,
    ).get(serverId, pairingGeneration, nowIso) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapHubProposalRow(row) : null;
  }

  markHubProposalDelivered(
    operationId: string,
    nowIso = new Date().toISOString(),
  ): FleetHubProposalRecord | null {
    this.stmt(
      `UPDATE fleet_hub_proposals
       SET delivered_at = COALESCE(delivered_at, ?),
           status = CASE WHEN status = 'requested' THEN 'awaiting_approval' ELSE status END,
           updated_at = ?
       WHERE operation_id = ?`,
    ).run(nowIso, nowIso, operationId);
    return this.getHubProposal(operationId);
  }

  markHubProposalConfirmed(
    operationId: string,
    nowIso = new Date().toISOString(),
  ): FleetHubProposalRecord | null {
    // Record confirmation issuance timestamp without equating confirmation with
    // verified execution start (member reports running/succeeded/failed once claimed).
    this.stmt(
      `UPDATE fleet_hub_proposals
       SET confirmed_at = ?,
           updated_at = ?
       WHERE operation_id = ?`,
    ).run(nowIso, nowIso, operationId);
    return this.getHubProposal(operationId);
  }

  updateHubProposalStatus(params: {
    operationId: string;
    status: FleetProposalStatus;
    reasonCode: FleetProposalReasonCode;
    nowIso?: string;
  }): FleetHubProposalRecord | null {
    const nowIso = params.nowIso ?? new Date().toISOString();
    this.stmt(
      `UPDATE fleet_hub_proposals
       SET status = ?,
           reason_code = ?,
           updated_at = ?
       WHERE operation_id = ?`,
    ).run(params.status, params.reasonCode, nowIso, params.operationId);
    return this.getHubProposal(params.operationId);
  }

  markInFlightHubProposalsUnknown(
    serverId: string,
    nowIso = new Date().toISOString(),
  ): number {
    const res = this.stmt(
      `UPDATE fleet_hub_proposals
       SET status = 'unknown',
           reason_code = 'hub_contact_lost',
           updated_at = ?
       WHERE server_id = ?
         AND (status = 'running' OR (status = 'awaiting_approval' AND confirmed_at IS NOT NULL))`,
    ).run(nowIso, serverId);
    return Number(res.changes);
  }

  cancelOpenHubProposalsForServer(
    serverId: string,
    reasonCode: FleetProposalReasonCode,
    nowIso = new Date().toISOString(),
  ): number {
    const res = this.stmt(
      `UPDATE fleet_hub_proposals
       SET status = 'cancelled',
           reason_code = ?,
           updated_at = ?
       WHERE server_id = ?
         AND status IN ('requested', 'awaiting_approval')`,
    ).run(reasonCode, nowIso, serverId);
    return Number(res.changes);
  }

  // --- PR 7: Member-side Local Approval & Idempotent Execution Store ---

  private mapMemberProposalRow(
    row: Record<string, unknown>,
  ): FleetMemberProposalRecord {
    return {
      pairingGeneration: Number(row.pairing_generation),
      operationId: String(row.operation_id),
      hubServerId: String(row.hub_server_id),
      hubOrigin: String(row.hub_origin),
      action: String(row.action) as FleetProposalAction,
      slug: String(row.slug),
      requestDigest: String(row.request_digest),
      capturedAppRevision: String(row.captured_app_revision),
      unverifiedInitiatorLabel: String(row.unverified_initiator_label),
      status: String(row.status) as FleetProposalStatus,
      reasonCode: String(row.reason_code) as FleetProposalReasonCode,
      claimedForExecution: Number(row.claimed_for_execution) === 1,
      statusSyncedToHub: Number(row.status_synced_to_hub) === 1,
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      decidedAt: row.decided_at ? String(row.decided_at) : null,
      executedAt: row.executed_at ? String(row.executed_at) : null,
      updatedAt: String(row.updated_at),
    };
  }

  getMemberProposalRateState(): {
    recentTimestampsMs: number[];
    consecutiveRejections: number;
    cooldownUntilMs: number;
  } {
    const row = this.stmt(
      `SELECT recent_timestamps_json, consecutive_rejections, cooldown_until_ms
       FROM fleet_member_proposal_rate WHERE id = 1`,
    ).get() as Record<string, unknown> | undefined;
    if (!row) {
      return {
        recentTimestampsMs: [],
        consecutiveRejections: 0,
        cooldownUntilMs: 0,
      };
    }
    let recentTimestampsMs: number[] = [];
    try {
      const parsed = JSON.parse(String(row.recent_timestamps_json ?? "[]"));
      if (Array.isArray(parsed)) {
        recentTimestampsMs = parsed.filter(
          (x): x is number => typeof x === "number" && Number.isFinite(x),
        );
      }
    } catch {
      recentTimestampsMs = [];
    }
    return {
      recentTimestampsMs,
      consecutiveRejections: Number(row.consecutive_rejections ?? 0),
      cooldownUntilMs: Number(row.cooldown_until_ms ?? 0),
    };
  }

  private saveMemberProposalRateState(state: {
    recentTimestampsMs: number[];
    consecutiveRejections: number;
    cooldownUntilMs: number;
  }): void {
    this.stmt(
      `INSERT INTO fleet_member_proposal_rate (
        id, recent_timestamps_json, consecutive_rejections, cooldown_until_ms
      ) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        recent_timestamps_json = excluded.recent_timestamps_json,
        consecutive_rejections = excluded.consecutive_rejections,
        cooldown_until_ms = excluded.cooldown_until_ms`,
    ).run(
      JSON.stringify(state.recentTimestampsMs),
      state.consecutiveRejections,
      state.cooldownUntilMs,
    );
  }

  expireStaleMemberProposals(nowIso = new Date().toISOString()): number {
    const res = this.stmt(
      `UPDATE fleet_member_proposals
       SET status = 'expired',
           reason_code = CASE WHEN reason_code = 'none' THEN 'expired' ELSE reason_code END,
           status_synced_to_hub = 0,
           updated_at = ?
       WHERE status IN ('requested', 'awaiting_approval')
         AND expires_at <= ?`,
    ).run(nowIso, nowIso);
    return Number(res.changes);
  }

  getMemberProposal(
    pairingGeneration: number,
    operationId: string,
  ): FleetMemberProposalRecord | null {
    const row = this.stmt(
      `SELECT * FROM fleet_member_proposals
       WHERE pairing_generation = ? AND operation_id = ?`,
    ).get(pairingGeneration, operationId) as Record<string, unknown> | undefined;
    return row ? this.mapMemberProposalRow(row) : null;
  }

  getMemberProposalByOperationId(
    operationId: string,
  ): FleetMemberProposalRecord | null {
    const row = this.stmt(
      `SELECT * FROM fleet_member_proposals
       WHERE operation_id = ?
       ORDER BY pairing_generation DESC
       LIMIT 1`,
    ).get(operationId) as Record<string, unknown> | undefined;
    return row ? this.mapMemberProposalRow(row) : null;
  }

  listMemberProposals(limit = 100): FleetMemberProposalRecord[] {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 500);
    const rows = this.stmt(
      `SELECT * FROM fleet_member_proposals ORDER BY created_at DESC LIMIT ?`,
    ).all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemberProposalRow(r));
  }

  listUnsyncedMemberProposals(limit = 50): FleetMemberProposalRecord[] {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 200);
    const rows = this.stmt(
      `SELECT * FROM fleet_member_proposals
       WHERE status_synced_to_hub = 0
       ORDER BY updated_at ASC
       LIMIT ?`,
    ).all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMemberProposalRow(r));
  }

  /**
   * Atomically records an incoming remote restart proposal on the member:
   * - Duplicate `(pairingGeneration, operationId)` with same digest -> returns existing (idempotent).
   * - Same `(pairingGeneration, operationId)` with different digest -> rejected (`digest_mismatch`).
   * - Enforces per-hub hourly rate limit (5/hr), exponential rejection cooldown,
   *   and queue bounds (<= 1 open per app, <= 10 open total, never evicting old ones).
   */
  recordIncomingMemberProposalAtomic(input: {
    pairingGeneration: number;
    operationId: string;
    hubServerId: string;
    hubOrigin: string;
    action: FleetProposalAction;
    slug: string;
    requestDigest: string;
    capturedAppRevision: string;
    unverifiedInitiatorLabel: string;
    createdAt: string;
    expiresAt: string;
    nowMs: number;
  }):
    | { ok: true; proposal: FleetMemberProposalRecord; duplicate: boolean }
    | {
        ok: false;
        reasonCode:
          | "digest_mismatch"
          | "rejection_cooldown"
          | "rate_limited"
          | "queue_full";
      } {
    return this.runInImmediateTransaction(() => {
      const nowIso = new Date(input.nowMs).toISOString();
      this.expireStaleMemberProposals(nowIso);

      // 1. Check duplicate (pairingGeneration, operationId) first
      const existing = this.getMemberProposal(
        input.pairingGeneration,
        input.operationId,
      );
      if (existing) {
        if (existing.requestDigest !== input.requestDigest) {
          return { ok: false as const, reasonCode: "digest_mismatch" as const };
        }
        return { ok: true as const, proposal: existing, duplicate: true };
      }

      // 2. Check rejection cooldown and hourly rate limit
      const rate = this.getMemberProposalRateState();
      if (rate.cooldownUntilMs > input.nowMs) {
        return {
          ok: false as const,
          reasonCode: "rejection_cooldown" as const,
        };
      }
      const oneHourAgoMs = input.nowMs - 3600_000;
      const recent = rate.recentTimestampsMs.filter((ts) => ts > oneHourAgoMs);
      if (recent.length >= FLEET_MEMBER_PROPOSAL_MAX_PER_HOUR) {
        return { ok: false as const, reasonCode: "rate_limited" as const };
      }

      // 3. Enforce queue bounds (never evict existing requests)
      const appOpen = this.stmt(
        `SELECT COUNT(*) AS cnt FROM fleet_member_proposals
         WHERE slug = ? AND status IN ('requested', 'awaiting_approval', 'running')`,
      ).get(input.slug) as { cnt: number };
      if (Number(appOpen.cnt) >= FLEET_PROPOSAL_MAX_OPEN_PER_APP) {
        return { ok: false as const, reasonCode: "queue_full" as const };
      }
      const totalOpen = this.stmt(
        `SELECT COUNT(*) AS cnt FROM fleet_member_proposals
         WHERE status IN ('requested', 'awaiting_approval', 'running')`,
      ).get() as { cnt: number };
      if (Number(totalOpen.cnt) >= FLEET_PROPOSAL_MAX_OPEN_PER_SERVER) {
        return { ok: false as const, reasonCode: "queue_full" as const };
      }

      // 4. Persist proposal and record hourly rate timestamp
      this.stmt(
        `INSERT INTO fleet_member_proposals (
          pairing_generation, operation_id, hub_server_id, hub_origin, action, slug,
          request_digest, captured_app_revision, unverified_initiator_label,
          status, reason_code, claimed_for_execution, status_synced_to_hub,
          created_at, expires_at, decided_at, executed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_approval', 'none', 0, 0, ?, ?, NULL, NULL, ?)`,
      ).run(
        input.pairingGeneration,
        input.operationId,
        input.hubServerId,
        input.hubOrigin,
        input.action,
        input.slug,
        input.requestDigest,
        input.capturedAppRevision,
        input.unverifiedInitiatorLabel,
        input.createdAt,
        input.expiresAt,
        nowIso,
      );

      recent.push(input.nowMs);
      this.saveMemberProposalRateState({
        recentTimestampsMs: recent,
        consecutiveRejections: rate.consecutiveRejections,
        cooldownUntilMs: rate.cooldownUntilMs,
      });

      return {
        ok: true as const,
        proposal: this.getMemberProposal(
          input.pairingGeneration,
          input.operationId,
        )!,
        duplicate: false,
      };
    });
  }

  /**
   * Atomically claims `(pairingGeneration, operationId)` for local execution.
   * Ensures a proposal can execute at most ONCE even under concurrent clicks or retries.
   */
  claimMemberProposalForExecutionAtomic(params: {
    pairingGeneration: number;
    operationId: string;
    expectedDigest: string;
    nowMs: number;
  }):
    | { ok: true; proposal: FleetMemberProposalRecord }
    | {
        ok: false;
        reason: "not_found" | "digest_mismatch" | "already_claimed" | "not_awaiting" | "expired";
        existing: FleetMemberProposalRecord | null;
      } {
    return this.runInImmediateTransaction(() => {
      const nowIso = new Date(params.nowMs).toISOString();
      const current = this.getMemberProposal(
        params.pairingGeneration,
        params.operationId,
      );
      if (!current) {
        return { ok: false as const, reason: "not_found" as const, existing: null };
      }
      if (current.requestDigest !== params.expectedDigest) {
        return {
          ok: false as const,
          reason: "digest_mismatch" as const,
          existing: current,
        };
      }
      if (current.claimedForExecution) {
        return {
          ok: false as const,
          reason: "already_claimed" as const,
          existing: current,
        };
      }
      if (current.status !== "awaiting_approval") {
        return {
          ok: false as const,
          reason: "not_awaiting" as const,
          existing: current,
        };
      }
      if (Date.parse(current.expiresAt) <= params.nowMs) {
        this.stmt(
          `UPDATE fleet_member_proposals
           SET status = 'expired', reason_code = 'expired', status_synced_to_hub = 0, updated_at = ?
           WHERE pairing_generation = ? AND operation_id = ?`,
        ).run(nowIso, params.pairingGeneration, params.operationId);
        return {
          ok: false as const,
          reason: "expired" as const,
          existing: this.getMemberProposal(
            params.pairingGeneration,
            params.operationId,
          ),
        };
      }

      const res = this.stmt(
        `UPDATE fleet_member_proposals
         SET status = 'running',
             claimed_for_execution = 1,
             decided_at = ?,
             status_synced_to_hub = 0,
             updated_at = ?
         WHERE pairing_generation = ?
           AND operation_id = ?
           AND claimed_for_execution = 0
           AND status = 'awaiting_approval'`,
      ).run(nowIso, nowIso, params.pairingGeneration, params.operationId);

      if (Number(res.changes) !== 1) {
        return {
          ok: false as const,
          reason: "already_claimed" as const,
          existing: this.getMemberProposal(
            params.pairingGeneration,
            params.operationId,
          ),
        };
      }

      // Reset consecutive rejection cooldown on owner approval
      const rate = this.getMemberProposalRateState();
      if (rate.consecutiveRejections > 0 || rate.cooldownUntilMs > 0) {
        this.saveMemberProposalRateState({
          recentTimestampsMs: rate.recentTimestampsMs,
          consecutiveRejections: 0,
          cooldownUntilMs: 0,
        });
      }

      return {
        ok: true as const,
        proposal: this.getMemberProposal(
          params.pairingGeneration,
          params.operationId,
        )!,
      };
    });
  }

  recordMemberProposalRejectionAtomic(params: {
    pairingGeneration: number;
    operationId: string;
    nowMs: number;
  }): {
    proposal: FleetMemberProposalRecord | null;
    consecutiveRejections: number;
    cooldownUntilMs: number;
  } {
    return this.runInImmediateTransaction(() => {
      const nowIso = new Date(params.nowMs).toISOString();
      const current = this.getMemberProposal(
        params.pairingGeneration,
        params.operationId,
      );
      if (!current || current.status !== "awaiting_approval") {
        const rate = this.getMemberProposalRateState();
        return {
          proposal: current,
          consecutiveRejections: rate.consecutiveRejections,
          cooldownUntilMs: rate.cooldownUntilMs,
        };
      }

      // Check expiry BEFORE recording rejection or applying cooldown
      if (Date.parse(current.expiresAt) <= params.nowMs) {
        this.stmt(
          `UPDATE fleet_member_proposals
           SET status = 'expired',
               reason_code = 'expired',
               status_synced_to_hub = 0,
               updated_at = ?
           WHERE pairing_generation = ? AND operation_id = ? AND status = 'awaiting_approval'`,
        ).run(nowIso, params.pairingGeneration, params.operationId);
        const rate = this.getMemberProposalRateState();
        return {
          proposal: this.getMemberProposal(
            params.pairingGeneration,
            params.operationId,
          ),
          consecutiveRejections: rate.consecutiveRejections,
          cooldownUntilMs: rate.cooldownUntilMs,
        };
      }

      this.stmt(
        `UPDATE fleet_member_proposals
         SET status = 'rejected',
             reason_code = 'owner_rejected',
             decided_at = ?,
             status_synced_to_hub = 0,
             updated_at = ?
         WHERE pairing_generation = ? AND operation_id = ? AND status = 'awaiting_approval'`,
      ).run(nowIso, nowIso, params.pairingGeneration, params.operationId);

      const rate = this.getMemberProposalRateState();
      const nextRejections = rate.consecutiveRejections + 1;
      const cooldownMs = computeRejectionCooldownMs(nextRejections);
      const cooldownUntilMs = params.nowMs + cooldownMs;
      this.saveMemberProposalRateState({
        recentTimestampsMs: rate.recentTimestampsMs,
        consecutiveRejections: nextRejections,
        cooldownUntilMs,
      });

      return {
        proposal: this.getMemberProposal(
          params.pairingGeneration,
          params.operationId,
        ),
        consecutiveRejections: nextRejections,
        cooldownUntilMs,
      };
    });
  }

  setMemberProposalOutcome(params: {
    pairingGeneration: number;
    operationId: string;
    status: FleetProposalStatus;
    reasonCode: FleetProposalReasonCode;
    executed?: boolean;
    nowIso?: string;
  }): FleetMemberProposalRecord | null {
    const nowIso = params.nowIso ?? new Date().toISOString();
    this.stmt(
      `UPDATE fleet_member_proposals
       SET status = ?,
           reason_code = ?,
           executed_at = CASE WHEN ? = 1 THEN ? ELSE executed_at END,
           status_synced_to_hub = 0,
           updated_at = ?
       WHERE pairing_generation = ? AND operation_id = ?`,
    ).run(
      params.status,
      params.reasonCode,
      params.executed ? 1 : 0,
      nowIso,
      nowIso,
      params.pairingGeneration,
      params.operationId,
    );
    return this.getMemberProposal(params.pairingGeneration, params.operationId);
  }

  markMemberProposalStatusSynced(
    pairingGeneration: number,
    operationId: string,
    expectedUpdatedAt: string,
  ): void {
    // Only mark synced if updated_at hasn't advanced concurrently (prevents losing a newer transition)
    this.stmt(
      `UPDATE fleet_member_proposals
       SET status_synced_to_hub = 1
       WHERE pairing_generation = ? AND operation_id = ? AND updated_at = ?`,
    ).run(pairingGeneration, operationId, expectedUpdatedAt);
  }

  /**
   * Startup recovery for member proposals that were atomically claimed (`running`)
   * before an unclean process restart. Preserves `claimed_for_execution = 1` so the
   * restart can never replay, transitions status to `unknown` so the per-app open
   * queue slot is released, and marks `status_synced_to_hub = 0` so the hub is updated.
   */
  reconcileInterruptedMemberProposalsOnStartup(
    nowIso = new Date().toISOString(),
  ): FleetMemberProposalRecord[] {
    return this.runInImmediateTransaction(() => {
      const running = this.stmt(
        `SELECT * FROM fleet_member_proposals WHERE status = 'running'`,
      ).all() as Array<Record<string, unknown>>;
      const updated: FleetMemberProposalRecord[] = [];
      for (const row of running) {
        const gen = Number(row.pairing_generation);
        const opId = String(row.operation_id);
        this.stmt(
          `UPDATE fleet_member_proposals
           SET status = 'unknown',
               reason_code = 'execution_failed',
               status_synced_to_hub = 0,
               updated_at = ?
           WHERE pairing_generation = ? AND operation_id = ? AND status = 'running'`,
        ).run(nowIso, gen, opId);
        const next = this.getMemberProposal(gen, opId);
        if (next) updated.push(next);
      }
      return updated;
    });
  }
}
