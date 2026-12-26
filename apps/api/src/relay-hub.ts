import crypto from "node:crypto";
import {
  FLEET_MAX_CLOCK_SKEW_MS,
  RELAY_MAX_AI_REQUESTS,
  RELAY_MAX_AI_REQUESTS_PER_PASS,
  RELAY_MAX_BATCH,
  RELAY_MAX_BATCH_BYTES,
  RELAY_MAX_LARGE_UPLOADS,
  RELAY_MAX_QUEUED_REQUESTS,
  RELAY_MAX_RESPONSE_BYTES,
  RELAY_MAX_TIMEOUT_MS,
  RELAY_NO_SESSION,
  RELAY_POLL_HOLD_MS,
  RELAY_PROTOCOL_VERSION,
  RELAY_SMALL_BODY_BYTES,
  type RegistryStore,
  type RelayAlert,
  type RelayEvent,
  RelayEventSchema,
  type RelayMemberEnvelope,
  type RelayOp,
  RelayOpenBodySchema,
  type RelayRequest,
  type RelayResponse,
  decodeRelayMemberHeader,
  decodeRelayResponse,
  generateRandomNonce,
  relayEnvelopeDigest,
  sha256Base64Url,
  signRelayHubHeader,
  verifyRelayMember,
} from "@vpsagent/shared";
import type { FleetService, FleetSigningIdentity } from "./fleet-service.js";
import { FleetServiceError } from "./fleet-transport.js";
import { SlidingWindowRateLimiter } from "./rate-limiter.js";

const OFFLINE_GRACE_MS = 10_000;
/** After this long without a poll, a sent request is reported as "may have finished". */
const SESSION_LOST_MS = 60_000;
const NONCE_WINDOW_MS = 2 * FLEET_MAX_CLOCK_SKEW_MS;
const MAX_NONCES = 5_000;
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
/** Room for large answers from all servers together. */
const MAX_INBOUND_BYTES = 24 * 1024 * 1024;
const BODY_TIMEOUT_MS = 30_000;
/** Per server. Together at most 512 KB, so these need no share of the common room. */
const MAX_SMALL_UPLOADS = 32;
const REQUEST_OVERHEAD_BYTES = 256;
const MAX_AUTH_FAILURES_PER_MIN = 60;
const MAX_POLLS_PER_MIN = 600;
const MAX_RESPONDS_PER_MIN = 1_200;

const BODY_LIMITS: Record<RelayOp, number> = {
  relay_open: 1024,
  relay_poll: 1024,
  relay_respond: RELAY_MAX_RESPONSE_BYTES,
  relay_event: 16 * 1024,
  relay_screen: 256,
};

type WithoutEnvelope<T> = T extends unknown ? Omit<T, "id" | "timeoutMs"> : never;
export type RelayCall = WithoutEnvelope<RelayRequest>;

/** The three outcomes a caller must tell apart; only `not_sent` is safe to retry. */
export type RelayOutcome =
  | { kind: "answered"; response: RelayResponse }
  | {
      kind: "not_sent";
      code: "server_offline" | "server_busy" | "request_too_large" | "no_longer_allowed";
      message: string;
    }
  | { kind: "unknown" };

const OFFLINE: RelayOutcome = {
  kind: "not_sent",
  code: "server_offline",
  message: "This server is not connected right now. Nothing was changed. Try again shortly.",
};
const BUSY: RelayOutcome = {
  kind: "not_sent",
  code: "server_busy",
  message: "This server is busy with other requests. Nothing was changed. Try again shortly.",
};

const NO_LONGER_ALLOWED: RelayOutcome = {
  kind: "not_sent",
  code: "no_longer_allowed",
  message: "This AI pass has expired or been revoked. Nothing was changed.",
};

interface PendingCall {
  id: string;
  /** Changes when an unsent call moves to the server's next session. */
  session: Session;
  /** Set for AI tool calls. */
  passId: string | null;
  /** Pre-serialized JSON object for the call; dropped once sent. */
  call: string | null;
  bytes: number;
  isStillAllowed: () => boolean;
  deadlineMs: number;
  timer: NodeJS.Timeout;
  resolve: (outcome: RelayOutcome) => void;
}

interface Session {
  id: string;
  serverId: string;
  generation: number;
  online: boolean;
  nonces: NonceWindow;
  pending: Map<string, PendingCall>;
  parked: ((result: string | FleetServiceError) => void) | null;
  flushScheduled: NodeJS.Immediate | null;
  offlineTimer: NodeJS.Timeout | null;
}

export interface RelayIngress {
  header: string | undefined;
  contentLength: string | undefined;
  readBody: (maxBytes: number, signal: AbortSignal) => Promise<Buffer | null>;
  sourceKey: string;
  signal: AbortSignal;
}

interface Upload {
  bytes: number;
  isLarge: boolean;
  abort: (reason: FleetServiceError) => void;
}

class NonceWindow {
  private readonly seen = new Map<string, number>();

  has(nonce: string): boolean {
    return this.seen.has(nonce);
  }

  /** False when full: refusing is safer than forgetting a nonce that is still replayable. */
  add(nonce: string, nowMs: number): boolean {
    for (const [old, atMs] of this.seen) {
      if (nowMs - atMs <= NONCE_WINDOW_MS) break;
      this.seen.delete(old);
    }
    if (this.seen.size >= MAX_NONCES) return false;
    this.seen.set(nonce, nowMs);
    return true;
  }
}

const sessionUnknown = () =>
  new FleetServiceError(401, "session_unknown", "Relay session is not active.");

/** Main-server side of the relay: one session per managed server, each with a waiting poll. */
export class RelayHub {
  private readonly sessions = new Map<string, Session>();
  private readonly openNonces = new NonceWindow();
  private readonly limiter = new SlidingWindowRateLimiter();
  private readonly eventListeners = new Set<(serverId: string, event: RelayEvent) => void>();
  private alertHandler: (serverId: string, alert: RelayAlert) => Promise<boolean> = async () => false;
  private screenHandler: (serverId: string, ticket: string) => boolean = () => false;
  private readonly changeListeners = new Set<(serverId: string) => void>();
  /** Bodies being received, by server. */
  private readonly uploads = new Map<string, Set<Upload>>();
  private readonly offlineGraceMs: number;
  private readonly bodyTimeoutMs: number;
  private queuedBytes = 0;
  private inboundBytes = 0;
  private closed = false;

  constructor(
    private readonly fleet: FleetService,
    private readonly store: RegistryStore,
    options: { offlineGraceMs?: number | undefined; bodyTimeoutMs?: number | undefined } = {},
  ) {
    this.bodyTimeoutMs = options.bodyTimeoutMs ?? BODY_TIMEOUT_MS;
    this.offlineGraceMs = options.offlineGraceMs ?? OFFLINE_GRACE_MS;
    fleet.onMemberChanged((serverId) => this.closeSession(serverId));
  }

  isConnected(serverId: string): boolean {
    return this.sessions.get(serverId)?.online === true;
  }

  /** Decides about alerts from managed servers. Resolves to false when it was not passed on. */
  onAlert(handler: (serverId: string, alert: RelayAlert) => Promise<boolean>): void {
    this.alertHandler = handler;
  }

  /** Decides whether a managed server was asked for a screen with this ticket. */
  onScreen(handler: (serverId: string, ticket: string) => boolean): void {
    this.screenHandler = handler;
  }

  /** Every event from a managed server. Its text is untrusted. */
  onEvent(listener: (serverId: string, event: RelayEvent) => void): void {
    this.eventListeners.add(listener);
  }

  /** Fires when a server connects, disconnects or is dropped. */
  onConnectionChange(listener: (serverId: string) => void): void {
    this.changeListeners.add(listener);
  }

  /** `isStillAllowed` is asked again at the moment a waiting request is handed over. */
  send(
    serverId: string,
    call: RelayCall,
    timeoutMs: number,
    isStillAllowed: () => boolean = () => true,
  ): Promise<RelayOutcome> {
    const session = this.sessions.get(serverId);
    if (this.closed || !session?.online) return Promise.resolve(OFFLINE);
    if (!hasRoomFor(session, call)) return Promise.resolve(BUSY);
    const callJson = JSON.stringify(call);
    const bytes = Buffer.byteLength(callJson, "utf8") + REQUEST_OVERHEAD_BYTES;
    if (bytes > RELAY_MAX_BATCH_BYTES - REQUEST_OVERHEAD_BYTES) {
      return Promise.resolve({
        kind: "not_sent",
        code: "request_too_large",
        message: "This request is too large to pass on to the other server.",
      });
    }
    if (this.queuedBytes + bytes > MAX_QUEUED_BYTES) return Promise.resolve(BUSY);

    return new Promise((resolve) => {
      const id = generateRandomNonce(18);
      const pending: PendingCall = {
        id,
        session,
        passId: call.kind === "mcp" ? call.pass.id : null,
        call: callJson,
        bytes,
        isStillAllowed,
        deadlineMs: Date.now() + timeoutMs,
        timer: setTimeout(() => {
          this.settle(pending.session, id, pending.call ? OFFLINE : { kind: "unknown" });
        }, timeoutMs),
        resolve,
      };
      pending.timer.unref();
      this.queuedBytes += bytes;
      session.pending.set(id, pending);
      this.scheduleFlush(session);
    });
  }

  /** Runs one signed member message. Throws `FleetServiceError` for anything refused. */
  async handle(op: RelayOp, ingress: RelayIngress): Promise<{ header: string; body: string }> {
    const nowMs = this.fleet.nowMs();
    const failKey = `fail:${ingress.sourceKey}`;
    if (this.limiter.isExceeded(failKey, MAX_AUTH_FAILURES_PER_MIN, 60_000, nowMs)) {
      throw new FleetServiceError(429, "rate_limited", "Too many invalid relay attempts.", 30);
    }
    const fail = (err: FleetServiceError): never => {
      this.limiter.record(failKey, 60_000, nowMs);
      throw err;
    };
    const signed = decodeRelayMemberHeader(ingress.header);
    if (!signed || signed.envelope.op !== op) {
      fail(new FleetServiceError(400, "invalid_envelope", "Invalid relay message."));
    }
    const { envelope } = signed!;
    const hub = this.fleet.getHubIdentity();
    if (this.closed || !hub || envelope.hubServerId !== hub.serverId) {
      throw new FleetServiceError(403, "relay_unavailable", "Relay is not available here.");
    }
    if (Math.abs(nowMs - envelope.issuedAtMs) > FLEET_MAX_CLOCK_SKEW_MS) {
      fail(new FleetServiceError(401, "clock_skew_exceeded", "Relay message is too old."));
    }

    let session: Session | null = null;
    if (op === "relay_open") {
      if (!this.limiter.check(`open:${ingress.sourceKey}`, 60, 60_000, nowMs)) {
        throw new FleetServiceError(429, "rate_limited", "Too many relay attempts.", 30);
      }
    } else {
      session = this.sessions.get(envelope.memberServerId) ?? null;
      if (!session || session.id !== envelope.sessionId) throw sessionUnknown();
    }
    const nonces = session?.nonces ?? this.openNonces;
    if (nonces.has(envelope.nonce)) {
      fail(new FleetServiceError(409, "replay_rejected", "Repeated relay message."));
    }
    const member = this.requireLiveMember(envelope);
    if (!verifyRelayMember(envelope, signed!.signature, member.memberPublicKey)) {
      fail(new FleetServiceError(401, "invalid_signature", "Invalid relay signature."));
    }
    if (!nonces.add(envelope.nonce, nowMs)) {
      throw new FleetServiceError(429, "rate_limited", "Too many relay messages.", 30);
    }
    if (op === "relay_poll" && !this.limiter.check(`poll:${envelope.memberServerId}`, MAX_POLLS_PER_MIN, 60_000, nowMs)) {
      throw new FleetServiceError(429, "rate_limited", "Too many relay polls.", 5);
    }
    if (
      op === "relay_respond" &&
      !this.limiter.check(`respond:${envelope.memberServerId}`, MAX_RESPONDS_PER_MIN, 60_000, nowMs)
    ) {
      throw new FleetServiceError(429, "rate_limited", "Too many relay responses.", 5);
    }

    const body = await this.readBody(op, envelope, ingress);
    // The link or session may have been closed while the body was arriving.
    this.requireLiveMember(envelope);
    if (session && this.sessions.get(session.serverId) !== session) throw sessionUnknown();

    if (!session) return this.open(hub, envelope, body);
    let answer = "{}";
    if (op === "relay_poll") answer = await this.poll(session, ingress.signal);
    else if (op === "relay_respond") this.respond(session, body);
    else if (op === "relay_screen") {
      if (!this.screenHandler(session.serverId, body.toString("latin1"))) {
        fail(new FleetServiceError(403, "screen_not_expected", "Nobody asked for this screen."));
      }
    }
    else answer = await this.receiveEvent(session, body);
    return this.sign(hub, envelope, session.id, answer);
  }

  closeSession(serverId: string): void {
    for (const upload of this.uploads.get(serverId) ?? []) upload.abort(sessionUnknown());
    const session = this.sessions.get(serverId);
    if (!session) return;
    this.sessions.delete(serverId);
    session.online = false;
    if (session.flushScheduled) clearImmediate(session.flushScheduled);
    session.flushScheduled = null;
    if (session.offlineTimer) clearTimeout(session.offlineTimer);
    session.parked?.(sessionUnknown());
    for (const pending of [...session.pending.values()]) {
      this.settle(session, pending.id, pending.call ? OFFLINE : { kind: "unknown" });
    }
    this.emitConnectionChange(serverId);
  }

  close(): void {
    this.closed = true;
    for (const serverId of [...this.sessions.keys()]) this.closeSession(serverId);
  }

  private requireLiveMember(envelope: RelayMemberEnvelope) {
    const member = this.store.fleet.getMemberAuth(envelope.memberServerId);
    if (!member || (member.status !== "active" && member.status !== "paused")) {
      throw new FleetServiceError(403, "link_inactive", "This server's link is not active.");
    }
    if (member.pairingGeneration !== envelope.pairingGeneration) {
      throw new FleetServiceError(403, "generation_mismatch", "Stale pairing generation.");
    }
    return member;
  }

  private async readBody(
    op: RelayOp,
    envelope: RelayMemberEnvelope,
    ingress: RelayIngress,
  ): Promise<Buffer> {
    const limit = BODY_LIMITS[op];
    const declared = Number.parseInt(ingress.contentLength ?? "", 10);
    const bytes = Number.isFinite(declared) && declared >= 0 ? declared : limit;
    if (bytes > limit) {
      throw new FleetServiceError(413, "payload_too_large", "Relay message is too large.");
    }
    const stopper = new AbortController();
    const stopped = new Promise<never>((_, reject) => {
      stopper.signal.addEventListener("abort", () => reject(stopper.signal.reason), {
        once: true,
      });
    });
    const release = this.admitUpload(envelope.memberServerId, {
      bytes,
      isLarge: bytes > RELAY_SMALL_BODY_BYTES,
      abort: (reason) => stopper.abort(reason),
    });
    const timer = setTimeout(
      () => stopper.abort(new FleetServiceError(408, "body_timeout", "Relay message took too long.")),
      this.bodyTimeoutMs,
    );
    timer.unref();
    try {
      const raw = await Promise.race([ingress.readBody(bytes, stopper.signal), stopped]);
      if (!raw) {
        throw new FleetServiceError(413, "payload_too_large", "Relay message is too large.");
      }
      if (sha256Base64Url(raw) !== envelope.bodyDigest) {
        throw new FleetServiceError(400, "digest_mismatch", "Relay body digest mismatch.");
      }
      return raw;
    } finally {
      clearTimeout(timer);
      release();
    }
  }

  /** Keeps one server, or a few, from using up the memory and room of all others. */
  private admitUpload(serverId: string, upload: Upload): () => void {
    const uploads = this.uploads.get(serverId) ?? new Set<Upload>();
    const sameKind = [...uploads].filter((u) => u.isLarge === upload.isLarge).length;
    if (sameKind >= (upload.isLarge ? RELAY_MAX_LARGE_UPLOADS : MAX_SMALL_UPLOADS)) {
      throw new FleetServiceError(429, "too_many_uploads", "Too many messages at once.", 1);
    }
    if (upload.isLarge) {
      // A second upload may only use the first half, so the rest is left for other servers.
      const room = sameKind === 0 ? MAX_INBOUND_BYTES : MAX_INBOUND_BYTES / 2;
      if (this.inboundBytes + upload.bytes > room) {
        throw new FleetServiceError(503, "hub_busy", "Main server is busy.", 1);
      }
      this.inboundBytes += upload.bytes;
    }
    uploads.add(upload);
    this.uploads.set(serverId, uploads);
    return () => {
      uploads.delete(upload);
      if (uploads.size === 0) this.uploads.delete(serverId);
      if (upload.isLarge) this.inboundBytes -= upload.bytes;
    };
  }

  private parse<T>(
    schema: { safeParse: (value: unknown) => { success: boolean; data?: T } },
    body: Buffer,
  ): T {
    let value: unknown;
    try {
      value = JSON.parse(body.toString("utf8"));
    } catch {
      value = undefined;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new FleetServiceError(400, "invalid_body", "Invalid relay message body.");
    }
    return parsed.data as T;
  }

  private sign(
    hub: FleetSigningIdentity,
    request: RelayMemberEnvelope,
    sessionId: string,
    body: string,
  ): { header: string; body: string } {
    return {
      header: signRelayHubHeader(
        {
          v: RELAY_PROTOCOL_VERSION,
          hubServerId: hub.serverId,
          memberServerId: request.memberServerId,
          pairingGeneration: request.pairingGeneration,
          sessionId,
          op: request.op,
          issuedAtMs: this.fleet.nowMs(),
          bodyDigest: sha256Base64Url(body),
          requestDigest: relayEnvelopeDigest(request),
        },
        hub.privateKeyB64,
      ),
      body,
    };
  }

  private open(
    hub: FleetSigningIdentity,
    envelope: RelayMemberEnvelope,
    body: Buffer,
  ): { header: string; body: string } {
    if (envelope.sessionId !== RELAY_NO_SESSION) {
      throw new FleetServiceError(400, "invalid_envelope", "Invalid relay message.");
    }
    const info = this.parse(RelayOpenBodySchema, body);
    const serverId = envelope.memberServerId;
    const unsent = this.takeUnsent(serverId, envelope.pairingGeneration);
    this.closeSession(serverId);
    const session: Session = {
      id: crypto.randomBytes(24).toString("base64url"),
      serverId,
      generation: envelope.pairingGeneration,
      online: true,
      nonces: new NonceWindow(),
      pending: new Map(),
      parked: null,
      flushScheduled: null,
      offlineTimer: null,
    };
    for (const pending of unsent) {
      pending.session = session;
      session.pending.set(pending.id, pending);
    }
    this.sessions.set(serverId, session);
    this.awaitNextPoll(session);
    this.store.fleet.recordRelayOpened(
      serverId,
      info,
      new Date(this.fleet.nowMs()).toISOString(),
    );
    this.emitConnectionChange(serverId);
    return this.sign(hub, envelope, session.id, "{}");
  }

  /** Calls the server never received. They can safely go out in its next session. */
  private takeUnsent(serverId: string, generation: number): PendingCall[] {
    const session = this.sessions.get(serverId);
    const isManaged = Boolean(this.store.fleet.getMemberAuth(serverId)?.relayOpenedAt);
    if (!session || !isManaged || session.generation !== generation) return [];
    const unsent = [...session.pending.values()].filter(({ call }) => call !== null);
    for (const { id } of unsent) session.pending.delete(id);
    return unsent;
  }

  private async poll(session: Session, signal: AbortSignal): Promise<string> {
    session.parked?.(EMPTY_BATCH);
    if (signal.aborted) return EMPTY_BATCH;
    if (session.offlineTimer) clearTimeout(session.offlineTimer);
    session.offlineTimer = null;
    if (!session.online) {
      session.online = true;
      this.emitConnectionChange(session.serverId);
    }
    const result = await new Promise<string | FleetServiceError>((resolve) => {
      const release = () => finish(EMPTY_BATCH);
      const finish = (value: string | FleetServiceError) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", release);
        if (session.parked === finish) session.parked = null;
        resolve(value);
      };
      const timer = setTimeout(release, RELAY_POLL_HOLD_MS);
      timer.unref();
      signal.addEventListener("abort", release, { once: true });
      session.parked = finish;
      this.flush(session);
    });
    if (typeof result !== "string") throw result;
    if (!session.parked && this.sessions.get(session.serverId) === session) {
      this.awaitNextPoll(session);
    }
    return result;
  }

  /** Coalesces calls queued in the same event-loop turn into one poll batch. */
  private scheduleFlush(session: Session): void {
    if (!session.parked || session.flushScheduled) return;
    session.flushScheduled = setImmediate(() => {
      session.flushScheduled = null;
      this.flush(session);
    });
    session.flushScheduled.unref();
  }

  private flush(session: Session): void {
    if (!session.parked) return;
    if (session.flushScheduled) {
      clearImmediate(session.flushScheduled);
      session.flushScheduled = null;
    }
    const batch: string[] = [];
    let bytes = REQUEST_OVERHEAD_BYTES;
    const now = Date.now();
    for (const pending of session.pending.values()) {
      if (!pending.call) continue;
      if (!pending.isStillAllowed()) {
        this.settle(session, pending.id, NO_LONGER_ALLOWED);
        continue;
      }
      const timeoutMs = Math.min(Math.floor(pending.deadlineMs - now), RELAY_MAX_TIMEOUT_MS);
      // Too late to finish: leave it queued so it ends as "never sent".
      if (timeoutMs < 1_000) continue;
      if (batch.length >= RELAY_MAX_BATCH || bytes + pending.bytes > RELAY_MAX_BATCH_BYTES) {
        break;
      }
      batch.push(`{"id":"${pending.id}","timeoutMs":${timeoutMs},${pending.call.slice(1)}`);
      bytes += pending.bytes;
      this.queuedBytes -= pending.bytes;
      pending.call = null;
    }
    if (batch.length > 0) session.parked(`{"requests":[${batch.join(",")}]}`);
  }

  private respond(session: Session, body: Buffer): void {
    const response = decodeRelayResponse(body);
    if (!response) {
      throw new FleetServiceError(400, "invalid_body", "Invalid relay message body.");
    }
    const pending = session.pending.get(response.id);
    // A late or repeated answer is acknowledged and ignored so the member stops retrying.
    if (pending && !pending.call) {
      this.settle(session, response.id, { kind: "answered", response });
    }
  }

  private async receiveEvent(session: Session, body: Buffer): Promise<string> {
    if (!this.limiter.check(`event:${session.serverId}`, 120, 60_000, this.fleet.nowMs())) {
      throw new FleetServiceError(429, "rate_limited", "Too many relay events.", 30);
    }
    const event = this.parse(RelayEventSchema, body);
    if (event.type === "management_off") {
      this.store.fleet.clearRelayOpened(session.serverId);
      this.closeSession(session.serverId);
    }
    for (const listener of this.eventListeners) listener(session.serverId, event);
    if (event.type !== "alert") return "{}";
    const accepted = await this.alertHandler(session.serverId, event).catch(() => false);
    return JSON.stringify({ accepted });
  }

  private settle(session: Session, id: string, outcome: RelayOutcome): void {
    const pending = session.pending.get(id);
    if (!pending) return;
    session.pending.delete(id);
    clearTimeout(pending.timer);
    if (pending.call) this.queuedBytes -= pending.bytes;
    pending.resolve(outcome);
  }

  private awaitNextPoll(session: Session): void {
    if (session.offlineTimer) clearTimeout(session.offlineTimer);
    session.offlineTimer = setTimeout(() => {
      session.online = false;
      for (const pending of [...session.pending.values()]) {
        if (pending.call) this.settle(session, pending.id, OFFLINE);
      }
      this.emitConnectionChange(session.serverId);
      session.offlineTimer = setTimeout(() => {
        if (this.sessions.get(session.serverId) === session) this.closeSession(session.serverId);
      }, SESSION_LOST_MS - OFFLINE_GRACE_MS);
      session.offlineTimer.unref();
    }, this.offlineGraceMs);
    session.offlineTimer.unref();
  }

  private emitConnectionChange(serverId: string): void {
    for (const listener of this.changeListeners) listener(serverId);
  }
}

const EMPTY_BATCH = '{"requests":[]}';

/** AI calls may use only a part of the room, so the owner's requests always fit. */
function hasRoomFor(session: Session, call: RelayCall): boolean {
  // Takes access away, so it must never be refused because the server is busy.
  if (call.kind === "sync-passes") return true;
  if (session.pending.size >= RELAY_MAX_QUEUED_REQUESTS) return false;
  if (call.kind !== "mcp") return true;
  const passIds = [...session.pending.values()].flatMap(({ passId }) => passId ?? []);
  return (
    passIds.length < RELAY_MAX_AI_REQUESTS &&
    passIds.filter((id) => id === call.pass.id).length < RELAY_MAX_AI_REQUESTS_PER_PASS
  );
}
