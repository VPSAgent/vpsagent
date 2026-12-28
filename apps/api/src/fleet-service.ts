import crypto from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  ALREADY_CONNECTED_MESSAGE,
  type CapacityReasonCode,
  DEFAULT_CAPACITY_POLICY,
  FLEET_INVITE_MAX_ATTEMPTS,
  FLEET_INVITE_TTL_MS,
  FLEET_KEY_ROTATION_GRACE_MS,
  FLEET_MAX_CLOCK_SKEW_MS,
  FLEET_MAX_MEMBERS_DEFAULT,
  FLEET_MAX_REPORT_BYTES,
  FLEET_PROTOCOL_VERSION,
  type FleetEnvelope,
  type FleetInviteRecord,
  FleetKeyFileStore,
  type FleetManagementMode,
  type FleetMemberLinkRecord,
  type FleetMemberRecord,
  type FleetMemberReportPayload,
  FleetMemberReportPayloadSchema,
  type FleetOperation,
  type FleetPendingMemberExchange,
  FleetPairingHelloSchema,
  type FleetQuarantineReason,
  type FleetResponseEnvelope,
  FleetRotateKeyBodySchema,
  FleetSignedMessageSchema,
  FleetSignedResponseSchema,
  type HostLookupFn,
  type PlacementShortlist,
  type ProposedWorkloadInput,
  type RegistryStore,
  type ServerCapacitySnapshot,
  type ServerOperationalState,
  type ServerPlacementEvaluation,
  type ServerRoomSummary,
  canonicalJson,
  computePairingSas,
  evaluateServerCapacity,
  generateFleetInviteCode,
  generateFleetKeypair,
  generateRandomNonce,
  generateServerId,
  hashInviteCode,
  isConnectedStatus,
  isValidEd25519PublicKey,
  rankPlacementCandidates,
  sha256Base64Url,
  signFleetEnvelope,
  signFleetResponse,
  signKeyRotationProof,
  signPairingHelloProof,
  validateFleetOrigin,
  verifyFleetEnvelope,
  verifyFleetResponse,
  verifyInviteCodeHash,
  verifyKeyRotationProof,
  verifyPairingHelloProof,
} from "@vpsagent/shared";
import {
  DEFAULT_BASELINE_WORKLOAD,
  LOCAL_SERVER_ID,
  type LocalCapacityCounts,
  buildLocalCapacitySummary,
} from "./capacity-summary.js";
import {
  type FleetHttpTransport,
  FleetServiceError,
  type HubSocketRequest,
  pinnedHttpsFleetTransport,
} from "./fleet-transport.js";
import { SlidingWindowRateLimiter } from "./rate-limiter.js";
import type { RestartRecovery } from "./restart-recovery.js";
import type { TelemetryCollector } from "./telemetry.js";

export * from "./fleet-transport.js";

const FLEET_HUB_ENABLED_SETTING = "fleet_hub_enabled";
const FLEET_HUB_ORIGIN_SETTING = "fleet_hub_origin";
const DEFAULT_REPORT_INTERVAL_MS = 30_000;
const DEFAULT_REPORT_JITTER_MS = 3_000;
const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const JOIN_RETRY_MS = 2_000;
const MAX_JOIN_RETRY_MS = 15_000;

/**
 * Version 0.1.0 could ask its main server for app restarts. Such a server repeats an
 * unanswered request before every report, so it would go silent without these answers.
 */
const LEGACY_PROPOSAL_ANSWERS = {
  poll_proposals: { proposal: null },
  confirm_proposal: { confirmed: false, reasonCode: "expired" },
  proposal_status: { acknowledged: true },
} as const;
export type LegacyProposalOperation = keyof typeof LEGACY_PROPOSAL_ANSWERS;
/** The main server knows the exact end of a join code. This server only knows it is not later. */
const joinDeadline = (startedAtMs: number) =>
  new Date(startedAtMs + FLEET_INVITE_TTL_MS).toISOString();

/**
 * True for an answer that ends a join. Anything else can still work out by itself, also an
 * answer that does not come from VPSAgent, such as an error page during an update.
 */
export const isFinalJoinError = (err: unknown): err is FleetServiceError =>
  err instanceof FleetServiceError &&
  err.code !== "awaiting_hub_confirmation" &&
  err.code !== "activation_failed" &&
  err.statusCode < 500 &&
  err.statusCode !== 429;

/** It may have 50 old results to hand in at once. */
const LEGACY_RATE_PER_MIN = 60;

export interface FleetSigningIdentity {
  serverId: string;
  publicKeyB64: string;
  privateKeyB64: string;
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
  private readonly memberChangeListeners = new Set<(serverId: string) => void>();
  private readonly linkActivatedListeners = new Set<() => void>();

  /** Last pairing hello, so that running the join again after a lost answer sends the same one. */
  private lastHello: {
    inviteId: string;
    hubOrigin: string;
    key: FleetSigningIdentity;
    memberNonce: string;
  } | null = null;
  private confirming: {
    inviteId: string | null;
    result: Promise<FleetMemberLinkRecord>;
  } | null = null;
  private isFinishingJoin = false;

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
   * ticks and key rotations never reuse the same `seq` or `prevAckHash` and falsely trigger clone quarantine.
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

  nowMs(): number {
    return this.nowFn();
  }

  /** Hub: fires when a member is revoked, quarantined, re-paired or changes its key. */
  onMemberChanged(listener: (serverId: string) => void): void {
    this.memberChangeListeners.add(listener);
  }

  private emitMemberChanged(serverId: string): void {
    for (const listener of this.memberChangeListeners) listener(serverId);
  }

  /** Managed server: fires when a join is complete and the link can be used. */
  onLinkActivated(listener: () => void): void {
    this.linkActivatedListeners.add(listener);
  }

  getHubIdentity(): FleetSigningIdentity | null {
    return this.isHubEnabled() ? (this.keyStore.read().hub ?? null) : null;
  }

  /** The link and key of this server while its owner lets a main server manage it. */
  getManagedIdentity(): {
    link: FleetMemberLinkRecord;
    key: FleetSigningIdentity;
  } | null {
    const link = this.store.fleet.getMemberLink();
    if (link?.status !== "active" || link.managementMode !== "managed") return null;
    const key = this.keyStore.read().member ?? null;
    return key ? { link, key } : null;
  }

  postToHub(
    link: FleetMemberLinkRecord,
    request: Pick<
      Parameters<FleetHttpTransport["postJson"]>[0],
      "path" | "body" | "timeoutMs" | "relayHeader" | "maxResponseBytes" | "signal"
    >,
  ): ReturnType<FleetHttpTransport["postJson"]> {
    return this.transport.postJson({
      ...request,
      origin: link.hubOrigin,
      allowPrivateEndpoint: link.allowPrivateEndpoint,
      ...(this.lookupFn ? { lookupFn: this.lookupFn } : {}),
    });
  }

  /** A WebSocket to the main server, with the same checks of its address as `postToHub`. */
  openHubSocket(
    link: FleetMemberLinkRecord,
    request: Pick<HubSocketRequest, "path" | "headers" | "timeoutMs">,
  ): ReturnType<NonNullable<FleetHttpTransport["openSocket"]>> {
    if (!this.transport.openSocket) return Promise.reject(new Error("Not supported here."));
    return this.transport.openSocket({
      ...request,
      origin: link.hubOrigin,
      allowPrivateEndpoint: link.allowPrivateEndpoint,
      ...(this.lookupFn ? { lookupFn: this.lookupFn } : {}),
    });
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
    if (this.getManagedIdentity()) {
      throw new FleetServiceError(
        409,
        "managed_server",
        "This server is managed by another main server, so it cannot manage servers itself. Disconnect it first.",
      );
    }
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
    dashboardOrigin?: string;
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
    const validatedDashboardOrigin = params.dashboardOrigin
      ? validateFleetOrigin(params.dashboardOrigin, {
          allowTailscaleCgnat: true,
          allowApprovedPrivateEndpoint: params.allowApprovedPrivateEndpoint === true,
        })
      : "";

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
   * Enforces 4 KiB cap, rate limits, invite TTL, constant-time invite hash verification,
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
    // The answer to the first hello got lost and the same server asks again.
    const isRepeated =
      invite.status === "pending_confirmation" &&
      invite.memberServerId === hello.memberServerId &&
      invite.memberPublicKey === hello.memberPublicKey &&
      invite.memberNonce === hello.memberNonce;
    if (invite.status !== "open" && !isRepeated) {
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

    // Joining must never take over a server that is connected.
    const existing = this.store.fleet.getMember(hello.memberServerId);
    if (existing && isConnectedStatus(existing.status)) {
      throw new FleetServiceError(409, "already_connected", ALREADY_CONNECTED_MESSAGE);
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

    const updated =
      isRepeated ||
      this.store.fleet.markInvitePendingConfirmation({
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
    const replaced = this.getReplacedServer(this.store.fleet.getInvite(inviteId));
    const member = this.store.fleet.consumeInviteAndActivateMember({
      inviteId,
      genesisAckToken,
      expectedAckHash,
      nowIso,
      maxMembers: this.maxMembers,
    });
    if (replaced) {
      // The same id can be another machine now, so passes for chosen servers do not carry over.
      const changedPasses = this.store.removeServerFromPasses(member.serverId);
      this.store.recordAudit({
        actor: "user",
        action: "fleet.server_replaced",
        summary: `"${member.label}" joined in place of "${replaced}".${
          changedPasses > 0
            ? ` ${changedPasses} AI pass(es) limited to chosen servers no longer include it.`
            : ""
        }`,
        riskLevel: "high",
      });
    }
    this.emitMemberChanged(member.serverId);
    return member;
  }

  /** Name of the disconnected or blocked server whose id a joining server uses. */
  private getReplacedServer(invite: FleetInviteRecord | null): string | null {
    if (invite?.status !== "pending_confirmation" || !invite.memberServerId) return null;
    return this.store.fleet.getMember(invite.memberServerId)?.label ?? null;
  }

  /** Cancels a request to add a server, or clears one that has already ended. */
  cancelInvite(inviteId: string): void {
    this.store.fleet.expireStaleInvites(new Date(this.nowFn()).toISOString());
    const invite = this.store.fleet.getInvite(inviteId);
    if (!invite || !this.store.fleet.deleteOpenInvite(inviteId)) {
      throw new FleetServiceError(
        404,
        "invite_not_found",
        "This invite no longer exists or the server was already added.",
      );
    }
    if (invite.status !== "open" && invite.status !== "pending_confirmation") return;
    this.store.recordAudit({
      actor: "user",
      action: "fleet.join_cancelled",
      summary: `Cancelled adding server "${invite.label}"`,
      riskLevel: "low",
    });
  }

  /** A new command may replace an unused or ended one, never a server that already answered. */
  assertInviteReplaceable(inviteId: string): void {
    this.store.fleet.expireStaleInvites(new Date(this.nowFn()).toISOString());
    const status = this.store.fleet.getInvite(inviteId)?.status;
    if (!status) {
      throw new FleetServiceError(
        404,
        "invite_not_found",
        "This invite no longer exists or the server was already added.",
      );
    }
    if (status === "pending_confirmation" || status === "consumed") {
      throw new FleetServiceError(
        409,
        "invite_in_use",
        "The new server has already used this command. Compare the codes instead.",
      );
    }
  }

  /**
   * Handles signed `POST /api/fleet/ingress/pair-activate` once both owners have confirmed
   * the SAS code, delivering the signed genesis `nextAckToken` to the authenticated member.
   */
  handlePairingActivateRaw(rawBodyText: string, sourceKey = "global"): string {
    const nowMs = this.nowFn();
    if (Buffer.byteLength(rawBodyText, "utf8") > FLEET_MAX_REPORT_BYTES) {
      throw new FleetServiceError(413, "payload_too_large", "Payload exceeds 4 KiB limit.");
    }
    if (!this.rateLimiter.check(`pair-activate:${sourceKey}`, 30, 60_000, nowMs)) {
      throw new FleetServiceError(
        429,
        "rate_limited",
        "Too many pairing activation attempts. Try again shortly.",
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

    const bodyCheck = z
      .object({ inviteId: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/) })
      .strict()
      .safeParse(body);
    if (!bodyCheck.success) {
      throw new FleetServiceError(400, "invalid_body", "Invalid activation body.");
    }
    this.store.fleet.expireStaleInvites(new Date(nowMs).toISOString());
    const invite = this.store.fleet.getInvite(bodyCheck.data.inviteId);
    if (!invite || invite.status === "expired" || invite.status === "locked") {
      throw new FleetServiceError(
        410,
        "invite_expired",
        "This join code was cancelled or has expired. Create a new one on the main server.",
      );
    }
    const member = this.store.fleet.getMember(envelope.memberServerId);
    if (invite.status !== "consumed" || !member || member.status !== "active") {
      throw new FleetServiceError(
        409,
        "awaiting_hub_confirmation",
        "Waiting for the hub owner to confirm pairing.",
      );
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
  handleMemberReportRaw(rawBodyText: string, sourceKey = "local") {
    return this.handleMemberExchangeRaw("report", rawBodyText, sourceKey);
  }

  /** Answers "nothing to do" to a message that only version 0.1.0 sends. */
  handleLegacyProposalRaw(
    operation: LegacyProposalOperation,
    rawBodyText: string,
    sourceKey = "local",
  ) {
    return this.handleMemberExchangeRaw(operation, rawBodyText, sourceKey);
  }

  private handleMemberExchangeRaw(
    operation: "report" | LegacyProposalOperation,
    rawBodyText: string,
    sourceKey: string,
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
      envelope.operation !== operation ||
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
        `${operation === "report" ? "member" : "legacy"}:${member.serverId}`,
        operation === "report" ? this.perMemberRatePerMin : LEGACY_RATE_PER_MIN,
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
    let report: FleetMemberReportPayload | null = null;
    if (operation === "report") {
      const reportCheck = FleetMemberReportPayloadSchema.safeParse(body);
      if (!reportCheck.success) {
        throw new FleetServiceError(
          400,
          "invalid_report_schema",
          "Report contains invalid or disallowed fields.",
        );
      }
      report = reportCheck.data;
    }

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
        this.emitMemberChanged(member.serverId);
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
    const answer = operation === "report" ? null : LEGACY_PROPOSAL_ANSWERS[operation];
    const response: FleetResponseEnvelope = {
      v: FLEET_PROTOCOL_VERSION,
      hubServerId: hub.serverId,
      memberServerId: member.serverId,
      pairingGeneration: member.pairingGeneration,
      operation,
      requestSeq: envelope.seq,
      requestBodyDigest: envelope.bodyDigest,
      ...(answer ? { responseBodyDigest: sha256Base64Url(canonicalJson(answer)) } : {}),
      status: "ok",
      nextAckToken,
      issuedAtMs: nowMs,
    };
    const responseJson = JSON.stringify({
      response,
      signature: signFleetResponse(response, hub.privateKeyB64),
      ...(answer ? { body: answer } : {}),
    });

    const exchange = {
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
      nowIso,
    };
    const updated = report
      ? this.store.fleet.commitMemberReport({ ...exchange, report, receivedAtMs: nowMs })
      : this.store.fleet.commitMemberExchange(exchange);

    return { status: 200, responseJson, member: updated };
  }

  /**
   * Handles signed `POST /api/fleet/ingress/rotate-key` from an active member rotating
   * its Ed25519 link signing key (dual-key proof of possession: signed by old key + proof
   * signed by new key).
   */
  handleMemberKeyRotationRaw(rawBodyText: string, sourceKey = "global"): {
    status: number;
    responseJson: string;
    member: FleetMemberRecord;
  } {
    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    if (Buffer.byteLength(rawBodyText, "utf8") > FLEET_MAX_REPORT_BYTES) {
      throw new FleetServiceError(413, "payload_too_large", "Payload exceeds 4 KiB limit.");
    }
    if (!this.rateLimiter.check(`rotate-key:${sourceKey}`, 20, 60_000, nowMs)) {
      throw new FleetServiceError(
        429,
        "rate_limited",
        "Too many key rotation attempts. Try again shortly.",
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

    this.emitMemberChanged(member.serverId);
    return { status: 200, responseJson, member: updated };
  }

  revokeMemberOnHub(serverId: string): FleetMemberRecord {
    this.requireActiveHubKey();
    const nowIso = new Date(this.nowFn()).toISOString();
    const updated = this.store.fleet.revokeMember(serverId, nowIso);
    if (!updated) {
      throw new FleetServiceError(404, "member_not_found", "Fleet member not found.");
    }
    // For good, so a server that joins again later does not get its old passes back.
    this.store.removeServerFromPasses(serverId);
    this.emitMemberChanged(serverId);
    return updated;
  }

  // ---------------------------------------------------------------------------
  // MEMBER: Pairing, Signed Check-Ins, Key Rotation, & Local Revocation
  // ---------------------------------------------------------------------------

  /**
   * Member owner enters an invite ID + code from the hub dashboard and initiates pairing.
   * Validates hub origin & DNS (blocking SSRF/metadata/loopback), generates an isolated
   * Ed25519 keypair in `fleet-link.key`, and returns the SAS verification code to compare.
   *
   * The same code again continues the waiting join. Nothing stored here changes until the main
   * server has accepted a new code, so a failed attempt leaves an existing link as it was.
   */
  async initiatePairingOnMember(params: {
    hubOrigin: string;
    inviteId: string;
    inviteCode: string;
    managementMode?: FleetManagementMode;
    allowApprovedPrivateEndpoint?: boolean;
    /** Confirm in the background, because the installer that started this may stop at any time. */
    finishByItself?: boolean;
    /** The caller made sure that the active link no longer works. */
    replaceActiveLink?: boolean;
  }): Promise<{
    link: FleetMemberLinkRecord;
    sasCode: string;
  }> {
    const validatedOrigin = validateFleetOrigin(params.hubOrigin, {
      allowTailscaleCgnat: true,
      allowApprovedPrivateEndpoint: params.allowApprovedPrivateEndpoint === true,
    });
    const alreadyPaired = () =>
      new FleetServiceError(
        409,
        "already_paired",
        "This server is already paired with a hub. Disconnect the active link before pairing with a new hub.",
      );
    const existingLink = this.store.fleet.getMemberLink();
    const replacesActive =
      existingLink?.status === "active" && params.replaceActiveLink === true;
    if (existingLink?.status === "active" && !replacesActive) throw alreadyPaired();
    if (params.managementMode === "managed") this.assertHasNoMembers();
    const existingKey = this.keyStore.read().member ?? null;
    if (
      existingKey &&
      existingLink?.status === "pending_confirmation" &&
      existingLink.inviteId === params.inviteId &&
      existingLink.hubOrigin === validatedOrigin &&
      existingLink.sasCode
    ) {
      this.store.fleet.setMemberAutoConfirmUntil(
        params.finishByItself ? joinDeadline(Date.parse(existingLink.updatedAt)) : null,
      );
      this.finishJoinInBackground();
      return { link: this.store.fleet.getMemberLink()!, sasCode: existingLink.sasCode };
    }

    if (
      this.lastHello?.inviteId !== params.inviteId ||
      this.lastHello.hubOrigin !== validatedOrigin
    ) {
      // Always a fresh dedicated Ed25519 keypair for a new pairing
      this.lastHello = {
        inviteId: params.inviteId,
        hubOrigin: validatedOrigin,
        key: {
          serverId: existingKey?.serverId ?? generateServerId(),
          ...generateFleetKeypair(),
        },
        memberNonce: generateRandomNonce(24),
      };
    }
    const { key: memberKey, memberNonce } = this.lastHello;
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

    // Not while a report over the old link is on its way: its answer must not end the new link.
    const link = await this.withMemberExchangeLock(async () => {
      const isActive = this.store.fleet.getMemberLink()?.status === "active";
      // An earlier join was completed in the meantime.
      if (isActive && !replacesActive) throw alreadyPaired();
      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      if (isActive) this.endMemberLink("revoked", nowIso);
      this.keyStore.write({
        ...this.keyStore.read(),
        member: memberKey,
        pendingMember: null,
      });
      return this.store.fleet.saveMemberLink({
        hubServerId: helloRes.hubServerId,
        hubOrigin: validatedOrigin,
        hubPublicKey: helloRes.hubPublicKey,
        pairingGeneration: 1,
        status: "pending_confirmation",
        managementMode: params.managementMode ?? "monitor",
        inviteId: params.inviteId,
        sasCode: localSas,
        memberNonce,
        hubNonce: helloRes.hubNonce,
        autoConfirmUntil: params.finishByItself ? joinDeadline(nowMs) : null,
        lastSeq: 0,
        nextAckToken: null,
        allowPrivateEndpoint: params.allowApprovedPrivateEndpoint === true,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });
    this.lastHello = null;
    this.finishJoinInBackground();
    return { link, sasCode: localSas };
  }

  /**
   * Keeps trying to complete a join that the installer started, so that the owner may click
   * "Codes match" after the installer has stopped. Does nothing for other joins. Also called
   * when this process starts.
   */
  finishJoinInBackground(): void {
    if (this.isFinishingJoin) return;
    this.isFinishingJoin = true;
    void this.finishJoin()
      .catch(() => {
        // Only reached when the store is closed during shutdown.
      })
      .finally(() => {
        this.isFinishingJoin = false;
      });
  }

  private async finishJoin(): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const link = this.store.fleet.getMemberLink();
      if (link?.status !== "pending_confirmation" || !link.autoConfirmUntil) return;
      let isOver = Date.parse(link.autoConfirmUntil) <= this.nowFn();
      if (!isOver) {
        await sleep(Math.min(MAX_JOIN_RETRY_MS, JOIN_RETRY_MS * 2 ** Math.min(attempt, 5)), undefined, {
          ref: false,
        });
        const current = this.store.fleet.getMemberLink();
        if (current?.inviteId !== link.inviteId || !current.autoConfirmUntil) continue;
        try {
          await this.confirmPairingOnMember();
          return;
        } catch (err) {
          isOver = isFinalJoinError(err);
        }
      }
      if (isOver && this.store.fleet.getMemberLink()?.inviteId === link.inviteId) {
        this.store.fleet.setMemberAutoConfirmUntil(null);
      }
    }
  }

  /**
   * Member owner confirms the matching SAS code and completes activation with the hub.
   * The installer and the background can ask at the same time; both get the same outcome.
   */
  confirmPairingOnMember(): Promise<FleetMemberLinkRecord> {
    const inviteId = this.store.fleet.getMemberLink()?.inviteId ?? null;
    if (this.confirming?.inviteId === inviteId) return this.confirming.result;
    const result = this.activateMemberLink().finally(() => {
      if (this.confirming?.result === result) this.confirming = null;
    });
    this.confirming = { inviteId, result };
    return result;
  }

  private async activateMemberLink(): Promise<FleetMemberLinkRecord> {
    const link = this.store.fleet.getMemberLink();
    if (!link || link.status !== "pending_confirmation" || !link.inviteId) {
      throw new FleetServiceError(
        409,
        "no_pending_pairing",
        "No pending pairing to confirm on this server.",
      );
    }
    // It can have become a main server since the join was started.
    if (link.managementMode === "managed") this.assertHasNoMembers();
    const memberKey = this.keyStore.read().member ?? null;
    if (!memberKey) {
      this.endMemberLink(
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
      let code = "activation_failed";
      try {
        const parsed = JSON.parse(resp.bodyText) as { error?: string; code?: string };
        if (parsed.error) errMsg = parsed.error;
        if (parsed.code) code = parsed.code;
      } catch {
        // ignore
      }
      throw new FleetServiceError(resp.status || 502, code, errMsg);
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

    const current = this.store.fleet.getMemberLink();
    if (current?.status !== "pending_confirmation" || current.inviteId !== link.inviteId) {
      throw new FleetServiceError(
        409,
        "join_replaced",
        "This join was cancelled or replaced on this server.",
      );
    }
    const active = this.store.fleet.saveMemberLink({
      ...link,
      pairingGeneration: signedRes.response.pairingGeneration,
      status: "active",
      inviteId: null,
      autoConfirmUntil: null,
      lastSeq: 0,
      nextAckToken: signedRes.response.nextAckToken,
      updatedAt: new Date(nowMs).toISOString(),
    });
    for (const listener of this.linkActivatedListeners) listener();
    return active;
  }

  /**
   * The owner's "Confirm and connect". When the main server says that the code was cancelled or
   * has expired, the waiting join is removed here too, so that it does not stay forever.
   */
  async confirmOrEndPairingOnMember(): Promise<FleetMemberLinkRecord> {
    const inviteId = this.store.fleet.getMemberLink()?.inviteId;
    try {
      return await this.confirmPairingOnMember();
    } catch (err) {
      const link = this.store.fleet.getMemberLink();
      if (
        err instanceof FleetServiceError &&
        err.code === "invite_expired" &&
        link?.status === "pending_confirmation" &&
        link.inviteId === inviteId
      ) {
        this.revokeHubLinkOnMember();
      }
      throw err;
    }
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
      this.endMemberLink(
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
        this.endMemberLink("revoked", afterIso, fence);
      } else if (
        code === "member_quarantined" ||
        code === "clone_detected_quarantined"
      ) {
        this.store.fleet.setPendingMemberExchange(null, fence, afterIso);
        this.endMemberLink("repair_required", afterIso, fence);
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
   * outbound exchange is sent. Returns the recovered acknowledgement so a retried
   * `rotate_key` can finish without rotating twice.
   */
  private async recoverPendingMemberExchangeLocked(): Promise<{
    operation: string;
    updatedLink: FleetMemberLinkRecord;
    body: unknown;
  } | null> {
    const { link, memberKey } = this.requireActiveMemberLinkAndKey();
    const pending = link.pendingExchange;
    if (!pending) return null;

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
      return null;
    }

    const { updatedLink } = await this.transmitMemberExchangeOnceLocked({
      link,
      memberKey,
      pending,
      body: pending.body,
      errorCodeOnNon200:
        pending.operation === "report"
          ? "report_delivery_failed"
          : pending.operation === "rotate_key"
            ? "key_rotation_failed"
            : "hub_unreachable",
    });
    return { operation: pending.operation, updatedLink, body: pending.body };
  }

  /**
   * Sends a single signed closed-enum capacity report from this member to its hub
   * and cryptographically verifies the hub's signed acknowledgement.
   */
  async sendMemberReportNow(
    overridePayload?: FleetMemberReportPayload,
  ): Promise<FleetMemberLinkRecord> {
    return this.withMemberExchangeLock(async () => {
      await this.recoverPendingMemberExchangeLocked();
      const { link, memberKey } = this.requireActiveMemberLinkAndKey();
      const body = overridePayload
        ? FleetMemberReportPayloadSchema.parse(overridePayload)
        : this.buildOutboundReportPayload();
      const pending: FleetPendingMemberExchange = {
        path: "/api/fleet/ingress/report",
        operation: "report",
        seq: link.lastSeq + 1,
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
    return this.withMemberExchangeLock(async () => {
      const recovered = await this.recoverPendingMemberExchangeLocked();
      if (recovered?.operation === "rotate_key") {
        return {
          link: recovered.updatedLink,
          newPublicKeyB64: (recovered.body as { newPublicKey: string }).newPublicKey,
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
  }

  private assertHasNoMembers(): void {
    if (this.store.fleet.countNonRevokedMembers() > 0) {
      throw new FleetServiceError(
        409,
        "is_main_server",
        "This server manages other servers, so it cannot be managed itself. Remove its servers first.",
      );
    }
  }

  setManagementMode(mode: FleetManagementMode): FleetMemberLinkRecord {
    if (this.store.fleet.getMemberLink()?.status !== "active") {
      throw new FleetServiceError(
        409,
        "link_not_active",
        "This server is not connected to a main server.",
      );
    }
    if (mode === "managed") this.assertHasNoMembers();
    return this.store.fleet.setMemberManagementMode(
      mode,
      new Date(this.nowFn()).toISOString(),
    )!;
  }

  /** The main server can no longer vouch for its AI passes, so they and their requests end too. */
  private endMemberLink(
    status: "revoked" | "repair_required",
    nowIso: string,
    fence?: { expectedHubServerId: string; expectedPairingGeneration: number },
  ): FleetMemberLinkRecord | null {
    const link = this.store.fleet.updateMemberLinkStatus(status, nowIso, fence);
    if (link?.status === status) this.store.revokeMirroredPassesExcept([]);
    return link;
  }

  /**
   * Local revocation on the member side: stops reporting, marks link revoked, and
   * removes the member's signing private key from `fleet-link.key`.
   */
  revokeHubLinkOnMember(): FleetMemberLinkRecord | null {
    this.stopMemberReporter();
    this.keyStore.clearMemberKey();
    const nowIso = new Date(this.nowFn()).toISOString();
    return this.endMemberLink("revoked", nowIso);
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
        await this.sendMemberReportNow();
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
    invites: Array<
      Omit<FleetInviteRecord, "inviteSalt" | "inviteHash" | "genesisAckToken"> & {
        /** Old name of the disconnected or blocked server that a waiting one would replace. */
        replacesServer: string | null;
      }
    >;
    memberLink:
      | (Omit<FleetMemberLinkRecord, "nextAckToken"> & {
          /** While waiting: from then on the code can no longer be confirmed on the main server. */
          joinExpiresAt: string | null;
        })
      | null;
    recentEvents: ReturnType<RegistryStore["fleet"]["listStateEvents"]>;
  } {
    const ring = this.keyStore.read();
    const invites = this.store.fleet.listInvites().map((inv) => {
      const { inviteSalt: _s, inviteHash: _h, genesisAckToken: _g, ...safe } = inv;
      return { ...safe, replacesServer: this.getReplacedServer(inv) };
    });
    const rawLink = this.store.fleet.getMemberLink();
    let safeLink: Omit<FleetMemberLinkRecord, "nextAckToken"> | null = null;
    if (rawLink) {
      // Detect restored backup missing fleet-link.key proactively
      if (rawLink.status === "active" && !ring.member) {
        const updated = this.endMemberLink(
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
      memberLink: safeLink && {
        ...safeLink,
        joinExpiresAt:
          safeLink.status === "pending_confirmation"
            ? joinDeadline(Date.parse(safeLink.updatedAt))
            : null,
      },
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
        dashboardOrigin: member.dashboardOrigin || null,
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
    includeServer: (server: { serverId: string; isLocal: boolean }) => boolean = () => true,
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
    const candidates = overview.servers.filter(includeServer);
    const snapshots = candidates.map((s) => s.snapshot);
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
    for (const s of candidates) {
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
}
