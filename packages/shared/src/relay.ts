import { z } from "zod";
import { OWN_WARNING_KINDS } from "./early-warnings.js";
import {
  FleetServerIdSchema,
  canonicalJson,
  sha256Base64Url,
  signFleetValue,
  verifyFleetValue,
} from "./fleet.js";

/** Wire contract between the main server (hub) and managed servers (members). See docs/07. */

export const RELAY_PROTOCOL_VERSION = 1 as const;
export const RELAY_POLL_HOLD_MS = 25_000;
export const RELAY_MAX_REQUEST_BYTES = 1024 * 1024;
/**
 * Whole `relay_respond` body. Must stay below the `max_size 2MB` (2,000,000 bytes) that the
 * main server's Caddy site puts on every request; installed servers keep that file.
 */
export const RELAY_MAX_RESPONSE_BYTES = 1_900_000;
/** Bodies above this size count as large uploads, of which a member sends a few at a time. */
export const RELAY_SMALL_BODY_BYTES = 16 * 1024;
export const RELAY_MAX_LARGE_UPLOADS = 2;
/** Active AI passes one main server can hold, so that `sync-passes` always lists all of them. */
export const RELAY_MAX_SYNCED_PASSES = 1_000;
export const RELAY_MAX_QUEUED_REQUESTS = 32;
/** AI tool calls in progress. The rest of the room above is kept for the owner and pass lists. */
export const RELAY_MAX_AI_REQUESTS = 16;
export const RELAY_MAX_AI_REQUESTS_PER_PASS = 8;
export const RELAY_MAX_CONCURRENT_REQUESTS = 8;
/** AI tool calls running at once on a member, so the owner always finds a free slot. */
export const RELAY_MAX_CONCURRENT_AI_REQUESTS = 5;
export const RELAY_MAX_BATCH = 16;
/** One poll answer never carries more than this; the rest waits for the next poll. */
export const RELAY_MAX_BATCH_BYTES = 4 * 1024 * 1024;
/** Public API id of the server the dashboard itself runs on. */
export const MAIN_SERVER_ID = "main" as const;

export const RELAY_MAX_TIMEOUT_MS = 10 * 60_000;

const RequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

export const RelayPassSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(120),
    scope: z.enum([
      "read-only",
      "approval-required",
      "safe-auto-deploy",
      "auto-approve",
      "host-admin",
    ]),
    allowedSlugs: z.array(z.string().min(1).max(64)).max(200),
    expiresAt: z.string().max(40).nullable(),
  })
  .strict();
export type RelayPass = z.infer<typeof RelayPassSchema>;

const RelayRequestBase = {
  id: RequestIdSchema,
  /** Milliseconds the hub will wait. The member must not start after it has passed. */
  timeoutMs: z.number().int().min(1_000).max(RELAY_MAX_TIMEOUT_MS),
};

export const RelayRequestSchema = z.discriminatedUnion("kind", [
  /** Owner dashboard request. `path` starts with /api/ and may contain a query string. */
  z
    .object({
      ...RelayRequestBase,
      kind: z.literal("http"),
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      path: z.string().regex(/^\/api\/[^\s#]*$/).max(4096),
      body: z.string().nullable(),
      /** The main server verified the owner's password (and 2FA) for this request. */
      ownerConfirmed: z.boolean(),
    })
    .strict(),
  /** One MCP tools/call on behalf of a pass held by the main server. */
  z
    .object({
      ...RelayRequestBase,
      kind: z.literal("mcp"),
      pass: RelayPassSchema,
      tool: z.string().min(1).max(64),
      args: z.record(z.string(), z.unknown()),
    })
    .strict(),
  /** GitHub push received by the main server for an app on this member. */
  z
    .object({
      ...RelayRequestBase,
      kind: z.literal("webhook"),
      slug: z.string().min(1).max(64),
      headers: z.record(z.string(), z.string().max(1024)),
      bodyB64: z.string(),
    })
    .strict(),
  /** Full list of pass ids still valid for this member; mirrored passes not listed are revoked. */
  z
    .object({
      ...RelayRequestBase,
      kind: z.literal("sync-passes"),
      activePassIds: z.array(z.string().min(1).max(128)).max(RELAY_MAX_SYNCED_PASSES),
    })
    .strict(),
]);
export type RelayRequest = z.infer<typeof RelayRequestSchema>;

/** Id of a request that did not pass the schema, so that it can still be answered. */
export function readRelayRequestId(value: unknown): string | null {
  const parsed = z.object({ id: RequestIdSchema }).safeParse(value);
  return parsed.success ? parsed.data.id : null;
}

const RelayResponseMetaSchema = z
  .object({
    id: RequestIdSchema,
    status: z.number().int().min(200).max(599),
    contentType: z.string().max(200),
  })
  .strict();
export interface RelayResponse extends z.infer<typeof RelayResponseMetaSchema> {
  body: string;
}

const MAX_RESPONSE_META_BYTES = 2 * 1024;

/**
 * Body of `relay_respond`: one line of JSON, then the answer as it is. The hub never parses
 * the answer here, because a few MB of hostile JSON can take over 100 MB of memory.
 */
export function encodeRelayResponse({ body, ...meta }: RelayResponse): string {
  return `${JSON.stringify(meta)}\n${body}`;
}

export function decodeRelayResponse(raw: Buffer): RelayResponse | null {
  const end = raw.subarray(0, MAX_RESPONSE_META_BYTES).indexOf(10);
  if (end < 0) return null;
  try {
    const meta = RelayResponseMetaSchema.safeParse(JSON.parse(raw.toString("utf8", 0, end)));
    return meta.success ? { ...meta.data, body: raw.toString("utf8", end + 1) } : null;
  } catch {
    return null;
  }
}

/** Hints and alerts sent by a member. Text is untrusted: bound it, never render it as HTML. */
export const RelayEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("changed"), what: z.enum(["approvals", "apps"]) }).strict(),
  /** The member's owner switched management off there; the hub shows it as watch-only. */
  z.object({ type: z.literal("management_off") }).strict(),
  z
    .object({
      type: z.literal("alert"),
      /** The same for every attempt to deliver one alert, so the hub sends it once. */
      eventId: RequestIdSchema,
      kind: z.enum([
        "approval",
        "app_down",
        "app_recovered",
        "self_healing",
        "deploy_failed",
        "backup_failed",
        "task_failed",
        "task_recovered",
        "sign_in",
        "sign_in_failed",
        ...OWN_WARNING_KINDS,
      ]),
      title: z.string().max(200),
      message: z.string().max(2000),
      slug: z.string().max(64).nullable(),
    })
    .strict(),
]);
export type RelayEvent = z.infer<typeof RelayEventSchema>;

export type RelayAlert = Extract<RelayEvent, { type: "alert" }>;

/** Answer to an alert. False: the hub did not pass it on, so the member should do so itself. */
export const RelayAlertAnswerSchema = z.object({ accepted: z.boolean() });

export const RelayOpenBodySchema = z
  .object({ appVersion: z.string().max(40), hostAdminEnabled: z.boolean() })
  .strict();
export type RelayOpenBody = z.infer<typeof RelayOpenBodySchema>;

/** Requests are checked one by one, so that a bad one does not take the others with it. */
export const RelayPollBatchSchema = z
  .object({ requests: z.array(z.unknown()).max(RELAY_MAX_BATCH) })
  .strict();

export const RelayOpSchema = z.enum([
  "relay_open",
  "relay_poll",
  "relay_respond",
  "relay_event",
  // Asks to become a WebSocket for one agent screen. Its body is the ticket, sent as a header.
  "relay_screen",
]);
export type RelayOp = z.infer<typeof RelayOpSchema>;

/**
 * Signed envelopes travel in this header and the body stays raw, so the hub can reject a
 * message before reading its body, and large bodies are not escaped twice.
 */
export const RELAY_HEADER = "x-vpsagent-relay";
/** One-time ticket with which a member answers the hub's request to show an agent screen. */
export const RELAY_SCREEN_TICKET_HEADER = "x-vpsagent-screen-ticket";
export const RELAY_SCREEN_TICKET = /^[A-Za-z0-9_-]{43}$/;
/** `sessionId` used by `relay_open`, which has no session yet. */
export const RELAY_NO_SESSION = "none";

const RelayEnvelopeBase = {
  v: z.literal(RELAY_PROTOCOL_VERSION),
  hubServerId: FleetServerIdSchema,
  memberServerId: FleetServerIdSchema,
  pairingGeneration: z.number().int().min(1),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
  op: RelayOpSchema,
  issuedAtMs: z.number().int().positive(),
  bodyDigest: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
};

export const RelayMemberEnvelopeSchema = z
  .object({
    ...RelayEnvelopeBase,
    nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  })
  .strict();
export type RelayMemberEnvelope = z.infer<typeof RelayMemberEnvelopeSchema>;

/** `requestDigest` ties an answer to the one member envelope it answers. */
export const RelayHubEnvelopeSchema = z
  .object({
    ...RelayEnvelopeBase,
    requestDigest: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();
export type RelayHubEnvelope = z.infer<typeof RelayHubEnvelopeSchema>;

const MEMBER_DOMAIN = "vpsagent-relay-req-v1";
const HUB_DOMAIN = "vpsagent-relay-res-v1";
const MAX_HEADER_CHARS = 4096;

export function relayEnvelopeDigest(envelope: RelayMemberEnvelope): string {
  return sha256Base64Url(canonicalJson(envelope));
}

function encodeHeader(domain: string, envelope: unknown, privateKeyB64: string): string {
  return Buffer.from(
    JSON.stringify({
      envelope,
      signature: signFleetValue(domain, envelope, privateKeyB64),
    }),
    "utf8",
  ).toString("base64url");
}

function decodeHeader<T>(
  schema: z.ZodType<T>,
  header: string | null | undefined,
): { envelope: T; signature: string } | null {
  if (!header || header.length > MAX_HEADER_CHARS) return null;
  try {
    const parsed = z
      .object({ envelope: schema, signature: z.string().min(40).max(256) })
      .strict()
      .safeParse(JSON.parse(Buffer.from(header, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const signRelayMemberHeader = (
  envelope: RelayMemberEnvelope,
  privateKeyB64: string,
): string => encodeHeader(MEMBER_DOMAIN, envelope, privateKeyB64);

export const signRelayHubHeader = (
  envelope: RelayHubEnvelope,
  privateKeyB64: string,
): string => encodeHeader(HUB_DOMAIN, envelope, privateKeyB64);

/** Decoding does not check the signature; callers do cheap checks first, then verify. */
export const decodeRelayMemberHeader = (header: string | null | undefined) =>
  decodeHeader(RelayMemberEnvelopeSchema, header);

export const decodeRelayHubHeader = (header: string | null | undefined) =>
  decodeHeader(RelayHubEnvelopeSchema, header);

export const verifyRelayMember = (
  envelope: RelayMemberEnvelope,
  signature: string,
  publicKeyB64: string,
): boolean => verifyFleetValue(MEMBER_DOMAIN, envelope, signature, publicKeyB64);

export const verifyRelayHub = (
  envelope: RelayHubEnvelope,
  signature: string,
  publicKeyB64: string,
): boolean => verifyFleetValue(HUB_DOMAIN, envelope, signature, publicKeyB64);

// --- Join code: `vpsjoin_` + base64url(JSON {v,o,i,c}) ---

const JOIN_CODE_PREFIX = "vpsjoin_";
const JoinCodeSchema = z
  .object({
    v: z.literal(1),
    o: z.string().min(8).max(255),
    i: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    c: z.string().min(16).max(128),
  })
  .strict();

export interface JoinCode {
  hubOrigin: string;
  inviteId: string;
  inviteCode: string;
}

export function encodeJoinCode(code: JoinCode): string {
  return `${JOIN_CODE_PREFIX}${Buffer.from(
    JSON.stringify({ v: 1, o: code.hubOrigin, i: code.inviteId, c: code.inviteCode }),
    "utf8",
  ).toString("base64url")}`;
}

export function decodeJoinCode(raw: string): JoinCode {
  const trimmed = raw.trim();
  try {
    if (!trimmed.startsWith(JOIN_CODE_PREFIX) || trimmed.length > 1024) throw new Error();
    const parsed = JoinCodeSchema.parse(
      JSON.parse(
        Buffer.from(trimmed.slice(JOIN_CODE_PREFIX.length), "base64url").toString("utf8"),
      ),
    );
    return { hubOrigin: parsed.o, inviteId: parsed.i, inviteCode: parsed.c };
  } catch {
    throw new Error(
      "Invalid join code. Copy the whole code again from your main server's dashboard.",
    );
  }
}

/** Per-server state attached to every aggregated answer. */
export type ServerDataState = "ok" | "stale" | "unavailable";
export interface AggregatedServerState {
  serverId: string;
  serverName: string;
  state: ServerDataState;
  /** When this server's part of the answer was fetched. Null when there is none. */
  asOf: string | null;
}
export interface OnServer {
  serverId: string;
  serverName: string;
}
