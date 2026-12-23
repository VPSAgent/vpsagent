import {
  TASK_LIMITS,
  TaskScheduleSchema,
  TimeZoneSchema,
} from "@vpsagent/shared";
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type AppTasks, OWNER_REQUESTER } from "./app-tasks.js";

const PreviewBodySchema = z
  .object({ schedule: TaskScheduleSchema, timeZone: TimeZoneSchema })
  .strict();
const FieldsSchema = z.record(z.string(), z.unknown());

export interface TaskRouteDeps {
  tasks: AppTasks;
  handleError: (err: unknown) => { status: ContentfulStatusCode; error: string };
}

/** The Tasks section of an app. Behind the same owner session and CSRF checks as the rest of `/api/apps`. */
export function registerTaskRoutes(app: Hono, { tasks, handleError }: TaskRouteDeps): void {
  const guard = async (c: Context, work: () => Promise<Response> | Response) => {
    try {
      return await work();
    } catch (err) {
      if (err instanceof z.ZodError) {
        // The messages are written for the owner, so they stand on their own.
        return c.json({ error: err.issues[0]?.message ?? "Check what you filled in." }, 400);
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  };
  const fieldsOf = async (c: Context) => FieldsSchema.parse(await c.req.json().catch(() => null));

  app.get("/api/apps/:slug/tasks", (c) =>
    guard(c, () =>
      c.json({
        tasks: tasks.list(c.req.param("slug")),
        limits: {
          perApp: TASK_LIMITS.perApp,
          maxTimeoutSeconds: TASK_LIMITS.maxTimeoutSeconds,
        },
      }),
    ),
  );

  app.post("/api/apps/:slug/tasks", (c) =>
    guard(c, async () => {
      const payload = tasks.prepareSave(c.req.param("slug"), null, await fieldsOf(c));
      return c.json({ task: tasks.save(payload, OWNER_REQUESTER) }, 201);
    }),
  );

  /** What a schedule means and when it runs next, while the owner is still choosing it. */
  app.post("/api/apps/:slug/tasks/check", (c) =>
    guard(c, async () => {
      const { schedule, timeZone } = PreviewBodySchema.parse(await fieldsOf(c));
      return c.json({ preview: tasks.preview(schedule, timeZone) });
    }),
  );

  /** `revision` says which version the owner was looking at. */
  app.patch("/api/apps/:slug/tasks/:id", (c) =>
    guard(c, async () => {
      const { revision, ...fields } = await fieldsOf(c);
      const base = z.number().int().optional().parse(revision);
      const payload = tasks.prepareSave(
        c.req.param("slug"),
        c.req.param("id"),
        fields,
        base,
      );
      return c.json({ task: tasks.save(payload, OWNER_REQUESTER) });
    }),
  );

  app.delete("/api/apps/:slug/tasks/:id", (c) =>
    guard(c, () => {
      tasks.delete(tasks.prepareAction(c.req.param("slug"), c.req.param("id")), OWNER_REQUESTER);
      return c.json({ ok: true });
    }),
  );

  app.post("/api/apps/:slug/tasks/:id/run", (c) =>
    guard(c, () => {
      const payload = tasks.prepareAction(c.req.param("slug"), c.req.param("id"));
      return c.json({ run: tasks.runNow(payload, OWNER_REQUESTER).run });
    }),
  );

  app.get("/api/apps/:slug/tasks/:id/runs", (c) =>
    guard(c, () => c.json({ runs: tasks.runs(c.req.param("slug"), c.req.param("id")) })),
  );
}
