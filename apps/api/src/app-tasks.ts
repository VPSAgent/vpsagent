import {
  type Actor,
  type AppTask,
  type AppTaskRun,
  type RegistryStore,
  RuntimeBridgeError,
  TASK_LIMITS,
  TaskChangeSchema,
  TaskConflictError,
  type TaskDefinition,
  TaskDefinitionSchema,
  TaskIdSchema,
  type TaskSchedule,
  describeScheduleInZone,
  formatRunTime,
  nextRun,
  nextRuns,
  scrubSecretValuesFromText,
  validateAppSlug,
} from "@vpsagent/shared";
import { z } from "zod";
import { TaskRunner, type TaskRunnerOptions } from "./task-runner.js";

/** Longest command text an AI gets back in a list. */
const MAX_AGENT_COMMAND_CHARS = 2_000;

/**
 * Exactly what will be saved. This is what an approval seals: the whole
 * resulting task, not only the change, so the owner approves the command that
 * will run and nothing can be added to it later.
 */
export const SaveTaskPayloadSchema = z.object({
  slug: z.string(),
  /** Null for a new task. */
  taskId: TaskIdSchema.nullable(),
  /** The version the change was made from. */
  revision: z.number().int().nullable(),
  task: TaskDefinitionSchema,
  /** For the owner's eyes: what is different, in plain words. */
  changes: z.array(z.string()),
  previousCommand: z.string().optional(),
});
export type SaveTaskPayload = z.infer<typeof SaveTaskPayloadSchema>;

/** Running or deleting a task, sealed together with the version that was looked at. */
export const TaskActionPayloadSchema = z.object({
  slug: z.string(),
  taskId: TaskIdSchema,
  revision: z.number().int(),
  name: z.string(),
  command: z.string(),
});
export type TaskActionPayload = z.infer<typeof TaskActionPayloadSchema>;

/** Who asks. `isApproved`: the owner looked at exactly this request and said yes. */
export interface TaskRequester {
  actor: Actor;
  tokenId: string | null;
  name: string;
  isApproved: boolean;
}
export const OWNER_REQUESTER: TaskRequester = {
  actor: "user",
  tokenId: null,
  name: "Owner",
  isApproved: true,
};

export interface TaskView extends AppTask {
  scheduleText: string;
  nextRunText: string | null;
  isRunning: boolean;
  /** Why a task that is due has not started yet. */
  waitingReason: string | null;
  /** Without its output, which only the history has. */
  lastRun: Omit<AppTaskRun, "output"> | null;
}

export function minutesText(seconds: number): string {
  if (seconds % 60 !== 0) return `${seconds} seconds`;
  return seconds === 60 ? "1 minute" : `${seconds / 60} minutes`;
}

/** Schedule, first run and time limit in one line, for the owner who approves a task. */
export function describeTaskTiming(task: TaskDefinition, now: Date): string {
  const next = task.enabled ? nextRun(task.schedule, task.timeZone, now) : null;
  return [
    `${describeScheduleInZone(task.schedule, task.timeZone)}.`,
    task.enabled
      ? next && `Next run: ${formatRunTime(next, task.timeZone)}.`
      : "Saved switched off: it does not run until it is switched on.",
    `Stopped if it takes longer than ${minutesText(task.timeoutSeconds)}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

export function describeSave(payload: SaveTaskPayload): string {
  const { task, slug, taskId, changes } = payload;
  const what = taskId
    ? `Change the scheduled task "${task.name}" of "${slug}" (${changes.join(", ")})`
    : `Add the scheduled task "${task.name}" to "${slug}"`;
  const state = task.enabled ? "" : ", switched off";
  return `${what}: ${describeScheduleInZone(task.schedule, task.timeZone)}${state}`;
}

function changesBetween(before: AppTask, after: TaskDefinition): string[] {
  const changes: string[] = [];
  if (before.name !== after.name) changes.push("name");
  if (before.command !== after.command) changes.push("command");
  if (JSON.stringify(before.schedule) !== JSON.stringify(after.schedule)) {
    changes.push("schedule");
  }
  if (before.timeZone !== after.timeZone) changes.push("time zone");
  if (before.timeoutSeconds !== after.timeoutSeconds) changes.push("time limit");
  if (before.enabled !== after.enabled) {
    changes.push(after.enabled ? "switched on" : "switched off");
  }
  return changes;
}

function withoutOutput({ output: _output, ...run }: AppTaskRun): Omit<AppTaskRun, "output"> {
  return run;
}

/** Changes that do not make a task do anything new. */
const HARMLESS_CHANGES = new Set(["name", "switched off"]);

/** Everything the dashboard, the AI tools and approved requests do with tasks. */
export class AppTasks {
  readonly runner: TaskRunner;
  private readonly store: RegistryStore;
  private readonly now: () => number;

  constructor(options: TaskRunnerOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.runner = new TaskRunner(options);
  }

  private requireApp(rawSlug: string): string {
    const slug = validateAppSlug(rawSlug);
    if (!this.store.getApp(slug)) {
      throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    }
    return slug;
  }

  /** A task is only ever found through its own app, so an app-locked pass stays inside it. */
  get(rawSlug: string, rawTaskId: string): AppTask {
    const slug = this.requireApp(rawSlug);
    const id = TaskIdSchema.safeParse(rawTaskId);
    const task = id.success ? this.store.tasks.get(id.data) : null;
    if (task?.slug !== slug) {
      throw new RuntimeBridgeError(404, `App "${slug}" has no such task. It may have been deleted.`);
    }
    return task;
  }

  private view(task: AppTask): TaskView {
    const last = this.store.tasks.lastRun(task.id);
    return {
      ...task,
      scheduleText: describeScheduleInZone(task.schedule, task.timeZone),
      nextRunText: task.nextRunAt
        ? formatRunTime(new Date(task.nextRunAt), task.timeZone)
        : null,
      isRunning: last?.status === "running",
      waitingReason: this.runner.waitingReason(task.id),
      lastRun: last && withoutOutput(last),
    };
  }

  list(rawSlug: string): TaskView[] {
    return this.store.tasks.list(this.requireApp(rawSlug)).map((task) => this.view(task));
  }

  runs(rawSlug: string, taskId: string): AppTaskRun[] {
    return this.store.tasks.runs(this.get(rawSlug, taskId).id);
  }

  /** What a schedule means, before it is saved. */
  preview(schedule: TaskSchedule, timeZone: string) {
    return {
      schedule,
      timeZone,
      scheduleText: describeScheduleInZone(schedule, timeZone),
      nextRuns: nextRuns(schedule, timeZone, new Date(this.now()), 3).map((run) => ({
        at: run.toISOString(),
        text: formatRunTime(run, timeZone),
      })),
    };
  }

  // -------------------------------------------------------------------------
  // Saving
  // -------------------------------------------------------------------------

  /** Checks a new task or a change, and returns exactly what would be saved. */
  prepareSave(
    rawSlug: string,
    taskId: string | null,
    fields: Record<string, unknown>,
    baseRevision?: number,
  ): SaveTaskPayload {
    const slug = this.requireApp(rawSlug);
    if (!taskId) {
      const task = TaskDefinitionSchema.parse(fields);
      this.orConflict(slug, () => this.store.tasks.assertCanCreate(slug, task.name));
      return { slug, taskId: null, revision: null, task, changes: ["new"] };
    }
    const current = this.get(slug, taskId);
    const change = TaskChangeSchema.parse(fields);
    const task: TaskDefinition = {
      name: change.name ?? current.name,
      command: change.command ?? current.command,
      schedule: change.schedule ?? current.schedule,
      timeZone: change.timeZone ?? current.timeZone,
      timeoutSeconds: change.timeoutSeconds ?? current.timeoutSeconds,
      enabled: change.enabled ?? current.enabled,
    };
    const revision = baseRevision ?? current.revision;
    this.orConflict(slug, () =>
      this.store.tasks.assertCanChange(current.id, revision, task.name),
    );
    const changes = changesBetween(current, task);
    return {
      slug,
      taskId: current.id,
      revision,
      task,
      changes,
      ...(changes.includes("command") ? { previousCommand: current.command } : {}),
    };
  }

  save(rawPayload: SaveTaskPayload, by: TaskRequester): TaskView {
    const { slug: rawSlug, taskId, revision, task } = SaveTaskPayloadSchema.parse(rawPayload);
    const slug = this.requireApp(rawSlug);
    const now = this.now();
    const next = task.enabled ? nextRun(task.schedule, task.timeZone, new Date(now)) : null;
    const saver = { tokenId: by.tokenId, name: by.name, reviewed: by.isApproved };
    const saved = this.orConflict(slug, () => {
      if (!taskId) return this.store.tasks.create(slug, task, saver, next, now);
      const current = this.get(slug, taskId);
      const changes = changesBetween(current, task);
      // Renaming a task or switching it off does not undo that the owner knows
      // its command, so it does not become the AI pass's task either.
      const isHarmless = changes.every((change) => HARMLESS_CHANGES.has(change));
      return this.store.tasks.update(
        current.id,
        revision ?? -1,
        task,
        isHarmless && !by.isApproved ? current.savedBy : saver,
        next,
        now,
      );
    });
    this.store.recordAudit({
      actor: by.actor,
      actorTokenId: by.tokenId,
      action: "save_task",
      targetSlug: slug,
      summary: `${taskId ? "Changed" : "Added"} the scheduled task "${task.name}" of "${slug}"${task.enabled ? "" : " (switched off)"}: ${describeScheduleInZone(task.schedule, task.timeZone)}`,
      riskLevel: "medium",
    });
    this.runner.wake();
    return this.view(saved);
  }

  // -------------------------------------------------------------------------
  // Running and deleting
  // -------------------------------------------------------------------------

  prepareAction(rawSlug: string, taskId: string): TaskActionPayload {
    const task = this.get(rawSlug, taskId);
    return {
      slug: task.slug,
      taskId: task.id,
      revision: task.revision,
      name: task.name,
      command: task.command,
    };
  }

  /** The task, if it is still the one that was looked at. */
  private sameAsBefore(rawPayload: TaskActionPayload): AppTask {
    const payload = TaskActionPayloadSchema.parse(rawPayload);
    const task = this.get(payload.slug, payload.taskId);
    if (task.revision !== payload.revision) {
      const safeName = scrubSecretValuesFromText(
        task.name,
        this.store.getAppSecretValuesForScrubbing(task.slug),
      );
      throw new RuntimeBridgeError(
        409,
        `The task "${safeName}" was changed in the meantime, so nothing was done. Look at it again first.`,
      );
    }
    return task;
  }

  delete(payload: TaskActionPayload, by: TaskRequester): void {
    const task = this.sameAsBefore(payload);
    this.store.tasks.delete(task.id);
    this.store.recordAudit({
      actor: by.actor,
      actorTokenId: by.tokenId,
      action: "delete_task",
      targetSlug: task.slug,
      summary: `Deleted the scheduled task "${task.name}" of "${task.slug}"`,
      riskLevel: "medium",
    });
  }

  runNow(payload: TaskActionPayload, by: TaskRequester) {
    const task = this.sameAsBefore(payload);
    const started = this.runner.runNow(task);
    this.store.recordAudit({
      actor: by.actor,
      actorTokenId: by.tokenId,
      action: "run_task",
      targetSlug: task.slug,
      summary: `Started the task "${task.name}" of "${task.slug}" by hand`,
      riskLevel: "medium",
    });
    return started;
  }

  /** Starts a task and waits a moment for a quick one to finish. */
  async runForAgent(payload: TaskActionPayload, by: TaskRequester, waitMs: number) {
    const { run, finished } = this.runNow(payload, by);
    const secrets = this.store.getAppSecretValuesForScrubbing(payload.slug);
    const safeName = scrubSecretValuesFromText(payload.name, secrets);
    const scrubRun = (r: AppTaskRun): AppTaskRun => ({
      ...r,
      ...(r.detail ? { detail: scrubSecretValuesFromText(r.detail, secrets) } : {}),
      ...(r.output ? { output: scrubSecretValuesFromText(r.output, secrets) } : {}),
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), waitMs);
    });
    const result = await Promise.race([finished, late]).finally(() => clearTimeout(timer));
    if (result === "late" || result === null) {
      return {
        ok: true,
        name: safeName,
        run: scrubRun(run),
        message:
          "The task was started and is still running. Look at its result with list_app_tasks and this taskId.",
      };
    }
    return { ok: result.status === "succeeded", name: safeName, run: scrubRun(result) };
  }

  // -------------------------------------------------------------------------
  // For AI tools
  // -------------------------------------------------------------------------

  /** Commands and names can hold passwords, so an AI only sees them redacted. */
  listForAgent(rawSlug: string, taskId: string | null) {
    const slug = this.requireApp(rawSlug);
    const secrets = this.store.getAppSecretValuesForScrubbing(slug);
    const scrubRun = (r: AppTaskRun): AppTaskRun => ({
      ...r,
      ...(r.detail ? { detail: scrubSecretValuesFromText(r.detail, secrets) } : {}),
      ...(r.output ? { output: scrubSecretValuesFromText(r.output, secrets) } : {}),
    });
    const tasks = taskId ? [this.view(this.get(slug, taskId))] : this.list(slug);
    return {
      slug,
      tasks: tasks.map((task) => {
        const command = scrubSecretValuesFromText(task.command, secrets);
        const shown = taskId ? command : command.slice(0, MAX_AGENT_COMMAND_CHARS);
        return {
          taskId: task.id,
          name: scrubSecretValuesFromText(task.name, secrets),
          command: shown,
          ...(shown !== task.command
            ? { note: "The command is shown shortened or with secrets removed. Do not save it back as it is." }
            : {}),
          schedule: task.schedule,
          scheduleText: task.scheduleText,
          timeZone: task.timeZone,
          timeoutSeconds: task.timeoutSeconds,
          enabled: task.enabled,
          offReason: task.offReason,
          nextRunAt: task.nextRunAt,
          nextRunText: task.nextRunText,
          waitingReason: task.waitingReason,
          savedBy: task.savedBy.name,
          lastRun: task.lastRun
            ? {
                ...task.lastRun,
                ...(task.lastRun.detail
                  ? { detail: scrubSecretValuesFromText(task.lastRun.detail, secrets) }
                  : {}),
              }
            : null,
        };
      }),
      ...(taskId ? { runs: this.store.tasks.runs(taskId).map(scrubRun) } : {}),
      limits: {
        tasksPerApp: TASK_LIMITS.perApp,
        shortestInterval: "1 minute",
        maxTimeoutSeconds: TASK_LIMITS.maxTimeoutSeconds,
      },
    };
  }

  private orConflict<T>(slug: string, work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (error instanceof TaskConflictError) {
        const secrets = this.store.getAppSecretValuesForScrubbing(slug);
        throw new RuntimeBridgeError(409, scrubSecretValuesFromText(error.message, secrets));
      }
      throw error;
    }
  }
}
