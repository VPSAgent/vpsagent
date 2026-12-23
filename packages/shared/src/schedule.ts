import { z } from "zod";

/**
 * When a scheduled task runs. Everything here is a pure function of the
 * schedule, the time zone and a moment in time: no timers, no clock, no
 * storage. Time zones come from Intl, so there is no time zone data to ship.
 *
 * Clock changes, decided once for every kind of schedule:
 * - A time that does not exist on the day the clock goes forward runs at the
 *   same distance after the jump (02:30 becomes 03:30), so a daily task never
 *   misses a day.
 * - A time that happens twice on the day the clock goes back runs once, the
 *   first time. Schedules that cover all 24 hours ("every 10 minutes") keep
 *   their pace through both hours.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** 29 February can be eight years away (2096 to 2104). */
const SEARCH_DAYS = 9 * 366;

export const SCHEDULE_MINUTE_STEPS = [1, 2, 3, 5, 10, 15, 20, 30] as const;
export const SCHEDULE_HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12] as const;
export const SCHEDULE_WEEKDAYS = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
] as const;
export type ScheduleWeekday = (typeof SCHEDULE_WEEKDAYS)[number];

export const MAX_CRON_LENGTH = 100;

const WEEKDAY_NAMES: Record<ScheduleWeekday, string> = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};
/** Day numbers as JavaScript and cron count them: Sunday is 0. */
const WEEKDAY_NUMBERS: Record<ScheduleWeekday, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

// ---------------------------------------------------------------------------
// Cron expressions
// ---------------------------------------------------------------------------

interface CronField {
  name: string;
  min: number;
  max: number;
  names?: readonly string[];
  /** Value of the first name. */
  firstName?: number;
}

const CRON_FIELDS: readonly CronField[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of the month", min: 1, max: 31 },
  {
    name: "month",
    min: 1,
    max: 12,
    names: SHORT_MONTHS.map((month) => month.toLowerCase()),
    firstName: 1,
  },
  {
    name: "weekday",
    min: 0,
    max: 7,
    names: SHORT_DAYS.map((day) => day.toLowerCase()),
    firstName: 0,
  },
];

interface CompiledSchedule {
  /** Sorted, without duplicates. */
  minutes: readonly number[];
  hours: readonly number[];
  matchesDay(year: number, month: number, day: number, weekday: number): boolean;
}

function cronNumber(text: string, field: CronField): number {
  const named = field.names?.indexOf(text.toLowerCase()) ?? -1;
  if (named >= 0) return named + (field.firstName ?? 0);
  const value = /^\d{1,2}$/.test(text) ? Number(text) : Number.NaN;
  if (!(value >= field.min && value <= field.max)) {
    throw new Error(
      `The ${field.name} part of the cron expression must be from ${field.min} to ${field.max}.`,
    );
  }
  return value;
}

function parseCronField(text: string, field: CronField): Set<number> {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [range = "", stepText, extra] = part.split("/");
    if (!range || extra !== undefined || stepText === "") {
      throw new Error(
        `The ${field.name} part of the cron expression is not complete.`,
      );
    }
    let step = 1;
    if (stepText !== undefined) {
      step = /^\d{1,2}$/.test(stepText) ? Number(stepText) : 0;
      if (step < 1) {
        throw new Error(
          `The step after "/" in the ${field.name} part must be a number from 1.`,
        );
      }
    }
    let from: number;
    let to: number;
    if (range === "*") {
      from = field.min;
      to = field.max;
    } else {
      const [first = "", last, more] = range.split("-");
      if (more !== undefined) {
        throw new Error(
          `The ${field.name} part of the cron expression has a range that cannot be read.`,
        );
      }
      from = cronNumber(first, field);
      // "10/5" means "from 10 to the end, in steps of 5".
      to =
        last !== undefined
          ? cronNumber(last, field)
          : stepText !== undefined
            ? field.max
            : from;
      // "sat-sun": Sunday is both 0 and 7.
      if (field.max === 7 && to === 0 && from > 0) to = 7;
      if (to < from) {
        throw new Error(
          `The ${field.name} part of the cron expression has a range that goes backwards.`,
        );
      }
    }
    for (let value = from; value <= to; value += step) {
      values.add(field.max === 7 && value === 7 ? 0 : value);
    }
  }
  return values;
}

function compileCron(expression: string): CompiledSchedule {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      "A cron expression needs five parts: minute, hour, day of the month, month and weekday. For example 0 8 * * 1-5.",
    );
  }
  const [minutes, hours, days, months, weekdays] = parts.map((part, index) =>
    parseCronField(part, CRON_FIELDS[index]!),
  ) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  // The classic cron rule: when both the day of the month and the weekday are
  // given, either one is enough. A field that starts with "*" is "not given".
  const either = !parts[2]!.startsWith("*") && !parts[4]!.startsWith("*");
  return {
    minutes: sorted(minutes),
    hours: sorted(hours),
    matchesDay: (_year, month, day, weekday) =>
      months.has(month) &&
      (either
        ? days.has(day) || weekdays.has(weekday)
        : days.has(day) && weekdays.has(weekday)),
  };
}

function sorted(values: Iterable<number>): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

const TimeOfDaySchema = z
  .string()
  .regex(
    /^(?:[01]\d|2[0-3]):[0-5]\d$/,
    "Use a time from 00:00 to 23:59, for example 08:00.",
  );

function stepSchema(steps: readonly number[]) {
  return z
    .number()
    .refine((value) => steps.includes(value), {
      message: `Choose one of these: ${steps.join(", ")}.`,
    });
}

const PlainScheduleSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("minutes"),
      every: stepSchema(SCHEDULE_MINUTE_STEPS),
    })
    .strict(),
  z
    .object({
      kind: z.literal("hours"),
      every: stepSchema(SCHEDULE_HOUR_STEPS),
    })
    .strict(),
  z.object({ kind: z.literal("daily"), time: TimeOfDaySchema }).strict(),
  z
    .object({
      kind: z.literal("weekly"),
      days: z
        .array(z.enum(SCHEDULE_WEEKDAYS))
        .min(1, "Choose at least one day of the week.")
        .max(14)
        .transform((days) =>
          SCHEDULE_WEEKDAYS.filter((weekday) => days.includes(weekday)),
        ),
      time: TimeOfDaySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("monthly"),
      day: z.number().int().min(1).max(31),
      time: TimeOfDaySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("cron"),
      expression: z
        .string()
        .max(MAX_CRON_LENGTH)
        .transform((text) => text.trim().split(/\s+/).join(" ")),
    })
    .strict(),
]);

/** A checked schedule: it can be read, and it runs at least once in the coming years. */
export const TaskScheduleSchema = PlainScheduleSchema.superRefine(
  (schedule, context) => {
    if (schedule.kind !== "cron") return;
    try {
      if (!nextRun(schedule, "UTC", new Date(Date.UTC(2024, 0, 1)))) {
        context.addIssue({
          code: "custom",
          path: ["expression"],
          message:
            "This cron expression never happens. Check the day and the month.",
        });
      }
    } catch (error) {
      context.addIssue({
        code: "custom",
        path: ["expression"],
        message:
          error instanceof Error
            ? error.message
            : "This cron expression cannot be read.",
      });
    }
  },
);
export type TaskSchedule = z.infer<typeof PlainScheduleSchema>;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

const ALL_HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function timeParts(time: string): { hours: number[]; minutes: number[] } {
  return {
    hours: [Number(time.slice(0, 2))],
    minutes: [Number(time.slice(3, 5))],
  };
}

function compile(schedule: TaskSchedule): CompiledSchedule {
  switch (schedule.kind) {
    case "minutes":
      return {
        hours: ALL_HOURS,
        minutes: Array.from({ length: 60 }, (_, minute) => minute).filter(
          (minute) => minute % schedule.every === 0,
        ),
        matchesDay: () => true,
      };
    case "hours":
      return {
        hours: ALL_HOURS.filter((hour) => hour % schedule.every === 0),
        minutes: [0],
        matchesDay: () => true,
      };
    case "daily":
      return { ...timeParts(schedule.time), matchesDay: () => true };
    case "weekly": {
      const days = new Set(schedule.days.map((day) => WEEKDAY_NUMBERS[day]));
      return {
        ...timeParts(schedule.time),
        matchesDay: (_year, _month, _day, weekday) => days.has(weekday),
      };
    }
    case "monthly":
      return {
        ...timeParts(schedule.time),
        // The 31st becomes the last day in shorter months, so no month is missed.
        matchesDay: (year, month, day) =>
          day === Math.min(schedule.day, daysInMonth(year, month)),
      };
    case "cron":
      return compileCron(schedule.expression);
  }
}

// ---------------------------------------------------------------------------
// Time zones
// ---------------------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    if (formatters.size >= 64) formatters.clear();
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** The clock on the wall in `timeZone`, written as if it were UTC milliseconds. */
function wallClockMs(timeZone: string, instantMs: number): number {
  const parts: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(instantMs)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return Date.UTC(
    parts.year ?? 1970,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
  );
}

function offsetMs(timeZone: string, instantMs: number): number {
  const whole = Math.floor(instantMs / 1000) * 1000;
  return wallClockMs(timeZone, whole) - whole;
}

/** The accepted spelling of a time zone name, or null when there is no such zone. */
export function normalizeTimeZone(input: string): string | null {
  const text = input.trim();
  if (!/^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(text)) return null;
  try {
    const known = new Intl.DateTimeFormat("en-US", {
      timeZone: text,
    }).resolvedOptions().timeZone;
    // Keep the name that was chosen (Asia/Kolkata), not an older alias for it.
    return known.toLowerCase() === text.toLowerCase() ? known : text;
  } catch {
    return null;
  }
}

export const TimeZoneSchema = z
  .string()
  .max(64)
  .transform((text, context) => {
    const zone = normalizeTimeZone(text);
    if (zone) return zone;
    context.addIssue({
      code: "custom",
      message: "Unknown time zone. Use a name such as Europe/Madrid or UTC.",
    });
    return z.NEVER;
  });

// ---------------------------------------------------------------------------
// The next run
// ---------------------------------------------------------------------------

/** The moments at which the wall clock shows `localMs`: none, one or two. */
function instantsFor(
  timeZone: string,
  localMs: number,
  before: number,
  after: number,
): number[] {
  const offsets = before === after ? [before] : [before, after];
  return offsets
    .map((offset) => localMs - offset)
    .filter((instant) => wallClockMs(timeZone, instant) === localMs)
    .sort((a, b) => a - b);
}

/** The first run strictly after `after`, or null when the schedule never happens. */
export function nextRun(
  schedule: TaskSchedule,
  timeZone: string,
  after: Date,
): Date | null {
  const compiled = compile(schedule);
  const allDay = compiled.hours.length === 24;
  const afterMs = after.getTime();
  const localNow = wallClockMs(timeZone, afterMs);
  // One day early: a time moved by a clock change could cross midnight.
  const firstDay = Math.floor(localNow / DAY_MS) * DAY_MS - DAY_MS;

  for (let index = 0; index <= SEARCH_DAYS; index += 1) {
    const dayMs = firstDay + index * DAY_MS;
    const day = new Date(dayMs);
    if (
      !compiled.matchesDay(
        day.getUTCFullYear(),
        day.getUTCMonth() + 1,
        day.getUTCDate(),
        day.getUTCDay(),
      )
    ) {
      continue;
    }
    // Zones are at most 14 hours from UTC, so these two lie safely on either
    // side of anything that happens on this day.
    const before = offsetMs(timeZone, dayMs - DAY_MS);
    const later = offsetMs(timeZone, dayMs + 2 * DAY_MS);
    let best: number | null = null;
    for (const hour of compiled.hours) {
      for (const minute of compiled.minutes) {
        const localMs = dayMs + (hour * 60 + minute) * MINUTE_MS;
        let instants: number[];
        if (before === later) {
          instants = [localMs - before];
        } else {
          instants = instantsFor(timeZone, localMs, before, later);
          if (!allDay) {
            instants =
              instants.length > 0 ? instants.slice(0, 1) : [localMs - before];
          }
        }
        for (const instant of instants) {
          if (instant > afterMs && (best === null || instant < best)) {
            best = instant;
          }
        }
      }
      // Times go up within an ordinary day, so the first hit is the answer.
      if (best !== null && before === later) break;
    }
    if (best !== null) return new Date(best);
  }
  return null;
}

/** The next `count` runs after `after`. */
export function nextRuns(
  schedule: TaskSchedule,
  timeZone: string,
  after: Date,
  count: number,
): Date[] {
  const runs: Date[] = [];
  let from = after;
  while (runs.length < count) {
    const run = nextRun(schedule, timeZone, from);
    if (!run) break;
    runs.push(run);
    from = run;
  }
  return runs;
}

// ---------------------------------------------------------------------------
// Plain English
// ---------------------------------------------------------------------------

function ordinal(value: number): string {
  const tens = value % 100;
  if (tens >= 11 && tens <= 13) return `${value}th`;
  return `${value}${{ 1: "st", 2: "nd", 3: "rd" }[value % 10] ?? "th"}`;
}

function listWords(words: readonly string[]): string {
  if (words.length < 2) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

function describeWeekdays(days: readonly ScheduleWeekday[], time: string): string {
  if (days.length === 7) return `Every day at ${time}`;
  if (days.join() === "mon,tue,wed,thu,fri") {
    return `Monday to Friday at ${time}`;
  }
  return `Every ${listWords(days.map((day) => WEEKDAY_NAMES[day]))} at ${time}`;
}

function describeCron(expression: string): string {
  const [minute = "", hour = "", day = "", month = "", weekday = ""] =
    expression.split(" ");
  // The common simple shapes read as words; anything else shows as written.
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && day === "*" && month === "*") {
    const numbers = parseCronField(weekday, CRON_FIELDS[4]!);
    const days = SCHEDULE_WEEKDAYS.filter((name) =>
      numbers.has(WEEKDAY_NUMBERS[name]),
    );
    return describeWeekdays(
      days,
      `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`,
    );
  }
  return `Cron ${expression}`;
}

/** "Every day at 08:00", without the time zone. */
export function describeSchedule(schedule: TaskSchedule): string {
  switch (schedule.kind) {
    case "minutes":
      return schedule.every === 1
        ? "Every minute"
        : `Every ${schedule.every} minutes`;
    case "hours":
      return schedule.every === 1
        ? "Every hour, on the hour"
        : `Every ${schedule.every} hours, counted from midnight`;
    case "daily":
      return `Every day at ${schedule.time}`;
    case "weekly":
      return describeWeekdays(schedule.days, schedule.time);
    case "monthly":
      return `On the ${ordinal(schedule.day)} of every month at ${schedule.time}${
        schedule.day > 28 ? " (the last day in shorter months)" : ""
      }`;
    case "cron":
      return describeCron(schedule.expression);
  }
}

/** "Every day at 08:00, Europe/Madrid time". */
export function describeScheduleInZone(
  schedule: TaskSchedule,
  timeZone: string,
): string {
  return `${describeSchedule(schedule)}, ${timeZone} time`;
}

/** "Thu 24 Dec 2026, 08:00", on the clock of `timeZone`. */
export function formatRunTime(run: Date, timeZone: string): string {
  const local = new Date(wallClockMs(timeZone, run.getTime()));
  const time = `${String(local.getUTCHours()).padStart(2, "0")}:${String(
    local.getUTCMinutes(),
  ).padStart(2, "0")}`;
  return `${SHORT_DAYS[local.getUTCDay()]} ${local.getUTCDate()} ${
    SHORT_MONTHS[local.getUTCMonth()]
  } ${local.getUTCFullYear()}, ${time}`;
}
