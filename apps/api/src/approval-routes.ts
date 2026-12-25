import type { RegistryStore } from "@vpsagent/shared";
import type { Hono } from "hono";
import { z } from "zod";
import { getOwnerApproval, listOwnerApprovals, needsFullReview } from "./approval-list.js";
import type { AppExecutor } from "./executor.js";
import { handleError } from "./route-helpers.js";

const DecisionBodySchema = z.object({
  note: z.string().max(400).optional(),
  async: z.boolean().optional(),
  expectedPayloadSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i, "Invalid payload checksum.")
    .optional(),
  /** The owner opened the full request, which lists shorten. */
  reviewedInFull: z.boolean().optional(),
});

export interface ApprovalRoutesDeps {
  store: RegistryStore;
  executor: AppExecutor;
}

/** Decisions about AI requests, and the activity log. */
export function registerApprovalRoutes(app: Hono, { store, executor }: ApprovalRoutesDeps): void {
  // Tab 3 — Approvals & History
  app.get("/api/approvals", (c) => {
    const rawStatus = c.req.query("status");
    const status =
      rawStatus &&
      ["pending", "approved", "rejected", "executed", "failed"].includes(
        rawStatus,
      )
        ? (rawStatus as
            | "pending"
            | "approved"
            | "rejected"
            | "executed"
            | "failed")
        : undefined;
    return c.json(listOwnerApprovals(store, status));
  });

  /** The full request, because lists cut long commands and files. */
  app.get("/api/approvals/:id", (c) => {
    const approval = getOwnerApproval(store, c.req.param("id"));
    return approval
      ? c.json({ approval })
      : c.json({ error: "Approval request not found." }, 404);
  });

  app.post("/api/approvals/:id/approve", async (c) => {
    try {
      const id = c.req.param("id");
      let note: string | undefined;
      let asyncDeploy = c.req.query("async") === "true";
      let expectedPayloadSha256: string | undefined;
      let reviewedInFull = false;
      const rawBody = await c.req.text();
      if (rawBody.trim().length > 0) {
        let jsonBody: unknown;
        try {
          jsonBody = JSON.parse(rawBody);
        } catch {
          return c.json({ error: "Invalid JSON body." }, 400);
        }
        const parsed = DecisionBodySchema.parse(jsonBody);
        note = parsed.note;
        if (parsed.async) {
          asyncDeploy = true;
        }
        expectedPayloadSha256 = parsed.expectedPayloadSha256;
        reviewedInFull = parsed.reviewedInFull === true;
      }
      if (!expectedPayloadSha256 && needsFullReview(store, id, reviewedInFull)) {
        return c.json(
          {
            code: "full_review_required",
            error:
              "This request is longer than the list shows. Open the full request before you approve it. Nothing was changed.",
          },
          409,
        );
      }

      const decided = store.decideApproval(
        id,
        "approved",
        "owner",
        note,
        expectedPayloadSha256 ? { expectedPayloadSha256 } : undefined,
      );
      if (!decided) {
        return c.json({ error: "Approval request not found." }, 404);
      }

      store.recordAudit({
        actor: "user",
        actorTokenId: decided.tokenId,
        action: "approval.approved",
        targetSlug: decided.targetSlug,
        summary: `Approved ${decided.action} (${decided.id}) requested by ${decided.requestedBy}`,
        riskLevel: decided.riskLevel,
      });

      const execution = await executor.executeApprovedRequest(id, {
        asyncDeploy,
        ...(expectedPayloadSha256 ? { expectedPayloadSha256 } : {}),
      });
      const finalRecord = store.getApproval(id);
      return c.json(
        {
          ok: execution.ok,
          approval: finalRecord,
          summary: execution.summary,
          ...(execution.deployment ? { deployment: execution.deployment } : {}),
          ...(execution.ok ? {} : { error: execution.summary }),
        },
        execution.ok ? 200 : 502,
      );
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/approvals/:id/reject", async (c) => {
    try {
      const id = c.req.param("id");
      let note: string | undefined;
      try {
        const parsed = DecisionBodySchema.parse(await c.req.json());
        note = parsed.note;
      } catch {
        // Optional body
      }

      const decided = store.decideApproval(id, "rejected", "owner", note);
      if (!decided) {
        return c.json({ error: "Approval request not found." }, 404);
      }
      store.recordAudit({
        actor: "user",
        actorTokenId: decided.tokenId,
        action: "approval.rejected",
        targetSlug: decided.targetSlug,
        summary: `Rejected ${decided.action} (${decided.id}) requested by ${decided.requestedBy}`,
        riskLevel: "low",
      });
      return c.json({ ok: true, approval: decided });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/audit", (c) => {
    const query = c.req.query("query")?.trim() || undefined;
    const targetSlug = c.req.query("targetSlug")?.trim() || undefined;
    const rawLimit = Number.parseInt(c.req.query("limit") ?? "100", 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 500)
      : 100;
    const events = store.listAuditEvents({
      limit,
      ...(query ? { query } : {}),
      ...(targetSlug ? { targetSlug } : {}),
    });
    return c.json({ events });
  });
}
