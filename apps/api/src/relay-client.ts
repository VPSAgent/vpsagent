import { setTimeout as sleep } from "node:timers/promises";
import {
  type FleetMemberLinkRecord,
  RELAY_HEADER,
  RELAY_MAX_BATCH_BYTES,
  RELAY_MAX_CONCURRENT_AI_REQUESTS,
  RELAY_MAX_CONCURRENT_REQUESTS,
  RELAY_MAX_LARGE_UPLOADS,
  RELAY_MAX_RESPONSE_BYTES,
  RELAY_NO_SESSION,
  RELAY_POLL_HOLD_MS,
  RELAY_PROTOCOL_VERSION,
  RELAY_SCREEN_TICKET_HEADER,
  RELAY_SMALL_BODY_BYTES,
  type RelayAlert,
  RelayAlertAnswerSchema,
  type RelayEvent,
  type RelayHubEnvelope,
  type RelayMemberEnvelope,
  type RelayOp,
  type RelayOpenBody,
  RelayPollBatchSchema,
  type RelayRequest,
  RelayRequestSchema,
  type StoreChange,
  decodeRelayHubHeader,
  encodeRelayResponse,
  generateRandomNonce,
  isOwnWarning,
  readRelayRequestId,
  relayEnvelopeDigest,
  sha256Base64Url,
  signRelayMemberHeader,
  verifyRelayHub,
} from "@vpsagent/shared";
import type { WebSocket } from "ws";
import type { FleetService, FleetSigningIdentity } from "./fleet-service.js";
import { type RelayResult, passInactive, relayJson, responseTooLarge } from "./relay-executor.js";

const CALL_TIMEOUT_MS = 15_000;
const RESPOND_TIMEOUT_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_REMEMBERED_IDS = 1_000;
const CHANGE_DEBOUNCE_MS = 1_000;
const RESPOND_RETRY_DELAYS_MS = [500, 2_000, 5_000];
/** Long enough for the main server to restart. After that this server's own channel is used. */
const ALERT_RETRY_DELAYS_MS = [1_000, 3_000, 8_000, 15_000];
/** At most one immediate reopen in this time, so a confused main server is not flooded. */
const REOPEN_GUARD_MS = 10_000;
/** The main server no longer accepts this link. Only its answer to a report says why. */
const LINK_REFUSED = new Set(["link_inactive", "generation_mismatch"]);

const SCREEN_TIMEOUT_MS = 10_000;

/** The main server's envelope, or null when it did not sign exactly this answer to this message. */
function checkHubAnswer(
  link: FleetMemberLinkRecord,
  sent: RelayMemberEnvelope,
  header: string | undefined,
  body: string,
): RelayHubEnvelope | null {
  const answer = decodeRelayHubHeader(header);
  if (
    !answer ||
    answer.envelope.hubServerId !== link.hubServerId ||
    answer.envelope.memberServerId !== sent.memberServerId ||
    answer.envelope.pairingGeneration !== link.pairingGeneration ||
    answer.envelope.op !== sent.op ||
    (sent.op !== "relay_open" && answer.envelope.sessionId !== sent.sessionId) ||
    answer.envelope.requestDigest !== relayEnvelopeDigest(sent) ||
    answer.envelope.bodyDigest !== sha256Base64Url(body) ||
    !verifyRelayHub(answer.envelope, answer.signature, link.hubPublicKey)
  ) {
    return null;
  }
  return answer.envelope;
}

class RelayCallError extends Error {
  constructor(
    readonly code: string,
    /** The main server is busy or restarting; the session itself is still good. */
    readonly isTemporary: boolean,
    readonly retryAfterMs = 0,
  ) {
    super(`Relay call failed (${code}).`);
  }
}

/**
 * A main server from before scheduled tasks or early warnings refuses their alerts.
 * It gets them as an alert about an app, which every version passes on.
 */
function olderAlert(refusal: string, alert: RelayAlert): RelayAlert | null {
  if (refusal !== "invalid_body") return null;
  if (alert.kind === "task_failed" || isOwnWarning(alert.kind)) return { ...alert, kind: "app_down" };
  if (alert.kind === "task_recovered") return { ...alert, kind: "app_recovered" };
  return null;
}

const INVALID_REQUEST = relayJson(400, {
  code: "invalid_request",
  error: "This server could not read the request. Nothing was changed.",
});

interface WaitingRequest {
  request: RelayRequest;
  sessionId: string | null;
  deadlineMs: number;
}

/** Managed-server side of the relay: keeps one poll waiting and runs what comes back. */
export class RelayClient {
  private running: AbortController | null = null;
  private sessionId: string | null = null;
  private active = 0;
  private activeAi = 0;
  private waiting: WaitingRequest[] = [];
  private largeUploads = 0;
  private readonly waitingUploads: Array<() => void> = [];
  private readonly seenIds = new Set<string>();
  private readonly changed = new Set<StoreChange>();
  private changeTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly options: {
      fleet: FleetService;
      describe: () => Promise<RelayOpenBody>;
      execute: (request: RelayRequest) => Promise<RelayResult>;
      alertRetryDelaysMs?: readonly number[] | undefined;
      /** The main server lost its access, or gets it back only after a new start. */
      onStop?: (() => void) | undefined;
    },
  ) {}

  /** Names the current pairing with a main server. Null when none may control this server. */
  currentLink(): string | null {
    const link = this.options.fleet.getManagedIdentity()?.link;
    return link ? `${link.hubServerId}:${link.pairingGeneration}` : null;
  }

  /** Starts or stops to match the link: runs only while it is active and managed. */
  sync(): void {
    if (this.options.fleet.getManagedIdentity()) this.start();
    else this.stop();
  }

  stop(): void {
    this.running?.abort();
    this.running = null;
    this.sessionId = null;
    this.waiting = [];
    this.changed.clear();
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = null;
    this.options.onStop?.();
  }

  notifyChanged(what: StoreChange): void {
    if (!this.sessionId) return;
    this.changed.add(what);
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      const pending = [...this.changed];
      this.changed.clear();
      for (const item of pending) void this.sendEvent({ type: "changed", what: item });
    }, CHANGE_DEBOUNCE_MS);
    this.changeTimer.unref();
  }

  /** Best effort. False when the main server did not take the event. */
  async sendEvent(event: RelayEvent): Promise<boolean> {
    try {
      return (await this.postEvent(event)) !== null;
    } catch {
      return false;
    }
  }

  /** Asks the main server now, so that a removed or lost link is never reported as working. */
  confirmConnection(): Promise<boolean> {
    return this.sendEvent({ type: "changed", what: "apps" });
  }

  /** Repeats for a short time. False when the main server did not pass the alert on. */
  async sendAlert(alert: RelayAlert): Promise<boolean> {
    const delays = this.options.alertRetryDelaysMs ?? ALERT_RETRY_DELAYS_MS;
    for (let attempt = 0; this.running; attempt += 1) {
      try {
        const answer = await this.postEvent(alert);
        if (answer !== null) return RelayAlertAnswerSchema.parse(JSON.parse(answer)).accepted;
      } catch (err) {
        const canRetry =
          !(err instanceof RelayCallError) || err.isTemporary || err.code === "session_unknown";
        if (!canRetry) {
          const older = err instanceof RelayCallError ? olderAlert(err.code, alert) : null;
          if (!older) return false;
          return this.sendAlert(older);
        }
      }
      const delayMs = delays[attempt];
      if (delayMs === undefined) return false;
      await sleep(delayMs, undefined, { ref: false });
    }
    return false;
  }

  /** The main server's answer, or null while there is no session. */
  private async postEvent(event: RelayEvent): Promise<string | null> {
    const identity = this.options.fleet.getManagedIdentity();
    if (!identity || !this.sessionId) return null;
    const { body } = await this.exchange(
      identity,
      this.sessionId,
      "relay_event",
      JSON.stringify(event),
      CALL_TIMEOUT_MS,
    );
    return body;
  }

  private start(): void {
    if (this.running) return;
    this.running = new AbortController();
    void this.loop(this.running).catch(() => {
      // Only reached when the store is closed during shutdown.
      this.stop();
    });
  }

  private async loop(run: AbortController): Promise<void> {
    const { signal } = run;
    let failures = 0;
    let reopenedAtMs = Number.NEGATIVE_INFINITY;
    while (!signal.aborted) {
      const identity = this.options.fleet.getManagedIdentity();
      if (!identity) {
        this.stop();
        return;
      }
      try {
        if (!this.sessionId) {
          const opened = await this.exchange(
            identity,
            RELAY_NO_SESSION,
            "relay_open",
            JSON.stringify(await this.options.describe()),
            CALL_TIMEOUT_MS,
            signal,
          );
          if (signal.aborted) return;
          this.sessionId = opened.sessionId;
        }
        const startedAt = Date.now();
        const { body } = await this.exchange(
          identity,
          this.sessionId,
          "relay_poll",
          "{}",
          RELAY_POLL_HOLD_MS + 10_000,
          signal,
        );
        if (signal.aborted) return;
        failures = 0;
        const { requests } = RelayPollBatchSchema.parse(JSON.parse(body));
        this.accept(requests);
        if (requests.length === 0 && Date.now() - startedAt < 1_000) {
          await sleep(500, undefined, { ref: false, signal });
        }
      } catch (err) {
        if (signal.aborted) return;
        failures += 1;
        let retryAfterMs = 0;
        if (err instanceof RelayCallError) {
          retryAfterMs = err.retryAfterMs;
          if (!err.isTemporary) this.sessionId = null;
          // The main server restarted or the key was rotated: reopen straight away once.
          if (err.code === "session_unknown" && Date.now() - reopenedAtMs > REOPEN_GUARD_MS) {
            reopenedAtMs = Date.now();
            continue;
          }
          if (LINK_REFUSED.has(err.code)) {
            // Ends the link here within seconds instead of at the next regular report.
            await this.options.fleet.sendMemberReportNow().catch(() => {});
            if (signal.aborted) return;
            if (!this.options.fleet.getManagedIdentity()) continue;
          }
        }
        const backoff = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(failures - 1, 5));
        await sleep(Math.max(retryAfterMs, backoff * (0.5 + Math.random() / 2)), undefined, {
          ref: false,
          signal,
        }).catch(() => {});
      }
    }
  }

  private accept(requests: unknown[]): void {
    const { sessionId } = this;
    for (const value of requests) {
      const id = readRelayRequestId(value);
      if (!id || this.seenIds.has(id)) continue;
      this.seenIds.add(id);
      if (this.seenIds.size > MAX_REMEMBERED_IDS) {
        this.seenIds.delete(this.seenIds.values().next().value!);
      }
      const parsed = RelayRequestSchema.safeParse(value);
      if (!parsed.success) {
        void this.answer(id, INVALID_REQUEST, sessionId, Date.now() + RESPOND_TIMEOUT_MS);
        continue;
      }
      const request = parsed.data;
      const waiting = { request, sessionId, deadlineMs: Date.now() + request.timeoutMs };
      // At once and in order, so that a waiting call cannot bring a revoked pass back.
      if (request.kind === "sync-passes") {
        void this.run(waiting);
        this.dropCallsExcept(new Set(request.activePassIds));
        continue;
      }
      // Waiting for the owner does no work, and the owner's answer needs a free slot itself.
      if (request.kind === "mcp" && request.tool === "wait_for_approval") {
        void this.run(waiting);
        continue;
      }
      this.waiting.push(waiting);
    }
    this.pump();
  }

  private dropCallsExcept(activePassIds: ReadonlySet<string>): void {
    const isListed = ({ request }: WaitingRequest) =>
      request.kind !== "mcp" || activePassIds.has(request.pass.id);
    const dropped = this.waiting.filter((w) => !isListed(w));
    this.waiting = this.waiting.filter(isListed);
    for (const { request, sessionId, deadlineMs } of dropped) {
      void this.answer(request.id, passInactive(), sessionId, deadlineMs);
    }
  }

  private pump(): void {
    while (this.active < RELAY_MAX_CONCURRENT_REQUESTS) {
      const index = this.waiting.findIndex(
        ({ request }) => request.kind !== "mcp" || this.activeAi < RELAY_MAX_CONCURRENT_AI_REQUESTS,
      );
      if (index < 0) return;
      const next = this.waiting.splice(index, 1)[0]!;
      if (Date.now() >= next.deadlineMs) continue;
      const isAi = next.request.kind === "mcp";
      // The main server gave up on it, and may have revoked its pass since.
      if (isAi && next.sessionId !== this.sessionId) continue;
      this.active += 1;
      if (isAi) this.activeAi += 1;
      void this.run(next).finally(() => {
        this.active -= 1;
        if (isAi) this.activeAi -= 1;
        this.pump();
      });
    }
  }

  private async run({ request, sessionId, deadlineMs }: WaitingRequest): Promise<void> {
    let result: RelayResult;
    try {
      result = await this.options.execute(request);
    } catch {
      result = relayJson(500, { error: "The server could not run this request." });
    }
    await this.answer(request.id, result, sessionId, deadlineMs);
  }

  private async answer(
    id: string,
    result: RelayResult,
    sessionId: string | null,
    deadlineMs: number,
  ): Promise<void> {
    let fallback: string | null = null;
    const getFallback = () => (fallback ??= encodeRelayResponse({ id, ...responseTooLarge() }));
    let body = encodeRelayResponse({ id, ...result });
    let bytes = Buffer.byteLength(body, "utf8");
    if (bytes > RELAY_MAX_RESPONSE_BYTES) {
      body = getFallback();
      bytes = Buffer.byteLength(body, "utf8");
    }
    const release = await this.uploadTurn(bytes);
    try {
      await this.respond(body, getFallback, sessionId, deadlineMs);
    } finally {
      release();
    }
  }

  /**
   * Repeats until it arrives: the hub takes one answer per request id. If the answer is
   * refused for good, for example by a proxy with a size limit, `fallback` is sent instead.
   */
  private async respond(
    answer: string,
    getFallback: () => string,
    sessionId: string | null,
    deadlineMs: number,
  ) {
    let body = answer;
    let usedFallback = false;
    for (let attempt = 0; ; attempt += 1) {
      // After any of these the main server has already given up on the request.
      if (!sessionId || this.sessionId !== sessionId || Date.now() >= deadlineMs) return;
      const identity = this.options.fleet.getManagedIdentity();
      if (!identity) return;
      let delayMs = RESPOND_RETRY_DELAYS_MS[attempt] ?? RESPOND_RETRY_DELAYS_MS.at(-1)!;
      try {
        await this.exchange(identity, sessionId, "relay_respond", body, RESPOND_TIMEOUT_MS);
        return;
      } catch (err) {
        if (err instanceof RelayCallError) {
          if (!err.isTemporary) {
            const isSessionGone = err.code === "session_unknown" || LINK_REFUSED.has(err.code);
            if (isSessionGone || usedFallback) return;
            body = getFallback();
            usedFallback = true;
            continue;
          }
          delayMs = Math.max(delayMs, err.retryAfterMs);
        }
      }
      await sleep(delayMs, undefined, { ref: false });
    }
  }

  /** Waits for a turn to send a large body, because the hub refuses too many at once. */
  private async uploadTurn(bytes: number): Promise<() => void> {
    if (bytes <= RELAY_SMALL_BODY_BYTES) return () => {};
    if (this.largeUploads >= RELAY_MAX_LARGE_UPLOADS) {
      await new Promise<void>((resolve) => this.waitingUploads.push(resolve));
    } else {
      this.largeUploads += 1;
    }
    return () => {
      const next = this.waitingUploads.shift();
      if (next) next();
      else this.largeUploads -= 1;
    };
  }

  private async exchange(
    identity: { link: FleetMemberLinkRecord; key: FleetSigningIdentity },
    sessionId: string,
    op: RelayOp,
    body: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; body: string }> {
    const { link, key } = identity;
    const envelope = this.createEnvelope(identity, sessionId, op, body);
    const res = await this.options.fleet.postToHub(link, {
      path: `/api/fleet/ingress/${op.replace("_", "-")}`,
      body,
      timeoutMs,
      relayHeader: signRelayMemberHeader(envelope, key.privateKeyB64),
      ...(op === "relay_poll"
        ? { maxResponseBytes: RELAY_MAX_BATCH_BYTES + 64 * 1024 }
        : {}),
      ...(signal ? { signal } : {}),
    });
    if (res.status !== 200) {
      let code = `http_${res.status}`;
      try {
        const parsed = JSON.parse(res.bodyText) as { code?: unknown };
        if (typeof parsed.code === "string") code = parsed.code;
      } catch {
        // keep the generic code
      }
      throw new RelayCallError(
        code,
        res.status === 408 || res.status === 429 || res.status >= 500,
        (res.retryAfterSeconds ?? 0) * 1_000,
      );
    }
    const answer = checkHubAnswer(link, envelope, res.relayHeader, res.bodyText);
    if (!answer) throw new RelayCallError("invalid_hub_answer", false);
    return { sessionId: answer.sessionId, body: res.bodyText };
  }

  /** Opens the connection for one agent screen that the main server asked for. */
  async openScreen(ticket: string): Promise<WebSocket> {
    const identity = this.options.fleet.getManagedIdentity();
    const { sessionId } = this;
    if (!identity || !sessionId) throw new Error("This server is not connected to its main server.");
    const { link, key } = identity;
    const envelope = this.createEnvelope(identity, sessionId, "relay_screen", ticket);
    const { socket, relayHeader } = await this.options.fleet.openHubSocket(link, {
      path: "/api/fleet/ingress/relay-screen",
      headers: {
        [RELAY_HEADER]: signRelayMemberHeader(envelope, key.privateKeyB64),
        [RELAY_SCREEN_TICKET_HEADER]: ticket,
      },
      timeoutMs: SCREEN_TIMEOUT_MS,
    });
    if (!checkHubAnswer(link, envelope, relayHeader, "{}")) {
      socket.terminate();
      throw new Error("The main server did not prove who it is.");
    }
    return socket;
  }

  private createEnvelope(
    { link, key }: { link: FleetMemberLinkRecord; key: FleetSigningIdentity },
    sessionId: string,
    op: RelayOp,
    body: string,
  ): RelayMemberEnvelope {
    return {
      v: RELAY_PROTOCOL_VERSION,
      hubServerId: link.hubServerId,
      memberServerId: key.serverId,
      pairingGeneration: link.pairingGeneration,
      sessionId,
      op,
      nonce: generateRandomNonce(18),
      issuedAtMs: this.options.fleet.nowMs(),
      bodyDigest: sha256Base64Url(body),
    };
  }
}
