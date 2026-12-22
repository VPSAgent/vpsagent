import { z } from "zod";

/** Wire contract between the main server (hub) and managed servers (members). See docs/07. */

export const RELAY_PROTOCOL_VERSION = 1 as const;
export const RELAY_POLL_HOLD_MS = 25_000;
export const RELAY_MAX_REQUEST_BYTES = 1024 * 1024;
export const RELAY_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const RELAY_MAX_QUEUED_REQUESTS = 32;
export const RELAY_MAX_CONCURRENT_REQUESTS = 8;
export const RELAY_MAX_BATCH = 16;
/** Public API id of the server the dashboard itself runs on. */
export const MAIN_SERVER_ID = "main" as const;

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
  timeoutMs: z.number().int().min(1_000).max(10 * 60_000),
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
      activePassIds: z.array(z.string().min(1).max(128)).max(1000),
    })
    .strict(),
]);
export type RelayRequest = z.infer<typeof RelayRequestSchema>;

export const RelayResponseSchema = z
  .object({
    id: RequestIdSchema,
    status: z.number().int().min(200).max(599),
    contentType: z.string().max(200),
    body: z.string(),
  })
  .strict();
export type RelayResponse = z.infer<typeof RelayResponseSchema>;

/** Hints and alerts sent by a member. Text is untrusted: bound it, never render it as HTML. */
export const RelayEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("changed"), what: z.enum(["approvals", "apps"]) }).strict(),
  z
    .object({
      type: z.literal("alert"),
      kind: z.enum([
        "approval",
        "app_down",
        "app_recovered",
        "self_healing",
        "deploy_failed",
        "backup_failed",
      ]),
      title: z.string().max(200),
      message: z.string().max(2000),
      slug: z.string().max(64).nullable(),
    })
    .strict(),
]);
export type RelayEvent = z.infer<typeof RelayEventSchema>;

export const RelayOpenBodySchema = z
  .object({ appVersion: z.string().max(40), hostAdminEnabled: z.boolean() })
  .strict();
export type RelayOpenBody = z.infer<typeof RelayOpenBodySchema>;

export type RelayOp = "relay_open" | "relay_poll" | "relay_respond" | "relay_event";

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

export type PassServerAccess = "main" | "all" | string[];
