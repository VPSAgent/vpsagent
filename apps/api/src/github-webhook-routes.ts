import crypto from "node:crypto";
import { type RegistryStore, validateAppSlug } from "@vpsagent/shared";
import type { Hono } from "hono";
import { assertSecureTransport, type TransportContextOptions } from "./auth.js";
import type { AppExecutor } from "./executor.js";
import { readBoundedBody } from "./http-body.js";
import { handleError, MAX_GITHUB_WEBHOOK_BYTES } from "./route-helpers.js";

const WEBHOOK_RATE_WINDOW_MS = 60_000;

const WEBHOOK_MAX_REQUESTS_PER_WINDOW = 10;

export interface GithubWebhookRoutesDeps {
  transportOptions: TransportContextOptions;
  store: RegistryStore;
  webhookHitsBySlug: Map<string, number[]>;
  executor: AppExecutor;
}

/** Receives pushes from GitHub. Public, and trusted only with a valid HMAC signature. */
export function registerGithubWebhookRoutes(
  app: Hono,
  { transportOptions, store, webhookHitsBySlug, executor }: GithubWebhookRoutesDeps,
): void {
  app.post("/api/webhooks/github/:slug", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }

    let slug: string;
    try {
      slug = validateAppSlug(c.req.param("slug"));
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Invalid app slug." },
        400,
      );
    }

    const appRecord = store.getApp(slug);
    const webhookSecret = appRecord
      ? store.getAppWebhookSecretForRuntime(slug)
      : null;
    if (
      !appRecord ||
      appRecord.sourceType !== "git" ||
      !appRecord.webhookEnabled ||
      !webhookSecret
    ) {
      return c.json(
        { error: "GitHub push webhook is not enabled for this app." },
        404,
      );
    }

    const rawBuffer = await readBoundedBody(
      c.req.raw,
      MAX_GITHUB_WEBHOOK_BYTES,
    );
    if (!rawBuffer) {
      return c.json({ error: "Webhook payload too large." }, 413);
    }

    const freshApp = store.getApp(slug);
    const freshWebhookSecret = freshApp
      ? store.getAppWebhookSecretForRuntime(slug)
      : null;
    if (
      !freshApp ||
      freshApp.sourceType !== "git" ||
      !freshApp.webhookEnabled ||
      !freshWebhookSecret
    ) {
      return c.json(
        { error: "GitHub push webhook is not enabled for this app." },
        404,
      );
    }

    const sigHeader = (c.req.header("x-hub-signature-256") ?? "").trim().toLowerCase();
    const expectedSig = `sha256=${crypto
      .createHmac("sha256", freshWebhookSecret)
      .update(rawBuffer)
      .digest("hex")}`;
    const sigBuf = Buffer.from(sigHeader, "utf8");
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    if (
      !sigHeader.startsWith("sha256=") ||
      sigBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(sigBuf, expectedBuf)
    ) {
      return c.json({ error: "Invalid webhook signature." }, 401);
    }

    const now = Date.now();
    const recentHits = (webhookHitsBySlug.get(slug) ?? []).filter(
      (ts) => now - ts < WEBHOOK_RATE_WINDOW_MS,
    );
    // Prune stale entries so deleted apps never leak map keys.
    if (recentHits.length === 0) {
      webhookHitsBySlug.delete(slug);
    }
    if (recentHits.length >= WEBHOOK_MAX_REQUESTS_PER_WINDOW) {
      webhookHitsBySlug.set(slug, recentHits);
      return c.json(
        { error: "Too many webhook deliveries for this app. Try again shortly." },
        429,
      );
    }
    recentHits.push(now);
    webhookHitsBySlug.set(slug, recentHits);

    const eventType = (c.req.header("x-github-event") ?? "").trim().toLowerCase();
    if (eventType === "ping") {
      return c.json({ ok: true, event: "ping", slug });
    }
    if (eventType !== "push") {
      return c.json({
        ok: true,
        ignored: true,
        reason: `Ignored GitHub event "${eventType || "unknown"}".`,
      });
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBuffer.toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: "Webhook payload must be a JSON object." }, 400);
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON webhook payload." }, 400);
    }

    if (payload.deleted === true) {
      return c.json({
        ok: true,
        ignored: true,
        reason: "Branch deletion event ignored.",
      });
    }

    const ref = typeof payload.ref === "string" ? payload.ref : "";
    if (!ref.startsWith("refs/heads/")) {
      return c.json({
        ok: true,
        ignored: true,
        reason: "Non-branch push ref ignored.",
      });
    }

    const pushedBranch = ref.slice("refs/heads/".length);
    const repoObj =
      payload.repository && typeof payload.repository === "object"
        ? (payload.repository as { default_branch?: unknown })
        : null;
    const defaultBranch =
      typeof repoObj?.default_branch === "string" && repoObj.default_branch.trim()
        ? repoObj.default_branch.trim()
        : "main";
    const targetBranch = freshApp.gitBranch || defaultBranch;

    if (pushedBranch !== targetBranch) {
      return c.json({
        ok: true,
        ignored: true,
        reason: `Push was to "${pushedBranch}", watching "${targetBranch}".`,
      });
    }

    store.touchAppWebhookTriggered(slug);
    store.recordAudit({
      actor: "system",
      action: "webhook.push_deploy",
      targetSlug: slug,
      summary: `GitHub push to "${pushedBranch}" triggered automatic rebuild for "${slug}"`,
      riskLevel: "medium",
    });

    try {
      const queuedRes = await executor.queueOrStartWebhookRebuild(slug);
      return c.json(
        {
          ok: true,
          triggered: queuedRes.triggered,
          queued: queuedRes.queued,
          ...(queuedRes.deploymentId
            ? { deploymentId: queuedRes.deploymentId }
            : {}),
          ...(queuedRes.reason ? { reason: queuedRes.reason } : {}),
          branch: pushedBranch,
        },
        202,
      );
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });
}
