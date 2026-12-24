import {
  buildHostAdminDisabledError,
  CreateMcpTokenInputSchema,
  isHostAdminEnabled,
  type RegistryStore,
  type RuntimeBridge,
} from "@vpsagent/shared";
import type { Hono } from "hono";
import { assertSecureTransport, getRequestHost, type TransportContextOptions } from "./auth.js";
import { buildMcpSetupSnippets } from "./mcp-clients.js";
import { SUPPORTED_MCP_PROTOCOL_VERSIONS } from "./mcp-gateway.js";
import { MCP_TOOLS } from "./mcp-tools.js";
import { checkNewPassCoverage, coveredServers, type PassSync } from "./pass-coverage.js";
import { handleError } from "./route-helpers.js";

export interface AiPassRoutesDeps {
  bridge: RuntimeBridge;
  store: RegistryStore;
  transportOptions: TransportContextOptions;
  passSync: PassSync;
  trustProxy: boolean;
}

/** AI passes and how to connect an AI with them. */
export function registerAiPassRoutes(
  app: Hono,
  { bridge, store, transportOptions, passSync, trustProxy }: AiPassRoutesDeps,
): void {
  // Tab 4 — AI Keys & Settings (creating raw keys requires HTTPS or genuine local loopback)
  app.get("/api/mcp/tokens", async (c) => {
    const hostAdminEnabled = await isHostAdminEnabled(bridge);
    return c.json({
      tokens: store.listMcpTokens(),
      hostAdminEnabled,
      serverNow: new Date().toISOString(),
    });
  });

  app.post("/api/mcp/tokens", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    try {
      const input = CreateMcpTokenInputSchema.parse(await c.req.json());
      const coverageProblem = checkNewPassCoverage(store, input);
      if (coverageProblem) return c.json({ error: coverageProblem }, 400);
      const covered = coveredServers(store, input);
      if (
        input.scope === "host-admin" &&
        !covered.some((s) => s.member?.relayHostAdminEnabled) &&
        !(covered.some((s) => !s.member) && (await isHostAdminEnabled(bridge)))
      ) {
        return c.json(
          {
            error: `Cannot create a "Full admin (root)" access key because ${buildHostAdminDisabledError()}`,
          },
          403,
        );
      }
      const { record, rawToken } = store.createMcpToken(input);
      store.recordAudit({
        actor: "user",
        actorTokenId: record.id,
        action: "mcp.token_created",
        summary: `Created ${record.scope} AI pass "${record.name}" (${record.tokenPrefix}...)${record.expiresAt ? `, expires ${record.expiresAt}` : ""}`,
        riskLevel:
          record.scope === "host-admin" || record.scope === "auto-approve"
            ? "high"
            : "medium",
      });
      return c.json({ token: record, rawToken }, 201);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.delete("/api/mcp/tokens/:id", (c) => {
    const id = c.req.param("id");
    const revoked = store.revokeMcpToken(id);
    if (!revoked) {
      return c.json({ error: "Token not found, expired or already revoked." }, 404);
    }
    passSync.pushAll();
    store.recordAudit({
      actor: "user",
      actorTokenId: id,
      action: "mcp.token_revoked",
      summary: `Revoked AI pass (${id})`,
      riskLevel: "medium",
    });
    return c.json({ ok: true });
  });

  app.get("/api/mcp/snippets", (c) => {
    const setup = store.getSetupState();
    const domainHttpsReady = Boolean(
      setup.domain && setup.httpsActive && setup.tlsStatus === "active",
    );
    const tailscaleHttpsReady = Boolean(
      setup.tailscaleDomain && setup.tailscaleServeEnabled,
    );
    const domainMcpUrl = setup.domain ? `https://${setup.domain}/mcp` : null;
    const tailscaleMcpUrl = tailscaleHttpsReady
      ? `https://${setup.tailscaleDomain}/mcp`
      : null;
    const primarySource: "domain" | "tailscale" | "local" = domainHttpsReady
      ? "domain"
      : tailscaleHttpsReady
        ? "tailscale"
        : "local";
    const httpsReady = domainHttpsReady || tailscaleHttpsReady;
    const host = getRequestHost(c, trustProxy) || "localhost:3002";
    const mcpUrl = domainHttpsReady
      ? domainMcpUrl!
      : tailscaleHttpsReady
        ? tailscaleMcpUrl!
        : `http://${host}/mcp`;
    return c.json({
      ...buildMcpSetupSnippets(mcpUrl, httpsReady),
      primarySource,
      customDomain: domainMcpUrl
        ? {
            url: domainMcpUrl,
            httpsReady: domainHttpsReady,
            snippets: buildMcpSetupSnippets(domainMcpUrl, domainHttpsReady),
          }
        : null,
      tailscale: tailscaleMcpUrl
        ? {
            url: tailscaleMcpUrl,
            httpsReady: true,
            snippets: buildMcpSetupSnippets(tailscaleMcpUrl, true),
          }
        : null,
    });
  });

  app.post("/api/mcp/test", async (c) => {
    const setup = store.getSetupState();
    const domainHttpsReady = Boolean(
      setup.domain && setup.httpsActive && setup.tlsStatus === "active",
    );
    const tailscaleHttpsReady = Boolean(
      setup.tailscaleDomain && setup.tailscaleServeEnabled,
    );
    const domainMcpUrl = setup.domain ? `https://${setup.domain}/mcp` : null;
    const tailscaleMcpUrl = tailscaleHttpsReady
      ? `https://${setup.tailscaleDomain}/mcp`
      : null;
    const httpsReady = domainHttpsReady || tailscaleHttpsReady;
    const host = getRequestHost(c, trustProxy) || "localhost:3002";
    const mcpUrl = domainHttpsReady
      ? domainMcpUrl!
      : tailscaleHttpsReady
        ? tailscaleMcpUrl!
        : `http://${host}/mcp`;

    let bridgeOk = false;
    try {
      bridgeOk = (await bridge.health()).ok;
    } catch {
      bridgeOk = false;
    }

    const activeTokens = store.countActiveMcpTokens();
    const ok = bridgeOk && activeTokens > 0;
    const message = !bridgeOk
      ? "The server handyman (Runtime Bridge) is not responding right now."
      : activeTokens === 0
        ? "Gateway is healthy, but you haven't created an AI visitor pass yet."
        : domainHttpsReady && tailscaleHttpsReady
          ? `Server-side gateway check OK: bridge healthy, HTTPS active on both your custom domain and Tailscale, ${MCP_TOOLS.length} tools loaded, ${activeTokens} active pass(es). Use the Curl tab to run a live client handshake.`
          : domainHttpsReady
            ? `Server-side gateway check OK: bridge healthy, HTTPS active, ${MCP_TOOLS.length} tools loaded, ${activeTokens} active pass(es). Use the Curl Test tab to run a live client handshake.`
            : tailscaleHttpsReady
              ? `Server-side gateway check OK: bridge healthy, Tailscale private HTTPS active (${tailscaleMcpUrl}), ${MCP_TOOLS.length} tools loaded, ${activeTokens} active pass(es). Use the Curl tab to run a live client handshake from a device on your tailnet.`
              : `Server-side gateway check OK locally (${MCP_TOOLS.length} tools loaded, ${activeTokens} active pass(es)). Connect a domain or enable Tailscale private HTTPS below for remote access.`;

    return c.json({
      ok,
      mcpUrl,
      domainMcpUrl,
      tailscaleMcpUrl,
      httpsReady,
      bridgeOk,
      toolCount: MCP_TOOLS.length,
      activeTokens,
      protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSIONS[0],
      message,
    });
  });
}
