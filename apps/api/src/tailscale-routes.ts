import {
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  type RuntimeTailscaleStatus,
  scrubTokenFromText,
  type SetupState,
  validateTailscaleAuthKey,
} from "@vpsagent/shared";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { assertSecureTransport, type TransportContextOptions } from "./auth.js";
import { handleError } from "./route-helpers.js";

const TailscaleServeBodySchema = z.object({
  enabled: z.boolean(),
  force: z.boolean().optional(),
});

const TailscaleConnectBodySchema = z.object({
  mode: z.enum(["login", "authkey"]).default("login"),
  authKey: z.string().trim().min(1).max(300).optional(),
});

export interface TailscaleRoutesDeps {
  store: RegistryStore;
  bridge: RuntimeBridge;
  assertSameOriginPost: (c: Context) => Response | null;
  transportOptions: TransportContextOptions;
}

/** Private HTTPS over Tailscale. */
export function registerTailscaleRoutes(
  app: Hono,
  { store, bridge, assertSameOriginPost, transportOptions }: TailscaleRoutesDeps,
): void {
  const unavailableTailscaleDetail =
    "The host Runtime Bridge needs a one-time update before Tailscale management can run. Re-run the installer once on your server.";

  const unavailableTailscaleStatus: RuntimeTailscaleStatus = {
    installed: false,
    serviceActive: false,
    connected: false,
    backendState: "not_installed",
    tailscaleIp: null,
    tailscaleIps: [],
    hostname: null,
    dnsName: null,
    tailnetName: null,
    magicDnsEnabled: false,
    httpsCertsAvailable: false,
    loginUrl: null,
    serveEnabled: false,
    serveTarget: null,
    serveUrl: null,
    mcpUrl: null,
    serveConflict: null,
    serveConflictDetails: null,
    cliVersion: null,
    detail: unavailableTailscaleDetail,
  };

  const syncSetupWithTailscaleStatus = (
    tsStatus: RuntimeTailscaleStatus,
  ): SetupState => {
    const nextDomain = tsStatus.dnsName || null;
    const nextEnabled = Boolean(tsStatus.serveEnabled && tsStatus.dnsName);
    const current = store.getSetupState();
    if (
      current.tailscaleDomain === nextDomain &&
      current.tailscaleServeEnabled === nextEnabled
    ) {
      return current;
    }
    return store.updateSetupState({
      tailscaleDomain: nextDomain,
      tailscaleServeEnabled: nextEnabled,
    });
  };

  app.get("/api/tailscale/status", async (c) => {
    try {
      if (!bridge.getTailscaleStatus) {
        return c.json({
          status: unavailableTailscaleStatus,
          bridgeSupported: false,
          setup: store.getSetupState(),
        });
      }
      const status = await bridge.getTailscaleStatus();
      const setup = syncSetupWithTailscaleStatus(status);
      return c.json({
        status,
        bridgeSupported: true,
        setup,
      });
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({
          status: unavailableTailscaleStatus,
          bridgeSupported: false,
          setup: store.getSetupState(),
        });
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/tailscale/serve", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      const body = TailscaleServeBodySchema.parse(await c.req.json());
      if (!bridge.setTailscaleServe) {
        return c.json({ error: unavailableTailscaleDetail }, 501);
      }
      const res = await bridge.setTailscaleServe({
        enabled: body.enabled,
        ...(body.force !== undefined ? { force: body.force } : {}),
      });
      const setup = syncSetupWithTailscaleStatus(res.status);
      store.recordAudit({
        actor: "user",
        action: body.enabled
          ? "tailscale.serve_enabled"
          : "tailscale.serve_disabled",
        summary: body.enabled
          ? `Enabled Tailscale private HTTPS access (${res.status.serveUrl || res.status.dnsName || "port 443"})`
          : "Disabled Tailscale private HTTPS access",
        riskLevel: "medium",
      });
      return c.json({
        ok: res.ok,
        status: res.status,
        actionUrl: res.actionUrl,
        setup,
      });
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ error: unavailableTailscaleDetail }, 501);
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/tailscale/connect", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }

    let rawAuthKey: string | undefined;
    try {
      const body = TailscaleConnectBodySchema.parse(await c.req.json());
      if (body.mode === "authkey") {
        if (!body.authKey) {
          return c.json(
            { error: "A Tailscale auth key (tskey-auth-...) is required." },
            400,
          );
        }
        rawAuthKey = validateTailscaleAuthKey(body.authKey);
      }
      if (!bridge.connectTailscale) {
        return c.json({ error: unavailableTailscaleDetail }, 501);
      }
      const res = await bridge.connectTailscale({
        mode: body.mode,
        ...(rawAuthKey !== undefined ? { authKey: rawAuthKey } : {}),
      });
      const setup = syncSetupWithTailscaleStatus(res.status);
      store.recordAudit({
        actor: "user",
        action: res.status.connected
          ? "tailscale.connected"
          : "tailscale.login_started",
        summary: res.status.connected
          ? `Connected Tailscale (${res.status.dnsName || res.status.tailscaleIp || "tailnet"})`
          : "Started Tailscale interactive sign-in",
        riskLevel: "medium",
      });
      return c.json({
        ok: res.ok,
        status: res.status,
        loginUrl: res.loginUrl,
        setup,
      });
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ error: unavailableTailscaleDetail }, 501);
      }
      const { status, error } = handleError(err);
      return c.json({ error: scrubTokenFromText(error, rawAuthKey) }, status);
    }
  });
}
