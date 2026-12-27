import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { TaskScheduleSchema } from "./schedule.js";
import { type StatementCache, createStatementCache } from "./sqlite-helpers.js";
import {
  TASK_LIMITS,
  type AppTask,
  type AppTaskRun,
  type TaskDefinition,
  type TaskRunResult,
  type TaskRunStatus,
  type TaskRunTrigger,
  type TaskSaver,
} from "./tasks.js";

/** A task that was changed, removed or used in a way that no longer fits. */
export class TaskConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskConflictError";
  }
}

export interface TaskValueCipher {
  encrypt(value: string): string;
  decrypt(stored: string): string;
}

/** What the alert for a failing task still has to remember. */
export interface TaskAlertState {
  /** The owner was told that the task fails, and not yet that it works again. */
  told: boolean;
  toldAt: number | null;
}

type Row = Record<string, string | number | bigint | null | Uint8Array>;

function iso(value: unknown): string | null {
  return value === null || value === undefined
    ? null
    : new Date(Number(value)).toISOString();
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/**
 * Tasks and their history. Commands are encrypted like app keys, because
 * people put passwords in them. Deleting an app removes both through the
 * foreign keys.
 */
export class TaskStore {
  private readonly stmt: StatementCache;

  constructor(
    db: DatabaseSync,
    private readonly cipher: TaskValueCipher,
  ) {
    this.stmt = createStatementCache(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_tasks (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL REFERENCES apps(slug) ON DELETE CASCADE,
        name TEXT NOT NULL,
        command_enc TEXT NOT NULL,
        schedule_json TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        timeout_seconds INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        off_reason TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        saved_by_token_id TEXT,
        saved_by_name TEXT NOT NULL,
        reviewed INTEGER NOT NULL,
        next_run_at INTEGER,
        alert_told INTEGER NOT NULL DEFAULT 0,
        alert_told_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_app_tasks_slug ON app_tasks (slug);
      CREATE TABLE IF NOT EXISTS app_task_runs (
        id INTEGER PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES app_tasks(id) ON DELETE CASCADE,
        trigger_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        duration_ms INTEGER,
        exit_code INTEGER,
        detail TEXT,
        output TEXT,
        output_cut INTEGER NOT NULL DEFAULT 0,
        repeat_count INTEGER NOT NULL DEFAULT 1,
        may_run_until INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_app_task_runs_task
        ON app_task_runs (task_id, id);
      CREATE INDEX IF NOT EXISTS idx_app_tasks_enabled_next
        ON app_tasks (enabled, next_run_at, id) WHERE enabled = 1;
      CREATE INDEX IF NOT EXISTS idx_app_tasks_unreviewed
        ON app_tasks (saved_by_token_id) WHERE reviewed = 0 AND enabled = 1;
      CREATE INDEX IF NOT EXISTS idx_app_task_runs_running
        ON app_task_runs (status) WHERE status = 'running';
    `);
  }

  private mapTask(row: Row): AppTask {
    return {
      id: String(row.id),
      slug: String(row.slug),
      name: String(row.name),
      command: this.cipher.decrypt(String(row.command_enc)),
      schedule: TaskScheduleSchema.parse(JSON.parse(String(row.schedule_json))),
      timeZone: String(row.time_zone),
      timeoutSeconds: Number(row.timeout_seconds),
      enabled: row.enabled === 1,
      offReason: text(row.off_reason),
      revision: Number(row.revision),
      savedBy: {
        tokenId: text(row.saved_by_token_id),
        name: String(row.saved_by_name),
        reviewed: row.reviewed === 1,
      },
      nextRunAt: iso(row.next_run_at),
      createdAt: iso(row.created_at)!,
      updatedAt: iso(row.updated_at)!,
    };
  }

  private mapRun(row: Row): AppTaskRun {
    return {
      id: Number(row.id),
      taskId: String(row.task_id),
      trigger: String(row.trigger_kind) as TaskRunTrigger,
      status: String(row.status) as TaskRunStatus,
      startedAt: iso(row.started_at)!,
      finishedAt: iso(row.finished_at),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      exitCode: row.exit_code === null ? null : Number(row.exit_code),
      detail: text(row.detail),
      output: text(row.output),
      outputCut: row.output_cut === 1,
      repeatCount: Number(row.repeat_count),
    };
  }

  list(slug: string): AppTask[] {
    return this.stmt("SELECT * FROM app_tasks WHERE slug = ? ORDER BY created_at, id")
      .all(slug)
      .map((row) => this.mapTask(row as Row));
  }

  get(id: string): AppTask | null {
    const row = this.stmt("SELECT * FROM app_tasks WHERE id = ?").get(id);
    return row ? this.mapTask(row as Row) : null;
  }

  private assertNameIsFree(slug: string, name: string, exceptId: string | null) {
    const taken = this.stmt("SELECT id, name FROM app_tasks WHERE slug = ?")
      .all(slug)
      .some(
        (row) =>
          row.id !== exceptId &&
          String(row.name).toLowerCase() === name.toLowerCase(),
      );
    if (taken) {
      throw new TaskConflictError(
        `This app already has a task named "${name}". Change that one, or choose another name.`,
      );
    }
  }

  /** Checks that are worth making before asking the owner to approve a new task. */
  assertCanCreate(slug: string, name: string): void {
    const { count } = this.stmt(
      "SELECT COUNT(*) AS count FROM app_tasks WHERE slug = ?",
    ).get(slug) as { count: number };
    if (count >= TASK_LIMITS.perApp) {
      throw new TaskConflictError(
        `This app already has ${TASK_LIMITS.perApp} tasks, which is the most one app can have. Delete one first.`,
      );
    }
    this.assertNameIsFree(slug, name, null);
  }

  /** Checks a change against the task as it is now, and returns it. */
  assertCanChange(id: string, revision: number, name: string): AppTask {
    const current = this.get(id);
    if (!current) throw new TaskConflictError("This task was deleted.");
    if (current.revision !== revision) {
      throw new TaskConflictError(
        `The task "${current.name}" was changed in the meantime, so nothing was saved. Look at it again and repeat your change.`,
      );
    }
    this.assertNameIsFree(current.slug, name, id);
    return current;
  }

  create(
    slug: string,
    definition: TaskDefinition,
    savedBy: TaskSaver,
    nextRunAt: Date | null,
    now: number,
  ): AppTask {
    this.assertCanCreate(slug, definition.name);
    const id = `task_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    this.stmt(
      `INSERT INTO app_tasks (id, slug, name, command_enc, schedule_json,
         time_zone, timeout_seconds, enabled, saved_by_token_id, saved_by_name,
         reviewed, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      slug,
      definition.name,
      this.cipher.encrypt(definition.command),
      JSON.stringify(definition.schedule),
      definition.timeZone,
      definition.timeoutSeconds,
      Number(definition.enabled),
      savedBy.tokenId,
      savedBy.name,
      Number(savedBy.reviewed),
      definition.enabled ? (nextRunAt?.getTime() ?? null) : null,
      now,
      now,
    );
    return this.get(id)!;
  }

  update(
    id: string,
    revision: number,
    definition: TaskDefinition,
    savedBy: TaskSaver,
    nextRunAt: Date | null,
    now: number,
  ): AppTask {
    this.assertCanChange(id, revision, definition.name);
    this.stmt(
      `UPDATE app_tasks SET name = ?, command_enc = ?, schedule_json = ?,
         time_zone = ?, timeout_seconds = ?, enabled = ?, off_reason = NULL,
         revision = revision + 1, saved_by_token_id = ?, saved_by_name = ?,
         reviewed = ?, next_run_at = ?, updated_at = ?
       WHERE id = ? AND revision = ?`,
    ).run(
      definition.name,
      this.cipher.encrypt(definition.command),
      JSON.stringify(definition.schedule),
      definition.timeZone,
      definition.timeoutSeconds,
      Number(definition.enabled),
      savedBy.tokenId,
      savedBy.name,
      Number(savedBy.reviewed),
      definition.enabled ? (nextRunAt?.getTime() ?? null) : null,
      now,
      id,
      revision,
    );
    return this.get(id)!;
  }

  delete(id: string): boolean {
    // Deleting a task does not end its run, so the app may not fall asleep before that is over.
    this.stmt(
      `UPDATE app_sleep SET active_at = MAX(active_at, (
         SELECT COALESCE(MAX(r.may_run_until), 0) FROM app_task_runs r WHERE r.task_id = ?1
       )) WHERE slug = (SELECT slug FROM app_tasks WHERE id = ?1)`,
    ).run(id);
    return (
      Number(this.stmt("DELETE FROM app_tasks WHERE id = ?").run(id).changes) > 0
    );
  }

  /**
   * Switches off the tasks that an AI pass saved and the owner never looked
   * at. Called inside the transaction that revokes the pass.
   */
  switchOffUnreviewed(
    tokenId: string,
    reason: string,
    now: number,
  ): Array<{ id: string; slug: string; name: string }> {
    return this.stmt(
      `UPDATE app_tasks SET enabled = 0, next_run_at = NULL, off_reason = ?,
         revision = revision + 1, updated_at = ?
       WHERE saved_by_token_id = ? AND reviewed = 0 AND enabled = 1
       RETURNING id, slug, name`,
    )
      .all(reason, now, tokenId)
      .map((row) => ({
        id: String(row.id),
        slug: String(row.slug),
        name: String(row.name),
      }));
  }

  // -------------------------------------------------------------------------
  // The clock
  // -------------------------------------------------------------------------

  /** Enabled tasks whose time has come, the longest waiting first. */
  due(now: number): Array<{ id: string; dueAt: number }> {
    return this.stmt(
      `SELECT id, next_run_at FROM app_tasks
       WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at, id`,
    )
      .all(now)
      .map((row) => ({ id: String(row.id), dueAt: Number(row.next_run_at) }));
  }

  /** When the next enabled task after `now` is due. */
  nextDueAfter(now: number): number | null {
    const row = this.stmt(
      `SELECT MIN(next_run_at) AS next FROM app_tasks
       WHERE enabled = 1 AND next_run_at > ?`,
    ).get(now);
    return row?.next === null || row?.next === undefined ? null : Number(row.next);
  }

  enabledIds(): string[] {
    return this.stmt("SELECT id FROM app_tasks WHERE enabled = 1")
      .all()
      .map((row) => String(row.id));
  }

  setNextRun(id: string, nextRunAt: number | null): void {
    this.stmt(
      "UPDATE app_tasks SET next_run_at = ? WHERE id = ? AND enabled = 1",
    ).run(nextRunAt, id);
  }

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------

  /** Whether an earlier run is, or may still be, going inside the app. */
  isStillGoing(taskId: string, now: number): boolean {
    return Boolean(
      this.stmt(
        `SELECT 1 FROM app_task_runs
         WHERE task_id = ? AND (status = 'running' OR may_run_until > ?) LIMIT 1`,
      ).get(taskId, now),
    );
  }

  /** Whether a run may be going inside the app, or an enabled task is due before `until`. */
  keepsAppAwake(slug: string, now: number, until: number): boolean {
    return Boolean(
      this.stmt(
        `SELECT 1 FROM app_tasks t WHERE t.slug = ?1 AND (
           (t.enabled = 1 AND t.next_run_at <= ?3)
           OR EXISTS (SELECT 1 FROM app_task_runs r WHERE r.task_id = t.id
                      AND (r.status = 'running' OR r.may_run_until > ?2))
         ) LIMIT 1`,
      ).get(slug, now, until),
    );
  }

  startRun(
    taskId: string,
    trigger: TaskRunTrigger,
    now: number,
    mayRunUntil: number,
  ): AppTaskRun {
    const row = this.stmt(
      `INSERT INTO app_task_runs (task_id, trigger_kind, status, started_at, may_run_until)
       VALUES (?, ?, 'running', ?, ?) RETURNING *`,
    ).get(taskId, trigger, now, mayRunUntil);
    return this.mapRun(row as Row);
  }

  /** The command never started after all: the run leaves no trace. */
  forgetRun(run: AppTaskRun): void {
    this.stmt("DELETE FROM app_task_runs WHERE id = ? AND task_id = ?").run(
      run.id,
      run.taskId,
    );
  }

  /** Null when the task was deleted while the command was running. */
  finishRun(run: AppTaskRun, result: TaskRunResult): AppTaskRun | null {
    const row = this.stmt(
      `UPDATE app_task_runs SET status = ?, finished_at = ?, duration_ms = ?,
         exit_code = ?, detail = ?, output = ?, output_cut = ?, may_run_until = ?
       WHERE id = ? AND task_id = ? AND status = 'running' RETURNING *`,
    ).get(
      result.status,
      result.finishedAt,
      result.durationMs ?? null,
      result.exitCode ?? null,
      result.detail ?? null,
      result.output || null,
      Number(result.outputCut ?? false),
      result.mayRunUntil ?? null,
      run.id,
      run.taskId,
    );
    if (!row) return null;
    this.prune(run.taskId);
    return this.mapRun(row as Row);
  }

  /** Notes a run that did not start. The same reason in a row is one entry. */
  recordSkip(taskId: string, detail: string, now: number): void {
    const last = this.stmt(
      "SELECT id, status, detail FROM app_task_runs WHERE task_id = ? ORDER BY id DESC LIMIT 1",
    ).get(taskId);
    if (last?.status === "skipped" && last.detail === detail) {
      this.stmt(
        "UPDATE app_task_runs SET repeat_count = repeat_count + 1, finished_at = ? WHERE id = ?",
      ).run(now, last.id!);
      return;
    }
    this.stmt(
      `INSERT INTO app_task_runs (task_id, trigger_kind, status, started_at, finished_at, detail)
       VALUES (?, 'schedule', 'skipped', ?, ?, ?)`,
    ).run(taskId, now, now, detail);
    this.prune(taskId);
  }

  private prune(taskId: string): void {
    this.stmt(
      `DELETE FROM app_task_runs
       WHERE task_id = ?1 AND status <> 'running'
         AND id NOT IN (SELECT id FROM app_task_runs WHERE task_id = ?1
           ORDER BY id DESC LIMIT ${TASK_LIMITS.keptRuns})
         AND id NOT IN (SELECT id FROM app_task_runs
           WHERE task_id = ?1 AND status = 'failed'
           ORDER BY id DESC LIMIT ${TASK_LIMITS.keptFailures})`,
    ).run(taskId);
  }

  /** Newest first. */
  runs(taskId: string): AppTaskRun[] {
    return this.stmt("SELECT * FROM app_task_runs WHERE task_id = ? ORDER BY id DESC")
      .all(taskId)
      .map((row) => this.mapRun(row as Row));
  }

  getRun(taskId: string, runId: number): AppTaskRun | null {
    const row = this.stmt(
      "SELECT * FROM app_task_runs WHERE id = ? AND task_id = ?",
    ).get(runId, taskId);
    return row ? this.mapRun(row as Row) : null;
  }

  lastRun(taskId: string): AppTaskRun | null {
    const row = this.stmt(
      "SELECT * FROM app_task_runs WHERE task_id = ? ORDER BY id DESC LIMIT 1",
    ).get(taskId);
    return row ? this.mapRun(row as Row) : null;
  }

  /**
   * After a restart nobody is waiting for these commands any more. Each keeps
   * its own `may_run_until`, so the next run waits for the old one's time limit.
   */
  interruptRunning(detail: string, now: number): number {
    return Number(
      this.stmt(
        `UPDATE app_task_runs SET status = 'interrupted', finished_at = ?, detail = ?
         WHERE status = 'running'`,
      ).run(now, detail).changes,
    );
  }

  // -------------------------------------------------------------------------
  // Alerts
  // -------------------------------------------------------------------------

  alertState(taskId: string): TaskAlertState {
    const row = this.stmt(
      "SELECT alert_told, alert_told_at FROM app_tasks WHERE id = ?",
    ).get(taskId);
    return {
      told: row?.alert_told === 1,
      toldAt:
        row?.alert_told_at === null || row?.alert_told_at === undefined
          ? null
          : Number(row.alert_told_at),
    };
  }

  setAlertState(taskId: string, state: TaskAlertState): void {
    this.stmt(
      "UPDATE app_tasks SET alert_told = ?, alert_told_at = ? WHERE id = ?",
    ).run(Number(state.told), state.toldAt, taskId);
  }
}
