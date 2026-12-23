import type { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { RegistryStore, RuntimeBridge } from "@vpsagent/shared";
import { checkAddresses } from "./address-check.js";
import type { AppAccess } from "./app-access.js";
import type { AppExecutor } from "./executor.js";

/** Validated in detail later. An error here never repeats what was sent. */
const SetPasswordBodySchema = z.object({
  user: z.string().max(200),
  password: z.string().max(1_000),
});

/**
 * Owner-only: `/api/apps/*` needs the owner's session. There is no MCP tool for the password,
 * so an AI can neither set nor remove it.
 */
export function registerAppAccessRoutes(
  app: Hono,
  deps: {
    store: RegistryStore;
    bridge: RuntimeBridge;
    access: AppAccess;
    executor: AppExecutor;
    handleError: (err: unknown) => { status: ContentfulStatusCode; error: string };
  },
): void {
  const { store, bridge, access, executor, handleError } = deps;

  app.get("/api/apps/:slug/access", async (c) => {
    try {
      return c.json(await access.read(c.req.param("slug")));
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.put("/api/apps/:slug/password", async (c) => {
    try {
      const slug = c.req.param("slug");
      const input = SetPasswordBodySchema.parse(await c.req.json());
      const updated = await executor.runExclusiveForApp(slug, () => access.setPassword(slug, input));
      return c.json({ app: updated });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.delete("/api/apps/:slug/password", async (c) => {
    try {
      const slug = c.req.param("slug");
      const updated = await executor.runExclusiveForApp(slug, () => access.removePassword(slug));
      return c.json({ app: updated });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/apps/:slug/address-check", async (c) => {
    try {
      return c.json(await checkAddresses(store, bridge, c.req.param("slug"), access.serverIp));
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });
}
