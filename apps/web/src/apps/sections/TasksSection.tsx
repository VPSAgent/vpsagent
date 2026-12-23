import { useCallback, useEffect, useRef, useState } from "react";
import { ApiHttpError, type AppRecord, type AppTask } from "../../api";
import { useConfirm } from "../../components/ConfirmDialog";
import { EmptyState } from "../../components/EmptyState";
import { Loader2, Plus } from "../../components/Icons";
import { LoadFailed } from "../../components/LoadFailed";
import { Notice } from "../../components/Notice";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../../components/PageHeader";
import { errorMessage } from "../../errors";
import { formatRelativeTime } from "../../format";
import { useServerScope } from "../../server/ServerScope";
import {
  RUN_WORDS,
  type TaskList,
  emptyTaskForm,
  formatDuration,
  readTaskList,
  taskToForm,
  timeUntil,
} from "../tasks";
import type { SectionProps } from "../types";
import { TaskForm } from "./TaskForm";
import { TaskHistory } from "./TaskHistory";

const BUSY_REFRESH_MS = 2_500;
const REFRESH_MS = 20_000;

const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** Commands that run inside the app at set times. */
export function TasksSection({
  app,
  setError,
  setNotice,
}: Omit<SectionProps, "onRefresh"> & { app: AppRecord }) {
  const { api, server } = useServerScope();
  const confirm = useConfirm();
  const { slug } = app;
  const [list, setList] = useState<TaskList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [openHistory, setOpenHistory] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const answer = readTaskList(await api.listTasks(slug));
      if (mine !== latest.current) return;
      setList(answer);
      setLoadError(null);
      setNow(Date.now());
    } catch (err) {
      if (mine !== latest.current) return;
      setLoadError(
        // An older server does not know this address. A missing app is named in the message.
        err instanceof ApiHttpError &&
          err.status === 404 &&
          !err.message.startsWith("App ") &&
          !server.isMain
          ? `${server.name} runs an older version of VPSAgent that has no scheduled tasks yet. Update that server first.`
          : errorMessage(err, "The tasks could not be loaded."),
      );
    }
  }, [api, slug, server.isMain, server.name]);

  useEffect(() => {
    void load();
    return () => {
      latest.current += 1;
    };
  }, [load]);

  const isBusy = list?.tasks.some((task) => task.isRunning || task.waitingReason) ?? false;
  useEffect(() => {
    const timer = window.setInterval(
      () => {
        if (document.visibilityState === "visible") void load();
      },
      isBusy ? BUSY_REFRESH_MS : REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, [load, isBusy]);

  /** Runs one action on a task and says how it went. */
  const act = async (task: AppTask, fallback: string, work: () => Promise<string | null>) => {
    setBusyId(task.id);
    setError(null);
    setNotice(null);
    try {
      const done = await work();
      if (done) setNotice(done);
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      setBusyId(null);
      await load();
    }
  };

  const toggle = (task: AppTask, enabled: boolean) =>
    act(task, "The task could not be changed.", async () => {
      await api.updateTask(slug, task.id, { revision: task.revision, enabled });
      return enabled ? `“${task.name}” is on.` : `“${task.name}” is off. It stays here.`;
    });
  const runNow = (task: AppTask) =>
    act(task, "The task could not start.", async () => {
      await api.runTask(slug, task.id);
      setOpenHistory(task.id);
      return null;
    });
  const accept = (task: AppTask) =>
    act(task, "The task could not be changed.", async () => {
      await api.updateTask(slug, task.id, { revision: task.revision });
      return `“${task.name}” is yours now. It stays on when the AI pass is turned off.`;
    });
  const remove = async (task: AppTask) => {
    const ok = await confirm({
      title: `Delete the task “${task.name}”?`,
      message: "It stops running and its history is deleted.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    await act(task, "The task could not be deleted.", async () => {
      await api.deleteTask(slug, task.id);
      return `Deleted “${task.name}”.`;
    });
  };

  if (!list) {
    return loadError ? (
      <LoadFailed onRetry={() => void load()}>{loadError}</LoadFailed>
    ) : (
      <div className="space-y-2.5" aria-busy="true">
        <div className="h-4 w-48 rounded skeleton-bar" />
        <div className="h-24 w-full rounded-lg skeleton-bar" />
      </div>
    );
  }

  const isFull = list.tasks.length >= list.perApp;
  const addButton = (
    <button
      type="button"
      disabled={isFull}
      onClick={() => setEditing("new")}
      className={buttonPrimary}
    >
      <Plus className="h-4 w-4" />
      Add a task
    </button>
  );

  return (
    <div className="space-y-4">
      {loadError && <LoadFailed onRetry={() => void load()}>{loadError}</LoadFailed>}
      {(list.tasks.length > 0 || editing === "new") && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-xl text-[13px] text-muted">
            Commands that run inside this app at set times. If one starts to fail, you get an
            alert.
            {isFull && ` This app has ${list.perApp} tasks, which is the most it can have.`}
          </p>
          {editing !== "new" && addButton}
        </div>
      )}
      {list.unreadable > 0 && (
        <Notice tone="warn" size="sm">
          {list.unreadable === 1 ? "One task" : `${list.unreadable} tasks`} could not be read here.
          Update VPSAgent to see {list.unreadable === 1 ? "it" : "them"}.
        </Notice>
      )}

      {editing === "new" && (
        <TaskForm
          slug={slug}
          title="New task"
          submitLabel="Add task"
          initial={emptyTaskForm(browserTimeZone())}
          onCancel={() => setEditing(null)}
          onSubmit={async (fields) => {
            await api.createTask(slug, fields);
            setEditing(null);
            setError(null);
            setNotice(`Added “${fields.name.trim()}”.`);
            await load();
          }}
        />
      )}

      {list.tasks.length === 0 && editing !== "new" && (
        <EmptyState title="No scheduled tasks" actions={addButton}>
          A task runs a command inside this app at set times. For example: send a report every
          morning, or clean up every night.
          {app.previewOfSlug && " A preview starts without the tasks of its app."}
        </EmptyState>
      )}

      {list.tasks.map((task) =>
        editing === task.id ? (
          <TaskForm
            key={task.id}
            slug={slug}
            title={`Change “${task.name}”`}
            submitLabel="Save"
            initial={taskToForm(task)}
            onCancel={() => setEditing(null)}
            onSubmit={async (fields) => {
              await api.updateTask(slug, task.id, { revision: task.revision, ...fields });
              setEditing(null);
              setError(null);
              setNotice(`Saved “${fields.name.trim()}”.`);
              await load();
            }}
          />
        ) : (
          <TaskCard
            key={task.id}
            slug={slug}
            task={task}
            now={now}
            busy={busyId === task.id}
            historyOpen={openHistory === task.id}
            onHistory={() => setOpenHistory(openHistory === task.id ? null : task.id)}
            onToggle={(enabled) => void toggle(task, enabled)}
            onRun={() => void runNow(task)}
            onAccept={() => void accept(task)}
            onEdit={() => setEditing(task.id)}
            onDelete={() => void remove(task)}
          />
        ),
      )}
    </div>
  );
}

function TaskCard({
  slug,
  task,
  now,
  busy,
  historyOpen,
  onHistory,
  onToggle,
  onRun,
  onAccept,
  onEdit,
  onDelete,
}: {
  slug: string;
  task: AppTask;
  now: number;
  busy: boolean;
  historyOpen: boolean;
  onHistory: () => void;
  onToggle: (enabled: boolean) => void;
  onRun: () => void;
  onAccept: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { lastRun } = task;
  return (
    <article aria-label={task.name} className="surface-panel space-y-3 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold text-fg wrap-anywhere">{task.name}</h3>
          <p className="mt-0.5 text-[14px] text-fg-2 wrap-anywhere">{task.scheduleText}</p>
        </div>
        <input
          type="checkbox"
          role="switch"
          aria-label={`${task.name}: on or off`}
          checked={task.enabled}
          disabled={busy}
          onChange={(e) => onToggle(e.target.checked)}
          className="switch"
        />
      </div>

      <pre className="max-h-24 overflow-y-auto rounded-[8px] border border-line bg-well px-3 py-2 font-mono text-[13px] text-fg-2 whitespace-pre-wrap wrap-anywhere">
        {task.command}
      </pre>

      <dl className="grid gap-x-6 gap-y-1 text-[13px] sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted">Next run</dt>
        <dd className="text-fg-2">
          {task.waitingReason
            ? `Waiting to start: ${task.waitingReason}`
            : task.enabled && task.nextRunText && task.nextRunAt
              ? `${task.nextRunText} (${timeUntil(task.nextRunAt, now)})`
              : "Not planned, because the task is off"}
        </dd>
        <dt className="text-muted">Last run</dt>
        <dd className="text-fg-2 wrap-anywhere">
          {lastRun ? (
            <>
              <span className={`font-medium ${RUN_WORDS[lastRun.status].tone}`}>
                {RUN_WORDS[lastRun.status].label}
              </span>
              {lastRun.status !== "running" && (
                <>
                  {" "}
                  {formatRelativeTime(lastRun.finishedAt ?? lastRun.startedAt, now)}
                  {lastRun.durationMs !== null &&
                    `, took ${formatDuration(lastRun.durationMs)}`}
                  {lastRun.detail && `. ${lastRun.detail}`}
                </>
              )}
            </>
          ) : (
            "Not yet"
          )}
        </dd>
      </dl>

      {task.offReason && (
        <Notice tone="warn" size="sm">
          {task.offReason}
        </Notice>
      )}
      {task.savedBy.isAi && !task.savedBy.reviewed && task.enabled && (
        <Notice tone="plain" size="sm">
          <span className="flex flex-wrap items-center justify-between gap-3">
            <span className="min-w-0 flex-1 basis-60 wrap-anywhere">
              Saved by the AI pass “{task.savedBy.name}” without asking you. If you turn that pass
              off, this task is switched off too.
            </span>
            <button type="button" disabled={busy} onClick={onAccept} className={buttonSecondary}>
              I checked it, keep it
            </button>
          </span>
        </Notice>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy || task.isRunning}
          onClick={onRun}
          className={buttonSecondary}
        >
          {task.isRunning && <Loader2 className="h-4 w-4 animate-spin" />}
          {task.isRunning ? "Running" : "Run now"}
        </button>
        <button
          type="button"
          aria-expanded={historyOpen}
          onClick={onHistory}
          className={buttonGhost}
        >
          {historyOpen ? "Hide history" : "History"}
        </button>
        <button type="button" disabled={busy} onClick={onEdit} className={buttonGhost}>
          Change
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onDelete}
          className={`${buttonGhost} hover:text-bad`}
        >
          Delete
        </button>
      </div>

      {historyOpen && (
        <TaskHistory
          slug={slug}
          taskId={task.id}
          timeZone={task.timeZone}
          version={`${lastRun?.id}:${lastRun?.status}:${lastRun?.repeatCount}`}
        />
      )}
    </article>
  );
}
