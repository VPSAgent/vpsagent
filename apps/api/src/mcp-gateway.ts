import type { Context } from "hono";
import { z } from "zod";
import {
  MAIN_SERVER_ID,
  type McpTokenRecord,
  type RegistryStore,
  type RuntimeBridge,
  isHostAdminEnabled,
  redactStructuredValue,
} from "@vpsagent/shared";
import {
  type TransportContextOptions,
  assertSecureTransport,
  getRequestHost,
  normalizeHostWithoutDefaultPort,
  validateMcpHostAndOrigin,
} from "./auth.js";
import { type McpSessionStore, buildServerInstructions } from "./mcp-clients.js";
import {
  type McpContext,
  TAILSCALE_RECONCILE_COOLDOWN_MS,
  passExpiresAtMs,
} from "./mcp-context.js";
import { MCP_RESOURCES, readMcpResource } from "./mcp-resources.js";
import { jsonRpcError, jsonRpcResult } from "./mcp-results.js";
import type { McpServerRouter } from "./mcp-servers.js";
import { passCovers } from "./pass-coverage.js";

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
const DEFAULT_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(256), z.number().finite(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

const tailscaleReconcileLastCheck = new WeakMap<RegistryStore, number>();

export async function enforceMcpBoundary(
  c: Context,
  store: RegistryStore,
  transportOptions: TransportContextOptions,
  bridge?: RuntimeBridge,
): Promise<{ ok: true } | { ok: false; response: Response }> {
  let setup = store.getSetupState();
  try {
    const transport = assertSecureTransport(c, transportOptions);
    const checkHostAndOrigin = (currentSetup: typeof setup) =>
      validateMcpHostAndOrigin(c, {
        setupDomain: currentSetup.domain,
        httpsActive: currentSetup.httpsActive,
        additionalAllowedHttpsHosts:
          currentSetup.tailscaleServeEnabled && currentSetup.tailscaleDomain
            ? [currentSetup.tailscaleDomain]
            : [],
        transport,
        trustProxy: transportOptions.trustProxy,
      });

    try {
      checkHostAndOrigin(setup);
      return { ok: true };
    } catch (firstErr) {
      if (
        transport.isHttps &&
        !setup.tailscaleServeEnabled &&
        bridge?.getTailscaleStatus
      ) {
        const rawHost = getRequestHost(c, transportOptions.trustProxy);
        const normalizedHost = normalizeHostWithoutDefaultPort(rawHost, true);
        if (normalizedHost.endsWith(".ts.net")) {
          const now = Date.now();
          const lastCheck = tailscaleReconcileLastCheck.get(store) ?? 0;
          if (now - lastCheck >= TAILSCALE_RECONCILE_COOLDOWN_MS) {
            tailscaleReconcileLastCheck.set(store, now);
            try {
              const ts = await bridge.getTailscaleStatus();
              const nextDomain = ts.dnsName || null;
              const nextEnabled = Boolean(ts.serveEnabled && ts.dnsName);
              if (
                setup.tailscaleDomain !== nextDomain ||
                setup.tailscaleServeEnabled !== nextEnabled
              ) {
                setup = store.updateSetupState({
                  tailscaleDomain: nextDomain,
                  tailscaleServeEnabled: nextEnabled,
                });
              }
            } catch {
              // Ignore bridge errors and fall through to original rejection
            }
          }
          checkHostAndOrigin(setup);
          return { ok: true };
        }
      }
      throw firstErr;
    }
  } catch (err) {
    return {
      ok: false,
      response: c.json(
        {
          error:
            err instanceof Error
              ? err.message
              : "Forbidden MCP request host, origin, or transport.",
        },
        403,
      ),
    };
  }
}

const coversMain = (token: McpTokenRecord) => passCovers(token.serverAccess, MAIN_SERVER_ID);

export interface McpGatewayDeps {
  context: McpContext;
  servers: McpServerRouter;
  transportOptions: TransportContextOptions;
  sessions?: McpSessionStore | undefined;
}

/** `POST /mcp`: checks the pass and speaks JSON-RPC. The work is done by the modules above. */
export function createMcpPostHandler(deps: McpGatewayDeps) {
  const { context, servers, transportOptions } = deps;
  const { store, bridge } = context;

  return async (c: Context) => {
    const guard = await enforceMcpBoundary(c, store, transportOptions, bridge);
    if (!guard.ok) {
      return guard.response;
    }

    const authHeader = c.req.header("authorization") ?? "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const rawToken = match?.[1]?.trim();
    if (!rawToken) {
      return c.json({ error: "Missing Bearer token." }, 401);
    }

    const token = store.verifyMcpToken(rawToken);
    if (!token) {
      return c.json({ error: "Invalid, expired or revoked MCP token." }, 401);
    }
    const expiresAtMs = passExpiresAtMs(token);
    const expiredResponse = () => c.json({ error: "AI pass expired." }, 401);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(jsonRpcError(null, -32700, "Invalid JSON payload."), 400);
    }

    if (Date.now() >= expiresAtMs) return expiredResponse();
    const parsed = JsonRpcRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        jsonRpcError(null, -32600, "Invalid JSON-RPC 2.0 request."),
        400,
      );
    }

    const { id = null, method, params = {} } = parsed.data;

    // Validate MCP-Protocol-Version header on post-initialize requests (Streamable HTTP spec)
    const headerVersion = c.req.header("mcp-protocol-version")?.trim();
    if (method !== "initialize" && headerVersion) {
      if (
        !(SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(
          headerVersion,
        )
      ) {
        return c.json(
          {
            error: `Unsupported MCP-Protocol-Version "${headerVersion}". Supported: ${SUPPORTED_MCP_PROTOCOL_VERSIONS.join(", ")}.`,
          },
          400,
        );
      }
      c.header("MCP-Protocol-Version", headerVersion);
    } else if (method !== "initialize") {
      c.header("MCP-Protocol-Version", DEFAULT_MCP_PROTOCOL_VERSION);
    }

    const sessionStore = deps.sessions;
    const incomingSessionId = c.req.header("mcp-session-id")?.trim();
    if (method !== "initialize" && incomingSessionId) {
      if (sessionStore && !sessionStore.isValid(incomingSessionId, token.id)) {
        return c.json(
          { error: "MCP session not found or has been closed." },
          404,
        );
      }
      c.header("Mcp-Session-Id", incomingSessionId);
    }

    if (method === "notifications/initialized") {
      return c.body(null, 202);
    }

    if (method === "ping") {
      return c.json(jsonRpcResult(id, {}));
    }

    if (method === "initialize") {
      const requestedVersion =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion.trim()
          : "";
      const negotiatedVersion = (
        SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]
      ).includes(requestedVersion)
        ? requestedVersion
        : DEFAULT_MCP_PROTOCOL_VERSION;
      const covered = servers.covered(token);
      const hostAdminEnabled =
        (coversMain(token) && (await isHostAdminEnabled(bridge))) ||
        covered.some((s) => s.member?.relayHostAdminEnabled);
      if (!store.isMcpTokenActive(token.id)) {
        return c.json(
          jsonRpcError(id, -32001, "AI pass has expired or been revoked."),
          401,
        );
      }
      c.header("MCP-Protocol-Version", negotiatedVersion);
      if (sessionStore) {
        c.header("Mcp-Session-Id", sessionStore.create(token.id));
      }
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: negotiatedVersion,
          serverInfo: {
            name: "vpsagent",
            version: context.appVersion ?? "unknown",
          },
          capabilities: {
            tools: {},
            resources: {},
          },
          instructions: buildServerInstructions(
            token,
            context.links.approvals(),
            hostAdminEnabled,
            servers.describeServers(covered),
          ),
        }),
      );
    }

    if (method === "tools/list") {
      const covered = servers.covered(token);
      const hostAdminEnabled =
        (coversMain(token) && (await isHostAdminEnabled(bridge))) ||
        covered.some((s) => s.member?.relayHostAdminEnabled);
      return c.json(
        jsonRpcResult(id, {
          tools: servers.listTools(token, { hostAdminEnabled }),
        }),
      );
    }

    if (method === "resources/list") {
      return c.json(jsonRpcResult(id, { resources: coversMain(token) ? MCP_RESOURCES : [] }));
    }

    if (method === "resources/read") {
      const uri = typeof params.uri === "string" ? params.uri.trim() : "";
      if (!coversMain(token)) {
        return c.json(
          jsonRpcError(
            id,
            -32000,
            "Resources describe the main server, which this AI pass does not cover. Use the tools instead.",
          ),
        );
      }
      try {
        const data = await readMcpResource(context, token, uri);
        if (!data) {
          return c.json(jsonRpcError(id, -32602, `Unknown MCP resource URI "${uri}".`));
        }
        if (Date.now() >= expiresAtMs) return expiredResponse();
        return c.json(
          jsonRpcResult(id, {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(redactStructuredValue(data)),
              },
            ],
          }),
        );
      } catch (err) {
        return c.json(
          jsonRpcError(id, -32000, err instanceof Error ? err.message : String(err)),
        );
      }
    }

    if (method !== "tools/call") {
      return c.json(
        jsonRpcError(id, -32601, `Method "${method}" not found.`),
        200,
      );
    }

    const toolName = typeof params.name === "string" ? params.name : "";
    const outcome = await servers.callTool({
      token,
      toolName,
      rawArgs: params.arguments,
      wireId: id,
    });
    if (outcome.kind === "pass_expired") return expiredResponse();
    return c.json(
      outcome.kind === "result"
        ? jsonRpcResult(id, outcome.result)
        : jsonRpcError(id, -32601, `Unknown MCP tool "${toolName}".`),
    );
  };
}
