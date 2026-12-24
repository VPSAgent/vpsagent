import { z } from "zod";
import { TaskScheduleSchema, TimeZoneSchema } from "./schedule.js";

/**
 * Scheduled tasks: a command that runs inside one app at set times. This file
 * holds the shapes and the limits; task-store.ts keeps them, schedule.ts says
 * when they run, and the Control API runs them.
 */

export const TASK_LIMITS = {
  /** Tasks per app. */
  perApp: 10,
  nameLength: 60,
  /** The same limit as a command an AI runs once. */
  commandLength: 8000,
  minTimeoutSeconds: 5,
  defaultTimeoutSeconds: 5 * 60,
  maxTimeoutSeconds: 30 * 60,
  /** Scheduled commands running at the same time on one server. */
  runningAtOnce: 2,
  /** Kept per task: the newest runs, and the newest failures among older ones. */
  keptRuns: 20,
  keptFailures: 3,
  outputChars: 4000,
  /** A run that could not start on time may still start this much later. */
  lateStartMs: 15 * 60_000,
} as const;

const TaskNameSchema = z
  .string()
  .max(200)
  .transform((name) => name.replace(/\s+/g, " ").trim())
  .pipe(
    z
      .string()
      .min(1, "Give the task a name.")
      .max(
        TASK_LIMITS.nameLength,
        `Keep the name under ${TASK_LIMITS.nameLength} characters.`,
      )
      .regex(/^\P{C}+$/u, "The name has characters that cannot be shown."),
  );

const TaskCommandSchema = z
  .string()
  .max(
    TASK_LIMITS.commandLength,
    `Keep the command under ${TASK_LIMITS.commandLength} characters. Put longer work in a script inside the app.`,
  )
  .transform((command) => command.trim())
  .pipe(
    z
      .string()
      .min(1, "Write the command to run.")
      .refine((command) => !command.includes("\0"), {
        message: "The command has characters that cannot be used.",
      }),
  );

const TaskTimeoutSchema = z
  .number()
  .int()
  .min(TASK_LIMITS.minTimeoutSeconds)
  .max(
    TASK_LIMITS.maxTimeoutSeconds,
    `A task may run for ${TASK_LIMITS.maxTimeoutSeconds / 60} minutes at most.`,
  );

export const TaskDefinitionSchema = z
  .object({
    name: TaskNameSchema,
    command: TaskCommandSchema,
    schedule: TaskScheduleSchema,
    timeZone: TimeZoneSchema,
    timeoutSeconds: TaskTimeoutSchema.default(TASK_LIMITS.defaultTimeoutSeconds),
    enabled: z.boolean().default(true),
  })
  .strict();
export type TaskDefinition = z.infer<typeof TaskDefinitionSchema>;

/** A change to an existing task: only the fields that are present change. */
export const TaskChangeSchema = z
  .object({
    name: TaskNameSchema.optional(),
    command: TaskCommandSchema.optional(),
    schedule: TaskScheduleSchema.optional(),
    timeZone: TimeZoneSchema.optional(),
    timeoutSeconds: TaskTimeoutSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
export type TaskChange = z.infer<typeof TaskChangeSchema>;

export const TaskIdSchema = z
  .string()
  .regex(/^task_[a-f0-9]{16}$/, "That is not a task ID.");

/** Who saved a task last. */
export interface TaskSaver {
  /** The AI pass that asked for it, or null when the owner saved it. */
  tokenId: string | null;
  name: string;
  /** The owner saved or approved exactly this command, schedule and time limit. */
  reviewed: boolean;
}

export interface AppTask extends TaskDefinition {
  id: string;
  slug: string;
  /** Why VPSAgent switched the task off by itself. */
  offReason: string | null;
  /** Goes up with every change, so an older copy can never overwrite a newer one. */
  revision: number;
  savedBy: TaskSaver;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TaskRunTrigger = "schedule" | "manual";
/**
 * - skipped: the command never started.
 * - interrupted: it started, but how it ended says nothing about the command
 *   (the app was rebuilt under it, or VPSAgent restarted).
 */
export type TaskRunStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "skipped"
  | "interrupted";

export interface AppTaskRun {
  id: number;
  taskId: string;
  trigger: TaskRunTrigger;
  status: TaskRunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  exitCode: number | null;
  /** One plain sentence: why it failed, was skipped or was interrupted. */
  detail: string | null;
  /** The last part of what the command wrote, redacted before it was stored. */
  output: string | null;
  outputCut: boolean;
  /** How many skips in a row this row stands for. */
  repeatCount: number;
}

export interface TaskRunResult {
  status: Exclude<TaskRunStatus, "running">;
  finishedAt: number;
  durationMs?: number | null;
  exitCode?: number | null;
  detail?: string | null;
  output?: string | null;
  outputCut?: boolean;
  /** The command may still be going inside the app until this moment. */
  mayRunUntil?: number | null;
}
