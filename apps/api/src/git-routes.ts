import { type RegistryStore, scrubTokenFromText } from "@vpsagent/shared";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { VpsAgentAppOptions } from "./app.js";
import { assertSecureTransport, type TransportContextOptions } from "./auth.js";
import { type AppExecutor, InspectGitInputSchema } from "./executor.js";
import { verifyGithubToken } from "./github.js";
import { handleError } from "./route-helpers.js";

const CreateGitCredentialBodySchema = z.object({
  label: z.string().trim().max(80).optional(),
  token: z.string().trim().min(1, "GitHub token is required.").max(512),
  isDefault: z.boolean().optional(),
});

export interface GitRoutesDeps {
  executor: AppExecutor;
  store: RegistryStore;
  transportOptions: TransportContextOptions;
  assertSameOriginPost: (c: Context) => Response | null;
  options: Pick<VpsAgentAppOptions, "githubApiBaseUrl" | "githubFetchFn">;
}

/** Repositories and saved GitHub access. */
export function registerGitRoutes(
  app: Hono,
  { executor, store, transportOptions, assertSameOriginPost, options }: GitRoutesDeps,
): void {
  app.post("/api/git/inspect", async (c) => {
    try {
      const body = InspectGitInputSchema.parse(await c.req.json());
      const inspect = await executor.inspectGitRepo(body);
      return c.json({ inspect });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/git/credentials", (c) => {
    return c.json({ credentials: store.listGitCredentials() });
  });

  app.post("/api/git/credentials", async (c) => {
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

    let rawToken = "";
    try {
      const body = CreateGitCredentialBodySchema.parse(await c.req.json());
      rawToken = body.token;
      const verified = await verifyGithubToken(rawToken, {
        apiBaseUrl: options.githubApiBaseUrl,
        fetchFn: options.githubFetchFn,
      });
      const label =
        body.label?.trim() ||
        (verified.accountLogin
          ? `GitHub (@${verified.accountLogin})`
          : "GitHub Token");
      const record = store.createGitCredential({
        provider: "github",
        label,
        token: rawToken,
        accountLogin: verified.accountLogin,
        ...(body.isDefault !== undefined ? { isDefault: body.isDefault } : {}),
      });
      store.recordAudit({
        actor: "user",
        action: "git.credential_added",
        summary: `Connected GitHub access token "${record.label}" (${record.tokenHint})`,
        riskLevel: "medium",
      });
      return c.json(
        {
          credential: record,
          accountLogin: verified.accountLogin,
          accessibleRepoCount: verified.accessibleRepoCount,
          warning: verified.warning,
        },
        201,
      );
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error: scrubTokenFromText(error, rawToken) }, status);
    }
  });

  app.post("/api/git/credentials/:id/default", (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    const id = c.req.param("id");
    const updated = store.setDefaultGitCredential(id);
    if (!updated) {
      return c.json({ error: "GitHub access token not found." }, 404);
    }
    store.recordAudit({
      actor: "user",
      action: "git.credential_default_updated",
      summary: `Set "${updated.label}" (${updated.tokenHint}) as default GitHub token`,
      riskLevel: "low",
    });
    return c.json({ ok: true, credential: updated });
  });

  app.post("/api/git/credentials/:id/test", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    const id = c.req.param("id");
    const secret = store.getGitCredentialSecretForRuntime(id);
    if (!secret) {
      return c.json({ error: "GitHub access token not found." }, 404);
    }
    try {
      const verified = await verifyGithubToken(secret.token, {
        apiBaseUrl: options.githubApiBaseUrl,
        fetchFn: options.githubFetchFn,
      });
      store.touchGitCredentialLastUsed(id);
      if (
        verified.accountLogin &&
        verified.accountLogin !== secret.record.accountLogin
      ) {
        store.updateGitCredentialMeta(id, {
          accountLogin: verified.accountLogin,
        });
      }
      const latest = store.getGitCredential(id)!;
      return c.json({
        ok: true,
        credential: latest,
        accountLogin: verified.accountLogin,
        accessibleRepoCount: verified.accessibleRepoCount,
        warning: verified.warning,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json(
        { error: scrubTokenFromText(error, secret.token) },
        status,
      );
    }
  });

  app.delete("/api/git/credentials/:id", (c) => {
    const id = c.req.param("id");
    const existing = store.getGitCredential(id);
    if (!existing) {
      return c.json({ error: "GitHub access token not found." }, 404);
    }
    store.deleteGitCredential(id);
    store.recordAudit({
      actor: "user",
      action: "git.credential_deleted",
      summary: `Removed GitHub access token "${existing.label}" (${existing.tokenHint})`,
      riskLevel: "medium",
    });
    return c.json({ ok: true });
  });

  app.get("/api/git/repos", async (c) => {
    try {
      const credentialId = c.req.query("credentialId")?.trim() || undefined;
      const query = c.req.query("query")?.trim() || undefined;
      const rawLimit = Number.parseInt(c.req.query("limit") ?? "50", 10);
      const limit = Number.isFinite(rawLimit)
        ? Math.min(Math.max(rawLimit, 1), 100)
        : 50;
      const result = await executor.listGithubRepos({
        ...(credentialId ? { credentialId } : {}),
        ...(query ? { query } : {}),
        limit,
      });
      return c.json(result);
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });
}
