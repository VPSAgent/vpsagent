import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { APP_TEMPLATES, type RegistryStore, validateAppSlug } from "@vpsagent/shared";
import { firstStepsFor, readyMadeShelf, revealFirstPassword } from "./template-apps.js";

/**
 * The shelf of ready-made apps and the "First steps" page of an app made from it.
 * Owner only, through the default-deny check on /api/*; nothing here is reachable over MCP.
 *
 * `_ready-made` can never be an app: short names have no underscore. A managed server that
 * does not know the shelf yet looks for an app with that name and answers 404.
 */
export function registerTemplateRoutes(
  app: Hono,
  options: {
    store: RegistryStore;
    handleError: (err: unknown) => { status: ContentfulStatusCode; error: string };
  },
): void {
  const { store, handleError } = options;
  const answer = (c: Context, make: () => object) => {
    c.header("Cache-Control", "no-store");
    try {
      return c.json(make());
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  };

  app.get("/api/apps/_ready-made", (c) =>
    answer(c, () => ({ apps: readyMadeShelf(Object.values(APP_TEMPLATES)) })),
  );
  app.get("/api/apps/:slug/first-steps", (c) =>
    answer(c, () => firstStepsFor(store, validateAppSlug(c.req.param("slug")))),
  );
  app.post("/api/apps/:slug/first-password", (c) =>
    answer(c, () => revealFirstPassword(store, validateAppSlug(c.req.param("slug")))),
  );
}
