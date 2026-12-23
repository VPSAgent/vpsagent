import type { AppTask, AppTaskRun, TaskSchedule } from "../api/types.ts";

/**
 * Scheduled tasks as the page needs them: checked answers from the server, and the
 * form. A managed server can send anything, so every field is checked before it is shown.
 */

const MAX_TASKS = 50;
const MAX_RUNS = 100;
const MAX_COMMAND = 8_000;
const MAX_OUTPUT = 8_000;
const RUN_STATES = ["running", "succeeded", "failed", "skipped", "interrupted"];

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): string | null =>
  typeof value === "string" ? value.slice(0, max) : null;
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

export const WEEKDAYS = [
  ["mon", "Mon"],
  ["tue", "Tue"],
  ["wed", "Wed"],
  ["thu", "Thu"],
  ["fri", "Fri"],
  ["sat", "Sat"],
  ["sun", "Sun"],
] as const;
export type Weekday = (typeof WEEKDAYS)[number][0];

function readSchedule(value: unknown): TaskSchedule | null {
  if (!isObject(value)) return null;
  const time = text(value["time"], 5);
  const every = count(value["every"]);
  const day = count(value["day"]);
  const expression = text(value["expression"], 100);
  const days = Array.isArray(value["days"])
    ? WEEKDAYS.map(([id]) => id).filter((id) => (value["days"] as unknown[]).includes(id))
    : [];
  switch (value["kind"]) {
    case "minutes":
    case "hours":
      return every === null ? null : { kind: value["kind"], every };
    case "daily":
      return time === null ? null : { kind: "daily", time };
    case "weekly":
      return time === null || days.length === 0 ? null : { kind: "weekly", days, time };
    case "monthly":
      return time === null || day === null ? null : { kind: "monthly", day, time };
    case "cron":
      return expression === null ? null : { kind: "cron", expression };
    default:
      return null;
  }
}

function readRun(value: unknown): AppTaskRun | null {
  if (!isObject(value)) return null;
  const id = count(value["id"]);
  const startedAt = text(value["startedAt"], 40);
  if (id === null || !startedAt || !RUN_STATES.includes(value["status"] as string)) return null;
  return {
    id,
    trigger: value["trigger"] === "manual" ? "manual" : "schedule",
    status: value["status"] as AppTaskRun["status"],
    startedAt,
    finishedAt: text(value["finishedAt"], 40),
    durationMs: count(value["durationMs"]),
    exitCode: count(value["exitCode"]),
    detail: text(value["detail"], 600),
    output: text(value["output"], MAX_OUTPUT),
    outputCut: value["outputCut"] === true,
    repeatCount: Math.max(1, count(value["repeatCount"]) ?? 1),
  };
}

function readTask(value: unknown): AppTask | null {
  if (!isObject(value)) return null;
  const id = text(value["id"], 40);
  const name = text(value["name"], 200);
  const command = text(value["command"], MAX_COMMAND);
  const schedule = readSchedule(value["schedule"]);
  const timeZone = text(value["timeZone"], 64);
  const revision = count(value["revision"]);
  const savedBy = isObject(value["savedBy"]) ? value["savedBy"] : {};
  if (!id || !name || !command || !schedule || !timeZone || revision === null) return null;
  return {
    id,
    name,
    command,
    schedule,
    timeZone,
    revision,
    timeoutSeconds: count(value["timeoutSeconds"]) ?? 300,
    enabled: value["enabled"] === true,
    offReason: text(value["offReason"], 600),
    savedBy: {
      isAi: typeof savedBy["tokenId"] === "string",
      name: text(savedBy["name"], 200) ?? "",
      reviewed: savedBy["reviewed"] !== false,
    },
    scheduleText: text(value["scheduleText"], 400) ?? "",
    nextRunAt: text(value["nextRunAt"], 40),
    nextRunText: text(value["nextRunText"], 60),
    isRunning: value["isRunning"] === true,
    waitingReason: text(value["waitingReason"], 300),
    lastRun: readRun(value["lastRun"]),
  };
}

export interface TaskList {
  tasks: AppTask[];
  perApp: number;
  maxTimeoutSeconds: number;
  /** Tasks this page cannot read, for example from a newer version. */
  unreadable: number;
}

export function readTaskList(answer: unknown): TaskList {
  const rows = isObject(answer) && Array.isArray(answer["tasks"]) ? answer["tasks"] : null;
  if (!rows) throw new Error("This server sent an answer that could not be read.");
  const limits = isObject(answer) && isObject(answer["limits"]) ? answer["limits"] : {};
  const tasks = rows.slice(0, MAX_TASKS).map(readTask);
  return {
    tasks: tasks.filter((task) => task !== null),
    perApp: count(limits["perApp"]) ?? 10,
    maxTimeoutSeconds: count(limits["maxTimeoutSeconds"]) ?? 1800,
    unreadable: tasks.filter((task) => task === null).length,
  };
}

export function readTaskRuns(answer: unknown): AppTaskRun[] {
  const rows = isObject(answer) && Array.isArray(answer["runs"]) ? answer["runs"] : [];
  return rows
    .slice(0, MAX_RUNS)
    .map(readRun)
    .filter((run) => run !== null);
}

export interface SchedulePreview {
  scheduleText: string;
  nextRuns: string[];
}

export function readSchedulePreview(answer: unknown): SchedulePreview {
  const preview = isObject(answer) && isObject(answer["preview"]) ? answer["preview"] : {};
  const runs = Array.isArray(preview["nextRuns"]) ? preview["nextRuns"].slice(0, 5) : [];
  return {
    scheduleText: text(preview["scheduleText"], 400) ?? "",
    nextRuns: runs
      .map((run) => (isObject(run) ? text(run["text"], 60) : null))
      .filter((run) => run !== null),
  };
}

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

export type RepeatKind = "interval" | "daily" | "weekly" | "monthly" | "cron";

export const REPEAT_KINDS: ReadonlyArray<[RepeatKind, string]> = [
  ["daily", "Every day"],
  ["weekly", "On certain days of the week"],
  ["monthly", "Once a month"],
  ["interval", "Every few minutes or hours"],
  ["cron", "Advanced (cron expression)"],
];

const plural = (n: number, word: string) => (n === 1 ? `Every ${word}` : `Every ${n} ${word}s`);
export const INTERVALS: ReadonlyArray<[string, string]> = [
  ...[1, 2, 3, 5, 10, 15, 20, 30].map((n): [string, string] => [`minutes:${n}`, plural(n, "minute")]),
  ...[1, 2, 3, 4, 6, 8, 12].map((n): [string, string] => [`hours:${n}`, plural(n, "hour")]),
];

export const TIME_LIMITS: ReadonlyArray<[number, string]> = [
  [60, "1 minute"],
  [300, "5 minutes"],
  [600, "10 minutes"],
  [900, "15 minutes"],
  [1800, "30 minutes"],
];

export interface TaskForm {
  name: string;
  command: string;
  repeat: RepeatKind;
  interval: string;
  time: string;
  days: Weekday[];
  day: number;
  cron: string;
  timeZone: string;
  timeoutSeconds: number;
}

export function emptyTaskForm(timeZone: string): TaskForm {
  return {
    name: "",
    command: "",
    repeat: "daily",
    interval: "hours:1",
    time: "08:00",
    days: ["mon", "tue", "wed", "thu", "fri"],
    day: 1,
    cron: "0 8 * * 1-5",
    timeZone,
    timeoutSeconds: 300,
  };
}

export function taskToForm(task: AppTask): TaskForm {
  const form = emptyTaskForm(task.timeZone);
  const { schedule } = task;
  const base = {
    ...form,
    name: task.name,
    command: task.command,
    timeoutSeconds: task.timeoutSeconds,
  };
  switch (schedule.kind) {
    case "minutes":
    case "hours":
      return { ...base, repeat: "interval", interval: `${schedule.kind}:${schedule.every}` };
    case "daily":
      return { ...base, repeat: "daily", time: schedule.time };
    case "weekly":
      return { ...base, repeat: "weekly", days: [...schedule.days], time: schedule.time };
    case "monthly":
      return { ...base, repeat: "monthly", day: schedule.day, time: schedule.time };
    case "cron":
      return { ...base, repeat: "cron", cron: schedule.expression };
  }
}

export function formSchedule(form: TaskForm): TaskSchedule {
  switch (form.repeat) {
    case "interval": {
      const [kind, every] = form.interval.split(":");
      return { kind: kind === "minutes" ? "minutes" : "hours", every: Number(every) };
    }
    case "daily":
      return { kind: "daily", time: form.time };
    case "weekly":
      return {
        kind: "weekly",
        days: WEEKDAYS.map(([id]) => id).filter((id) => form.days.includes(id)),
        time: form.time,
      };
    case "monthly":
      return { kind: "monthly", day: form.day, time: form.time };
    case "cron":
      return { kind: "cron", expression: form.cron.trim() };
  }
}

export const formFields = (form: TaskForm) => ({
  name: form.name,
  command: form.command,
  schedule: formSchedule(form),
  timeZone: form.timeZone.trim(),
  timeoutSeconds: form.timeoutSeconds,
});

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

export function formatDuration(ms: number): string {
  if (ms < 1000) return "less than a second";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return seconds === 1 ? "1 second" : `${seconds} seconds`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
}

export const RUN_WORDS: Record<AppTaskRun["status"], { label: string; tone: string }> = {
  running: { label: "Running now", tone: "text-info" },
  succeeded: { label: "Worked", tone: "text-ok" },
  failed: { label: "Failed", tone: "text-bad" },
  skipped: { label: "Skipped", tone: "text-muted" },
  interrupted: { label: "Interrupted", tone: "text-warn" },
};

/** "in 9 h", for a time that is still to come. */
export function timeUntil(iso: string, now: number): string {
  const minutes = Math.round((Date.parse(iso) - now) / 60_000);
  if (Number.isNaN(minutes)) return "";
  if (minutes < 1) return "in less than a minute";
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} days`;
}

/**
 * "Thu 24 Dec 2026, 09:08" in the time zone of the task, written like the next run,
 * so both can be compared even when the browser is in another time zone.
 */
export function formatInZone(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const show = (zone: string) =>
    new Intl.DateTimeFormat("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone: zone,
    })
      .format(date)
      .replace(",", "")
      .replace("Sept", "Sep");
  try {
    return show(timeZone);
  } catch {
    // A zone this browser does not know.
    return `${show("UTC")} UTC`;
  }
}
