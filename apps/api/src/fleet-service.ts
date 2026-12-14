import crypto from "node:crypto";
import https from "node:https";
import { z } from "zod";
import {
  type CapacityReasonCode,
  DEFAULT_CAPACITY_POLICY,
  FLEET_INVITE_MAX_ATTEMPTS,
  FLEET_INVITE_TTL_MS,
  FLEET_KEY_ROTATION_GRACE_MS,
  FLEET_MAX_CLOCK_SKEW_MS,
  FLEET_MAX_MEMBERS_DEFAULT,
  FLEET_MAX_REPORT_BYTES,
  FLEET_PROPOSAL_CONFIRM_TTL_MS,
  FLEET_PROPOSAL_TTL_MS,
  FLEET_PROTOCOL_VERSION,
  FleetConfirmProposalRequestBodySchema,
  FleetConfirmProposalResponseBodySchema,
  type FleetEnvelope,
  type FleetGrantCreateInput,
  FleetGrantCreateInputSchema,
  type FleetGrantRecord,
  type FleetHubProposalRecord,
  type FleetInviteRecord,
  FleetKeyFileStore,
  type FleetMemberLinkRecord,
  type FleetMemberProposalPolicy,
  type FleetMemberProposalRecord,
  type FleetMemberRecord,
  type FleetMemberReportPayload,
  FleetMemberReportPayloadSchema,
  type FleetOperation,
  type FleetPendingMemberExchange,
  FleetPairingHelloSchema,
  FleetPollProposalsRequestBodySchema,
  FleetPollProposalsResponseBodySchema,
  type FleetProposalConfirmationPayload,
  type FleetProposalReasonCode,
  type FleetProposalStatus,
  FleetProposalStatusReportBodySchema,
  type FleetQuarantineReason,
  type FleetResponseEnvelope,
  FleetRotateKeyBodySchema,
  FleetSignedMessageSchema,
  FleetSignedResponseSchema,
  type FleetWireProposal,
  type HostLookupFn,
  type PlacementShortlist,
  type ProposedWorkloadInput,
  type RegistryStore,
  type ServerCapacitySnapshot,
  type ServerOperationalState,
  type ServerPlacementEvaluation,
  type ServerRoomSummary,
  canonicalJson,
  computeAppRevisionFingerprint,
  computePairingSas,
  computeProposalRequestDigest,
  evaluateEffectiveFleetGrants,
  evaluateServerCapacity,
  generateFleetInviteCode,
  generateFleetKeypair,
  generateProposalOperationId,
  generateRandomNonce,
  generateServerId,
  hashInviteCode,
  isProtectedProposalSlug,
  isValidEd25519PublicKey,
  rankPlacementCandidates,
  resolveAndValidateFleetOrigin,
  sanitizeUnverifiedInitiatorLabel,
  sha256Base64Url,
  signFleetEnvelope,
  signFleetResponse,
  signKeyRotationProof,
  signPairingHelloProof,
  signProposalConfirmation,
  validateAppSlug,
  validateFleetOrigin,
  verifyFleetEnvelope,
  verifyFleetResponse,
  verifyInviteCodeHash,
  verifyKeyRotationProof,
  verifyPairingHelloProof,
  verifyProposalConfirmation,
} from "@vpsagent/shared";
import {
  DEFAULT_BASELINE_WORKLOAD,
  LOCAL_SERVER_ID,
  type LocalCapacityCounts,
  buildLocalCapacitySummary,
} from "./capacity-summary.js";
import type { RestartRecovery } from "./restart-recovery.js";
import type { TelemetryCollector } from "./telemetry.js";

const FLEET_HUB_ENABLED_SETTING = "fleet_hub_enabled";
const FLEET_HUB_ORIGIN_SETTING = "fleet_hub_origin";
const FLEET_MEMBER_ALLOW_PROPOSALS_SETTING = "fleet_member_allow_remote_proposals";
const FLEET_MEMBER_PROPOSAL_ALLOWLIST_SETTING = "fleet_member_proposal_allowed_slugs";
const DEFAULT_REPORT_INTERVAL_MS = 30_000;
const DEFAULT_REPORT_JITTER_MS = 3_000;
const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
const MAX_BACKOFF_MS = 5 * 60_000;

export class FleetServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "FleetServiceError";
    this.statusCode = statusCode;
    this.code = code;
    if (retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = retryAfterSeconds;
    }
  }
}

export interface FleetHttpTransport {
  postJson(params: {
    origin: string;
    path: string;
    body: string;
    timeoutMs: number;
    allowPrivateEndpoint?: boolean;
    lookupFn?: HostLookupFn;
  }): Promise<{ status: number; bodyText: string; retryAfterSeconds?: number }>;
}

/**
 * Default IP-pinned HTTPS transport: validates origin + DNS records via
 * `resolveAndValidateFleetOrigin`, pins the validated IP on the TLS socket while
 * keeping hostname SNI + certificate verification, prohibits redirects, and bounds
 * response size and timeout (5s default).
 */
export const pinnedHttpsFleetTransport: FleetHttpTransport = {
  async postJson(params) {
    const resolved = await resolveAndValidateFleetOrigin(params.origin, {
      allowTailscaleCgnat: true,
      allowApprovedPrivateEndpoint: params.allowPrivateEndpoint === true,
      ...(params.lookupFn ? { lookupFn: params.lookupFn } : {}),
    });
    const pinned = resolved.addresses[0]!;
    const bodyBuf = Buffer.from(params.body, "utf8");
    const pinnedLookup = (
      _host: string,
      _opts: unknown,
      cb: (
        err: NodeJS.ErrnoException | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void,
    ) => {
      if (
        typeof _opts === "object" &&
        _opts !== null &&
        "all" in _opts &&
        (_opts as { all?: boolean }).all
      ) {
        cb(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        cb(null, pinned.address, pinned.family);
      }
    };

    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          protocol: "https:",
          hostname: resolved.hostname,
          port: resolved.port,
          path: params.path,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(bodyBuf.byteLength),
            "user-agent": "VPSAgent-Fleet/1",
          },
          lookup: pinnedLookup as unknown as NonNullable<
            https.RequestOptions["lookup"]
          >,
          servername: resolved.hostname,
          rejectUnauthorized: true,
          signal: AbortSignal.timeout(params.timeoutMs),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          // Strictly prohibit redirects (3xx)
          if (status >= 300 && status < 400) {
            res.resume();
            reject(
              new FleetServiceError(
                502,
                "redirect_prohibited",
                "Fleet hub returned an HTTP redirect, which is prohibited.",
              ),
            );
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          const maxRespBytes = 16 * 1024;
          res.on("data", (chunk: Buffer) => {
            total += chunk.byteLength;
            if (total > maxRespBytes) {
              req.destroy(
                new FleetServiceError(
                  502,
                  "response_too_large",
                  "Fleet hub response exceeded maximum allowed size.",
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const retryHeader = res.headers["retry-after"];
            const parsedRetry =
              typeof retryHeader === "string"
                ? Number.parseInt(retryHeader, 10)
                : Number.NaN;
            resolve({
              status,
              bodyText: Buffer.concat(chunks).toString("utf8"),
              ...(Number.isFinite(parsedRetry) && parsedRetry > 0
                ? { retryAfterSeconds: parsedRetry }
                : {}),
            });
          });
          res.on("error", (err) => reject(err));
        },
      );
      req.on("error", (err) => reject(err));
      req.write(bodyBuf);
      req.end();
    });
  },
};

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private lastSweepMs = 0;

  isExceeded(
    key: string,
    maxHits: number,
    windowMs: number,
    nowMs: number,
  ): boolean {
    const cutoff = nowMs - windowMs;
    const prev = this.hits.get(key);
    if (!prev) return false;
    const active = prev.filter((t) => t > cutoff);
    if (active.length > 0) {
      this.hits.set(key, active);
    } else {
      this.hits.delete(key);
    }
    return active.length >= maxHits;
  }

  record(key: string, windowMs: number, nowMs: number): void {
    const cutoff = nowMs - windowMs;
    const prev = this.hits.get(key);
    const active = prev ? prev.filter((t) => t > cutoff) : [];
    active.push(nowMs);
    // Refresh insertion order for O(1) LRU eviction when bounded map fills
    this.hits.delete(key);
    this.hits.set(key, active);

    if (this.hits.size > 2000) {
      if (nowMs - this.lastSweepMs >= 10_000) {
        this.lastSweepMs = nowMs;
        for (const [k, list] of this.hits.entries()) {
          if (list.every((t) => t <= cutoff)) this.hits.delete(k);
        }
      }
      while (this.hits.size > 2000) {
        const oldestKey = this.hits.keys().next().value;
        if (oldestKey === undefined) break;
        this.hits.delete(oldestKey);
      }
    }
  }

  check(key: string, maxHits: number, windowMs: number, nowMs: number): boolean {
    if (this.isExceeded(key, maxHits, windowMs, nowMs)) {
      return false;
    }
    this.record(key, windowMs, nowMs);
    return true;
  }
}

export interface FleetServiceOptions {
  store: RegistryStore;
  keyStore: FleetKeyFileStore;
  telemetryCollector?: TelemetryCollector | undefined;
  restartRecovery?: Pick<RestartRecovery, "status"> | undefined;
  isHeavyWorkActive?: (() => boolean) | undefined;
  isSelfUpdating?: (() => boolean) | undefined;
  transport?: FleetHttpTransport | undefined;
  lookupFn?: HostLookupFn | undefined;
  nowFn?: (() => number) | undefined;
  maxMembers?: number | undefined;
  instanceBootNonce?: string | undefined;
  /** Maximum accepted reports per member per minute (default 10). */
  perMemberRatePerMin?: number | undefined;
  /** Maximum accepted fleet requests globally per minute (default 300). */
  globalRatePerMin?: number | undefined;
}

/**
 * Coordinates opt-in Hub and Member fleet roles, pairing ceremonies, signed closed-enum
 * telemetry check-ins, clone detection/quarantine, key rotation, and local revocation.
 */
export class FleetService {
  private readonly store: RegistryStore;
  private readonly keyStore: FleetKeyFileStore;
  private readonly telemetryCollector?: TelemetryCollector | undefined;
  private readonly restartRecovery?: Pick<RestartRecovery, "status"> | undefined;
  private readonly isHeavyWorkActive?: (() => boolean) | undefined;
  private readonly isSelfUpdating?: (() => boolean) | undefined;
  private readonly transport: FleetHttpTransport;
  private readonly lookupFn?: HostLookupFn | undefined;
  private readonly nowFn: () => number;
  private readonly maxMembers: number;
  private readonly instanceBootNonce: string;
  private readonly perMemberRatePerMin: number;
  private readonly globalRatePerMin: number;
  private readonly rateLimiter = new SlidingWindowRateLimiter();

  // Member background reporter state + single-lane outbound exchange queue
  private reporterTimer: ReturnType<typeof setTimeout> | null = null;
  private reporterStopped = true;
  private reportInFlight = false;
  private consecutiveFailures = 0;
  private memberExchangeChain: Promise<unknown> = Promise.resolve();

  constructor(options: FleetServiceOptions) {
    this.store = options.store;
    this.keyStore = options.keyStore;
    this.telemetryCollector = options.telemetryCollector;
    this.restartRecovery = options.restartRecovery;
    this.isHeavyWorkActive = options.isHeavyWorkActive;
    this.isSelfUpdating = options.isSelfUpdating;
    this.transport = options.transport ?? pinnedHttpsFleetTransport;
    this.lookupFn = options.lookupFn;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.maxMembers = options.maxMembers ?? FLEET_MAX_MEMBERS_DEFAULT;
    this.instanceBootNonce =
      options.instanceBootNonce ?? `boot_${generateRandomNonce(18)}`;
    this.perMemberRatePerMin = options.perMemberRatePerMin ?? 10;
    this.globalRatePerMin = options.globalRatePerMin ?? 300;
  }

  /**
   * Serializes all outbound member->hub signed exchanges so concurrent reporter
   * ticks, key rotations, proposal polls, confirmations, and status syncs never
   * reuse the same `seq` or `prevAckHash` and falsely trigger clone quarantine.
   */
  private async withMemberExchangeLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.memberExchangeChain;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.memberExchangeChain = prev.then(
      () => next,
      () => next,
    );
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Called on startup so any locally claimed member proposal left in `running`
   * across a process crash transitions to `unknown` without replaying execution
   * and frees the per-app queue slot.
   */
  reconcileMemberProposalsOnStartup(): number {
    return this.store.fleet.reconcileInterruptedMemberProposalsOnStartup(
      new Date(this.nowFn()).toISOString(),
    ).length;
  }

  getInstanceBootNonce(): string {
    return this.instanceBootNonce;
  }

  isHubEnabled(): boolean {
    return this.store.getSetting<boolean>(FLEET_HUB_ENABLED_SETTING) === true;
  }

  getHubOrigin(): string | null {
    return this.store.getSetting<string>(FLEET_HUB_ORIGIN_SETTING);
  }

  /**
   * Called on hub startup so previously persisted member summaries are treated as stale
   * until a fresh authenticated check-in arrives.
   */
  markHubRestartStale(): number {
    if (!this.isHubEnabled()) return 0;
    return this.store.fleet.markAllMembersRestartStale(
      new Date(this.nowFn()).toISOString(),
    );
  }

  /**
   * Opts this installation into the Hub role (off by default). Generates an immutable
   * random `serverId` and Ed25519 keypair stored strictly outside `registry.db`.
   */
  enableHub(hubOrigin: string, options?: { allowApprovedPrivateEndpoint?: boolean }): {
    serverId: string;
    publicKeyB64: string;
    hubOrigin: string;
  } {
    const validatedOrigin = validateFleetOrigin(hubOrigin, {
      allowTailscaleCgnat: true,
      allowApprovedPrivateEndpoint: options?.allowApprovedPrivateEndpoint === true,
    });
    const ring = this.keyStore.read();
    let hubKey = ring.hub ?? null;
    if (!hubKey) {
      const pair = generateFleetKeypair();
      hubKey = {
        serverId: generateServerId(),
        publicKeyB64: pair.publicKeyB64,
        privateKeyB64: pair.privateKeyB64,
      };
      this.keyStore.write({ ...ring, hub: hubKey });
    }
    this.store.setSetting(FLEET_HUB_ENABLED_SETTING, true);
    this.store.setSetting(FLEET_HUB_ORIGIN_SETTING, validatedOrigin);
    return {
      serverId: hubKey.serverId,
      publicKeyB64: hubKey.publicKeyB64,
      hubOrigin: validatedOrigin,
    };
  }

  private requireActiveHubKey(): {
    serverId: string;
    publicKeyB64: string;
    privateKeyB64: string;
    hubOrigin: string;
  } {
    if (!this.isHubEnabled()) {
      throw new FleetServiceError(
        403,
        "hub_disabled",
        "Fleet hub mode is not enabled on this server.",
      );
    }
    const hubOrigin = this.getHubOrigin();
    const hubKey = this.keyStore.read().hub ?? null;
    if (!hubOrigin || !hubKey) {
      throw new FleetServiceError(
        503,
        "hub_key_missing",
        "Hub signing key is missing (if restored from backup, re-enable hub and re-pair members).",
      );
    }
    return { ...hubKey, hubOrigin };
  }

  // ---------------------------------------------------------------------------
  // HUB: Pairing Invites & Confirmation
  // ---------------------------------------------------------------------------

  createPairingInvite(params: {
    label: string;
    dashboardOrigin: string;
    allowApprovedPrivateEndpoint?: boolean;
  }): {
    invite: FleetInviteRecord;
    inviteCode: string;
    hubOrigin: string;
    hubPublicKey: string;
  } {
    const hub = this.requireActiveHubKey();
    const cleanLabel = params.label.trim();
    if (cleanLabel.length < 1 || cleanLabel.length > 64) {
      throw new FleetServiceError(
        400,
        "invalid_label",
        "Server label must be between 1 and 64 characters.",
      );
    }
    const validatedDashboardOrigin = validateFleetOrigin(params.dashboardOrigin, {
      allowTailscaleCgnat: true,
      allowApprovedPrivateEndpoint: params.allowApprovedPrivateEndpoint === true,
    });

    const inviteCode = generateFleetInviteCode();
    const inviteSalt = generateRandomNonce(16);
    const inviteHash = hashInviteCode(inviteCode, inviteSalt);
    const nowMs = this.nowFn();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + FLEET_INVITE_TTL_MS).toISOString();

    const invite = this.store.fleet.createInvite(
      {
        id: `inv_${crypto.randomBytes(10).toString("hex")}`,
        hubServerId: hub.serverId,
        label: cleanLabel,
        dashboardOrigin: validatedDashboardOrigin,
        inviteSalt,
        inviteHash,
        hubNonce: generateRandomNonce(24),
        createdAt,
        expiresAt,
      },
      this.maxMembers,
    );

    return {
      invite,
      inviteCode,
      hubOrigin: hub.hubOrigin,
      hubPublicKey: hub.publicKeyB64,
    };
  }

  /**
   * Handles pre-auth `POST /api/fleet/ingress/pair-hello` from a member initiating pairing.
   * Enforces 4 KiB cap, rate limits, 5-minute TTL, constant-time invite hash verification,
   * 5-attempt permanent lockout, and member Ed25519 key possession proof.
   */
  handlePairingHelloRaw(rawBodyText: string, sourceKey = "global"): {
    inviteId: string;
    hubServerId: string;
    hubPublicKey: string;
    hubNonce: string;
    sasCode: string;
  } {
    const nowMs = this.nowFn();
    if (Buffer.byteLength(rawBodyText, "utf8") > FLEET_MAX_REPORT_BYTES) {
      throw new FleetServiceError(
        413,
        "payload_too_large",
        "Pairing payload exceeds 4 KiB limit.",
      );
    }
    if (!this.rateLimiter.check(`pair:${sourceKey}`, 20, 60_000, nowMs)) {
      throw new FleetServiceError(
        429,
        "rate_limited",
        "Too many pairing attempts. Try again shortly.",
        30,
      );
    }
    const hub = this.requireActiveHubKey();

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBodyText);
    } catch {
      throw new FleetServiceError(400, "invalid_json", "Invalid JSON payload.");
    }
    const parsed = FleetPairingHelloSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new FleetServiceError(
        400,
        "invalid_schema",
        "Invalid pairing hello payload.",
      );
    }
    const hello = parsed.data;
    if (!isValidEd25519PublicKey(hello.memberPublicKey)) {
      throw new FleetServiceError(
        400,
        "invalid_public_key",
        "Member public key is not a valid Ed25519 key.",
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    this.store.fleet.expireStaleInvites(nowIso);
    const invite = this.store.fleet.getInvite(hello.inviteId);
    if (!invite) {
      throw new FleetServiceError(404, "invite_not_found", "Pairing invite not found.");
    }
    if (invite.status === "expired" || invite.expiresAt <= nowIso) {
      throw new FleetServiceError(410, "invite_expired", "Pairing invite has expired.");
    }
    if (invite.status === "locked") {
      throw new FleetServiceError(
        423,
        "invite_locked",
        `Pairing invite was locked after ${FLEET_INVITE_MAX_ATTEMPTS} failed attempts. Create a new invite.`,
      );
    }
    if (invite.status !== "open") {
      throw new FleetServiceError(
        409,
        "invite_unavailable",
        "Pairing invite has already been used.",
      );
    }

    if (!verifyInviteCodeHash(hello.inviteCode, invite.inviteSalt, invite.inviteHash)) {
      const attempt = this.store.fleet.recordInviteFailedAttempt(invite.id);
      if (attempt.locked) {
        throw new FleetServiceError(
          423,
          "invite_locked",
          `Pairing invite locked after ${FLEET_INVITE_MAX_ATTEMPTS} failed attempts.`,
        );
      }
      throw new FleetServiceError(401, "invalid_invite_code", "Invalid pairing invite code.");
    }

    const proofOk = verifyPairingHelloProof(
      {
        inviteId: hello.inviteId,
        hubOrigin: hub.hubOrigin,
        memberServerId: hello.memberServerId,
        memberPublicKey: hello.memberPublicKey,
        memberNonce: hello.memberNonce,
      },
      hello.memberProofSignature,
    );
    if (!proofOk) {
      throw new FleetServiceError(
        401,
        "invalid_key_proof",
        "Member failed Ed25519 key possession verification.",
      );
    }

    const sasCode = computePairingSas({
      hubServerId: hub.serverId,
      hubPublicKey: hub.publicKeyB64,
      memberServerId: hello.memberServerId,
      memberPublicKey: hello.memberPublicKey,
      hubOrigin: hub.hubOrigin,
      hubNonce: invite.hubNonce,
      memberNonce: hello.memberNonce,
    });

    const updated = this.store.fleet.markInvitePendingConfirmation({
      id: invite.id,
      memberServerId: hello.memberServerId,
      memberPublicKey: hello.memberPublicKey,
      memberNonce: hello.memberNonce,
      sasCode,
    });
    if (!updated) {
      throw new FleetServiceError(
        409,
        "invite_unavailable",
        "Pairing invite was already claimed.",
      );
    }

    return {
      inviteId: invite.id,
      hubServerId: hub.serverId,
      hubPublicKey: hub.publicKeyB64,
      hubNonce: invite.hubNonce,
      sasCode,
    };
  }

  /**
   * Hub owner confirms the matching SAS verification code and activates the member link.
   */
  confirmPairingOnHub(inviteId: string): FleetMemberRecord {
    this.requireActiveHubKey();
    const genesisAckToken = generateRandomNonce(24);
    const expectedAckHash = sha256Base64Url(genesisAckToken);
    const nowIso = new Date(this.nowFn()).toISOString();
    return this.store.fleet.consumeInviteAndActivateMember({
      inviteId,
      genesisAckToken,
      expectedAckHash,
      nowIso,
      maxMembers: this.maxMembers,
    });
  }

  /**
   * Handles signed `POST /api/fleet/ingress/pair-activate` once both owners have confirmed
   * the SAS code, delivering the signed genesis `nextAckToken` to the authenticated member.
   */
  handlePairingActivateRaw(rawBodyText: string): string {
    const nowMs = this.nowFn();
    if (Buffer.byteLength(rawBodyText, "utf8") > FLEET_MAX_REPORT_BYTES) {
      throw new FleetServiceError(413, "payload_too_large", "Payload exceeds 4 KiB limit.");
    }
    const hub = this.requireActiveHubKey();

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBodyText);
    } catch {
      throw new FleetServiceError(400, "invalid_json", "Invalid JSON payload.");
    }
    const msgCheck = FleetSignedMessageSchema.safeParse(parsedJson);
    if (!msgCheck.success) {
      throw new FleetServiceError(400, "invalid_schema", "Invalid signed message.");
    }
    const { envelope, signature, body } = msgCheck.data;
    if (
      envelope.operation !== "pair_activate" ||
      envelope.direction !== "member_to_hub" ||
      envelope.hubServerId !== hub.serverId
    ) {
      throw new FleetServiceError(400, "invalid_envelope", "Invalid activation envelope.");
    }
    this.assertFreshEnvelopeTimestamps(envelope, nowMs);

    const member = this.store.fleet.getMember(envelope.memberServerId);
    if (!member || member.status !== "active") {
      throw new FleetServiceError(
        409,
        "awaiting_hub_confirmation",
        "Waiting for the hub owner to confirm pairing.",
      );
    }

    const bodyCheck = z
      .object({ inviteId: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/) })
      .strict()
      .safeParse(body);
    if (!bodyCheck.success) {
      throw new FleetServiceError(400, "invalid_body", "Invalid activation body.");
    }
    const expectedDigest = sha256Base64Url(canonicalJson(bodyCheck.data));
    if (expectedDigest !== envelope.bodyDigest) {
      throw new FleetServiceError(400, "digest_mismatch", "Body digest mismatch.");
    }
    if (!verifyFleetEnvelope(envelope, signature, member.memberPublicKey)) {
      throw new FleetServiceError(401, "invalid_signature", "Invalid Ed25519 signature.");
    }

    const genesisToken = this.store.fleet.claimInviteGenesisToken(
      bodyCheck.data.inviteId,
      member.serverId,
    );
    if (!genesisToken) {
      throw new FleetServiceError(
        409,
        "already_activated",
        "Pairing activation token was already delivered or expired.",
      );
    }

    const response: FleetResponseEnvelope = {
      v: FLEET_PROTOCOL_VERSION,
      hubServerId: hub.serverId,
      memberServerId: member.serverId,
      pairingGeneration: member.pairingGeneration,
      operation: "pair_activate",
      requestSeq: envelope.seq,
      requestBodyDigest: envelope.bodyDigest,
      status: "ok",
      nextAckToken: genesisToken,
      issuedAtMs: nowMs,
    };
    const resSig = signFleetResponse(response, hub.privateKeyB64);
    return JSON.stringify({ response, signature: resSig });
  }

  // ---------------------------------------------------------------------------
  // HUB: Signed Member Report & Key Rotation Ingestion
  // ---------------------------------------------------------------------------

  private assertFreshEnvelopeTimestamps(envelope: FleetEnvelope, nowMs: number): void {
    if (envelope.expiresAtMs < nowMs) {
      throw new FleetServiceError(401, "envelope_expired", "Signed message has expired.");
    }
    if (Math.abs(nowMs - envelope.issuedAtMs) > FLEET_MAX_CLOCK_SKEW_MS) {
      throw new FleetServiceError(
        401,
        "clock_skew_exceeded",
        "Signed message timestamp exceeds allowed 60-second clock skew.",
      );
    }
  }

  private verifyMemberSignatureWithGrace(
    envelope: FleetEnvelope,
    signature: string,
    member: FleetMemberRecord,
    nowMs: number,
  ): boolean {
    if (verifyFleetEnvelope(envelope, signature, member.memberPublicKey)) {
      return true;
    }
    if (
      member.previousPublicKey &&
      member.previousKeyExpiresAt &&
      Date.parse(member.previousKeyExpiresAt) > nowMs
    ) {
      return verifyFleetEnvelope(envelope, signature, member.previousPublicKey);
    }
    return false;
  }

  /**
   * Handles pre-auth `POST /api/fleet/ingress/report`.
   * Fast-path checks (4 KiB cap, rate limits, member lookup, status, generation, timestamps)
   * run BEFORE Ed25519 verification to protect hub CPU.
   */
  handleMemberReportRaw(
    rawBodyText: string,
    sourceKey = "local",
  ): {
    status: number;
    responseJson: string;
    member: FleetMemberRecord;
  } {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const unauthKey = `unauth:report:${sourceKey}`;
    const unauthGlobalKey = "unauth:report:global";
    const rejectUnauthenticated = (
      status: number,
      code: string,
      message: string,
    ): FleetServiceError => {
      const perSourceAllowed = this.rateLimiter.check(
        unauthKey,
        60,
        60_000,
        nowMs,
      );
      const globalAllowed = this.rateLimiter.check(
        unauthGlobalKey,
        600,
        60_000,
        nowMs,
      );
      if (!perSourceAllowed || !globalAllowed) {
        return new FleetServiceError(
          429,
          "rate_limited",
          "Too many invalid fleet report requests.",
          30,
        );
      }
      return new FleetServiceError(status, code, message);
    };

    // 1. Pre-auth 4 KiB cap BEFORE JSON parsing
    if (Buffer.byteLength(rawBodyText, "utf8") > FLEET_MAX_REPORT_BYTES) {
      throw rejectUnauthenticated(
        413,
        "payload_too_large",
        "Member report exceeds 4 KiB maximum payload.",
      );
    }

    // 1b. Pre-parse fast-reject when source or global invalid-report buckets are already
    // exhausted: drop malformed/unsigned floods immediately before JSON.parse or Ed25519
    // verification, while still allowing a bounded verification slot for paired members
    // sharing a NAT/proxy IP.
    const unauthSourceThrottled = this.rateLimiter.isExceeded(
      unauthKey,
      60,
      60_000,
      nowMs,
    );
    const unauthGlobalThrottled = this.rateLimiter.isExceeded(
      unauthGlobalKey,
      600,
      60_000,
      nowMs,
    );
    const unauthThrottled = unauthSourceThrottled || unauthGlobalThrottled;
    if (
      unauthThrottled &&
      (!rawBodyText.includes('"memberServerId"') ||
        !rawBodyText.includes('"signature"'))
    ) {
      throw new FleetServiceError(
        429,
        "rate_limited",
        "Too many invalid fleet report requests.",
        30,
      );
    }

    const hub = this.requireActiveHubKey();

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBodyText);
    } catch {
      throw rejectUnauthenticated(400, "invalid_json", "Invalid JSON payload.");
    }

    const msgCheck = FleetSignedMessageSchema.safeParse(parsedJson);
    if (!msgCheck.success) {
      throw rejectUnauthenticated(
        400,
        "invalid_envelope",
        "Invalid signed message format.",
      );
    }
    const { envelope, signature, body } = msgCheck.data;

    // 2. Fast-path member lookup + status + generation + clock skew BEFORE Ed25519 verification
    if (
      envelope.direction !== "member_to_hub" ||
      envelope.operation !== "report" ||
      envelope.hubServerId !== hub.serverId
    ) {
      throw rejectUnauthenticated(
        400,
        "invalid_envelope",
        "Envelope target or operation mismatch.",
      );
    }

    const member = this.store.fleet.getMember(envelope.memberServerId);
    if (!member) {
      throw rejectUnauthenticated(
        403,
        "unknown_member",
        "Unrecognized fleet member.",
      );
    }
    if (member.status === "revoked") {
      throw rejectUnauthenticated(
        403,
        "link_revoked",
        "Fleet link has been revoked.",
      );
    }
    if (member.status === "quarantined") {
      throw new FleetServiceError(
        409,
        "member_quarantined",
        "Fleet link is quarantined pending owner verification and re-pairing.",
      );
    }
    if (envelope.pairingGeneration !== member.pairingGeneration) {
      throw rejectUnauthenticated(
        403,
        "generation_mismatch",
        "Stale pairing generation; re-pairing required.",
      );
    }

    try {
      this.assertFreshEnvelopeTimestamps(envelope, nowMs);
    } catch (err) {
      if (err instanceof FleetServiceError) {
        throw rejectUnauthenticated(err.statusCode, err.code, err.message);
      }
      throw err;
    }

    // 3. Bound pre-verification crypto work ONLY for throttled sources/global floods
    // (never keyed by member.serverId before signature verification, so an external
    // attacker spoofing a known memberServerId cannot exhaust that member's allowance).
    if (
      (unauthSourceThrottled &&
        !this.rateLimiter.check(`verify:report:src:${sourceKey}`, 30, 60_000, nowMs)) ||
      (unauthGlobalThrottled &&
        !this.rateLimiter.check("verify:report:global", 240, 60_000, nowMs))
    ) {
      throw new FleetServiceError(
        429,
        "rate_limited",
        "Too many fleet report verification attempts.",
        30,
      );
    }
    const computedDigest = sha256Base64Url(canonicalJson(body));
    if (computedDigest !== envelope.bodyDigest) {
      throw rejectUnauthenticated(
        400,
        "digest_mismatch",
        "Report body digest mismatch.",
      );
    }
    if (!this.verifyMemberSignatureWithGrace(envelope, signature, member, nowMs)) {
      throw rejectUnauthenticated(
        401,
        "invalid_signature",
        "Invalid Ed25519 signature.",
      );
    }

    // 4. Authenticated per-member and global quotas (charged ONLY for cryptographically verified members)
    if (
      !this.rateLimiter.check(
        `member:${member.serverId}`,
        this.perMemberRatePerMin,
        60_000,
        nowMs,
      )
    ) {
      throw new FleetServiceError(
        429,
        "member_rate_limited",
        "Member report rate limit exceeded.",
        30,
      );
    }
    if (!this.rateLimiter.check("global:report", this.globalRatePerMin, 60_000, nowMs)) {
      throw new FleetServiceError(
        503,
        "hub_busy",
        "Hub report intake is temporarily busy; retry with backoff.",
        15,
      );
    }

    // 5. Strict closed-enum payload validation (rejects ANY free text or extra keys)
    const reportCheck = FleetMemberReportPayloadSchema.safeParse(body);
    if (!reportCheck.success) {
      throw new FleetServiceError(
        400,
        "invalid_report_schema",
        "Report contains invalid or disallowed fields.",
      );
    }
    const report = reportCheck.data;

    // 6. 1-step idempotent retry check (dropped network reply from same boot & same payload)
    const cache = member.lastAckCache;
    if (
      cache &&
      envelope.seq === cache.seq &&
      envelope.instanceBootNonce === cache.bootNonce &&
      envelope.prevAckHash === cache.prevAckHash &&
      envelope.bodyDigest === cache.bodyDigest
    ) {
      return {
        status: 200,
        responseJson: cache.signedResponseJson,
        member,
      };
    }

    // 7. Replay & Cloned-VPS / Split-Brain Detection
    const seqNotAdvanced = envelope.seq <= member.lastSeq;
    const ackForked = envelope.prevAckHash !== member.expectedAckHash;
    if (seqNotAdvanced || ackForked) {
      const differentBoot =
        member.lastBootNonce !== null &&
        envelope.instanceBootNonce !== member.lastBootNonce;
      const conflictingReplayPayload =
        cache !== null &&
        envelope.seq === cache.seq &&
        envelope.bodyDigest !== cache.bodyDigest;

      if (differentBoot || ackForked || conflictingReplayPayload) {
        this.store.fleet.quarantineMember(
          member.serverId,
          "clone_detected",
          `Quarantined "${member.label}": conflicting sequence or forked acknowledgement chain detected (possible cloned VPS snapshot).`,
          nowIso,
        );
        throw new FleetServiceError(
          409,
          "clone_detected_quarantined",
          "Conflicting identity chain detected; link quarantined pending owner re-pair.",
        );
      }
      throw new FleetServiceError(409, "replay_rejected", "Replayed sequence number rejected.");
    }

    // 8. Issue fresh nextAckToken, sign hub response, and UPSERT bounded member row atomically
    const nextAckToken = generateRandomNonce(24);
    const nextExpectedAckHash = sha256Base64Url(nextAckToken);
    const response: FleetResponseEnvelope = {
      v: FLEET_PROTOCOL_VERSION,
      hubServerId: hub.serverId,
      memberServerId: member.serverId,
      pairingGeneration: member.pairingGeneration,
      operation: "report",
      requestSeq: envelope.seq,
      requestBodyDigest: envelope.bodyDigest,
      status: "ok",
      nextAckToken,
      issuedAtMs: nowMs,
    };
    const responseJson = JSON.stringify({
      response,
      signature: signFleetResponse(response, hub.privateKeyB64),
    });

    const updated = this.store.fleet.commitMemberReport({
      serverId: member.serverId,
      seq: envelope.seq,
      bootNonce: envelope.instanceBootNonce,
      nextExpectedAckHash,
      lastAckCache: {
        seq: envelope.seq,
        bootNonce: envelope.instanceBootNonce,
        prevAckHash: envelope.prevAckHash,
        bodyDigest: envelope.bodyDigest,
        nextAckToken,
        signedResponseJson: responseJson,
      },
      report,
      receivedAtMs: nowMs,
      nowIso,
    });

    return { status: 200, responseJson, member: updated };
  }

  /**
   * Handles signed `POST /api/fleet/ingress/rotate-key` from an active member rotating
   * its Ed25519 link signing key (dual-key proof of possession: signed by old key + proof
   * signed by new key).
   */
  handleMemberKeyRotationRaw(rawBodyText: string): {
    status: number;
    responseJson: string;
    member: FleetMemberRecord;
  } {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    if (Buffer.byteLength(rawBodyText, "utf8") > FLEET_MAX_REPORT_BYTES) {
      throw new FleetServiceError(413, "payload_too_large", "Payload exceeds 4 KiB limit.");
    }
    const hub = this.requireActiveHubKey();

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBodyText);
    } catch {
      throw new FleetServiceError(400, "invalid_json", "Invalid JSON payload.");
    }
    const msgCheck = FleetSignedMessageSchema.safeParse(parsedJson);
    if (!msgCheck.success) {
      throw new FleetServiceError(400, "invalid_envelope", "Invalid signed message.");
    }
    const { envelope, signature, body } = msgCheck.data;
    if (
      envelope.direction !== "member_to_hub" ||
      envelope.operation !== "rotate_key" ||
      envelope.hubServerId !== hub.serverId
    ) {
      throw new FleetServiceError(400, "invalid_envelope", "Invalid key rotation envelope.");
    }

    const member = this.store.fleet.getMember(envelope.memberServerId);
    if (!member || (member.status !== "active" && member.status !== "paused")) {
      throw new FleetServiceError(403, "member_inactive", "Member link is not active.");
    }
    this.assertFreshEnvelopeTimestamps(envelope, nowMs);

    const bodyCheck = FleetRotateKeyBodySchema.safeParse(body);
    if (!bodyCheck.success) {
      throw new FleetServiceError(400, "invalid_body", "Invalid key rotation body.");
    }
    const rotateBody = bodyCheck.data;
    if (sha256Base64Url(canonicalJson(rotateBody)) !== envelope.bodyDigest) {
      throw new FleetServiceError(400, "digest_mismatch", "Body digest mismatch.");
    }

    // 1-step idempotent retry recovery for a lost key-rotation response:
    // After committing rotation, `member.pairingGeneration` has incremented by 1 and
    // the previous key moved to `member.previousPublicKey`. Allow replaying the exact
    // cached rotation envelope to recover the signed acknowledgement without quarantining.
    const cache = member.lastAckCache;
    if (
      cache &&
      envelope.pairingGeneration === member.pairingGeneration - 1 &&
      envelope.seq === cache.seq &&
      envelope.instanceBootNonce === cache.bootNonce &&
      envelope.prevAckHash === cache.prevAckHash &&
      envelope.bodyDigest === cache.bodyDigest &&
      member.previousPublicKey !== null &&
      member.previousKeyExpiresAt !== null &&
      Date.parse(member.previousKeyExpiresAt) > nowMs &&
      verifyFleetEnvelope(envelope, signature, member.previousPublicKey)
    ) {
      return {
        status: 200,
        responseJson: cache.signedResponseJson,
        member,
      };
    }

    if (envelope.pairingGeneration !== member.pairingGeneration) {
      throw new FleetServiceError(403, "generation_mismatch", "Pairing generation mismatch.");
    }
    if (
      !isValidEd25519PublicKey(rotateBody.newPublicKey) ||
      rotateBody.newPublicKey === member.memberPublicKey
    ) {
      throw new FleetServiceError(
        400,
        "invalid_new_key",
        "New public key must be a distinct, valid Ed25519 key.",
      );
    }
    // Must be signed by the CURRENT member key (not an old grace key)
    if (!verifyFleetEnvelope(envelope, signature, member.memberPublicKey)) {
      throw new FleetServiceError(401, "invalid_signature", "Invalid current key signature.");
    }
    // Must ALSO include proof of possession signed by the NEW private key
    const newProofOk = verifyKeyRotationProof(
      {
        hubServerId: hub.serverId,
        memberServerId: member.serverId,
        pairingGeneration: member.pairingGeneration,
        seq: envelope.seq,
        oldPublicKey: member.memberPublicKey,
        newPublicKey: rotateBody.newPublicKey,
      },
      rotateBody.newKeyProofSignature,
    );
    if (!newProofOk) {
      throw new FleetServiceError(
        401,
        "invalid_new_key_proof",
        "New Ed25519 key failed possession proof.",
      );
    }
    if (
      envelope.seq <= member.lastSeq ||
      envelope.prevAckHash !== member.expectedAckHash
    ) {
      throw new FleetServiceError(409, "replay_or_fork", "Sequence or acknowledgement mismatch.");
    }

    const nextAckToken = generateRandomNonce(24);
    const nextExpectedAckHash = sha256Base64Url(nextAckToken);
    const nextGen = member.pairingGeneration + 1;
    const response: FleetResponseEnvelope = {
      v: FLEET_PROTOCOL_VERSION,
      hubServerId: hub.serverId,
      memberServerId: member.serverId,
      pairingGeneration: nextGen,
      operation: "rotate_key",
      requestSeq: envelope.seq,
      requestBodyDigest: envelope.bodyDigest,
      status: "rotated",
      nextAckToken,
      issuedAtMs: nowMs,
    };
    const responseJson = JSON.stringify({
      response,
      signature: signFleetResponse(response, hub.privateKeyB64),
    });

    const updated = this.store.fleet.commitMemberKeyRotation({
      serverId: member.serverId,
      seq: envelope.seq,
      bootNonce: envelope.instanceBootNonce,
      newPublicKey: rotateBody.newPublicKey,
      previousPublicKey: member.memberPublicKey,
      previousKeyExpiresAt: new Date(
        nowMs + FLEET_KEY_ROTATION_GRACE_MS,
      ).toISOString(),
      nextExpectedAckHash,
      lastAckCache: {
        seq: envelope.seq,
        bootNonce: envelope.instanceBootNonce,
        prevAckHash: envelope.prevAckHash,
        bodyDigest: envelope.bodyDigest,
        nextAckToken,
        signedResponseJson: responseJson,
      },
      nowIso,
    });

    return { status: 200, responseJson, member: updated };
  }

  revokeMemberOnHub(serverId: string): FleetMemberRecord {
    this.requireActiveHubKey();
    const nowIso = new Date(this.nowFn()).toISOString();
    const updated = this.store.fleet.revokeMember(serverId, nowIso);
    if (!updated) {
      throw new FleetServiceError(404, "member_not_found", "Fleet member not found.");
    }
    this.store.fleet.cancelOpenHubProposalsForServer(
      serverId,
      "link_revoked",
      nowIso,
    );
    return updated;
  }

  // ---------------------------------------------------------------------------
  // MEMBER: Pairing, Signed Check-Ins, Key Rotation, & Local Revocation
  // ---------------------------------------------------------------------------

  private ensureMemberKeypair(): {
    serverId: string;
    publicKeyB64: string;
    privateKeyB64: string;
  } {
    const ring = this.keyStore.read();
    if (ring.member) return ring.member;
    const pair = generateFleetKeypair();
    const created = {
      serverId: generateServerId(),
      publicKeyB64: pair.publicKeyB64,
      privateKeyB64: pair.privateKeyB64,
    };
    this.keyStore.write({ ...ring, member: created });
    return created;
  }

  /**
   * Member owner enters an invite ID + code from the hub dashboard and initiates pairing.
   * Validates hub origin & DNS (blocking SSRF/metadata/loopback), generates an isolated
   * Ed25519 keypair in `fleet-link.key`, and returns the SAS verification code to compare.
   */
  async initiatePairingOnMember(params: {
    hubOrigin: string;
    inviteId: string;
    inviteCode: string;
    allowApprovedPrivateEndpoint?: boolean;
  }): Promise<{
    link: FleetMemberLinkRecord;
    sasCode: string;
  }> {
    const validatedOrigin = validateFleetOrigin(params.hubOrigin, {
      allowTailscaleCgnat: true,
      allowApprovedPrivateEndpoint: params.allowApprovedPrivateEndpoint === true,
    });
    const existingLink = this.store.fleet.getMemberLink();
    if (existingLink && existingLink.status === "active") {
      throw new FleetServiceError(
        409,
        "already_paired",
        "This server is already paired with a hub. Disconnect the active link before pairing with a new hub.",
      );
    }
    // Always generate a fresh dedicated Ed25519 keypair when pairing a member
    const existingRing = this.keyStore.read();
    const pair = generateFleetKeypair();
    const memberKey = {
      serverId: existingRing.member?.serverId ?? generateServerId(),
      publicKeyB64: pair.publicKeyB64,
      privateKeyB64: pair.privateKeyB64,
    };
    this.keyStore.write({ ...existingRing, member: memberKey, pendingMember: null });

    const memberNonce = generateRandomNonce(24);
    const memberProofSignature = signPairingHelloProof(
      {
        inviteId: params.inviteId,
        hubOrigin: validatedOrigin,
        memberServerId: memberKey.serverId,
        memberPublicKey: memberKey.publicKeyB64,
        memberNonce,
      },
      memberKey.privateKeyB64,
    );

    const payload = JSON.stringify({
      v: FLEET_PROTOCOL_VERSION,
      inviteId: params.inviteId,
      inviteCode: params.inviteCode,
      memberServerId: memberKey.serverId,
      memberPublicKey: memberKey.publicKeyB64,
      memberNonce,
      memberProofSignature,
    });

    const resp = await this.transport.postJson({
      origin: validatedOrigin,
      path: "/api/fleet/ingress/pair-hello",
      body: payload,
      timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
      allowPrivateEndpoint: params.allowApprovedPrivateEndpoint === true,
      ...(this.lookupFn ? { lookupFn: this.lookupFn } : {}),
    });

    if (resp.status !== 200) {
      let errMsg = `Hub rejected pairing hello (HTTP ${resp.status}).`;
      try {
        const parsed = JSON.parse(resp.bodyText) as { error?: string };
        if (parsed.error) errMsg = parsed.error;
      } catch {
        // keep generic message
      }
      throw new FleetServiceError(resp.status || 502, "pairing_rejected", errMsg);
    }

    const helloRes = z
      .object({
        inviteId: z.string(),
        hubServerId: z.string(),
        hubPublicKey: z.string(),
        hubNonce: z.string(),
        sasCode: z.string(),
      })
      .strict()
      .parse(JSON.parse(resp.bodyText));

    if (!isValidEd25519PublicKey(helloRes.hubPublicKey)) {
      throw new FleetServiceError(
        502,
        "invalid_hub_key",
        "Hub returned an invalid Ed25519 public key.",
      );
    }

    // Independently recompute the SAS code locally from our own view of hubOrigin + keys + nonces
    const localSas = computePairingSas({
      hubServerId: helloRes.hubServerId,
      hubPublicKey: helloRes.hubPublicKey,
      memberServerId: memberKey.serverId,
      memberPublicKey: memberKey.publicKeyB64,
      hubOrigin: validatedOrigin,
      hubNonce: helloRes.hubNonce,
      memberNonce,
    });
    if (localSas !== helloRes.sasCode) {
      throw new FleetServiceError(
        409,
        "sas_mismatch",
        "Verification code mismatch between hub and member — possible origin mismatch or MITM.",
      );
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    const link = this.store.fleet.saveMemberLink({
      hubServerId: helloRes.hubServerId,
      hubOrigin: validatedOrigin,
      hubPublicKey: helloRes.hubPublicKey,
      pairingGeneration: 1,
      status: "pending_confirmation",
      inviteId: params.inviteId,
      sasCode: localSas,
      memberNonce,
      hubNonce: helloRes.hubNonce,
      lastSeq: 0,
      nextAckToken: null,
      allowPrivateEndpoint: params.allowApprovedPrivateEndpoint === true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    return { link, sasCode: localSas };
  }

  /**
   * Member owner confirms the matching SAS code and completes activation with the hub.
   */
  async confirmPairingOnMember(): Promise<FleetMemberLinkRecord> {
    const link = this.store.fleet.getMemberLink();
    if (!link || link.status !== "pending_confirmation" || !link.inviteId) {
      throw new FleetServiceError(
        409,
        "no_pending_pairing",
        "No pending pairing to confirm on this server.",
      );
    }
    const memberKey = this.keyStore.read().member ?? null;
    if (!memberKey) {
      this.store.fleet.updateMemberLinkStatus(
        "repair_required",
        new Date(this.nowFn()).toISOString(),
      );
      throw new FleetServiceError(
        409,
        "member_key_missing",
        "Local link key is missing; start pairing again.",
      );
    }

    const nowMs = this.nowFn();
    const body = { inviteId: link.inviteId };
    const envelope: FleetEnvelope = {
      v: FLEET_PROTOCOL_VERSION,
      hubServerId: link.hubServerId,
      memberServerId: memberKey.serverId,
      pairingGeneration: link.pairingGeneration,
      direction: "member_to_hub",
      operation: "pair_activate",
      seq: 1,
      instanceBootNonce: this.instanceBootNonce,
      prevAckHash: sha256Base64Url(`genesis:${link.inviteId}`),
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 30_000,
      bodyDigest: sha256Base64Url(canonicalJson(body)),
    };
    const signature = signFleetEnvelope(envelope, memberKey.privateKeyB64);

    const resp = await this.transport.postJson({
      origin: link.hubOrigin,
      path: "/api/fleet/ingress/pair-activate",
      body: JSON.stringify({ envelope, signature, body }),
      timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
      allowPrivateEndpoint: link.allowPrivateEndpoint,
      ...(this.lookupFn ? { lookupFn: this.lookupFn } : {}),
    });

    if (resp.status !== 200) {
      let errMsg = `Hub has not activated pairing yet (HTTP ${resp.status}).`;
      try {
        const parsed = JSON.parse(resp.bodyText) as { error?: string };
        if (parsed.error) errMsg = parsed.error;
      } catch {
        // ignore
      }
      throw new FleetServiceError(resp.status || 502, "activation_failed", errMsg);
    }

    const signedRes = FleetSignedResponseSchema.parse(JSON.parse(resp.bodyText));
    if (
      !verifyFleetResponse(signedRes.response, signedRes.signature, link.hubPublicKey) ||
      signedRes.response.hubServerId !== link.hubServerId ||
      signedRes.response.memberServerId !== memberKey.serverId ||
      signedRes.response.requestBodyDigest !== envelope.bodyDigest
    ) {
      throw new FleetServiceError(
        502,
        "invalid_hub_response",
        "Hub activation response failed cryptographic verification.",
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    return this.store.fleet.saveMemberLink({
      ...link,
      pairingGeneration: signedRes.response.pairingGeneration,
      status: "active",
      inviteId: null,
      lastSeq: 0,
      nextAckToken: signedRes.response.nextAckToken,
      updatedAt: nowIso,
    });
  }

  /**
   * Verifies member link key integrity (detecting restored backups where `fleet-link.key`
   * was intentionally excluded) and returns the active link + private key.
   */
  private requireActiveMemberLinkAndKey(): {
    link: FleetMemberLinkRecord;
    memberKey: { serverId: string; publicKeyB64: string; privateKeyB64: string };
  } {
    const link = this.store.fleet.getMemberLink();
    if (!link) {
      throw new FleetServiceError(404, "not_paired", "This server is not paired with a hub.");
    }
    if (link.status !== "active") {
      throw new FleetServiceError(
        409,
        "link_not_active",
        `Member link is not active (status: ${link.status}).`,
      );
    }
    const memberKey = this.keyStore.read().member ?? null;
    if (!memberKey || !link.nextAckToken) {
      this.store.fleet.updateMemberLinkStatus(
        "repair_required",
        new Date(this.nowFn()).toISOString(),
      );
      throw new FleetServiceError(
        409,
        "repair_required",
        "Link key is missing (for example after restoring from backup). Re-pair this server to reconnect.",
      );
    }
    return { link, memberKey };
  }

  buildOutboundReportPayload(): FleetMemberReportPayload {
    const nowMs = this.nowFn();
    if (!this.telemetryCollector) {
      throw new FleetServiceError(
        503,
        "telemetry_unavailable",
        "Telemetry collector is not configured.",
      );
    }
    const local = buildLocalCapacitySummary({
      store: this.store,
      telemetryCollector: this.telemetryCollector,
      restartRecovery: this.restartRecovery,
      isHeavyWorkActive: this.isHeavyWorkActive,
      isSelfUpdating: this.isSelfUpdating,
      nowMs,
    });
    const collectedAtMs = local.collectedAt
      ? Date.parse(local.collectedAt)
      : nowMs;
    const localFilesystems = local.snapshot.filesystems ?? [];
    const validFleetDeviceIdRe = /^(?:dev:\d{1,20}|fs-\d{1,6})$/;
    const usedIds = new Set(
      localFilesystems
        .map((fs) => fs.deviceId)
        .filter((id) => validFleetDeviceIdRe.test(id)),
    );
    let fallbackIndex = 0;
    const outboundFilesystems = localFilesystems.map((fs) => {
      if (validFleetDeviceIdRe.test(fs.deviceId)) {
        return fs;
      }
      while (usedIds.has(`fs-${fallbackIndex}`)) {
        fallbackIndex += 1;
      }
      const mappedId = `fs-${fallbackIndex}`;
      usedIds.add(mappedId);
      fallbackIndex += 1;
      return { ...fs, deviceId: mappedId };
    });
    return FleetMemberReportPayloadSchema.parse({
      operationalState: local.snapshot.operationalState,
      arch: local.snapshot.arch,
      collectedAtMs: Number.isFinite(collectedAtMs) ? collectedAtMs : nowMs,
      cpuWarmupComplete: local.snapshot.cpuWarmupComplete,
      heavyWorkActive: local.snapshot.heavyWorkActive,
      counts: local.counts,
      cpu: local.snapshot.cpu,
      memory: local.snapshot.memory,
      filesystems: outboundFilesystems,
      ...(local.snapshot.pressure ? { pressure: local.snapshot.pressure } : {}),
    });
  }

  /**
   * Low-level single outbound exchange executed strictly inside `withMemberExchangeLock`.
   * Persists the exact request metadata in `fleet_member_link.pending_exchange_json` before
   * sending over the network so any lost HTTP response can be replayed with the exact same
   * `(seq, bootNonce, prevAckHash, bodyDigest)` and recovered from the hub's 1-step cache
   * without advancing or forking the acknowledgement chain.
   */
  private async transmitMemberExchangeOnceLocked(params: {
    link: FleetMemberLinkRecord;
    memberKey: { serverId: string; publicKeyB64: string; privateKeyB64: string };
    pending: FleetPendingMemberExchange;
    body: unknown;
    errorCodeOnNon200: string;
  }): Promise<{
    signedRes: z.output<typeof FleetSignedResponseSchema>;
    updatedLink: FleetMemberLinkRecord;
  }> {
    const { link, memberKey, pending, body, errorCodeOnNon200 } = params;
    const nowMs = this.nowFn();
    const fence = {
      expectedHubServerId: link.hubServerId,
      expectedPairingGeneration: link.pairingGeneration,
    };

    const envelope: FleetEnvelope = {
      v: FLEET_PROTOCOL_VERSION,
      hubServerId: link.hubServerId,
      memberServerId: memberKey.serverId,
      pairingGeneration: link.pairingGeneration,
      direction: "member_to_hub",
      operation: pending.operation as FleetOperation,
      seq: pending.seq,
      instanceBootNonce: pending.bootNonce,
      prevAckHash: pending.prevAckHash,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 30_000,
      bodyDigest: pending.bodyDigest,
    };
    const signature = signFleetEnvelope(envelope, memberKey.privateKeyB64);
    const serialized = JSON.stringify({ envelope, signature, body });
    if (Buffer.byteLength(serialized, "utf8") > FLEET_MAX_REPORT_BYTES) {
      throw new FleetServiceError(
        413,
        pending.operation === "report" ? "report_too_large" : "payload_too_large",
        pending.operation === "report"
          ? "Outbound member report exceeded 4 KiB budget."
          : "Outbound member message exceeded 4 KiB budget.",
      );
    }

    // Persist exact pending exchange BEFORE transmitting so a lost reply or crash
    // can safely replay this exact (seq, bootNonce, prevAckHash, bodyDigest).
    this.store.fleet.setPendingMemberExchange(
      pending,
      fence,
      new Date(nowMs).toISOString(),
    );

    const resp = await this.transport.postJson({
      origin: link.hubOrigin,
      path: pending.path,
      body: serialized,
      timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
      allowPrivateEndpoint: link.allowPrivateEndpoint,
      ...(this.lookupFn ? { lookupFn: this.lookupFn } : {}),
    });

    const afterMs = this.nowFn();
    const afterIso = new Date(afterMs).toISOString();

    if (resp.status === 403 || resp.status === 409) {
      let code = "hub_rejected";
      try {
        const parsed = JSON.parse(resp.bodyText) as { code?: string };
        if (parsed.code) code = parsed.code;
      } catch {
        // ignore
      }
      if (code === "link_revoked") {
        this.store.fleet.setPendingMemberExchange(null, fence, afterIso);
        this.store.fleet.updateMemberLinkStatus("revoked", afterIso, fence);
      } else if (
        code === "member_quarantined" ||
        code === "clone_detected_quarantined"
      ) {
        this.store.fleet.setPendingMemberExchange(null, fence, afterIso);
        this.store.fleet.updateMemberLinkStatus("repair_required", afterIso, fence);
      } else if (pending.operation !== "rotate_key") {
        // Non-retryable rejection (e.g. invalid_envelope) — do not keep poisoned pending exchange
        // unless it was a replay/fork error where keeping state helps diagnosis.
        if (code !== "replay_rejected" && code !== "replay_or_fork") {
          this.store.fleet.setPendingMemberExchange(null, fence, afterIso);
        }
      }
      throw new FleetServiceError(
        resp.status,
        code,
        pending.operation === "report"
          ? `Hub rejected report (${code}).`
          : `Hub rejected ${pending.operation} (${code}).`,
      );
    }

    if (resp.status !== 200) {
      throw new FleetServiceError(
        resp.status || 502,
        errorCodeOnNon200,
        `Hub returned HTTP ${resp.status}.`,
        resp.retryAfterSeconds,
      );
    }

    const signedRes = FleetSignedResponseSchema.parse(JSON.parse(resp.bodyText));
    if (
      !verifyFleetResponse(
        signedRes.response,
        signedRes.signature,
        link.hubPublicKey,
      ) ||
      signedRes.response.hubServerId !== link.hubServerId ||
      signedRes.response.memberServerId !== memberKey.serverId ||
      signedRes.response.requestSeq !== pending.seq ||
      signedRes.response.requestBodyDigest !== pending.bodyDigest
    ) {
      throw new FleetServiceError(
        502,
        "invalid_hub_response",
        "Hub acknowledgement failed signature verification.",
      );
    }

    if (pending.operation === "rotate_key" && signedRes.response.status !== "rotated") {
      throw new FleetServiceError(
        502,
        "invalid_hub_response",
        "Hub key rotation acknowledgement failed verification.",
      );
    }

    if (signedRes.response.responseBodyDigest !== undefined) {
      const actualDigest = sha256Base64Url(canonicalJson(signedRes.body));
      if (actualDigest !== signedRes.response.responseBodyDigest) {
        throw new FleetServiceError(
          502,
          "invalid_hub_response",
          "Hub response body digest mismatch.",
        );
      }
    }

    // If this exchange was a key rotation, promote the staged `pendingMember` keypair
    // atomically before advancing the link's pairingGeneration and ack token.
    if (pending.operation === "rotate_key") {
      const rotateBody = body as { newPublicKey?: string };
      const ring = this.keyStore.read();
      if (
        ring.pendingMember &&
        ring.pendingMember.publicKeyB64 === rotateBody.newPublicKey
      ) {
        this.keyStore.write({
          ...ring,
          member: {
            serverId: memberKey.serverId,
            publicKeyB64: ring.pendingMember.publicKeyB64,
            privateKeyB64: ring.pendingMember.privateKeyB64,
          },
          pendingMember: null,
        });
      }
    }

    const updatedLink = this.store.fleet.advanceMemberLinkAck({
      seq: pending.seq,
      nextAckToken: signedRes.response.nextAckToken,
      pairingGeneration: signedRes.response.pairingGeneration,
      nowIso: afterIso,
      expectedHubServerId: link.hubServerId,
      expectedPairingGeneration: link.pairingGeneration,
    });

    return { signedRes, updatedLink };
  }

  /**
   * Replays any persisted unacknowledged exchange at `link.lastSeq + 1` before a new
   * outbound exchange is sent. Returns the recovered response when the pending exchange
   * matches the caller's exact request (e.g. retried `confirm_proposal` for the same
   * `operationId`, or retried `rotate_key`).
   */
  private async recoverPendingMemberExchangeLocked(options?: {
    matchConfirmOperationId?: string;
    matchRotateKey?: boolean;
    matchPollProposals?: boolean;
  }): Promise<{
    recoveredMatchingResponse?: {
      signedRes: z.output<typeof FleetSignedResponseSchema>;
      updatedLink: FleetMemberLinkRecord;
      pendingBody: unknown;
    };
    recoveredPollProposal?: {
      proposal: FleetWireProposal;
      link: FleetMemberLinkRecord;
      memberServerId: string;
    };
  }> {
    const { link, memberKey } = this.requireActiveMemberLinkAndKey();
    const pending = link.pendingExchange;
    if (!pending) return {};

    if (
      pending.seq !== link.lastSeq + 1 ||
      pending.hubServerId !== link.hubServerId ||
      pending.pairingGeneration !== link.pairingGeneration ||
      pending.prevAckHash !== sha256Base64Url(link.nextAckToken!)
    ) {
      // Stale leftover from an already-advanced ack or previous pairing — clear it.
      this.store.fleet.setPendingMemberExchange(
        null,
        {
          expectedHubServerId: link.hubServerId,
          expectedPairingGeneration: link.pairingGeneration,
        },
        new Date(this.nowFn()).toISOString(),
      );
      return {};
    }

    const pendingBody = pending.body;

    const { signedRes, updatedLink } = await this.transmitMemberExchangeOnceLocked({
      link,
      memberKey,
      pending,
      body: pendingBody,
      errorCodeOnNon200:
        pending.operation === "report"
          ? "report_delivery_failed"
          : pending.operation === "rotate_key"
            ? "key_rotation_failed"
            : "hub_unreachable",
    });

    if (
      options?.matchRotateKey &&
      pending.operation === "rotate_key"
    ) {
      return {
        recoveredMatchingResponse: { signedRes, updatedLink, pendingBody },
      };
    }

    if (
      options?.matchPollProposals &&
      pending.operation === "poll_proposals"
    ) {
      return {
        recoveredMatchingResponse: { signedRes, updatedLink, pendingBody },
      };
    }

    if (
      options?.matchConfirmOperationId &&
      pending.operation === "confirm_proposal" &&
      typeof pendingBody === "object" &&
      pendingBody !== null &&
      (pendingBody as { operationId?: unknown }).operationId ===
        options.matchConfirmOperationId
    ) {
      return {
        recoveredMatchingResponse: { signedRes, updatedLink, pendingBody },
      };
    }

    // If an unrelated exchange recovered a dropped `poll_proposals` reply that carried
    // a delivered restart proposal, hand it back so the caller ingests it AFTER
    // releasing `withMemberExchangeLock` (preventing both lost proposals and lock deadlock).
    if (pending.operation === "poll_proposals") {
      const parsedPoll = FleetPollProposalsResponseBodySchema.safeParse(
        signedRes.body,
      );
      if (parsedPoll.success && parsedPoll.data.proposal) {
        return {
          recoveredPollProposal: {
            proposal: parsedPoll.data.proposal,
            link: updatedLink,
            memberServerId: memberKey.serverId,
          },
        };
      }
    }

    return {};
  }

  /**
   * Sends a single signed closed-enum capacity report from this member to its hub
   * and cryptographically verifies the hub's signed acknowledgement.
   */
  async sendMemberReportNow(
    overridePayload?: FleetMemberReportPayload,
  ): Promise<FleetMemberLinkRecord> {
    let recoveredPoll:
      | {
          proposal: FleetWireProposal;
          link: FleetMemberLinkRecord;
          memberServerId: string;
        }
      | undefined;
    try {
      return await this.withMemberExchangeLock(async () => {
        const recovered = await this.recoverPendingMemberExchangeLocked();
        recoveredPoll = recovered.recoveredPollProposal;
        const { link, memberKey } = this.requireActiveMemberLinkAndKey();
        const body = overridePayload
          ? FleetMemberReportPayloadSchema.parse(overridePayload)
          : this.buildOutboundReportPayload();
        const nextSeq = link.lastSeq + 1;
        const pending: FleetPendingMemberExchange = {
          path: "/api/fleet/ingress/report",
          operation: "report",
          seq: nextSeq,
          pairingGeneration: link.pairingGeneration,
          hubServerId: link.hubServerId,
          bootNonce: this.instanceBootNonce,
          prevAckHash: sha256Base64Url(link.nextAckToken!),
          bodyDigest: sha256Base64Url(canonicalJson(body)),
          body,
          createdAtMs: this.nowFn(),
        };
        const result = await this.transmitMemberExchangeOnceLocked({
          link,
          memberKey,
          pending,
          body,
          errorCodeOnNon200: "report_delivery_failed",
        });
        return result.updatedLink;
      });
    } finally {
      if (recoveredPoll) {
        await this.ingestProposalOnMember(
          recoveredPoll.proposal,
          recoveredPoll.link,
          recoveredPoll.memberServerId,
        ).catch(() => {});
      }
    }
  }

  /**
   * Owner-initiated link key rotation on the member: generates a fresh Ed25519 keypair,
   * stages it in `fleet-link.key` (`pendingMember`), signs the rotation with BOTH old
   * and new keys, verifies the hub's signed ack, and atomically promotes the new key.
   */
  async rotateOwnLinkKey(): Promise<{
    link: FleetMemberLinkRecord;
    newPublicKeyB64: string;
  }> {
    let recoveredPoll:
      | {
          proposal: FleetWireProposal;
          link: FleetMemberLinkRecord;
          memberServerId: string;
        }
      | undefined;
    try {
      return await this.withMemberExchangeLock(async () => {
        const recovered = await this.recoverPendingMemberExchangeLocked({
          matchRotateKey: true,
        });
        recoveredPoll = recovered.recoveredPollProposal;
        if (recovered.recoveredMatchingResponse) {
          const body = recovered.recoveredMatchingResponse.pendingBody as {
            newPublicKey: string;
          };
          return {
            link: recovered.recoveredMatchingResponse.updatedLink,
            newPublicKeyB64: body.newPublicKey,
          };
        }

        const { link, memberKey } = this.requireActiveMemberLinkAndKey();
        const nextPair = generateFleetKeypair();
        const nextSeq = link.lastSeq + 1;

        // Stage the candidate keypair BEFORE sending so a lost reply can still promote it.
        const ring = this.keyStore.read();
        this.keyStore.write({
          ...ring,
          pendingMember: {
            serverId: memberKey.serverId,
            publicKeyB64: nextPair.publicKeyB64,
            privateKeyB64: nextPair.privateKeyB64,
          },
        });

        const newKeyProofSignature = signKeyRotationProof(
          {
            hubServerId: link.hubServerId,
            memberServerId: memberKey.serverId,
            pairingGeneration: link.pairingGeneration,
            seq: nextSeq,
            oldPublicKey: memberKey.publicKeyB64,
            newPublicKey: nextPair.publicKeyB64,
          },
          nextPair.privateKeyB64,
        );
        const body = {
          newPublicKey: nextPair.publicKeyB64,
          newKeyProofSignature,
        };
        const pending: FleetPendingMemberExchange = {
          path: "/api/fleet/ingress/rotate-key",
          operation: "rotate_key",
          seq: nextSeq,
          pairingGeneration: link.pairingGeneration,
          hubServerId: link.hubServerId,
          bootNonce: this.instanceBootNonce,
          prevAckHash: sha256Base64Url(link.nextAckToken!),
          bodyDigest: sha256Base64Url(canonicalJson(body)),
          body,
          createdAtMs: this.nowFn(),
        };

        const { updatedLink } = await this.transmitMemberExchangeOnceLocked({
          link,
          memberKey,
          pending,
          body,
          errorCodeOnNon200: "key_rotation_failed",
        });
        return { link: updatedLink, newPublicKeyB64: nextPair.publicKeyB64 };
      });
    } finally {
      if (recoveredPoll) {
        await this.ingestProposalOnMember(
          recoveredPoll.proposal,
          recoveredPoll.link,
          recoveredPoll.memberServerId,
        ).catch(() => {});
      }
    }
  }

  /**
   * Local revocation on the member side: stops reporting, marks link revoked, and
   * removes the member's signing private key from `fleet-link.key`.
   */
  revokeHubLinkOnMember(): FleetMemberLinkRecord | null {
    this.stopMemberReporter();
    this.keyStore.clearMemberKey();
    const nowIso = new Date(this.nowFn()).toISOString();
    // Immediately cancel any unstarted local awaiting remote proposals on local revocation.
    for (const p of this.store.fleet.listMemberProposals(200)) {
      if (p.status === "awaiting_approval" || p.status === "requested") {
        this.store.fleet.setMemberProposalOutcome({
          pairingGeneration: p.pairingGeneration,
          operationId: p.operationId,
          status: "cancelled",
          reasonCode: "link_revoked",
          nowIso,
        });
      }
    }
    return this.store.fleet.updateMemberLinkStatus("revoked", nowIso);
  }

  // ---------------------------------------------------------------------------
  // MEMBER: Lightweight Background Reporter (30s + jitter, max 1 in flight,
  // exponential backoff up to 5m, newest-sample only — never a backlog)
  // ---------------------------------------------------------------------------

  startMemberReporter(intervalMs = DEFAULT_REPORT_INTERVAL_MS): void {
    if (!this.reporterStopped) return;
    this.reporterStopped = false;
    this.consecutiveFailures = 0;

    const scheduleNext = (delayMs: number) => {
      if (this.reporterStopped) return;
      if (this.reporterTimer) clearTimeout(this.reporterTimer);
      this.reporterTimer = setTimeout(() => {
        void tick();
      }, delayMs);
      this.reporterTimer.unref?.();
    };

    const tick = async () => {
      if (this.reporterStopped || this.reportInFlight) return;
      let link: FleetMemberLinkRecord | null;
      try {
        link = this.store.fleet.getMemberLink();
      } catch {
        // Store closed during shutdown; stop background reporter cleanly.
        this.stopMemberReporter();
        return;
      }
      if (!link || link.status !== "active") {
        scheduleNext(intervalMs);
        return;
      }
      this.reportInFlight = true;
      try {
        // Reconcile any unsynced local proposal statuses first (idempotent retry on lost acks)
        await this.reconcileMemberProposalStatuses();
        await this.sendMemberReportNow();
        if (this.getMemberProposalPolicy().allowRemoteProposals) {
          await this.pollNextProposalFromHub();
        }
        this.consecutiveFailures = 0;
        const jitter = Math.floor(Math.random() * DEFAULT_REPORT_JITTER_MS);
        scheduleNext(intervalMs + jitter);
      } catch (err) {
        this.consecutiveFailures += 1;
        const retryHintMs =
          err instanceof FleetServiceError && err.retryAfterSeconds
            ? err.retryAfterSeconds * 1000
            : 0;
        const expBackoff = Math.min(
          MAX_BACKOFF_MS,
          intervalMs * 2 ** Math.min(4, this.consecutiveFailures - 1),
        );
        const jitter = Math.floor(Math.random() * Math.min(10_000, expBackoff * 0.25));
        scheduleNext(Math.max(retryHintMs, expBackoff) + jitter);
      } finally {
        this.reportInFlight = false;
      }
    };

    scheduleNext(Math.floor(Math.random() * DEFAULT_REPORT_JITTER_MS));
  }

  stopMemberReporter(): void {
    this.reporterStopped = true;
    if (this.reporterTimer) {
      clearTimeout(this.reporterTimer);
      this.reporterTimer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Read-only Status Snapshot for Owner Dashboard / API
  // ---------------------------------------------------------------------------

  getStatusOverview(): {
    hubEnabled: boolean;
    hubServerId: string | null;
    hubOrigin: string | null;
    members: FleetMemberRecord[];
    invites: Array<Omit<FleetInviteRecord, "inviteSalt" | "inviteHash" | "genesisAckToken">>;
    memberLink: Omit<FleetMemberLinkRecord, "nextAckToken"> | null;
    recentEvents: ReturnType<RegistryStore["fleet"]["listStateEvents"]>;
  } {
    const ring = this.keyStore.read();
    const invites = this.store.fleet.listInvites().map((inv) => {
      const { inviteSalt: _s, inviteHash: _h, genesisAckToken: _g, ...safe } = inv;
      return safe;
    });
    const rawLink = this.store.fleet.getMemberLink();
    let safeLink: Omit<FleetMemberLinkRecord, "nextAckToken"> | null = null;
    if (rawLink) {
      // Detect restored backup missing fleet-link.key proactively
      if (rawLink.status === "active" && !ring.member) {
        const updated = this.store.fleet.updateMemberLinkStatus(
          "repair_required",
          new Date(this.nowFn()).toISOString(),
        );
        if (updated) {
          const { nextAckToken: _t, ...rest } = updated;
          safeLink = rest;
        }
      } else {
        const { nextAckToken: _t, ...rest } = rawLink;
        safeLink = rest;
      }
    }

    return {
      hubEnabled: this.isHubEnabled(),
      hubServerId: ring.hub?.serverId ?? null,
      hubOrigin: this.getHubOrigin(),
      members: this.store.fleet.listMembers(),
      invites,
      memberLink: safeLink,
      recentEvents: this.store.fleet.listStateEvents(50),
    };
  }

  /**
   * Builds the unified hub-local server overview (this server + all paired non-revoked members)
   * strictly from the local in-memory telemetry cache and SQLite rows — ZERO outbound network
   * calls or Docker processes, regardless of how many dashboards are open or how many members report.
   */
  listServersOverview(nowMs = this.nowFn()): {
    hubEnabled: boolean;
    hubServerId: string | null;
    hubOrigin: string | null;
    generatedAt: string;
    servers: Array<{
      serverId: string;
      label: string;
      dashboardOrigin: string | null;
      isLocal: boolean;
      operationalState: ServerOperationalState;
      placementPaused: boolean;
      quarantineReason: FleetQuarantineReason | null;
      arch: ServerCapacitySnapshot["arch"];
      lastContactAgeSeconds: number | null;
      sampleAgeSeconds: number | null;
      counts: LocalCapacityCounts | null;
      snapshot: ServerCapacitySnapshot;
      room: ServerRoomSummary;
      baselineFit: ServerPlacementEvaluation;
      pressureWarnings: CapacityReasonCode[];
      pairingGeneration: number | null;
    }>;
  } {
    const ring = this.keyStore.read();
    const hubEnabled = this.isHubEnabled();
    const hubOrigin = this.getHubOrigin();
    const localServerId = ring.hub?.serverId ?? LOCAL_SERVER_ID;

    const entries: Array<{
      serverId: string;
      label: string;
      dashboardOrigin: string | null;
      isLocal: boolean;
      operationalState: ServerOperationalState;
      placementPaused: boolean;
      quarantineReason: FleetQuarantineReason | null;
      arch: ServerCapacitySnapshot["arch"];
      lastContactAgeSeconds: number | null;
      sampleAgeSeconds: number | null;
      counts: LocalCapacityCounts | null;
      snapshot: ServerCapacitySnapshot;
      room: ServerRoomSummary;
      baselineFit: ServerPlacementEvaluation;
      pressureWarnings: CapacityReasonCode[];
      pairingGeneration: number | null;
    }> = [];

    // 1. This server (using the exact same schema and local read-only summary)
    if (this.telemetryCollector) {
      const local = buildLocalCapacitySummary({
        store: this.store,
        telemetryCollector: this.telemetryCollector,
        restartRecovery: this.restartRecovery,
        isHeavyWorkActive: this.isHeavyWorkActive,
        isSelfUpdating: this.isSelfUpdating,
        serverId: localServerId,
        nowMs,
      });
      entries.push({
        serverId: localServerId,
        label: hubEnabled ? "This server (Hub)" : "This server",
        dashboardOrigin: hubOrigin,
        isLocal: true,
        operationalState: local.snapshot.operationalState ?? "active",
        placementPaused: local.placementPaused,
        quarantineReason: null,
        arch: local.snapshot.arch ?? "unknown",
        lastContactAgeSeconds: local.snapshot.sampleAgeSeconds ?? null,
        sampleAgeSeconds: local.snapshot.sampleAgeSeconds ?? null,
        counts: local.counts,
        snapshot: local.snapshot,
        room: local.room,
        baselineFit: local.baselineFit,
        pressureWarnings: local.baselineFit.reasons
          .filter((r) => r.severity === "warn")
          .map((r) => r.code),
        pairingGeneration: null,
      });
    }

    // 2. All non-revoked paired members from bounded SQLite cache
    for (const member of this.store.fleet.listMembers()) {
      if (member.status === "revoked") continue;
      const report = member.latestReport;
      const receivedAgeSeconds =
        member.latestReportReceivedAtMs !== null
          ? Math.max(0, (nowMs - member.latestReportReceivedAtMs) / 1000)
          : null;
      const sampleAgeSeconds =
        member.latestReportCollectedAtMs !== null
          ? Math.max(0, (nowMs - member.latestReportCollectedAtMs) / 1000)
          : null;

      let effectiveState: ServerOperationalState;
      if (member.status === "quarantined") {
        effectiveState = "quarantined";
      } else if (
        receivedAgeSeconds !== null &&
        receivedAgeSeconds >= DEFAULT_CAPACITY_POLICY.offlineAfterSeconds
      ) {
        effectiveState = "offline";
      } else if (member.hubRestartedStale) {
        effectiveState = "stale";
      } else if (!report) {
        effectiveState = "metrics_unavailable";
      } else if (
        Math.max(sampleAgeSeconds ?? 0, receivedAgeSeconds ?? 0) >=
        DEFAULT_CAPACITY_POLICY.staleAfterSeconds
      ) {
        effectiveState = "stale";
      } else if (member.status === "paused") {
        effectiveState = "paused";
      } else {
        effectiveState = report.operationalState;
      }

      const snapshot: ServerCapacitySnapshot = report
        ? {
            serverId: member.serverId,
            operationalState: effectiveState,
            arch: report.arch,
            sampleAgeSeconds,
            receivedAgeSeconds,
            cpuWarmupComplete: report.cpuWarmupComplete,
            heavyWorkActive: report.heavyWorkActive,
            cpu: report.cpu,
            memory: report.memory,
            filesystems: report.filesystems,
            ...(report.pressure ? { pressure: report.pressure } : {}),
          }
        : {
            serverId: member.serverId,
            operationalState: effectiveState,
            arch: "unknown",
            sampleAgeSeconds: null,
            receivedAgeSeconds,
            cpuWarmupComplete: false,
            heavyWorkActive: false,
            cpu: {
              cores: 1,
              committedMcpu: 0,
              pendingMcpu: 0,
              avgUtilization1mPercent: null,
            },
            memory: {
              totalMb: 1,
              availableMb: null,
              committedMb: 0,
              pendingMb: 0,
            },
            filesystems: [],
          };

      const baselineFit = evaluateServerCapacity(
        snapshot,
        DEFAULT_BASELINE_WORKLOAD,
      );

      entries.push({
        serverId: member.serverId,
        label: member.label,
        dashboardOrigin: member.dashboardOrigin,
        isLocal: false,
        operationalState: effectiveState,
        placementPaused: member.status === "paused",
        quarantineReason: member.quarantineReason,
        arch: report?.arch ?? "unknown",
        lastContactAgeSeconds: receivedAgeSeconds,
        sampleAgeSeconds,
        counts: report?.counts ?? null,
        snapshot,
        room: baselineFit.room,
        baselineFit,
        pressureWarnings: baselineFit.reasons
          .filter((r) => r.severity === "warn")
          .map((r) => r.code),
        pairingGeneration: member.pairingGeneration,
      });
    }

    // Sort problems first: quarantined -> offline -> stale -> metrics_unavailable ->
    // rebooting/recovering/self_updating -> paused -> pressure-warned -> quiet active
    const severityRank = (item: (typeof entries)[number]): number => {
      switch (item.operationalState) {
        case "quarantined":
          return 0;
        case "offline":
          return 1;
        case "stale":
          return 2;
        case "metrics_unavailable":
          return 3;
        case "rebooting":
        case "recovering":
        case "self_updating":
          return 4;
        case "paused":
          return 5;
        case "active":
          return item.pressureWarnings.length > 0 ? 6 : 7;
      }
    };

    entries.sort((a, b) => {
      const diff = severityRank(a) - severityRank(b);
      if (diff !== 0) return diff;
      const labelDiff = a.label.localeCompare(b.label);
      if (labelDiff !== 0) return labelDiff;
      return a.serverId < b.serverId ? -1 : a.serverId > b.serverId ? 1 : 0;
    });

    return {
      hubEnabled,
      hubServerId: ring.hub?.serverId ?? null,
      hubOrigin,
      generatedAt: new Date(nowMs).toISOString(),
      servers: entries,
    };
  }

  /**
   * Recommends where a proposed workload fits across this server and paired members,
   * computed 100% locally from cached summaries using PR 1's pure `rankPlacementCandidates`.
   * Reserves nothing and generates zero outbound member traffic.
   */
  recommendPlacement(
    workload: ProposedWorkloadInput,
    nowMs = this.nowFn(),
  ): {
    generatedAt: string;
    shortlist: PlacementShortlist;
    serverMeta: Record<
      string,
      {
        label: string;
        dashboardOrigin: string | null;
        isLocal: boolean;
        arch: ServerCapacitySnapshot["arch"];
        operationalState: ServerOperationalState;
        lastContactAgeSeconds: number | null;
      }
    >;
  } {
    const overview = this.listServersOverview(nowMs);
    const snapshots = overview.servers.map((s) => s.snapshot);
    const shortlist = rankPlacementCandidates(snapshots, workload);
    const serverMeta: Record<
      string,
      {
        label: string;
        dashboardOrigin: string | null;
        isLocal: boolean;
        arch: ServerCapacitySnapshot["arch"];
        operationalState: ServerOperationalState;
        lastContactAgeSeconds: number | null;
      }
    > = {};
    for (const s of overview.servers) {
      serverMeta[s.serverId] = {
        label: s.label,
        dashboardOrigin: s.dashboardOrigin,
        isLocal: s.isLocal,
        arch: s.arch,
        operationalState: s.operationalState,
        lastContactAgeSeconds: s.lastContactAgeSeconds,
      };
    }
    return {
      generatedAt: overview.generatedAt,
      shortlist,
      serverMeta,
    };
  }

  // ---------------------------------------------------------------------------
  // PR 6: Fleet AI Grants & Filtered, Zero-Free-Text MCP Discovery
  // ---------------------------------------------------------------------------

  nowMs(): number {
    return this.nowFn();
  }

  /**
   * Owner-only creation of a separate, expiring fleet grant bound to an existing
   * active MCP visitor pass. New members never inherit grants automatically.
   */
  createFleetGrant(rawInput: FleetGrantCreateInput): FleetGrantRecord {
    const input = FleetGrantCreateInputSchema.parse(rawInput);
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    if (!this.store.isMcpTokenActive(input.tokenId)) {
      throw new FleetServiceError(
        404,
        "token_not_found",
        "Target AI visitor pass not found, expired, or revoked.",
      );
    }

    const overview = this.listServersOverview(nowMs);
    const knownServerIds = new Set(overview.servers.map((s) => s.serverId));

    for (const sid of input.serverReadIds) {
      if (!knownServerIds.has(sid)) {
        throw new FleetServiceError(
          404,
          "server_not_found",
          `Server "${sid}" is not a known active server on this hub.`,
        );
      }
    }
    for (const target of input.appTargets) {
      if (!knownServerIds.has(target.serverId)) {
        throw new FleetServiceError(
          404,
          "server_not_found",
          `Server "${target.serverId}" is not a known active server on this hub.`,
        );
      }
    }

    const expiresAt = new Date(
      nowMs + Math.round(input.expiresInHours * 3600_000),
    ).toISOString();

    return this.store.fleet.createGrant({
      tokenId: input.tokenId,
      label: input.label,
      serverReadIds: input.serverReadIds,
      appTargets: input.appTargets,
      ...(input.canProposeRestarts !== undefined
        ? { canProposeRestarts: input.canProposeRestarts }
        : {}),
      createdAt: nowIso,
      expiresAt,
    });
  }

  listFleetGrants(nowMs = this.nowFn()): {
    grants: Array<
      FleetGrantRecord & {
        status: "active" | "expired" | "revoked";
        effectiveExpiresAt: string;
        parentPassExpired: boolean;
        tokenName: string | null;
        tokenPrefix: string | null;
        tokenScope: string | null;
        serverLabels: Record<string, string>;
      }
    >;
  } {
    const tokensById = new Map(
      this.store.listMcpTokens().map((t) => [t.id, t]),
    );
    const overview = this.listServersOverview(nowMs);
    const labelsByServerId = new Map(
      overview.servers.map((s) => [s.serverId, s.label]),
    );
    for (const m of this.store.fleet.listMembers()) {
      if (!labelsByServerId.has(m.serverId)) {
        labelsByServerId.set(m.serverId, m.label);
      }
    }

    const grants = this.store.fleet.listGrants().map((grant) => {
      const token = tokensById.get(grant.tokenId) ?? null;
      const grantExpiresAtMs = Date.parse(grant.expiresAt);
      const tokenExpiresAtMs =
        token?.expiresAt !== null && token?.expiresAt !== undefined
          ? Date.parse(token.expiresAt)
          : null;
      const effectiveExpiresAtMs =
        tokenExpiresAtMs !== null && Number.isFinite(tokenExpiresAtMs)
          ? Number.isFinite(grantExpiresAtMs)
            ? Math.min(grantExpiresAtMs, tokenExpiresAtMs)
            : tokenExpiresAtMs
          : grantExpiresAtMs;
      const effectiveExpiresAt = Number.isFinite(effectiveExpiresAtMs)
        ? new Date(effectiveExpiresAtMs).toISOString()
        : grant.expiresAt;
      const parentPassRevoked = token !== null && token.revokedAt !== null;
      const parentPassMissing = token === null;
      const parentPassExpired =
        parentPassMissing ||
        parentPassRevoked ||
        (tokenExpiresAtMs !== null &&
          (!Number.isFinite(tokenExpiresAtMs) || nowMs >= tokenExpiresAtMs));
      const status: "active" | "expired" | "revoked" =
        grant.revokedAt !== null || parentPassRevoked
          ? "revoked"
          : !Number.isFinite(grantExpiresAtMs) ||
              nowMs >= grantExpiresAtMs ||
              parentPassExpired
            ? "expired"
            : "active";
      const serverLabels: Record<string, string> = {};
      for (const sid of grant.serverReadIds) {
        serverLabels[sid] = labelsByServerId.get(sid) ?? sid;
      }
      for (const target of grant.appTargets) {
        serverLabels[target.serverId] =
          labelsByServerId.get(target.serverId) ?? target.serverId;
      }
      return {
        ...grant,
        status,
        effectiveExpiresAt,
        parentPassExpired,
        tokenName: token?.name ?? null,
        tokenPrefix: token?.tokenPrefix ?? null,
        tokenScope: token?.scope ?? null,
        serverLabels,
      };
    });

    return { grants };
  }

  revokeFleetGrant(id: string): FleetGrantRecord {
    const updated = this.store.fleet.revokeGrant(
      id,
      new Date(this.nowFn()).toISOString(),
    );
    if (!updated) {
      throw new FleetServiceError(
        404,
        "grant_not_found",
        "Fleet grant not found.",
      );
    }
    return updated;
  }

  /**
   * Projects a filesystem array into a strictly member-free-text-free shape
   * by replacing member-supplied `deviceId` with hub-generated positional IDs (`fs-1`, ...).
   */
  private sanitizeFilesystemsForMcp(
    filesystems: ServerCapacitySnapshot["filesystems"],
  ) {
    return (filesystems ?? []).map((fs, index) => ({
      volumeId: `fs-${index + 1}`,
      coveredRoles: [...fs.coveredRoles],
      totalMb: fs.totalMb,
      freeMb: fs.freeMb,
      pendingGrowthMb: fs.pendingGrowthMb ?? 0,
      totalInodes: fs.totalInodes ?? null,
      freeInodes: fs.freeInodes ?? null,
      pendingInodes: fs.pendingInodes ?? 0,
    }));
  }

  private sanitizeRoomSummaryForMcp(room: ServerRoomSummary) {
    return {
      ramReserveMb: room.ramReserveMb,
      ramRoomMb: room.ramRoomMb,
      ramAfterMb: room.ramAfterMb,
      cpuReserveMcpu: room.cpuReserveMcpu,
      liveFreeCpuMcpu: room.liveFreeCpuMcpu,
      cpuRoomMcpu: room.cpuRoomMcpu,
      cpuAfterMcpu: room.cpuAfterMcpu,
      minDiskRoomMb: room.minDiskRoomMb,
      minDiskAfterMb: room.minDiskAfterMb,
      minInodeRoom: room.minInodeRoom,
      filesystems: room.filesystems.map((fs, index) => ({
        volumeId: `fs-${index + 1}`,
        coveredRoles: [...fs.coveredRoles],
        totalMb: fs.totalMb,
        freeMb: fs.freeMb,
        floorMb: fs.floorMb,
        pendingGrowthMb: fs.pendingGrowthMb,
        roomMb: fs.roomMb,
        requestedMb: fs.requestedMb,
        afterMb: fs.afterMb,
        totalInodes: fs.totalInodes,
        freeInodes: fs.freeInodes,
        inodeFloor: fs.inodeFloor,
        pendingInodes: fs.pendingInodes,
        inodeRoom: fs.inodeRoom,
        requestedInodes: fs.requestedInodes,
        inodeAfter: fs.inodeAfter,
      })),
    };
  }

  private sanitizePlacementEvaluationForMcp(
    evaluation: ServerPlacementEvaluation,
    ownerLabel: string,
    isLocal: boolean,
  ) {
    return {
      serverId: evaluation.serverId,
      ownerLabel,
      isLocal,
      verdict: evaluation.verdict,
      pressureTier: evaluation.pressureTier,
      bottleneckFraction: evaluation.bottleneckFraction,
      limitingResource: evaluation.limitingResource,
      room: this.sanitizeRoomSummaryForMcp(evaluation.room),
      reasons: evaluation.reasons.map((r) => ({
        code: r.code,
        severity: r.severity,
        resource: r.resource ?? null,
        message: r.message,
        ...(r.shortfall ? { shortfall: { ...r.shortfall } } : {}),
      })),
    };
  }

  /**
   * Filtered AI discovery (`fleet_list_servers`):
   * - Filters BEFORE counting so ungranted servers are completely invisible.
   * - `server_read` entries include bounded numeric/enum summaries + owner-local label.
   * - App-only entries (`app_only`) reveal ONLY explicit `(serverId, allowedAppSlugs)`
   *   with ZERO server totals, counts, capacity metrics, pressure, or history.
   * - Zero member free text enters the response.
   */
  listServersForGrants(
    grants: readonly FleetGrantRecord[],
    nowMs = this.nowFn(),
  ): {
    generatedAt: string;
    visibleServerCount: number;
    matchedGrantIds: string[];
    servers: Array<
      | {
          serverId: string;
          ownerLabel: string;
          isLocal: boolean;
          accessLevel: "server_read";
          allowedAppSlugs?: string[];
          operationalState: ServerOperationalState;
          quarantineReason: FleetQuarantineReason | null;
          arch: ServerCapacitySnapshot["arch"];
          lastContactAgeSeconds: number | null;
          sampleAgeSeconds: number | null;
          cpuWarmupComplete: boolean;
          heavyWorkActive: boolean;
          counts: LocalCapacityCounts | null;
          room: ReturnType<FleetService["sanitizeRoomSummaryForMcp"]>;
          baselineFitVerdict: ServerPlacementEvaluation["verdict"];
          pressureWarnings: CapacityReasonCode[];
        }
      | {
          serverId: string;
          ownerLabel: string;
          isLocal: boolean;
          accessLevel: "app_only";
          allowedAppSlugs: string[];
        }
    >;
  } {
    const effective = evaluateEffectiveFleetGrants(grants, nowMs);
    if (!effective.hasAnyGrant) {
      throw new FleetServiceError(
        403,
        "fleet_grant_denied",
        "No active fleet grant is attached to this AI pass.",
      );
    }

    const overview = this.listServersOverview(nowMs);
    const matchedGrantIds = new Set<string>();
    const servers: Array<
      | {
          serverId: string;
          ownerLabel: string;
          isLocal: boolean;
          accessLevel: "server_read";
          allowedAppSlugs?: string[];
          operationalState: ServerOperationalState;
          quarantineReason: FleetQuarantineReason | null;
          arch: ServerCapacitySnapshot["arch"];
          lastContactAgeSeconds: number | null;
          sampleAgeSeconds: number | null;
          cpuWarmupComplete: boolean;
          heavyWorkActive: boolean;
          counts: LocalCapacityCounts | null;
          room: ReturnType<FleetService["sanitizeRoomSummaryForMcp"]>;
          baselineFitVerdict: ServerPlacementEvaluation["verdict"];
          pressureWarnings: CapacityReasonCode[];
        }
      | {
          serverId: string;
          ownerLabel: string;
          isLocal: boolean;
          accessLevel: "app_only";
          allowedAppSlugs: string[];
        }
    > = [];

    for (const s of overview.servers) {
      const hasServerRead = effective.serverReadIds.has(s.serverId);
      const appSlugsSet = effective.appTargetsByServer.get(s.serverId);

      if (hasServerRead) {
        for (const gid of effective.grantIdsByServerRead.get(s.serverId) ?? []) {
          matchedGrantIds.add(gid);
        }
        if (appSlugsSet) {
          for (const gid of effective.grantIdsByAppServer.get(s.serverId) ?? []) {
            matchedGrantIds.add(gid);
          }
        }
        servers.push({
          serverId: s.serverId,
          ownerLabel: s.label,
          isLocal: s.isLocal,
          accessLevel: "server_read",
          ...(appSlugsSet
            ? { allowedAppSlugs: Array.from(appSlugsSet).sort() }
            : {}),
          operationalState: s.operationalState,
          quarantineReason: s.quarantineReason,
          arch: s.arch,
          lastContactAgeSeconds: s.lastContactAgeSeconds,
          sampleAgeSeconds: s.sampleAgeSeconds,
          cpuWarmupComplete: Boolean(s.snapshot.cpuWarmupComplete),
          heavyWorkActive: Boolean(s.snapshot.heavyWorkActive),
          counts: s.counts ? { ...s.counts } : null,
          room: this.sanitizeRoomSummaryForMcp(s.room),
          baselineFitVerdict: s.baselineFit.verdict,
          pressureWarnings: [...s.pressureWarnings],
        });
      } else if (appSlugsSet && appSlugsSet.size > 0) {
        // App-only grant: strictly NO server totals, counts, metrics, or placement data.
        for (const gid of effective.grantIdsByAppServer.get(s.serverId) ?? []) {
          matchedGrantIds.add(gid);
        }
        servers.push({
          serverId: s.serverId,
          ownerLabel: s.label,
          isLocal: s.isLocal,
          accessLevel: "app_only",
          allowedAppSlugs: Array.from(appSlugsSet).sort(),
        });
      }
    }

    return {
      generatedAt: overview.generatedAt,
      visibleServerCount: servers.length,
      matchedGrantIds: Array.from(matchedGrantIds),
      servers,
    };
  }

  /**
   * Targeted server capacity read (`fleet_get_server_capacity`):
   * - Explicit `serverId` required; requires an active `server_read` grant for that ID.
   * - App-only grants are denied so server-wide totals/metrics cannot leak.
   * - Uniform denial error prevents probing ungranted `serverId`s.
   * - Zero member free text (raw `deviceId` replaced with `fs-1`, ...).
   */
  getServerCapacityForGrants(
    grants: readonly FleetGrantRecord[],
    serverId: string,
    nowMs = this.nowFn(),
  ) {
    const effective = evaluateEffectiveFleetGrants(grants, nowMs);
    if (!effective.serverReadIds.has(serverId)) {
      throw new FleetServiceError(
        403,
        "fleet_grant_denied",
        "Server not found or not covered by an active server_read fleet grant.",
      );
    }

    const overview = this.listServersOverview(nowMs);
    const server = overview.servers.find((s) => s.serverId === serverId);
    if (!server) {
      throw new FleetServiceError(
        403,
        "fleet_grant_denied",
        "Server not found or not covered by an active server_read fleet grant.",
      );
    }

    return {
      generatedAt: overview.generatedAt,
      matchedGrantIds: effective.grantIdsByServerRead.get(serverId) ?? [],
      server: {
        serverId: server.serverId,
        ownerLabel: server.label,
        isLocal: server.isLocal,
        operationalState: server.operationalState,
        quarantineReason: server.quarantineReason,
        arch: server.arch,
        lastContactAgeSeconds: server.lastContactAgeSeconds,
        sampleAgeSeconds: server.sampleAgeSeconds,
        cpuWarmupComplete: Boolean(server.snapshot.cpuWarmupComplete),
        heavyWorkActive: Boolean(server.snapshot.heavyWorkActive),
        counts: server.counts ? { ...server.counts } : null,
        cpu: { ...server.snapshot.cpu },
        memory: { ...server.snapshot.memory },
        filesystems: this.sanitizeFilesystemsForMcp(server.snapshot.filesystems),
        pressure: server.snapshot.pressure
          ? structuredClone(server.snapshot.pressure)
          : null,
        room: this.sanitizeRoomSummaryForMcp(server.room),
        baselineFit: this.sanitizePlacementEvaluationForMcp(
          server.baselineFit,
          server.label,
          server.isLocal,
        ),
        pressureWarnings: [...server.pressureWarnings],
      },
    };
  }

  /**
   * Filtered AI placement recommendation (`fleet_recommend_placement`):
   * - Requires at least one active `server_read` grant (app-only grants are denied).
   * - Filters to granted servers BEFORE counting or ranking.
   * - Optional `requestedServerIds` narrows candidates; any ungranted ID is rejected.
   * - Zero member free text (raw `deviceId` stripped). Reserves nothing.
   */
  recommendPlacementForGrants(
    grants: readonly FleetGrantRecord[],
    workload: ProposedWorkloadInput,
    requestedServerIds?: readonly string[],
    nowMs = this.nowFn(),
  ) {
    const effective = evaluateEffectiveFleetGrants(grants, nowMs);
    if (!effective.hasServerRead) {
      throw new FleetServiceError(
        403,
        "fleet_grant_denied",
        "Placement recommendations require an active server_read fleet grant.",
      );
    }

    let allowedServerIds = effective.serverReadIds;
    if (requestedServerIds && requestedServerIds.length > 0) {
      const narrowed = new Set<string>();
      for (const sid of requestedServerIds) {
        if (!effective.serverReadIds.has(sid)) {
          throw new FleetServiceError(
            403,
            "fleet_grant_denied",
            "One or more requested servers are not covered by an active server_read fleet grant.",
          );
        }
        narrowed.add(sid);
      }
      allowedServerIds = narrowed;
    }

    const overview = this.listServersOverview(nowMs);
    const filteredServers = overview.servers.filter((s) =>
      allowedServerIds.has(s.serverId),
    );
    const matchedGrantIds = new Set<string>();
    for (const s of filteredServers) {
      for (const gid of effective.grantIdsByServerRead.get(s.serverId) ?? []) {
        matchedGrantIds.add(gid);
      }
    }

    const metaById = new Map(
      filteredServers.map((s) => [
        s.serverId,
        { label: s.label, isLocal: s.isLocal },
      ]),
    );
    const shortlist = rankPlacementCandidates(
      filteredServers.map((s) => s.snapshot),
      workload,
    );

    const sanitizeEval = (ev: ServerPlacementEvaluation) => {
      const meta = metaById.get(ev.serverId);
      return this.sanitizePlacementEvaluationForMcp(
        ev,
        meta?.label ?? ev.serverId,
        meta?.isLocal ?? false,
      );
    };

    return {
      generatedAt: overview.generatedAt,
      matchedGrantIds: Array.from(matchedGrantIds),
      evaluatedServerCount: filteredServers.length,
      advisoryOnly: true,
      workload: shortlist.workload,
      recommended: shortlist.recommended
        ? sanitizeEval(shortlist.recommended)
        : null,
      fits: shortlist.fits.map(sanitizeEval),
      needsReview: shortlist.needsReview.map(sanitizeEval),
      excluded: shortlist.excluded.map(sanitizeEval),
      summary: shortlist.summary,
    };
  }

  // ---------------------------------------------------------------------------
  // PR 7: Member-opt-in, Locally Approved Restart Proposals & Correlated Status
  // ---------------------------------------------------------------------------

  /**
   * Member-side remote proposal policy. OFF by default (`allowRemoteProposals: false`),
   * completely independent of read-only telemetry sharing.
   */
  getMemberProposalPolicy(): FleetMemberProposalPolicy {
    const enabled =
      this.store.getSetting<string | boolean>(
        FLEET_MEMBER_ALLOW_PROPOSALS_SETTING,
      ) === "1" ||
      this.store.getSetting<string | boolean>(
        FLEET_MEMBER_ALLOW_PROPOSALS_SETTING,
      ) === true;
    const rawAllowlist = this.store.getSetting<string | string[]>(
      FLEET_MEMBER_PROPOSAL_ALLOWLIST_SETTING,
    );
    let allowedSlugs: string[] = [];
    if (Array.isArray(rawAllowlist)) {
      allowedSlugs = rawAllowlist.filter(
        (s): s is string => typeof s === "string" && s.length > 0,
      );
    } else if (typeof rawAllowlist === "string" && rawAllowlist.length > 0) {
      try {
        const parsed = JSON.parse(rawAllowlist);
        if (Array.isArray(parsed)) {
          allowedSlugs = parsed.filter(
            (s): s is string => typeof s === "string" && s.length > 0,
          );
        }
      } catch {
        allowedSlugs = [];
      }
    }
    return { allowRemoteProposals: enabled, allowedSlugs };
  }

  updateMemberProposalPolicy(input: {
    allowRemoteProposals: boolean;
    allowedSlugs?: string[];
  }): FleetMemberProposalPolicy {
    const current = this.getMemberProposalPolicy();
    let nextSlugs = current.allowedSlugs;
    if (input.allowedSlugs !== undefined) {
      const cleaned = Array.from(
        new Set(input.allowedSlugs.map((s) => validateAppSlug(s))),
      ).sort();
      for (const slug of cleaned) {
        if (isProtectedProposalSlug(slug)) {
          throw new FleetServiceError(
            400,
            "protected_target",
            `System service "${slug}" can never be allowlisted for remote proposals.`,
          );
        }
      }
      nextSlugs = cleaned;
    }
    this.store.setSetting(
      FLEET_MEMBER_ALLOW_PROPOSALS_SETTING,
      input.allowRemoteProposals ? "1" : "0",
    );
    this.store.setSetting(
      FLEET_MEMBER_PROPOSAL_ALLOWLIST_SETTING,
      JSON.stringify(nextSlugs),
    );
    return {
      allowRemoteProposals: input.allowRemoteProposals,
      allowedSlugs: nextSlugs,
    };
  }

  /** One-click kill switch on the member: disables remote proposals immediately. */
  pauseMemberRemoteProposals(): FleetMemberProposalPolicy {
    return this.updateMemberProposalPolicy({ allowRemoteProposals: false });
  }

  /**
   * Hub-side reconciliation: expires unstarted proposals older than 10 minutes
   * and marks in-flight `running` proposals `unknown` when a member loses contact.
   */
  reconcileHubProposals(nowMs = this.nowFn()): void {
    const nowIso = new Date(nowMs).toISOString();
    this.store.fleet.expireStaleHubProposals(nowIso);
    for (const member of this.store.fleet.listMembers()) {
      const receivedAgeSec =
        member.latestReportReceivedAtMs !== null
          ? Math.max(0, (nowMs - member.latestReportReceivedAtMs) / 1000)
          : null;
      const isLostContact =
        member.status === "revoked" ||
        member.status === "quarantined" ||
        (receivedAgeSec !== null &&
          receivedAgeSec >= DEFAULT_CAPACITY_POLICY.offlineAfterSeconds);
      if (isLostContact) {
        this.store.fleet.markInFlightHubProposalsUnknown(
          member.serverId,
          nowIso,
        );
      }
    }
  }

  /**
   * Hub-side creation of a `restart_app` proposal for one explicit `(serverId, slug)`.
   * No other action can ever be proposed or dispatched.
   */
  createRestartProposal(input: {
    serverId: string;
    slug: string;
    initiatorKind: "owner" | "ai_pass";
    initiatorTokenId?: string | null;
    initiatorLabel: string;
    grants?: readonly FleetGrantRecord[];
  }): FleetHubProposalRecord {
    this.requireActiveHubKey();
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    this.reconcileHubProposals(nowMs);

    const slug = validateAppSlug(input.slug);
    if (isProtectedProposalSlug(slug)) {
      throw new FleetServiceError(
        403,
        "protected_target",
        `Protected service "${slug}" cannot be targeted by remote proposals.`,
      );
    }

    if (input.initiatorKind === "ai_pass") {
      const effective = evaluateEffectiveFleetGrants(input.grants ?? [], nowMs);
      const allowedSlugs = effective.restartTargetsByServer.get(input.serverId);
      if (!allowedSlugs || !allowedSlugs.has(slug)) {
        throw new FleetServiceError(
          403,
          "fleet_grant_denied",
          "Target (serverId, slug) is not covered by an active app restart fleet grant.",
        );
      }
    }

    const member = this.store.fleet.getMember(input.serverId);
    if (
      !member ||
      member.status === "revoked" ||
      member.status === "quarantined"
    ) {
      throw new FleetServiceError(
        404,
        "member_unavailable",
        "Target server is not an active paired member on this hub.",
      );
    }
    const receivedAgeSec =
      member.latestReportReceivedAtMs !== null
        ? Math.max(0, (nowMs - member.latestReportReceivedAtMs) / 1000)
        : null;
    if (
      receivedAgeSec !== null &&
      receivedAgeSec >= DEFAULT_CAPACITY_POLICY.offlineAfterSeconds
    ) {
      throw new FleetServiceError(
        409,
        "member_offline",
        "Target server is currently offline; proposals are never rerouted to another server.",
      );
    }

    const hub = this.requireActiveHubKey();
    const operationId = generateProposalOperationId();
    const expiresAtMs = nowMs + FLEET_PROPOSAL_TTL_MS;
    const requestDigest = computeProposalRequestDigest({
      operationId,
      pairingGeneration: member.pairingGeneration,
      hubServerId: hub.serverId,
      memberServerId: member.serverId,
      action: "restart_app",
      slug,
      expiresAtMs,
    });

    const created = this.store.fleet.createHubProposalAtomic({
      operationId,
      serverId: member.serverId,
      pairingGeneration: member.pairingGeneration,
      action: "restart_app",
      slug,
      requestDigest,
      initiatorKind: input.initiatorKind,
      initiatorTokenId: input.initiatorTokenId ?? null,
      initiatorLabel: sanitizeUnverifiedInitiatorLabel(input.initiatorLabel),
      createdAt: nowIso,
      expiresAt: new Date(expiresAtMs).toISOString(),
    });

    if (!created.ok) {
      throw new FleetServiceError(
        429,
        "queue_full",
        created.reason === "app_queue_full"
          ? `An open restart proposal already exists for "${slug}" on this server.`
          : "This server already has 10 open proposals; wait for existing requests to settle.",
      );
    }

    return created.proposal;
  }

  listHubProposalsForOwner(serverId?: string): FleetHubProposalRecord[] {
    this.reconcileHubProposals(this.nowFn());
    return this.store.fleet.listHubProposals(
      serverId ? { serverId } : undefined,
    );
  }

  getHubProposalForOwner(operationId: string): FleetHubProposalRecord | null {
    this.reconcileHubProposals(this.nowFn());
    return this.store.fleet.getHubProposal(operationId);
  }

  /**
   * Scoped AI status read (`fleet_get_proposal_status`):
   * Rechecks active `(serverId, slug)` grant on every status read and returns ONLY
   * redacted closed-enum status + correlation ID.
   */
  getHubProposalForGrants(
    grants: readonly FleetGrantRecord[],
    operationId: string,
    nowMs = this.nowFn(),
  ) {
    this.reconcileHubProposals(nowMs);
    const proposal = this.store.fleet.getHubProposal(operationId);
    if (!proposal) {
      throw new FleetServiceError(
        403,
        "fleet_grant_denied",
        "Proposal not found or not covered by an active fleet grant.",
      );
    }
    const effective = evaluateEffectiveFleetGrants(grants, nowMs);
    const allowedSlugs = effective.restartTargetsByServer.get(proposal.serverId);
    if (!allowedSlugs || !allowedSlugs.has(proposal.slug)) {
      throw new FleetServiceError(
        403,
        "fleet_grant_denied",
        "Proposal not found or not covered by an active fleet grant.",
      );
    }
    return {
      matchedGrantIds:
        effective.grantIdsByAppTarget.get(
          `${proposal.serverId}\0${proposal.slug}`,
        ) ?? [],
      proposal: {
        operationId: proposal.operationId,
        serverId: proposal.serverId,
        slug: proposal.slug,
        action: proposal.action,
        status: proposal.status,
        reasonCode: proposal.reasonCode,
        createdAt: proposal.createdAt,
        expiresAt: proposal.expiresAt,
        updatedAt: proposal.updatedAt,
      },
    };
  }

  /**
   * Shared pre-auth + Ed25519 + replay/clone verification for member->hub proposal exchanges.
   */
  private verifySignedMemberExchange(
    rawBodyText: string,
    expectedOperation: FleetOperation,
  ):
    | {
        cached: true;
        status: 200;
        responseJson: string;
        member: FleetMemberRecord;
      }
    | {
        cached: false;
        hub: { serverId: string; publicKeyB64: string; privateKeyB64: string };
        member: FleetMemberRecord;
        envelope: FleetEnvelope;
        body: unknown;
        nowMs: number;
        nowIso: string;
      } {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    if (Buffer.byteLength(rawBodyText, "utf8") > FLEET_MAX_REPORT_BYTES) {
      throw new FleetServiceError(
        413,
        "payload_too_large",
        "Payload exceeds 4 KiB limit.",
      );
    }
    const hub = this.requireActiveHubKey();

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBodyText);
    } catch {
      throw new FleetServiceError(400, "invalid_json", "Invalid JSON payload.");
    }
    const msgCheck = FleetSignedMessageSchema.safeParse(parsedJson);
    if (!msgCheck.success) {
      throw new FleetServiceError(
        400,
        "invalid_envelope",
        "Invalid signed message.",
      );
    }
    const { envelope, signature, body } = msgCheck.data;
    if (
      envelope.direction !== "member_to_hub" ||
      envelope.operation !== expectedOperation ||
      envelope.hubServerId !== hub.serverId
    ) {
      throw new FleetServiceError(
        400,
        "invalid_envelope",
        `Envelope must target hub ${expectedOperation} operation.`,
      );
    }

    const member = this.store.fleet.getMember(envelope.memberServerId);
    if (!member) {
      throw new FleetServiceError(403, "unknown_member", "Unknown member server.");
    }
    if (member.status === "revoked") {
      throw new FleetServiceError(403, "link_revoked", "Member link has been revoked.");
    }
    if (member.status === "quarantined") {
      throw new FleetServiceError(
        403,
        "member_quarantined",
        "Member link is quarantined pending owner verification and re-pair.",
      );
    }
    if (envelope.pairingGeneration !== member.pairingGeneration) {
      throw new FleetServiceError(
        403,
        "generation_mismatch",
        "Pairing generation mismatch.",
      );
    }

    this.assertFreshEnvelopeTimestamps(envelope, nowMs);

    const computedBodyDigest = sha256Base64Url(canonicalJson(body));
    if (computedBodyDigest !== envelope.bodyDigest) {
      throw new FleetServiceError(
        400,
        "digest_mismatch",
        "Signed body digest does not match payload.",
      );
    }

    const sigValidCurrent = verifyFleetEnvelope(
      envelope,
      signature,
      member.memberPublicKey,
    );
    const sigValidPrev =
      !sigValidCurrent &&
      member.previousPublicKey !== null &&
      member.previousKeyExpiresAt !== null &&
      Date.parse(member.previousKeyExpiresAt) > nowMs &&
      verifyFleetEnvelope(envelope, signature, member.previousPublicKey);

    if (!sigValidCurrent && !sigValidPrev) {
      throw new FleetServiceError(
        401,
        "invalid_signature",
        "Invalid member Ed25519 signature.",
      );
    }

    // 1-step idempotent retry cache (handles lost acknowledgement cleanly without false quarantine)
    const cache = member.lastAckCache;
    if (
      cache &&
      envelope.seq === cache.seq &&
      envelope.instanceBootNonce === cache.bootNonce &&
      envelope.prevAckHash === cache.prevAckHash &&
      envelope.bodyDigest === cache.bodyDigest
    ) {
      return {
        cached: true,
        status: 200,
        responseJson: cache.signedResponseJson,
        member,
      };
    }

    const seqNotAdvanced = envelope.seq <= member.lastSeq;
    const ackForked = envelope.prevAckHash !== member.expectedAckHash;
    if (seqNotAdvanced || ackForked) {
      const differentBoot =
        member.lastBootNonce !== null &&
        envelope.instanceBootNonce !== member.lastBootNonce;
      const conflictingReplayPayload =
        cache !== null &&
        envelope.seq === cache.seq &&
        envelope.bodyDigest !== cache.bodyDigest;

      if (differentBoot || ackForked || conflictingReplayPayload) {
        this.store.fleet.quarantineMember(
          member.serverId,
          "clone_detected",
          `Quarantined "${member.label}": conflicting sequence or forked acknowledgement chain detected.`,
          nowIso,
        );
        throw new FleetServiceError(
          409,
          "clone_detected_quarantined",
          "Conflicting identity chain detected; link quarantined pending owner re-pair.",
        );
      }
      throw new FleetServiceError(
        409,
        "replay_rejected",
        "Replayed sequence number rejected.",
      );
    }

    return { cached: false, hub, member, envelope, body, nowMs, nowIso };
  }

  private signAndCommitExchangeResponse(params: {
    hub: { serverId: string; privateKeyB64: string };
    member: FleetMemberRecord;
    envelope: FleetEnvelope;
    responseBody: unknown;
    nowMs: number;
    nowIso: string;
  }): { status: 200; responseJson: string; member: FleetMemberRecord } {
    const nextAckToken = generateRandomNonce(24);
    const nextExpectedAckHash = sha256Base64Url(nextAckToken);
    const responseBodyDigest = sha256Base64Url(
      canonicalJson(params.responseBody),
    );
    const response: FleetResponseEnvelope = {
      v: FLEET_PROTOCOL_VERSION,
      hubServerId: params.hub.serverId,
      memberServerId: params.member.serverId,
      pairingGeneration: params.member.pairingGeneration,
      operation: params.envelope.operation,
      requestSeq: params.envelope.seq,
      requestBodyDigest: params.envelope.bodyDigest,
      responseBodyDigest,
      status: "ok",
      nextAckToken,
      issuedAtMs: params.nowMs,
    };
    const responseJson = JSON.stringify({
      response,
      signature: signFleetResponse(response, params.hub.privateKeyB64),
      body: params.responseBody,
    });

    const updated = this.store.fleet.commitMemberExchangeAck({
      serverId: params.member.serverId,
      seq: params.envelope.seq,
      bootNonce: params.envelope.instanceBootNonce,
      nextExpectedAckHash,
      lastAckCache: {
        seq: params.envelope.seq,
        bootNonce: params.envelope.instanceBootNonce,
        prevAckHash: params.envelope.prevAckHash,
        bodyDigest: params.envelope.bodyDigest,
        nextAckToken,
        signedResponseJson: responseJson,
      },
      nowIso: params.nowIso,
    });
    return { status: 200, responseJson, member: updated };
  }

  /**
   * Hub ingress: `POST /api/fleet/ingress/poll-proposals`.
   * Returns AT MOST ONE pending `restart_app` proposal per authenticated exchange.
   */
  handleMemberPollProposalsRaw(rawBodyText: string): {
    status: number;
    responseJson: string;
    member: FleetMemberRecord;
  } {
    const verified = this.verifySignedMemberExchange(
      rawBodyText,
      "poll_proposals",
    );
    if (verified.cached) return verified;

    const bodyCheck = FleetPollProposalsRequestBodySchema.safeParse(
      verified.body,
    );
    if (!bodyCheck.success) {
      throw new FleetServiceError(
        400,
        "invalid_body",
        "poll_proposals body must be an empty object.",
      );
    }

    const next = this.store.fleet.getNextUndeliveredHubProposal(
      verified.member.serverId,
      verified.member.pairingGeneration,
      verified.nowIso,
    );
    let wireProposal: FleetWireProposal | null = null;
    if (next) {
      this.store.fleet.markHubProposalDelivered(
        next.operationId,
        verified.nowIso,
      );
      wireProposal = {
        operationId: next.operationId,
        pairingGeneration: next.pairingGeneration,
        action: "restart_app",
        slug: next.slug,
        requestDigest: next.requestDigest,
        createdAtMs: Date.parse(next.createdAt),
        expiresAtMs: Date.parse(next.expiresAt),
        unverifiedInitiatorLabel: sanitizeUnverifiedInitiatorLabel(
          next.initiatorLabel,
        ),
      };
    }

    return this.signAndCommitExchangeResponse({
      hub: verified.hub,
      member: verified.member,
      envelope: verified.envelope,
      responseBody: { proposal: wireProposal },
      nowMs: verified.nowMs,
      nowIso: verified.nowIso,
    });
  }

  /**
   * Hub ingress: `POST /api/fleet/ingress/confirm-proposal`.
   * Rechecks expiry, digest, active pairing, AND live AI grant before issuing a
   * fresh single-use Ed25519 confirmation valid for at most 15 seconds.
   */
  handleMemberConfirmProposalRaw(rawBodyText: string): {
    status: number;
    responseJson: string;
    member: FleetMemberRecord;
  } {
    const verified = this.verifySignedMemberExchange(
      rawBodyText,
      "confirm_proposal",
    );
    if (verified.cached) return verified;

    const bodyCheck = FleetConfirmProposalRequestBodySchema.safeParse(
      verified.body,
    );
    if (!bodyCheck.success) {
      throw new FleetServiceError(
        400,
        "invalid_body",
        "Invalid confirm_proposal request body.",
      );
    }
    const { operationId, requestDigest, memberChallenge } = bodyCheck.data;

    this.store.fleet.expireStaleHubProposals(verified.nowIso);
    const proposal = this.store.fleet.getHubProposal(operationId);

    const deny = (reasonCode: FleetProposalReasonCode) =>
      this.signAndCommitExchangeResponse({
        hub: verified.hub,
        member: verified.member,
        envelope: verified.envelope,
        responseBody: { confirmed: false as const, reasonCode },
        nowMs: verified.nowMs,
        nowIso: verified.nowIso,
      });

    if (
      !proposal ||
      proposal.serverId !== verified.member.serverId ||
      proposal.pairingGeneration !== verified.member.pairingGeneration
    ) {
      return deny("digest_mismatch");
    }
    if (proposal.requestDigest !== requestDigest) {
      return deny("digest_mismatch");
    }
    if (
      proposal.status !== "requested" &&
      proposal.status !== "awaiting_approval"
    ) {
      return deny(
        proposal.reasonCode !== "none" ? proposal.reasonCode : "expired",
      );
    }
    if (Date.parse(proposal.expiresAt) <= verified.nowMs) {
      this.store.fleet.updateHubProposalStatus({
        operationId,
        status: "expired",
        reasonCode: "expired",
        nowIso: verified.nowIso,
      });
      return deny("expired");
    }

    // Recheck AI grant LIVE right before issuing fresh confirmation!
    if (proposal.initiatorKind === "ai_pass") {
      const tokenActive =
        proposal.initiatorTokenId !== null &&
        this.store.isMcpTokenActive(proposal.initiatorTokenId);
      const activeGrants =
        tokenActive && proposal.initiatorTokenId
          ? this.store.fleet.listActiveGrantsForToken(
              proposal.initiatorTokenId,
              verified.nowIso,
            )
          : [];
      const effective = evaluateEffectiveFleetGrants(
        activeGrants,
        verified.nowMs,
      );
      const allowedSlugs = effective.restartTargetsByServer.get(proposal.serverId);
      if (!tokenActive || !allowedSlugs || !allowedSlugs.has(proposal.slug)) {
        this.store.fleet.updateHubProposalStatus({
          operationId,
          status: "cancelled",
          reasonCode: "grant_revoked_or_expired",
          nowIso: verified.nowIso,
        });
        return deny("grant_revoked_or_expired");
      }
    }

    // Issue fresh, single-use confirmation valid for at most 15 seconds
    const confirmation: FleetProposalConfirmationPayload = {
      v: FLEET_PROTOCOL_VERSION,
      hubServerId: verified.hub.serverId,
      memberServerId: verified.member.serverId,
      pairingGeneration: verified.member.pairingGeneration,
      operationId,
      requestDigest,
      memberChallenge,
      issuedAtMs: verified.nowMs,
      expiresAtMs: verified.nowMs + FLEET_PROPOSAL_CONFIRM_TTL_MS,
    };
    const confirmationSignature = signProposalConfirmation(
      confirmation,
      verified.hub.privateKeyB64,
    );
    this.store.fleet.markHubProposalConfirmed(operationId, verified.nowIso);

    return this.signAndCommitExchangeResponse({
      hub: verified.hub,
      member: verified.member,
      envelope: verified.envelope,
      responseBody: {
        confirmed: true as const,
        confirmation,
        confirmationSignature,
      },
      nowMs: verified.nowMs,
      nowIso: verified.nowIso,
    });
  }

  /**
   * Hub ingress: `POST /api/fleet/ingress/proposal-status`.
   * Accepts ONLY redacted closed-enum status + closed-enum reasonCode + correlation ID.
   */
  handleMemberProposalStatusRaw(rawBodyText: string): {
    status: number;
    responseJson: string;
    member: FleetMemberRecord;
  } {
    const verified = this.verifySignedMemberExchange(
      rawBodyText,
      "proposal_status",
    );
    if (verified.cached) return verified;

    const bodyCheck = FleetProposalStatusReportBodySchema.safeParse(
      verified.body,
    );
    if (!bodyCheck.success) {
      throw new FleetServiceError(
        400,
        "invalid_body",
        "Invalid closed-enum proposal status report.",
      );
    }
    const report = bodyCheck.data;
    const existing = this.store.fleet.getHubProposal(report.operationId);
    if (
      existing &&
      existing.serverId === verified.member.serverId &&
      existing.pairingGeneration === report.pairingGeneration &&
      existing.requestDigest === report.requestDigest
    ) {
      this.store.fleet.updateHubProposalStatus({
        operationId: report.operationId,
        status: report.status,
        reasonCode: report.reasonCode,
        nowIso: verified.nowIso,
      });
    }

    return this.signAndCommitExchangeResponse({
      hub: verified.hub,
      member: verified.member,
      envelope: verified.envelope,
      responseBody: { acknowledged: true },
      nowMs: verified.nowMs,
      nowIso: verified.nowIso,
    });
  }

  /**
   * Member outbound signed exchange helper (used by poll, confirm, and status sync).
   * Serialized through `withMemberExchangeLock` and protected by durable 1-step
   * pending-exchange recovery so lost responses never quarantine the member.
   */
  private async sendSignedMemberExchange(
    path: string,
    operation: FleetOperation,
    body: unknown,
    options?: { matchConfirmOperationId?: string; matchPollProposals?: boolean },
  ): Promise<{
    responseBody: unknown;
    link: FleetMemberLinkRecord;
    recoveredChallenge?: string;
  }> {
    let recoveredPoll:
      | {
          proposal: FleetWireProposal;
          link: FleetMemberLinkRecord;
          memberServerId: string;
        }
      | undefined;
    try {
      return await this.withMemberExchangeLock(async () => {
      const recovered = await this.recoverPendingMemberExchangeLocked({
        ...(options?.matchConfirmOperationId
          ? { matchConfirmOperationId: options.matchConfirmOperationId }
          : {}),
        ...(options?.matchPollProposals ? { matchPollProposals: true } : {}),
      });
      recoveredPoll = recovered.recoveredPollProposal;
      if (recovered.recoveredMatchingResponse) {
        const pendingChallenge =
          typeof recovered.recoveredMatchingResponse.pendingBody === "object" &&
          recovered.recoveredMatchingResponse.pendingBody !== null &&
          typeof (
            recovered.recoveredMatchingResponse.pendingBody as {
              memberChallenge?: unknown;
            }
          ).memberChallenge === "string"
            ? (
                recovered.recoveredMatchingResponse.pendingBody as {
                  memberChallenge: string;
                }
              ).memberChallenge
            : undefined;
        return {
          responseBody: recovered.recoveredMatchingResponse.signedRes.body,
          link: recovered.recoveredMatchingResponse.updatedLink,
          ...(pendingChallenge ? { recoveredChallenge: pendingChallenge } : {}),
        };
      }

      const { link, memberKey } = this.requireActiveMemberLinkAndKey();
      const nextSeq = link.lastSeq + 1;
      const pending: FleetPendingMemberExchange = {
        path,
        operation,
        seq: nextSeq,
        pairingGeneration: link.pairingGeneration,
        hubServerId: link.hubServerId,
        bootNonce: this.instanceBootNonce,
        prevAckHash: sha256Base64Url(link.nextAckToken!),
        bodyDigest: sha256Base64Url(canonicalJson(body)),
        body,
        createdAtMs: this.nowFn(),
      };
      const { signedRes, updatedLink } = await this.transmitMemberExchangeOnceLocked({
        link,
        memberKey,
        pending,
        body,
        errorCodeOnNon200: "hub_unreachable",
      });
      return { responseBody: signedRes.body, link: updatedLink };
    });
    } finally {
      if (recoveredPoll) {
        await this.ingestProposalOnMember(
          recoveredPoll.proposal,
          recoveredPoll.link,
          recoveredPoll.memberServerId,
        ).catch(() => {});
      }
    }
  }

  private async tryReportMemberProposalStatusToHub(params: {
    operationId: string;
    pairingGeneration: number;
    requestDigest: string;
    status: FleetProposalStatus;
    reasonCode: FleetProposalReasonCode;
    updatedAtMs: number;
  }): Promise<boolean> {
    try {
      await this.sendSignedMemberExchange(
        "/api/fleet/ingress/proposal-status",
        "proposal_status",
        {
          operationId: params.operationId,
          pairingGeneration: params.pairingGeneration,
          requestDigest: params.requestDigest,
          status: params.status,
          reasonCode: params.reasonCode,
          updatedAtMs: params.updatedAtMs,
        },
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Member-side: polls the hub for at most ONE pending restart proposal, validates
   * local kill switch, per-app allowlist, rate limit, cooldown, digest, and app existence,
   * and either queues it for local approval or rejects cleanly back to the hub.
   */
  async pollNextProposalFromHub(): Promise<{
    received: FleetMemberProposalRecord | null;
    rejectedReason?: FleetProposalReasonCode;
  }> {
    const { link, memberKey } = this.requireActiveMemberLinkAndKey();
    const { responseBody } = await this.sendSignedMemberExchange(
      "/api/fleet/ingress/poll-proposals",
      "poll_proposals",
      {},
      { matchPollProposals: true },
    );
    const parsed = FleetPollProposalsResponseBodySchema.parse(responseBody);
    if (!parsed.proposal) {
      return { received: null };
    }
    return this.ingestProposalOnMember(parsed.proposal, link, memberKey.serverId);
  }

  /**
   * Ingests a delivered wire proposal on the member (also directly testable for duplicate
   * delivery and digest-mismatch scenarios without bypassing any local checks).
   */
  async ingestProposalOnMember(
    proposal: FleetWireProposal,
    explicitLink?: FleetMemberLinkRecord,
    explicitMemberServerId?: string,
  ): Promise<{
    received: FleetMemberProposalRecord | null;
    rejectedReason?: FleetProposalReasonCode;
  }> {
    const resolved =
      explicitLink && explicitMemberServerId
        ? { link: explicitLink, memberServerId: explicitMemberServerId }
        : (() => {
            const active = this.requireActiveMemberLinkAndKey();
            return {
              link: active.link,
              memberServerId: active.memberKey.serverId,
            };
          })();

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    const rejectRemotely = async (
      status: FleetProposalStatus,
      reasonCode: FleetProposalReasonCode,
    ) => {
      await this.tryReportMemberProposalStatusToHub({
        operationId: proposal.operationId,
        pairingGeneration: proposal.pairingGeneration,
        requestDigest: proposal.requestDigest,
        status,
        reasonCode,
        updatedAtMs: nowMs,
      });
      return { received: null, rejectedReason: reasonCode };
    };

    // 1. Default-off member kill switch
    const policy = this.getMemberProposalPolicy();
    if (!policy.allowRemoteProposals) {
      return rejectRemotely("rejected", "member_disabled");
    }

    // 2. Protected system services can NEVER be targeted
    if (isProtectedProposalSlug(proposal.slug)) {
      return rejectRemotely("rejected", "protected_target");
    }

    // 3. Per-app allowlist (fail-closed: empty list allows nothing)
    if (!policy.allowedSlugs.includes(proposal.slug)) {
      return rejectRemotely("rejected", "app_not_allowlisted");
    }

    // 4. Pairing generation & immutable request digest check
    const expectedDigest = computeProposalRequestDigest({
      operationId: proposal.operationId,
      pairingGeneration: resolved.link.pairingGeneration,
      hubServerId: resolved.link.hubServerId,
      memberServerId: resolved.memberServerId,
      action: proposal.action,
      slug: proposal.slug,
      expiresAtMs: proposal.expiresAtMs,
    });
    if (
      proposal.pairingGeneration !== resolved.link.pairingGeneration ||
      proposal.requestDigest !== expectedDigest
    ) {
      return rejectRemotely("rejected", "digest_mismatch");
    }

    // 5. Expiry check
    if (proposal.expiresAtMs <= nowMs) {
      return rejectRemotely("expired", "expired");
    }

    // 6. Local app must exist on this member
    const localApp = this.store.getApp(proposal.slug);
    if (!localApp) {
      return rejectRemotely("rejected", "app_not_found");
    }

    const capturedAppRevision = computeAppRevisionFingerprint(localApp);

    // 7. Record atomically (handles duplicate delivery idempotently, rejects conflicting digest,
    // enforces per-hub 5/hr rate limit, exponential rejection cooldown, and queue bounds)
    const recorded = this.store.fleet.recordIncomingMemberProposalAtomic({
      pairingGeneration: proposal.pairingGeneration,
      operationId: proposal.operationId,
      hubServerId: resolved.link.hubServerId,
      hubOrigin: resolved.link.hubOrigin,
      action: proposal.action,
      slug: proposal.slug,
      requestDigest: proposal.requestDigest,
      capturedAppRevision,
      unverifiedInitiatorLabel: sanitizeUnverifiedInitiatorLabel(
        proposal.unverifiedInitiatorLabel,
      ),
      createdAt: new Date(proposal.createdAtMs).toISOString(),
      expiresAt: new Date(proposal.expiresAtMs).toISOString(),
      nowMs,
    });

    if (!recorded.ok) {
      return rejectRemotely("rejected", recorded.reasonCode);
    }

    // Report current authoritative local status back to hub (for both new & duplicate delivery)
    const synced = await this.tryReportMemberProposalStatusToHub({
      operationId: recorded.proposal.operationId,
      pairingGeneration: recorded.proposal.pairingGeneration,
      requestDigest: recorded.proposal.requestDigest,
      status: recorded.proposal.status,
      reasonCode: recorded.proposal.reasonCode,
      updatedAtMs: Date.parse(recorded.proposal.updatedAt) || nowMs,
    });
    if (synced) {
      this.store.fleet.markMemberProposalStatusSynced(
        recorded.proposal.pairingGeneration,
        recorded.proposal.operationId,
        recorded.proposal.updatedAt,
      );
    }

    return {
      received:
        this.store.fleet.getMemberProposal(
          recorded.proposal.pairingGeneration,
          recorded.proposal.operationId,
        ) ?? recorded.proposal,
    };
  }

  /**
   * Member owner-local view for the Approvals screen (marks initiator explicitly unverified).
   */
  listMemberProposalsForOwner(): {
    policy: FleetMemberProposalPolicy;
    linkStatus: string | null;
    hubOrigin: string | null;
    hubServerId: string | null;
    consecutiveRejections: number;
    cooldownUntilMs: number;
    proposals: Array<
      FleetMemberProposalRecord & {
        initiatorVerifiedByThisServer: false;
        currentAppRevision: string | null;
        appRevisionMatches: boolean;
      }
    >;
  } {
    const nowIso = new Date(this.nowFn()).toISOString();
    this.store.fleet.expireStaleMemberProposals(nowIso);
    const link = this.store.fleet.getMemberLink();
    const rate = this.store.fleet.getMemberProposalRateState();
    const proposals = this.store.fleet.listMemberProposals(100).map((p) => {
      const app = this.store.getApp(p.slug);
      const currentAppRevision = app
        ? computeAppRevisionFingerprint(app)
        : null;
      return {
        ...p,
        initiatorVerifiedByThisServer: false as const,
        currentAppRevision,
        appRevisionMatches:
          currentAppRevision !== null &&
          currentAppRevision === p.capturedAppRevision,
      };
    });
    return {
      policy: this.getMemberProposalPolicy(),
      linkStatus: link?.status ?? null,
      hubOrigin: link?.hubOrigin ?? null,
      hubServerId: link?.hubServerId ?? null,
      consecutiveRejections: rate.consecutiveRejections,
      cooldownUntilMs: rate.cooldownUntilMs,
      proposals,
    };
  }

  /**
   * Member owner approves a pending remote `restart_app` proposal:
   * 1. Rechecks local policy, allowlist, expiry, link status, and app revision.
   * 2. Obtains a fresh, single-use <=15s signed confirmation from the hub bound to a
   *    fresh member challenge (hub rechecks AI grant before issuing).
   * 3. Rechecks local policy & app revision again, then atomically claims
   *    `(pairingGeneration, operationId)` so duplicate execution is impossible.
   * 4. Executes ONLY `executor.lifecycleApp(slug, "restart", "user")`.
   * 5. Persists terminal status locally BEFORE acknowledging to hub (lost acks reconcile).
   */
  async approveMemberProposal(
    operationId: string,
    executor: {
      lifecycleApp: (
        slug: string,
        action: "restart",
        actor: "user",
      ) => Promise<unknown>;
    },
  ): Promise<FleetMemberProposalRecord> {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    this.store.fleet.expireStaleMemberProposals(nowIso);

    const { link } = this.requireActiveMemberLinkAndKey();
    const policy = this.getMemberProposalPolicy();
    if (!policy.allowRemoteProposals) {
      throw new FleetServiceError(
        403,
        "member_disabled",
        "Remote proposals are currently paused on this server.",
      );
    }

    const proposal = this.store.fleet.getMemberProposalByOperationId(operationId);
    if (!proposal || proposal.pairingGeneration !== link.pairingGeneration) {
      throw new FleetServiceError(
        404,
        "proposal_not_found",
        "Remote restart proposal not found for the active hub pairing.",
      );
    }

    // Idempotent return if already claimed/settled
    if (proposal.claimedForExecution) {
      return proposal;
    }

    if (proposal.status !== "awaiting_approval") {
      throw new FleetServiceError(
        409,
        proposal.reasonCode !== "none" ? proposal.reasonCode : "not_awaiting",
        `Proposal is no longer awaiting approval (status: ${proposal.status}).`,
      );
    }
    if (Date.parse(proposal.expiresAt) <= nowMs) {
      this.store.fleet.setMemberProposalOutcome({
        pairingGeneration: proposal.pairingGeneration,
        operationId: proposal.operationId,
        status: "expired",
        reasonCode: "expired",
        nowIso,
      });
      throw new FleetServiceError(
        409,
        "expired",
        "This remote restart proposal has expired.",
      );
    }
    if (
      isProtectedProposalSlug(proposal.slug) ||
      !policy.allowedSlugs.includes(proposal.slug)
    ) {
      throw new FleetServiceError(
        403,
        "app_not_allowlisted",
        `App "${proposal.slug}" is not permitted for remote proposals on this server.`,
      );
    }

    // Verify app still exists and its revision has NOT changed since proposal receipt
    const appBeforeConfirm = this.store.getApp(proposal.slug);
    if (
      !appBeforeConfirm ||
      computeAppRevisionFingerprint(appBeforeConfirm) !==
        proposal.capturedAppRevision
    ) {
      const updated = this.store.fleet.setMemberProposalOutcome({
        pairingGeneration: proposal.pairingGeneration,
        operationId: proposal.operationId,
        status: "cancelled",
        reasonCode: "app_revision_changed",
        nowIso,
      })!;
      const synced = await this.tryReportMemberProposalStatusToHub({
        operationId: updated.operationId,
        pairingGeneration: updated.pairingGeneration,
        requestDigest: updated.requestDigest,
        status: updated.status,
        reasonCode: updated.reasonCode,
        updatedAtMs: nowMs,
      });
      if (synced) {
        this.store.fleet.markMemberProposalStatusSynced(
          updated.pairingGeneration,
          updated.operationId,
          updated.updatedAt,
        );
      }
      throw new FleetServiceError(
        409,
        "app_revision_changed",
        `App "${proposal.slug}" changed since this restart was requested; stopped for safety.`,
      );
    }

    // Obtain fresh, single-use <=15s confirmation from hub bound to a fresh memberChallenge
    // (or recover the cached confirmation for this exact operationId if the previous
    // confirmation response was lost in transit).
    let expectedChallenge = generateRandomNonce(24);
    let confirmResponseBody: unknown;
    try {
      const exchange = await this.sendSignedMemberExchange(
        "/api/fleet/ingress/confirm-proposal",
        "confirm_proposal",
        {
          operationId: proposal.operationId,
          requestDigest: proposal.requestDigest,
          memberChallenge: expectedChallenge,
        },
        { matchConfirmOperationId: proposal.operationId },
      );
      confirmResponseBody = exchange.responseBody;
      if (exchange.recoveredChallenge) {
        expectedChallenge = exchange.recoveredChallenge;
      }
    } catch (err) {
      throw new FleetServiceError(
        503,
        "hub_unreachable",
        err instanceof Error
          ? `Could not obtain fresh hub confirmation (${err.message}); restart was not started.`
          : "Hub is unreachable for fresh confirmation; restart was not started.",
      );
    }

    const confirmRes =
      FleetConfirmProposalResponseBodySchema.parse(confirmResponseBody);
    const afterConfirmNowMs = this.nowFn();
    const afterConfirmNowIso = new Date(afterConfirmNowMs).toISOString();

    if (!confirmRes.confirmed) {
      const cancelledStatus: FleetProposalStatus =
        confirmRes.reasonCode === "expired" ? "expired" : "cancelled";
      const updated = this.store.fleet.setMemberProposalOutcome({
        pairingGeneration: proposal.pairingGeneration,
        operationId: proposal.operationId,
        status: cancelledStatus,
        reasonCode: confirmRes.reasonCode,
        nowIso: afterConfirmNowIso,
      })!;
      // Hub already knows it denied confirmation
      this.store.fleet.markMemberProposalStatusSynced(
        updated.pairingGeneration,
        updated.operationId,
        updated.updatedAt,
      );
      throw new FleetServiceError(
        409,
        confirmRes.reasonCode,
        `Hub declined fresh confirmation (${confirmRes.reasonCode}); restart was not started.`,
      );
    }

    const { confirmation, confirmationSignature } = confirmRes;
    const confirmTtlMs = confirmation.expiresAtMs - confirmation.issuedAtMs;
    if (
      !verifyProposalConfirmation(
        confirmation,
        confirmationSignature,
        link.hubPublicKey,
      ) ||
      confirmation.hubServerId !== link.hubServerId ||
      confirmation.pairingGeneration !== proposal.pairingGeneration ||
      confirmation.operationId !== proposal.operationId ||
      confirmation.requestDigest !== proposal.requestDigest ||
      confirmation.memberChallenge !== expectedChallenge
    ) {
      throw new FleetServiceError(
        409,
        "challenge_mismatch",
        "Hub confirmation signature or challenge verification failed; restart was not started.",
      );
    }
    if (
      confirmTtlMs <= 0 ||
      confirmTtlMs > FLEET_PROPOSAL_CONFIRM_TTL_MS ||
      afterConfirmNowMs > confirmation.expiresAtMs
    ) {
      throw new FleetServiceError(
        409,
        "confirm_expired",
        "Fresh hub confirmation expired (>15s); restart was not started.",
      );
    }

    // Recheck local policy (kill switch AND per-app allowlist), exact pairing identity,
    // and app revision right before atomic claim.
    const recheckedPolicy = this.getMemberProposalPolicy();
    const recheckedLink = this.store.fleet.getMemberLink();
    const appBeforeClaim = this.store.getApp(proposal.slug);
    const protectedTarget = isProtectedProposalSlug(proposal.slug);
    const appNotAllowed = !recheckedPolicy.allowedSlugs.includes(proposal.slug);
    const linkMatchesPairing =
      recheckedLink !== null &&
      recheckedLink.status === "active" &&
      recheckedLink.hubServerId === proposal.hubServerId &&
      recheckedLink.pairingGeneration === proposal.pairingGeneration;
    if (
      !recheckedPolicy.allowRemoteProposals ||
      protectedTarget ||
      appNotAllowed ||
      !linkMatchesPairing ||
      !appBeforeClaim ||
      computeAppRevisionFingerprint(appBeforeClaim) !==
        proposal.capturedAppRevision
    ) {
      const reasonCode: FleetProposalReasonCode =
        !recheckedPolicy.allowRemoteProposals
          ? "member_disabled"
          : protectedTarget
            ? "protected_target"
            : appNotAllowed
              ? "app_not_allowlisted"
              : !linkMatchesPairing
                ? "link_revoked"
                : "app_revision_changed";
      const updated = this.store.fleet.setMemberProposalOutcome({
        pairingGeneration: proposal.pairingGeneration,
        operationId: proposal.operationId,
        status: "cancelled",
        reasonCode,
        nowIso: afterConfirmNowIso,
      })!;
      await this.tryReportMemberProposalStatusToHub({
        operationId: updated.operationId,
        pairingGeneration: updated.pairingGeneration,
        requestDigest: updated.requestDigest,
        status: updated.status,
        reasonCode: updated.reasonCode,
        updatedAtMs: afterConfirmNowMs,
      });
      throw new FleetServiceError(
        409,
        reasonCode,
        `Local safety recheck failed (${reasonCode}); restart was not started.`,
      );
    }

    // Atomically claim (pairingGeneration, operationId) in SQLite BEGIN IMMEDIATE
    const claim = this.store.fleet.claimMemberProposalForExecutionAtomic({
      pairingGeneration: proposal.pairingGeneration,
      operationId: proposal.operationId,
      expectedDigest: proposal.requestDigest,
      nowMs: afterConfirmNowMs,
    });
    if (!claim.ok) {
      if (claim.reason === "already_claimed" && claim.existing) {
        return claim.existing;
      }
      throw new FleetServiceError(
        409,
        claim.reason,
        `Could not claim proposal for execution (${claim.reason}).`,
      );
    }

    // Execute strictly ONLY `lifecycleApp(slug, "restart", "user")` via existing executor
    let finalStatus: FleetProposalStatus = "succeeded";
    let finalReason: FleetProposalReasonCode = "none";
    try {
      const restartedApp = await executor.lifecycleApp(
        proposal.slug,
        "restart",
        "user",
      );
      if (
        restartedApp &&
        typeof restartedApp === "object" &&
        "status" in restartedApp &&
        (restartedApp as { status?: unknown }).status !== "running"
      ) {
        finalStatus = "failed";
        finalReason = "execution_failed";
      }
    } catch {
      finalStatus = "failed";
      finalReason = "execution_failed";
    }

    // Persist terminal outcome locally BEFORE acknowledging to hub
    const doneMs = this.nowFn();
    const doneIso = new Date(doneMs).toISOString();
    const persisted = this.store.fleet.setMemberProposalOutcome({
      pairingGeneration: proposal.pairingGeneration,
      operationId: proposal.operationId,
      status: finalStatus,
      reasonCode: finalReason,
      executed: true,
      nowIso: doneIso,
    })!;

    // Best-effort push redacted status back to hub (lost ack reconciles cleanly later)
    const synced = await this.tryReportMemberProposalStatusToHub({
      operationId: persisted.operationId,
      pairingGeneration: persisted.pairingGeneration,
      requestDigest: persisted.requestDigest,
      status: persisted.status,
      reasonCode: persisted.reasonCode,
      updatedAtMs: doneMs,
    });
    if (synced) {
      this.store.fleet.markMemberProposalStatusSynced(
        persisted.pairingGeneration,
        persisted.operationId,
        persisted.updatedAt,
      );
    }

    return (
      this.store.fleet.getMemberProposal(
        persisted.pairingGeneration,
        persisted.operationId,
      ) ?? persisted
    );
  }

  /**
   * Member owner rejects a pending remote restart proposal.
   * Applies exponential rejection cooldown against hub proposal spam and reports back.
   */
  async rejectMemberProposal(operationId: string): Promise<{
    proposal: FleetMemberProposalRecord;
    consecutiveRejections: number;
    cooldownUntilMs: number;
  }> {
    const nowMs = this.nowFn();
    const existing = this.store.fleet.getMemberProposalByOperationId(operationId);
    if (!existing) {
      throw new FleetServiceError(
        404,
        "proposal_not_found",
        "Remote restart proposal not found.",
      );
    }
    const res = this.store.fleet.recordMemberProposalRejectionAtomic({
      pairingGeneration: existing.pairingGeneration,
      operationId: existing.operationId,
      nowMs,
    });
    if (!res.proposal) {
      throw new FleetServiceError(
        404,
        "proposal_not_found",
        "Remote restart proposal not found.",
      );
    }
    const synced = await this.tryReportMemberProposalStatusToHub({
      operationId: res.proposal.operationId,
      pairingGeneration: res.proposal.pairingGeneration,
      requestDigest: res.proposal.requestDigest,
      status: res.proposal.status,
      reasonCode: res.proposal.reasonCode,
      updatedAtMs: nowMs,
    });
    if (synced) {
      this.store.fleet.markMemberProposalStatusSynced(
        res.proposal.pairingGeneration,
        res.proposal.operationId,
        res.proposal.updatedAt,
      );
    }
    return {
      proposal:
        this.store.fleet.getMemberProposal(
          res.proposal.pairingGeneration,
          res.proposal.operationId,
        ) ?? res.proposal,
      consecutiveRejections: res.consecutiveRejections,
      cooldownUntilMs: res.cooldownUntilMs,
    };
  }

  /**
   * Reconciles unsynced member proposal statuses with the hub after a lost ack or
   * hub outage, strictly re-sending persisted statuses without ever re-executing work.
   */
  async reconcileMemberProposalStatuses(): Promise<{
    attempted: number;
    synced: number;
  }> {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    this.store.fleet.expireStaleMemberProposals(nowIso);

    const unsynced = this.store.fleet.listUnsyncedMemberProposals(50);
    let synced = 0;
    for (const p of unsynced) {
      const ok = await this.tryReportMemberProposalStatusToHub({
        operationId: p.operationId,
        pairingGeneration: p.pairingGeneration,
        requestDigest: p.requestDigest,
        status: p.status,
        reasonCode: p.reasonCode,
        updatedAtMs: Date.parse(p.updatedAt) || nowMs,
      });
      if (ok) {
        this.store.fleet.markMemberProposalStatusSynced(
          p.pairingGeneration,
          p.operationId,
          p.updatedAt,
        );
        synced += 1;
      } else {
        // Hub still unreachable; stop early and retry on next reconnect
        break;
      }
    }
    return { attempted: unsynced.length, synced };
  }
}
