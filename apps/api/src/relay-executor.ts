import {
  RELAY_MAX_RESPONSE_BYTES,
  type RelayRequest,
  type RelayResponse,
  validateAppSlug,
} from "@vpsagent/shared";
import { readBoundedBody } from "./http-body.js";
import { isRelayAllowed } from "./relay-policy.js";
import { runAsMainServerOwner } from "./relay-principal.js";

const INTERNAL_ORIGIN = "https://managed.vpsagent.internal";

export const RELAY_WEBHOOK_HEADERS = [
  "content-type",
  "x-github-delivery",
  "x-github-event",
  "x-hub-signature-256",
];

export type RelayResult = Omit<RelayResponse, "id">;
type RequestOf<K extends RelayRequest["kind"]> = Extract<RelayRequest, { kind: K }>;

/** AI-pass work from the main server. `body` is what the main server's caller receives. */
export interface RelayHooks {
  handleMcp(request: RequestOf<"mcp">): Promise<RelayResult>;
  syncPasses(request: RequestOf<"sync-passes">): Promise<RelayResult>;
}

export type FetchApp = (
  request: Request,
  env?: Record<string, unknown>,
) => Response | Promise<Response>;

export function relayJson(status: number, value: unknown): RelayResult {
  return { status, contentType: "application/json", body: JSON.stringify(value) };
}

const notSupported = async () =>
  relayJson(501, { error: "This server does not support this yet. Update it first." });

export const defaultRelayHooks: RelayHooks = {
  handleMcp: notSupported,
  syncPasses: notSupported,
};

/** Runs one relayed request on this managed server. */
export function createRelayExecutor(
  fetchApp: FetchApp,
  hooks: RelayHooks,
): (request: RelayRequest) => Promise<RelayResult> {
  return (request) => {
    switch (request.kind) {
      case "http":
        return runHttp(fetchApp, request);
      case "webhook":
        return runWebhook(fetchApp, request);
      case "mcp":
        return hooks.handleMcp(request);
      case "sync-passes":
        return hooks.syncPasses(request);
    }
  };
}

async function runHttp(
  fetchApp: FetchApp,
  request: RequestOf<"http">,
): Promise<RelayResult> {
  const url = new URL(request.path, INTERNAL_ORIGIN);
  if (
    !isRelayAllowed(request.method, request.path) ||
    `${url.origin}${url.pathname}` !== `${INTERNAL_ORIGIN}${request.path.split("?", 1)[0]}`
  ) {
    return relayJson(403, {
      code: "not_allowed",
      error: "This can only be done on the server itself.",
    });
  }
  const isRead = request.method === "GET";
  return toResult(
    await runAsMainServerOwner(request.ownerConfirmed, (env) =>
      fetchApp(
        new Request(url, {
          method: request.method,
          headers: {
            "x-forwarded-proto": "https",
            ...(isRead ? {} : { "content-type": "application/json" }),
          },
          ...(isRead || request.body === null ? {} : { body: request.body }),
        }),
        env,
      ),
    ),
  );
}

/** Runs without the owner principal: the webhook route checks GitHub's signature itself. */
async function runWebhook(
  fetchApp: FetchApp,
  request: RequestOf<"webhook">,
): Promise<RelayResult> {
  const headers = new Headers({ "x-forwarded-proto": "https" });
  for (const name of RELAY_WEBHOOK_HEADERS) {
    const value = request.headers[name];
    if (value) headers.set(name, value);
  }
  return toResult(
    await fetchApp(
      new Request(
        `${INTERNAL_ORIGIN}/api/webhooks/github/${validateAppSlug(request.slug)}`,
        { method: "POST", headers, body: Buffer.from(request.bodyB64, "base64") },
      ),
    ),
  );
}

async function toResult(res: Response): Promise<RelayResult> {
  const body = await readBoundedBody(res, RELAY_MAX_RESPONSE_BYTES);
  if (!body) {
    return relayJson(502, {
      code: "response_too_large",
      error: "The server ran this, but its answer was too large to pass on.",
    });
  }
  return {
    status: res.status,
    contentType: (res.headers.get("content-type") ?? "text/plain").slice(0, 200),
    body: body.toString("utf8"),
  };
}
