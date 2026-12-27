import {
  type AppRecord,
  type AppTask,
  type AppTaskRun,
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  type RuntimeTaskResult,
  TASK_LIMITS,
  type TaskRunResult,
  type TaskRunTrigger,
  isAsleep,
  nextRun,
  redactSecrets,
  scrubSecretValuesFromText,
} from "@vpsagent/shared";
import type { AppChangeLog, AppChangeMark } from "./app-changes.js";
import type { NotificationService } from "./notifications.js";
import { TaskAlerts } from "./task-alerts.js";

/** The clock is looked at at least this often, so a change of the server's clock is noticed. */
const MAX_SLEEP_MS = 60_000;
/** How often a run that has to wait is tried again. */
const RETRY_MS = 10_000;
/** A step back of the server's clock that is more than ordinary correction. */
const CLOCK_STEP_MS = 30_000;
/** After its time limit a command gets this long to end before the next run may start. */
const STOP_MARGIN_MS = 15_000;
/** When the whole server shuts down, apps stop just before VPSAgent is told to. */
const SHUTDOWN_GRACE_MS = 3_000;
/** For a run that first wakes its app: 1 minute to wait, 3 to start and 1 to answer, plus some. */
const WAKE_MARGIN_MS = 6 * 60_000;
const MAX_DETAIL_CHARS = 400;

export interface TaskRunnerOptions {
  store: RegistryStore;
  bridge: RuntimeBridge;
  changes: AppChangeLog;
  /** True while a build, restart, backup or other change of the app is going on. */
  isAppBusy: (slug: string) => boolean;
  /** Wakes a sleeping app. Resolves with why that did not work, or null. */
  wakeApp?: ((slug: string) => Promise<string | null>) | undefined;
  notifier?: Pick<NotificationService, "sendMessage"> | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

type Outcome = TaskRunResult | { status: "not_started"; reason: string };

/**
 * Runs tasks at their times. Rules that hold for every task:
 * - At most one run at a time; a run that is still going makes the next one skip.
 * - The next time is written down before the command starts, so a crash can
 *   lose one run but never repeat it.
 * - Nothing is caught up: after a pause at most one late run starts, and only
 *   within `TASK_LIMITS.lateStartMs`.
 */
export class TaskRunner {
  private readonly store: RegistryStore;
  private readonly bridge: RuntimeBridge;
  private readonly alerts: TaskAlerts;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Tasks that are due but cannot start yet, with the reason in plain words. */
  private readonly waiting = new Map<string, string>();
  /** Earliest timestamp to retry a task that failed to start on the bridge (avoids busy-looping). */
  private readonly retryAfter = new Map<string, number>();
  private readonly running = new Map<TaskRunTrigger, number>();
  private readonly settled = new Set<Promise<unknown>>();
  private timer: NodeJS.Timeout | null = null;
  private isScheduling = false;
  private isStopped = false;
  private lastTickAt = 0;

  constructor(private readonly options: TaskRunnerOptions) {
    this.store = options.store;
    this.bridge = options.bridge;
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.alerts = new TaskAlerts(options.store, options.notifier, this.now);
  }

  /** Call once when the server starts. With `schedule: false` tasks only run by hand. */
  start(options: { schedule: boolean }): void {
    this.isStopped = false;
    const now = this.now();
    this.store.tasks.interruptRunning(
      "VPSAgent was restarted while this was running, so how it ended is not known.",
      now,
    );
    if (!options.schedule) return;
    this.isScheduling = true;
    this.realign(now);
    this.tick();
  }

  stop(): void {
    this.isStopped = true;
    this.isScheduling = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Looks at the clock again soon, after a task was saved or a run ended. */
  wake(): void {
    if (this.isScheduling) this.arm(0);
  }

  /** Why a due task has not started yet, or null. */
  waitingReason(taskId: string): string | null {
    return this.waiting.get(taskId) ?? null;
  }

  /** Resolves when every command that is running now has been written down. For tests. */
  async whenIdle(): Promise<void> {
    while (this.settled.size > 0) await Promise.allSettled([...this.settled]);
  }

  private arm(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.tick();
      } catch (error) {
        console.error("[vpsagent-api] Scheduled tasks could not be checked:", describe(error));
        if (this.isScheduling) this.arm(MAX_SLEEP_MS);
      }
    }, delayMs);
    this.timer.unref();
  }

  /** Starts everything that is due and sets the alarm for the next task. */
  tick(): void {
    const now = this.now();
    if (now < this.lastTickAt - CLOCK_STEP_MS) this.realign(now);
    this.lastTickAt = now;

    const due = this.store.tasks.due(now);
    for (const id of this.waiting.keys()) {
      if (!due.some((task) => task.id === id)) this.waiting.delete(id);
    }
    for (const id of this.retryAfter.keys()) {
      if (!due.some((task) => task.id === id)) this.retryAfter.delete(id);
    }
    for (const { id, dueAt } of due) {
      try {
        this.startDue(id, dueAt, now);
      } catch (error) {
        // One task that cannot be read must not stop the others.
        console.error(`[vpsagent-api] Task ${id} could not start:`, describe(error));
        this.waiting.delete(id);
        this.retryAfter.delete(id);
        this.store.tasks.setNextRun(id, now + 60 * 60_000);
      }
    }

    if (!this.isScheduling) return;
    const next = this.store.tasks.nextDueAfter(now);
    const untilNext = next === null ? MAX_SLEEP_MS : next - now;
    let earliestRetry = MAX_SLEEP_MS;
    for (const retryAt of this.retryAfter.values()) {
      earliestRetry = Math.min(earliestRetry, Math.max(20, retryAt - now));
    }
    const longest = this.waiting.size > 0 ? Math.min(RETRY_MS, earliestRetry) : MAX_SLEEP_MS;
    this.arm(Math.max(20, Math.min(untilNext, longest)));
  }

  /**
   * Works out the next run of every task again. The stored time can be wrong
   * when the server's clock was, or when a country changed its clock rules.
   */
  private realign(now: number): void {
    for (const id of this.store.tasks.enabledIds()) {
      try {
        const task = this.store.tasks.get(id);
        if (!task) continue;
        const stored = task.nextRunAt === null ? null : Date.parse(task.nextRunAt);
        if (stored !== null && stored <= now) continue;
        const next = this.nextRunOf(task, now);
        if (next !== stored) this.store.tasks.setNextRun(id, next);
      } catch (error) {
        console.error(`[vpsagent-api] Task ${id} could not be read:`, describe(error));
      }
    }
  }

  private nextRunOf(task: AppTask, now: number): number | null {
    return nextRun(task.schedule, task.timeZone, new Date(now))?.getTime() ?? null;
  }

  private startDue(id: string, dueAt: number, now: number): void {
    const task = this.store.tasks.get(id);
    const app = task && this.store.getApp(task.slug);
    if (!task || !app) return;
    const next = this.nextRunOf(task, now);
    const skip = (detail: string) => {
      this.waiting.delete(id);
      this.retryAfter.delete(id);
      this.store.tasks.recordSkip(id, detail, now);
      this.store.tasks.setNextRun(id, next);
    };

    if (now - dueAt > TASK_LIMITS.lateStartMs) {
      const reason = this.waiting.get(id);
      return skip(
        reason
          ? `It could not start within ${TASK_LIMITS.lateStartMs / 60_000} minutes: ${reason}.`
          : "VPSAgent was not running at the time.",
      );
    }
    const retryAt = this.retryAfter.get(id);
    if (retryAt !== undefined && now < retryAt) {
      return;
    }
    if (this.store.tasks.isStillGoing(id, now)) {
      return skip("The run before it was still going, or may have been.");
    }
    if (app.status === "stopped" && !this.canWake(app)) return skip("The app was stopped.");
    if (this.options.isAppBusy(task.slug)) {
      this.waiting.set(id, "the app was being updated or backed up");
      return;
    }
    if ((this.running.get("schedule") ?? 0) >= TASK_LIMITS.runningAtOnce) {
      this.waiting.set(id, "other tasks were running");
      return;
    }
    this.waiting.delete(id);
    this.retryAfter.delete(id);
    this.store.tasks.setNextRun(id, next);
    this.begin(task, "schedule", (reason) => {
      // Nothing ran, so this time still counts, unless the task changed meanwhile.
      if (this.store.tasks.get(id)?.revision !== task.revision) return;
      this.store.tasks.setNextRun(id, dueAt);
      this.waiting.set(id, reason);
      this.retryAfter.set(id, this.now() + RETRY_MS);
    });
  }

  private canWake(app: AppRecord): boolean {
    return isAsleep(app) && this.options.wakeApp !== undefined;
  }

  /** Starts a task by hand. The run goes on after this returns. */
  runNow(task: AppTask): { run: AppTaskRun; finished: Promise<AppTaskRun | null> } {
    const now = this.now();
    if (this.store.tasks.isStillGoing(task.id, now)) {
      const safeName = scrubSecretValuesFromText(
        task.name,
        this.store.getAppSecretValuesForScrubbing(task.slug),
      );
      throw new RuntimeBridgeError(
        409,
        `The task "${safeName}" is still running, or may be. Wait until it is done.`,
      );
    }
    const app = this.store.getApp(task.slug);
    if (app?.status === "stopped" && !this.canWake(app)) {
      throw new RuntimeBridgeError(
        409,
        `The app "${task.slug}" is stopped. Start it first: a task runs inside its app.`,
      );
    }
    if (this.options.isAppBusy(task.slug)) {
      throw new RuntimeBridgeError(
        409,
        `The app "${task.slug}" is being updated or backed up. Try again in a moment.`,
      );
    }
    if ((this.running.get("manual") ?? 0) >= 1) {
      throw new RuntimeBridgeError(
        409,
        "Another task that was started by hand is still running. Wait until it is done.",
      );
    }
    return this.begin(task, "manual", null);
  }

  /** `onNotStarted`: null keeps a trace in the history instead of trying again. */
  private begin(
    task: AppTask,
    trigger: TaskRunTrigger,
    onNotStarted: ((reason: string) => void) | null,
  ): { run: AppTaskRun; finished: Promise<AppTaskRun | null> } {
    const startedAt = this.now();
    const app = this.store.getApp(task.slug);
    const mayRunUntil =
      startedAt +
      task.timeoutSeconds * 1000 +
      STOP_MARGIN_MS +
      (app?.sleep?.asleepSince ? WAKE_MARGIN_MS : 0);
    const run = this.store.tasks.startRun(task.id, trigger, startedAt, mayRunUntil);
    this.running.set(trigger, (this.running.get(trigger) ?? 0) + 1);

    const work = async (): Promise<AppTaskRun | null> => {
      let finished: AppTaskRun | null = null;
      try {
        const outcome = await this.execute(task, startedAt, mayRunUntil);
        // Left as "running" on purpose: the next start marks it as interrupted.
        if (!outcome) return null;
        if (outcome.status === "not_started") {
          if (onNotStarted) {
            this.store.tasks.forgetRun(run);
            onNotStarted(outcome.reason);
            return null;
          }
          finished = this.store.tasks.finishRun(run, {
            status: "skipped",
            finishedAt: this.now(),
            detail: `It could not start: ${outcome.reason}.`,
          });
        } else {
          finished = this.store.tasks.finishRun(run, outcome);
        }
      } finally {
        this.running.set(trigger, (this.running.get(trigger) ?? 1) - 1);
        this.wake();
      }
      if (finished) await this.alerts.afterRun(task, finished);
      return finished;
    };
    const finished = work().catch((error) => {
      if (!this.isStopped) {
        console.error(`[vpsagent-api] Task ${task.id} was not written down:`, describe(error));
      }
      return null;
    });
    this.settled.add(finished);
    void finished.then(() => this.settled.delete(finished));
    return { run, finished };
  }

  private async execute(
    task: AppTask,
    startedAt: number,
    mayRunUntil: number,
  ): Promise<Outcome | null> {
    const app = this.store.getApp(task.slug);
    // Also while it is only falling asleep.
    if (app?.sleep?.asleepSince && this.options.wakeApp) {
      const problem = await this.options.wakeApp(task.slug);
      if (this.isStopped) return null;
      if (problem) {
        return { status: "not_started", reason: "the app was asleep and could not be woken" };
      }
    }
    const secretsBefore = this.store.getAppSecretValuesForScrubbing(task.slug);
    const changesBefore = this.options.changes.mark(task.slug);
    let result: RuntimeTaskResult;
    try {
      if (!this.bridge.execTask) {
        throw new RuntimeBridgeError(501, "This Runtime Bridge cannot run scheduled tasks.");
      }
      result = await this.bridge.execTask({
        slug: task.slug,
        command: task.command,
        timeoutSeconds: task.timeoutSeconds,
      });
    } catch (error) {
      return outcomeOfError(error, this.now(), mayRunUntil);
    }

    // A key that was changed during the run can be in the output with either value.
    const secrets = [
      ...new Set([
        ...secretsBefore,
        ...this.store.getAppSecretValuesForScrubbing(task.slug),
      ]),
    ];
    const base = {
      finishedAt: this.now(),
      durationMs: Math.round(result.durationMs),
      exitCode: result.exitCode,
      ...storedOutput(result, secrets),
    };
    if (result.timedOut) {
      return {
        ...base,
        status: "failed",
        exitCode: null,
        detail: `It was stopped at its time limit of ${duration(task.timeoutSeconds)}.`,
      };
    }
    if (result.exitCode === 0) return { ...base, status: "succeeded" };

    if (this.wasInterrupted(task.slug, changesBefore, result.containerChanged)) {
      return {
        ...base,
        status: "interrupted",
        detail:
          "The app was updated, restarted or stopped while this was running. It runs again at its next time.",
      };
    }
    if (result.containerChanged) {
      await this.sleep(SHUTDOWN_GRACE_MS);
      if (this.isStopped) return null;
      return {
        ...base,
        status: "failed",
        detail:
          "The app itself stopped or restarted while this was running, for example because it used too much memory.",
      };
    }
    return { ...base, status: "failed", detail: exitCodeText(result.exitCode) };
  }

  /** Whether VPSAgent's own work on the app explains a command that ended badly. */
  private wasInterrupted(
    slug: string,
    before: AppChangeMark,
    containerChanged: boolean,
  ): boolean {
    const after = this.options.changes.mark(slug);
    if (after.restarts !== before.restarts) return true;
    // A backup leaves the app running, so on its own it does not excuse a
    // failure. Otherwise a task that fails during every nightly backup would
    // never be reported.
    return containerChanged && after.backups !== before.backups;
  }
}

function describe(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

function duration(seconds: number): string {
  if (seconds % 60 !== 0) return `${seconds} seconds`;
  return seconds === 60 ? "1 minute" : `${seconds / 60} minutes`;
}

function exitCodeText(exitCode: number): string {
  const meaning: Record<number, string> = {
    126: "the command was found but cannot be run",
    127: "the command was not found inside the app",
    137: "it was stopped from outside, often because the app ran out of memory",
  };
  const hint = meaning[exitCode];
  return `It ended with exit code ${exitCode}${hint ? `: ${hint}` : ""}.`;
}

/** What an error of the Runtime Bridge says about the command. */
export function outcomeOfError(
  error: unknown,
  now: number,
  mayRunUntil: number,
): Outcome {
  const status = error instanceof RuntimeBridgeError ? error.statusCode : 500;
  const message = describe(error);
  if (status === 423) {
    return { status: "not_started", reason: "the app or the server was busy" };
  }
  if (status === 503 && /\bconnect (?:ECONNREFUSED|ENOENT|EAGAIN)\b/.test(message)) {
    return {
      status: "not_started",
      reason: "the helper that runs commands on this server did not answer",
    };
  }
  if (status === 409) {
    return { status: "skipped", finishedAt: now, detail: "The app was not running." };
  }
  if (status === 501) {
    return {
      status: "failed",
      finishedAt: now,
      detail:
        "This server's Runtime Bridge needs a one-time update before tasks can run. Open Settings, then Updates.",
    };
  }
  if (status === 502 || status === 503 || status === 504) {
    return {
      status: "interrupted",
      finishedAt: now,
      detail:
        "The connection to the app was lost while this was running, so how it ended is not known.",
      mayRunUntil,
    };
  }
  return {
    status: "failed",
    finishedAt: now,
    detail: `It could not run: ${message}`.slice(0, MAX_DETAIL_CHARS),
  };
}

/**
 * The part of the output that is kept. The Runtime Bridge already removed
 * everything that looks like a secret; here the values of the app's own keys
 * go too, and only then is it cut.
 */
export function storedOutput(
  result: Pick<RuntimeTaskResult, "stdout" | "stderr" | "truncated">,
  secrets: readonly string[],
): { output: string | null; outputCut: boolean } {
  const longest = Math.max(0, ...secrets.map((secret) => secret.length));
  const clean = (text: string) => {
    const scrubbed = scrubSecretValuesFromText(text, secrets).trimEnd();
    // Where the start was cut off, a key could be cut in half and not be
    // recognised. Half a key can only be at the very start of a long text: the
    // Runtime Bridge cuts at 16 KB.
    const mayBeCut = result.truncated && scrubbed.length > TASK_LIMITS.outputChars / 2;
    return mayBeCut ? scrubbed.slice(longest) : scrubbed;
  };
  const stdout = clean(result.stdout);
  const stderr = clean(result.stderr);
  const max = TASK_LIMITS.outputChars;
  // Errors explain a failure best, so they always get at least half the room.
  const errorRoom = Math.max(Math.floor(max / 2), max - stdout.length - 1);
  const errors = stderr.slice(-errorRoom);
  const rest = stdout.slice(-Math.max(1, max - errors.length - 1));
  const output = [rest, errors].filter(Boolean).join("\n");
  return {
    output: output || null,
    outputCut:
      result.truncated ||
      rest.length < stdout.length ||
      errors.length < stderr.length,
  };
}
