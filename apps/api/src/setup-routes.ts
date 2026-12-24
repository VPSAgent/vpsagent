import { type RegistryStore, type RuntimeBridge, validateDomain } from "@vpsagent/shared";
import type { Hono } from "hono";
import { z } from "zod";
import { handleError } from "./route-helpers.js";

const SetupDomainInputSchema = z.object({
  domain: z.string().trim().min(1).max(253).nullable(),
  acmeEmail: z.string().trim().email().nullable().optional(),
});

const SetupAppsBaseDomainSchema = z.object({
  appsBaseDomain: z.string().trim().min(1).max(253).nullable(),
});

export interface SetupRoutesDeps {
  bridge: RuntimeBridge;
  store: RegistryStore;
}

/** The addresses of the dashboard and of new apps. */
export function registerSetupRoutes(app: Hono, { bridge, store }: SetupRoutesDeps): void {
  // Step 2 of first-boot setup (applies directly to Caddy via Runtime Bridge!)
  app.post("/api/setup/domain", async (c) => {
    try {
      const body = SetupDomainInputSchema.parse(await c.req.json());
      const safeDomain = body.domain ? validateDomain(body.domain) : null;
      const acmeEmail = body.acmeEmail ?? null;

      // Apply to Caddy and validate+reload BEFORE persisting setup state!
      const applied = await bridge.routeCoreDomain({
        domain: safeDomain,
        acmeEmail,
      });

      const setup = store.updateSetupState({
        domain: applied.domain,
        acmeEmail: applied.acmeEmail,
        httpsActive: applied.httpsActive,
        tlsStatus: applied.tlsStatus,
        tlsError: applied.tlsError,
      });
      store.recordAudit({
        actor: "user",
        action: "setup.domain_updated",
        summary: applied.domain
          ? `Configured Caddy for ${applied.domain} (TLS status: ${applied.tlsStatus})`
          : "Cleared dashboard custom domain (reverted to local-only mode)",
        riskLevel: "medium",
      });
      return c.json({ ok: true, setup });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/setup/tls-recheck", async (c) => {
    try {
      const current = store.getSetupState();
      if (!current.domain) {
        return c.json({ ok: true, setup: current });
      }
      if (!bridge.checkCoreTls) {
        return c.json({ ok: true, setup: current });
      }
      const checked = await bridge.checkCoreTls(current.domain);
      const setup = store.updateSetupState({
        httpsActive: checked.httpsActive,
        tlsStatus: checked.tlsStatus,
        tlsError: checked.tlsError,
      });
      return c.json({ ok: true, setup });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/setup/apps-base-domain", async (c) => {
    try {
      const body = SetupAppsBaseDomainSchema.parse(await c.req.json());
      const safeBase = body.appsBaseDomain
        ? validateDomain(body.appsBaseDomain)
        : null;
      const setup = store.updateSetupState({ appsBaseDomain: safeBase });
      store.recordAudit({
        actor: "user",
        action: "setup.apps_base_domain_updated",
        summary: safeBase
          ? `Set default apps base domain to *.${safeBase}`
          : "Cleared default apps base domain",
        riskLevel: "low",
      });
      return c.json({ ok: true, setup });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });
}
