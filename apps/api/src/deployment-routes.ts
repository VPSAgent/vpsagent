import { type RegistryStore, scrubAppDeploymentRecord } from "@vpsagent/shared";
import type { Hono } from "hono";
import { shortenBuildLogs } from "./deployment-list.js";
import type { AppExecutor } from "./executor.js";

export interface DeploymentRoutesDeps {
  store: RegistryStore;
  executor: AppExecutor;
}

/** The history of app updates. */
export function registerDeploymentRoutes(
  app: Hono,
  { store, executor }: DeploymentRoutesDeps,
): void {
  app.get("/api/deployments", (c) => {
    const slug = c.req.query("slug")?.trim() || undefined;
    const rawLimit = Number.parseInt(c.req.query("limit") ?? "20", 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 100)
      : 20;
    const secretCache = new Map<string, string[]>();
    const deployments = store
      .listDeployments({
        ...(slug ? { slug } : {}),
        limit,
      })
      .map((d) => {
        let secrets = secretCache.get(d.slug);
        if (!secrets) {
          secrets = store.getAppSecretValuesForScrubbing(d.slug);
          secretCache.set(d.slug, secrets);
        }
        return scrubAppDeploymentRecord(d, secrets);
      });
    return c.json({ deployments: shortenBuildLogs(deployments) });
  });

  app.get("/api/deployments/:id", (c) => {
    const deployment = store.getDeployment(c.req.param("id"));
    if (!deployment) {
      return c.json({ error: "Deployment not found." }, 404);
    }
    const appRecord = store.getApp(deployment.slug);
    const scrubbedDeployment = scrubAppDeploymentRecord(
      deployment,
      store.getAppSecretValuesForScrubbing(deployment.slug),
    );
    return c.json({
      deployment: scrubbedDeployment,
      app: appRecord,
      missingEnvKeys: executor.getMissingEnvKeys(deployment.slug, appRecord),
    });
  });
}
