import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  FleetServerIdSchema,
  RELAY_HEADER,
  type RegistryStore,
  type RelayOp,
  scrubTokenFromText,
  validateAppSlug,
} from "@vpsagent/shared";
import {
  type TransportContextOptions,
  assertSecureTransport,
  getClientKey,
} from "./auth.js";
import { LogFollowGate, TOO_MANY_LOG_READERS, isLogFollowPath } from "./app-logs.js";
import type { FleetErrorHandler, StepUpCheck } from "./fleet-routes.js";
import { readBoundedBody } from "./http-body.js";
import type { PassSync } from "./pass-coverage.js";
import { SlidingWindowRateLimiter } from "./rate-limiter.js";
import { RELAY_WEBHOOK_HEADERS } from "./relay-executor.js";
import type { RelayHub, RelayOutcome } from "./relay-hub.js";
import { isRelayAllowed } from "./relay-policy.js";
import type { ServerDirectory } from "./server-directory.js";
import type { ServerWaker } from "./server-waker.js";

const READ_TIMEOUT_MS = 30_000;
const CHANGE_TIMEOUT_MS = 10 * 60_000;
/** GitHub gives up on a delivery after 10 seconds. */
const WEBHOOK_TIMEOUT_MS = 9_000;
/** An error message is short; anything longer is not worth parsing. */
const MAX_CREDENTIAL_ANSWER_CHARS = 16 * 1024;
/** The other server asks GitHub about the token before it saves it. */
const CREDENTIAL_TIMEOUT_MS = 60_000;
const MAX_PATH_CHARS = 4_096;
const APPROVE_PATH = /^\/api\/approvals\/[^/?]+\/approve(\?|$)/;
const CONFIRMED_PLACEHOLDER = "confirmed-on-main-server";

export interface RelayRouteDeps {
  store: RegistryStore;
  hub: RelayHub;
  directory: ServerDirectory;
  passSync: PassSync;
  waker: ServerWaker;
  transportOptions: TransportContextOptions;
  requireStepUp: StepUpCheck;
  handleFleetError: FleetErrorHandler;
  maxWebhookBytes: number;
}

export function registerRelayRoutes(app: Hono, deps: RelayRouteDeps): void {
  const { store, hub, directory } = deps;
  const refuseUnmanaged = createManagedCheck(store);
  const logFollowGate = new LogFollowGate();

  for (const op of ["relay_open", "relay_poll", "relay_respond", "relay_event"] as RelayOp[]) {
    app.post(`/api/fleet/ingress/${op.replace("_", "-")}`, async (c) => {
      try {
        const { header, body } = await hub.handle(op, {
          header: c.req.header(RELAY_HEADER),
          contentLength: c.req.header("content-length"),
          readBody: (maxBytes, signal) => readBoundedBody(c.req.raw, maxBytes, signal),
          sourceKey: getClientKey(c, deps.transportOptions),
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

      // An AI pass may have been revoked while this server was away. The server must know
      // before it hears "approve", so that it refuses a request made with such a pass.
      if (method === "POST" && APPROVE_PATH.test(path)) {
        if (!hub.isConnected(serverId)) return offline(c);
        if (!(await deps.passSync.push(serverId))) {
          return c.json(
            {
              code: "server_busy",
              error: "This server did not confirm which AI passes are valid. Nothing was changed. Try again shortly.",
            },
            503,
          );
        }
      }

      const isRead = method === "GET";
      const send = () =>
        hub.send(
          serverId,
          { kind: "http", method, path, body, ownerConfirmed },
          isRead ? READ_TIMEOUT_MS : CHANGE_TIMEOUT_MS,
        );
      const outcome =
        isRead && isLogFollowPath(path) ? await logFollowGate.run(serverId, send) : await send();
      if (!outcome) return c.json(TOO_MANY_LOG_READERS, 429);
      if (!isRead) directory.invalidate(serverId);
      return toResponse(c, outcome, isRead);
    },
  );

  app.get("/api/fleet/members/:serverId/wake", (c) => {
    const serverId = c.req.param("serverId");
    c.header("Cache-Control", "no-store");
    return refuseUnmanaged(c, serverId) ?? c.json({ canWake: deps.waker.canWake(serverId) });
  });

  app.post("/api/fleet/members/:serverId/wake", async (c) => {
    const serverId = c.req.param("serverId");
    const blocked = refuseUnmanaged(c, serverId);
    if (blocked) return blocked;
    if (hub.isConnected(serverId)) return c.json({ error: "This server is already on." }, 409);
    try {
      await deps.waker.wake(serverId);
    } catch (err) {
      return deps.handleFleetError(c, err);
    }
    store.recordAudit({
      actor: "user",
      action: "server.wake",
      summary: `Sent a signal to turn on server "${store.fleet.getMemberAuth(serverId)?.label ?? serverId}"`,
      riskLevel: "medium",
    });
    return c.json({ sent: true }, 202);
  });

  app.post("/api/fleet/members/:serverId/git-credentials", async (c) => {
    const serverId = c.req.param("serverId");
    const body = z
      .object({ credentialId: z.string().min(1).max(64) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "Choose a saved GitHub access first." }, 400);
    const blocked = refuseUnmanaged(c, serverId);
    if (blocked) return blocked;
    const saved = store.getGitCredentialSecretForRuntime(body.data.credentialId);
    if (!saved) return c.json({ error: "Saved GitHub access not found." }, 404);

    const { record, token } = saved;
    const outcome = await hub.send(
      serverId,
      {
        kind: "http",
        method: "POST",
        path: "/api/git/credentials",
        body: JSON.stringify({ label: record.label, token }),
        ownerConfirmed: false,
      },
      CREDENTIAL_TIMEOUT_MS,
    );
    if (outcome.kind === "not_sent") return toResponse(c, outcome, false);
    const isSaved = outcome.kind === "answered" && outcome.response.status === 201;
    const target = `"${record.label}" to server "${store.fleet.getMemberAuth(serverId)?.label ?? serverId}"`;
    store.recordAudit({
      actor: "user",
      action: isSaved ? "git.credential_copied" : "git.credential_copy_unconfirmed",
      summary: isSaved
        ? `Copied GitHub access ${target}`
        : `Sent GitHub access ${target}, but ${outcome.kind === "unknown" ? "the connection was lost, so it may have been saved there" : "that server reported a problem"}`,
      riskLevel: "high",
    });
    if (outcome.kind === "unknown") return toResponse(c, outcome, false);
    const { status, body: answer } = outcome.response;
    if (status !== 201) {
      // Only its error text, and never the token even if that server echoes it.
      const error = CredentialErrorSchema.safeParse(parseCredentialAnswer(answer)).data?.error;
      return c.json(
        { error: scrubTokenFromText(error ?? "The other server could not save this access.", token) },
        status >= 400 ? (status as ContentfulStatusCode) : 502,
      );
    }
    return c.json({ ok: true, serverId, label: record.label, accountLogin: record.accountLogin }, 201);
  });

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
      !webhookLimiter.check(`src:${getClientKey(c, deps.transportOptions)}`, 60, 60_000, nowMs) ||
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
}

/** Refuses requests for servers that are unknown here or that this main server may not control. */
export function createManagedCheck(
  store: RegistryStore,
): (c: Context, serverId: string) => Response | null {
  return (c, serverId) => {
    const member = FleetServerIdSchema.safeParse(serverId).success
      ? store.fleet.getMemberAuth(serverId)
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
  };
}

const CredentialErrorSchema = z.object({ error: z.string().max(1_000) });

function parseCredentialAnswer(text: string): unknown {
  if (text.length > MAX_CREDENTIAL_ANSWER_CHARS) return null;
  try {
    return JSON.parse(text);
  } catch {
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
  // Never forward redirect status codes from another server on the main server's origin.
  if (status >= 300 && status < 400) {
    return c.json(
      { code: "invalid_remote_response", error: "This server returned an unexpected response." },
      502,
    );
  }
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
    passphrase: field && typeof fields[field] === "string" ? fields[field] : "",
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
