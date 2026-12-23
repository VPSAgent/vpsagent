import {
  SCHEDULE_HOUR_STEPS,
  SCHEDULE_MINUTE_STEPS,
  SCHEDULE_WEEKDAYS,
  TASK_LIMITS,
} from "@vpsagent/shared";
import type { McpToolAnnotations, McpToolDefinition } from "./mcp-tools.js";

export const TASK_TOOL_ANNOTATIONS: Record<string, McpToolAnnotations> = {
  list_app_tasks: {
    title: "List Scheduled Tasks",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  save_app_task: {
    title: "Add or Change a Scheduled Task",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  delete_app_task: {
    title: "Delete a Scheduled Task",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  run_app_task: {
    title: "Run a Scheduled Task Now",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
};

const slug = { type: "string", description: "App slug identifier" };
const taskId = { type: "string", description: "The taskId from list_app_tasks" };

export const TASK_TOOLS: McpToolDefinition[] = [
  {
    name: "list_app_tasks",
    description:
      "List the scheduled tasks of one app (commands that run inside it at set times), with their next run and last result. Pass taskId to get one task with its history and the last part of each run's output.",
    inputSchema: {
      type: "object",
      properties: { slug, taskId },
      required: ["slug"],
      additionalProperties: false,
    },
  },
  {
    name: "save_app_task",
    description: `Add a scheduled task to an app, or change one by passing its taskId (fields you leave out stay as they are). The command runs in the app's own container again and again without anyone watching, so most passes need the owner's approval for every change. Ask the owner for their time zone. Runs never overlap, missed runs are not caught up, and an app can have ${TASK_LIMITS.perApp} tasks.`,
    inputSchema: {
      type: "object",
      properties: {
        slug,
        taskId: {
          type: "string",
          description: "Leave out to add a new task",
        },
        name: {
          type: "string",
          maxLength: TASK_LIMITS.nameLength,
          description: "Short name, unique within the app",
        },
        command: {
          type: "string",
          maxLength: TASK_LIMITS.commandLength,
          description:
            "Shell command, run like exec_in_app. Read secrets from the app's environment variables; never write them here.",
        },
        schedule: {
          type: "object",
          description: `When it runs. One of: {kind:"minutes",every:${SCHEDULE_MINUTE_STEPS.join("|")}}, {kind:"hours",every:${SCHEDULE_HOUR_STEPS.join("|")}}, {kind:"daily",time:"08:00"}, {kind:"weekly",days:["mon"],time:"08:00"}, {kind:"monthly",day:1,time:"08:00"} (a day the month does not have becomes its last day), {kind:"cron",expression:"0 8 * * 1-5"}`,
          properties: {
            kind: {
              type: "string",
              enum: ["minutes", "hours", "daily", "weekly", "monthly", "cron"],
            },
            every: { type: "integer" },
            time: { type: "string", description: "HH:MM, 24-hour clock" },
            days: {
              type: "array",
              items: { type: "string", enum: [...SCHEDULE_WEEKDAYS] },
            },
            day: { type: "integer", minimum: 1, maximum: 31 },
            expression: { type: "string", description: "Five-part cron expression" },
          },
          required: ["kind"],
        },
        timeZone: {
          type: "string",
          description: "Time zone name such as Europe/Madrid or UTC. Needed for a new task.",
        },
        timeoutSeconds: {
          type: "integer",
          minimum: TASK_LIMITS.minTimeoutSeconds,
          maximum: TASK_LIMITS.maxTimeoutSeconds,
          default: TASK_LIMITS.defaultTimeoutSeconds,
          description: "The command is stopped after this long",
        },
        enabled: {
          type: "boolean",
          description: "False keeps the task but does not run it. New tasks are on.",
        },
      },
      required: ["slug"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_app_task",
    description: "Delete a scheduled task and its history.",
    inputSchema: {
      type: "object",
      properties: { slug, taskId },
      required: ["slug", "taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "run_app_task",
    description:
      "Run a saved task once, right now, without changing its schedule. Returns the result, or says that it is still running after a few seconds.",
    inputSchema: {
      type: "object",
      properties: { slug, taskId },
      required: ["slug", "taskId"],
      additionalProperties: false,
    },
  },
];
