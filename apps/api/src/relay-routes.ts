import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  FleetServerIdSchema,
  RELAY_HEADER,
  type RegistryStore,
  type RelayOp,
  validateAppSlug,
} from "@vpsagent/shared";
import {
  type TransportContextOptions,
  assertSecureTransport,
  getClientKey,
} from "./auth.js";
import type { FleetErrorHandler, StepUpCheck } from "./fleet-routes.js";
import { readBoundedBody } from "./http-body.js";
import { SlidingWindowRateLimiter } from "./rate-limiter.js";
import { RELAY_WEBHOOK_HEADERS } from "./relay-executor.js";
import type { RelayHub, RelayOutcome } from "./relay-hub.js";
import { isRelayAllowed } from "./relay-policy.js";
import type { ServerDirectory } from "./server-directory.js";

const READ_TIMEOUT_MS = 30_000;
const CHANGE_TIMEOUT_MS = 10 * 60_000;
/** GitHub gives up on a delivery after 10 seconds. */
const WEBHOOK_TIMEOUT_MS = 9_000;
const MAX_PATH_CHARS = 4_096;
const CONFIRMED_PLACEHOLDER = "confirmed-on-main-server";

export interface RelayRouteDeps {
  store: RegistryStore;
  hub: RelayHub;
  directory: ServerDirectory;
  transportOptions: TransportContextOptions;
  requireStepUp: StepUpCheck;
  handleFleetError: FleetErrorHandler;
  maxWebhookBytes: number;
}

export function registerRelayRoutes(app: Hono, deps: RelayRouteDeps): void {
  const { store, hub, directory } = deps;

  for (const op of ["relay_open", "relay_poll", "relay_respond", "relay_event"] as RelayOp[]) {
    app.post(`/api/fleet/ingress/${op.replace("_", "-")}`, async (c) => {
      try {
        const { header, body } = await hub.handle(op, {
          header: c.req.header(RELAY_HEADER),
          contentLength: c.req.header("content-length"),
          readBody: (maxBytes) => readBoundedBody(c.req.raw, maxBytes),
          sourceKey: getClientKey(c),
          signal: c.req.raw.signal,
        });
        return c.body(body, 200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store, no-transform",
          [RELAY_HEADER]: header,
        });
      } catch (err) {
        return deps.handleFleetError(c, err);
      }
    });
  }

  app.on(
    ["GET", "POST", "PUT", "PATCH", "DELETE"],
    "/api/servers/:serverId/*",
    async (c) => {
      const serverId = c.req.param("serverId");
      const url = new URL(c.req.url);
      const prefix = `/api/servers/${serverId}/`;
      const path = `/api/${url.pathname.slice(prefix.length)}${url.search}`;
      const method = c.req.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      const blocked = refuseUnmanaged(c, serverId);
      if (blocked) return blocked;
      if (
        !url.pathname.startsWith(prefix) ||
        path.length > MAX_PATH_CHARS ||
        !isRelayAllowed(method, path)
      ) {
        return c.json(
          { code: "not_allowed", error: "This can only be done on the server itself." },
          403,
        );
      }

      let body: string | null = null;
      let ownerConfirmed = false;
      if (method !== "GET") {
        const raw = await c.req.text();
        let parsed: unknown = null;
        if (raw.trim()) {
          try {
            parsed = JSON.parse(raw);
          } catch {
            return c.json({ error: "Invalid JSON body." }, 400);
          }
          body = JSON.stringify(parsed);
        }
        const secrets = readStepUpFields(parsed);
        if (secrets) {
          // Check first: a used 2FA code would be wasted on a server that cannot answer.
          if (!hub.isConnected(serverId)) return offline(c);
          const stepUp = await deps.requireStepUp(c, secrets);
          if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
          ownerConfirmed = true;
          body = JSON.stringify(withoutStepUpFields(parsed as Record<string, unknown>));
        }
      }

      const isRead = method === "GET";
      const outcome = await hub.send(
        serverId,
        { kind: "http", method, path, body, ownerConfirmed },
        isRead ? READ_TIMEOUT_MS : CHANGE_TIMEOUT_MS,
      );
      if (!isRead) directory.invalidate(serverId);
      return toResponse(c, outcome, isRead);
    },
  );

  // Public: GitHub calls the main server because managed servers may not be reachable.
  // The signature is checked on the managed server, which holds the secret.
  const webhookLimiter = new SlidingWindowRateLimiter();
  app.post("/api/webhooks/servers/:serverId/github/:slug", async (c) => {
    try {
      assertSecureTransport(c, deps.transportOptions);
    } catch {
      return c.json({ error: "HTTPS required." }, 403);
    }
    const serverId = c.req.param("serverId");
    const nowMs = Date.now();
    if (
      !webhookLimiter.check(`src:${getClientKey(c)}`, 60, 60_000, nowMs) ||
      !webhookLimiter.check(`srv:${serverId}`, 120, 60_000, nowMs)
    ) {
      return c.json({ error: "Too many webhook deliveries. Try again shortly." }, 429);
    }
    if (!/^sha256=[0-9a-f]{64}$/i.test(c.req.header("x-hub-signature-256")?.trim() ?? "")) {
      return c.json({ error: "Invalid webhook signature." }, 401);
    }
    let slug: string;
    try {
      slug = validateAppSlug(c.req.param("slug"));
    } catch {
      return c.json({ error: "Invalid app slug." }, 400);
    }
    if (refuseUnmanaged(c, serverId)) {
      return c.json({ error: "GitHub push webhook is not enabled for this app." }, 404);
    }
    if (!hub.isConnected(serverId)) return offline(c);
    const raw = await readBoundedBody(c.req.raw, deps.maxWebhookBytes);
    if (!raw) return c.json({ error: "Webhook payload too large." }, 413);

    const headers: Record<string, string> = {};
    for (const name of RELAY_WEBHOOK_HEADERS) {
      const value = c.req.header(name);
      if (value) headers[name] = value.slice(0, 1024);
    }
    const outcome = await hub.send(
      serverId,
      { kind: "webhook", slug, headers, bodyB64: raw.toString("base64") },
      WEBHOOK_TIMEOUT_MS,
    );
    directory.invalidate(serverId);
    return toResponse(c, outcome, false);
  });

  function refuseUnmanaged(c: Context, serverId: string): Response | null {
    const member = FleetServerIdSchema.safeParse(serverId).success
      ? store.fleet.getMember(serverId)
      : null;
    if (!member || member.status === "revoked") {
      return c.json({ code: "unknown_server", error: "Server not found." }, 404);
    }
    if (!member.relayOpenedAt) {
      return c.json(
        {
          code: "watch_only",
          error:
            "This server is watch only. Turn on management from that server's own dashboard first.",
        },
        409,
      );
    }
    return null;
  }
}

function offline(c: Context): Response {
  return c.json(
    {
      code: "server_offline",
      error: "This server is not connected right now. Nothing was changed. Try again shortly.",
    },
    503,
  );
}

function toResponse(c: Context, outcome: RelayOutcome, isRead: boolean): Response {
  c.header("Cache-Control", "no-store");
  if (outcome.kind === "not_sent") {
    return c.json(
      { code: outcome.code, error: outcome.message },
      outcome.code === "request_too_large" ? 413 : 503,
    );
  }
  if (outcome.kind === "unknown") {
    return isRead
      ? c.json({ code: "no_answer", error: "This server did not answer in time." }, 504)
      : c.json(
          {
            code: "outcome_unknown",
            error:
              "The connection was lost, so this may or may not have finished. Check the server before trying again.",
          },
          504,
        );
  }
  const { status, contentType, body } = outcome.response;
  if (status === 204 || status === 205 || status === 304) return c.body(null, status);
  // Never let another server choose a type the browser would run on this origin.
  const isJson = /^application\/json\b/i.test(contentType);
  return c.body(body, status as ContentfulStatusCode, {
    "Content-Type": isJson ? "application/json" : "text/plain; charset=utf-8",
  });
}

const PASSWORD_FIELDS = ["passphrase", "currentPassword"] as const;

function readStepUpFields(
  body: unknown,
): { passphrase: string; totpCode?: string } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const fields = body as Record<string, unknown>;
  const field = PASSWORD_FIELDS.find((name) => fields[name] !== undefined);
  if (!field && fields.totpCode === undefined) return null;
  return {
    passphrase: field ? String(fields[field]) : "",
    ...(typeof fields.totpCode === "string" ? { totpCode: fields.totpCode } : {}),
  };
}

function withoutStepUpFields(body: Record<string, unknown>): Record<string, unknown> {
  const { totpCode: _code, ...rest } = body;
  for (const name of PASSWORD_FIELDS) {
    if (rest[name] !== undefined) rest[name] = CONFIRMED_PLACEHOLDER;
  }
  return rest;
}
