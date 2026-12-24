import { TaskIdSchema, scrubSecretValuesFromText, validateAppSlug } from "@vpsagent/shared";
import { z } from "zod";
import { type TaskRequester, describeSave } from "./app-tasks.js";
import { type McpContext, type McpToolHandler, toolArguments } from "./mcp-context.js";
import { toolErr, toolOk } from "./mcp-results.js";

const TaskRefSchema = z.object({ slug: z.string(), taskId: TaskIdSchema });

/** The four tools for scheduled tasks. Every change goes through the approval gate. */
export function createTaskTools(context: McpContext): McpToolHandler {
  const { executor, checkSlugAccess, handleMutation } = context;

  return async ({ token, toolName, rawArgs }) => {
    const args = toolArguments(rawArgs);
    // Used when the pass may do this without asking, so the owner has not seen it.
    const requester: TaskRequester = {
      actor: "agent",
      tokenId: token.id,
      name: token.name,
      isApproved: false,
    };

    switch (toolName) {
      case "list_app_tasks": {
        const slug = validateAppSlug(String(args.slug ?? ""));
        const denied = checkSlugAccess(token, slug, toolName);
        if (denied) return denied;
        const taskId = args.taskId === undefined ? null : TaskIdSchema.parse(args.taskId);
        return toolOk(executor.tasks.listForAgent(slug, taskId));
      }

      case "save_app_task": {
        const { slug: rawSlug, taskId: rawTaskId, server: _server, ...fields } = args;
        const slug = validateAppSlug(String(rawSlug ?? ""));
        const denied = checkSlugAccess(token, slug, toolName);
        if (denied) return denied;
        const taskId = rawTaskId === undefined ? null : TaskIdSchema.parse(rawTaskId);
        const payload = executor.tasks.prepareSave(slug, taskId, fields);
        if (payload.changes.length === 0) {
          return toolErr("Nothing to change: the task already is like this.");
        }
        return handleMutation(token, {
          action: "save_task",
          targetSlug: slug,
          summary: describeSave(payload),
          payload,
          riskLevel: "medium",
          run: async () => {
            const task = executor.tasks.save(payload, requester);
            const secrets = context.store.getAppSecretValuesForScrubbing(slug);
            return {
              taskId: task.id,
              name: scrubSecretValuesFromText(task.name, secrets),
              enabled: task.enabled,
              scheduleText: task.scheduleText,
              nextRunAt: task.nextRunAt,
              nextRunText: task.nextRunText,
            };
          },
        });
      }

      case "delete_app_task":
      case "run_app_task": {
        const ref = TaskRefSchema.parse(args);
        const slug = validateAppSlug(ref.slug);
        const denied = checkSlugAccess(token, slug, toolName);
        if (denied) return denied;
        const payload = executor.tasks.prepareAction(slug, ref.taskId);
        const name = `the scheduled task "${payload.name}" of "${slug}"`;
        if (toolName === "delete_app_task") {
          return handleMutation(token, {
            action: "delete_task",
            targetSlug: slug,
            summary: `Delete ${name}`,
            payload,
            riskLevel: "medium",
            run: async () => {
              executor.tasks.delete(payload, requester);
              const secrets = context.store.getAppSecretValuesForScrubbing(slug);
              return { deleted: true, name: scrubSecretValuesFromText(payload.name, secrets) };
            },
          });
        }
        return handleMutation(token, {
          action: "run_task",
          targetSlug: slug,
          summary: `Run ${name} now`,
          payload,
          riskLevel: "medium",
          run: () => executor.tasks.runForAgent(payload, requester, context.deployGraceMs),
        });
      }

      default:
        return null;
    }
  };
}
