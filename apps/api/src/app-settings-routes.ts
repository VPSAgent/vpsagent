import {
  ExtraDomainsSchema,
  isBuildTimePublicEnvKey,
  type RegistryStore,
  scrubAppDeploymentRecord,
  validateAppSlug,
} from "@vpsagent/shared";
import type { Hono } from "hono";
import { z } from "zod";
import {
  type AppExecutor,
  CreatePreviewInputSchema,
  ExtendPreviewInputSchema,
  PromotePreviewInputSchema,
  UpdateAppEnvInputSchema,
} from "./executor.js";
import { handleError } from "./route-helpers.js";

const SetAppDomainBodySchema = z.object({
  domain: z.string().trim().min(1).max(253).nullable(),
  extraDomains: ExtraDomainsSchema.optional(),
});

export interface AppSettingsRoutesDeps {
  executor: AppExecutor;
  store: RegistryStore;
}

/** The address, settings and previews of one app. */
export function registerAppSettingsRoutes(
  app: Hono,
  { executor, store }: AppSettingsRoutesDeps,
): void {
  app.put("/api/apps/:slug/domain", async (c) => {
    try {
      const body = SetAppDomainBodySchema.parse(await c.req.json());
      const updated = await executor.setAppDomain(
        c.req.param("slug"),
        body,
        "user",
      );
      return c.json({ app: updated });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/apps/:slug/env", (c) => {
    const slug = c.req.param("slug");
    const appRecord = store.getApp(slug);
    if (!appRecord) {
      return c.json({ error: "App not found." }, 404);
    }
    return c.json({
      envVars: store.listAppEnvVars(slug),
      missingEnvKeys: executor.getMissingEnvKeys(slug, appRecord),
      envRequest: store.getAppEnvRequest(slug),
    });
  });

  app.put("/api/apps/:slug/env", async (c) => {
    try {
      const slug = c.req.param("slug");
      const body = UpdateAppEnvInputSchema.parse(await c.req.json());
      const updated = await executor.updateAppEnv(slug, body, "user");
      const changedKeys = [
        ...body.vars.map((v) => v.key),
        ...body.deleteKeys,
      ];
      const changedBuildTimeKeys = Array.from(
        new Set(changedKeys.filter((k) => isBuildTimePublicEnvKey(k))),
      );
      const needsRebuild =
        updated.sourceType === "git" && changedBuildTimeKeys.length > 0;
      return c.json({
        app: updated,
        envVars: store.listAppEnvVars(slug),
        missingEnvKeys: executor.getMissingEnvKeys(slug, updated),
        envRequest: store.getAppEnvRequest(slug),
        needsRebuild,
        changedBuildTimeKeys,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.delete("/api/apps/:slug/env/:key", async (c) => {
    try {
      const slug = c.req.param("slug");
      const key = c.req.param("key");
      const updated = await executor.updateAppEnv(
        slug,
        { vars: [], deleteKeys: [key] },
        "user",
      );
      const changedBuildTimeKeys = isBuildTimePublicEnvKey(key) ? [key] : [];
      const needsRebuild =
        updated.sourceType === "git" && changedBuildTimeKeys.length > 0;
      return c.json({
        app: updated,
        envVars: store.listAppEnvVars(slug),
        missingEnvKeys: executor.getMissingEnvKeys(slug, updated),
        envRequest: store.getAppEnvRequest(slug),
        needsRebuild,
        changedBuildTimeKeys,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.patch("/api/apps/:slug/env/:key/visibility", async (c) => {
    try {
      const slug = c.req.param("slug");
      const key = c.req.param("key");
      const { isSecret } = z
        .object({ isSecret: z.boolean() })
        .parse(await c.req.json());
      const { app: appRecord, needsRebuild, changedBuildTimeKeys } =
        await executor.setAppEnvVisibility(slug, key, isSecret, "user");
      return c.json({
        app: appRecord,
        envVars: store.listAppEnvVars(slug),
        missingEnvKeys: executor.getMissingEnvKeys(slug),
        envRequest: store.getAppEnvRequest(slug),
        needsRebuild,
        changedBuildTimeKeys,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.delete("/api/apps/:slug/env-request", (c) => {
    const slug = c.req.param("slug");
    if (!store.getApp(slug)) {
      return c.json({ error: "App not found." }, 404);
    }
    store.clearAppEnvRequest(slug);
    return c.json({ ok: true, envRequest: null });
  });

  // Temporary Preview Links
  app.get("/api/apps/:slug/previews", (c) => {
    try {
      const slug = validateAppSlug(c.req.param("slug"));
      if (!store.getApp(slug)) {
        return c.json({ error: "App not found." }, 404);
      }
      return c.json({ previews: store.listPreviewsForApp(slug) });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/previews", async (c) => {
    try {
      const parentSlug = validateAppSlug(c.req.param("slug"));
      const raw = (await c.req.json()) as Record<string, unknown>;
      const input = CreatePreviewInputSchema.parse({
        ...raw,
        parentSlug,
      });
      const res = await executor.createPreview(input, "user");
      const secrets = store.getAppSecretValuesForScrubbing(res.app.slug);
      return c.json(
        {
          ok: true,
          app: res.app,
          deployment: scrubAppDeploymentRecord(res.deployment, secrets),
        },
        201,
      );
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/preview/extend", async (c) => {
    try {
      const slug = validateAppSlug(c.req.param("slug"));
      const raw = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const input = ExtendPreviewInputSchema.parse({
        slug,
        ttlHours: raw.ttlHours ?? 24,
      });
      const appRecord = executor.extendPreview(
        input.slug,
        input.ttlHours,
        "user",
      );
      return c.json({ ok: true, app: appRecord });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/preview/promote", async (c) => {
    try {
      const slug = validateAppSlug(c.req.param("slug"));
      const raw = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const input = PromotePreviewInputSchema.parse({
        slug,
        deletePreviewAfter: raw.deletePreviewAfter === true,
      });
      const res = await executor.promotePreview(
        input.slug,
        { deletePreviewAfter: input.deletePreviewAfter },
        "user",
      );
      return c.json(res);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });
}
