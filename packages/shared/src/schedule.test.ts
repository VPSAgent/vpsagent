import { describe, expect, it } from "vitest";
import {
  describeSchedule,
  describeScheduleInZone,
  formatRunTime,
  nextRun,
  nextRuns,
  normalizeTimeZone,
  TaskScheduleSchema,
  TimeZoneSchema,
  type TaskSchedule,
} from "./schedule.js";

const MADRID = "Europe/Madrid";

/** The next runs as wall clock text in the zone. */
function runs(
  schedule: TaskSchedule,
  timeZone: string,
  after: string,
  count = 3,
): string[] {
  return nextRuns(schedule, timeZone, new Date(after), count).map((run) =>
    formatRunTime(run, timeZone),
  );
}

/** The next runs as exact moments. */
function moments(
  schedule: TaskSchedule,
  timeZone: string,
  after: string,
  count = 3,
): string[] {
  return nextRuns(schedule, timeZone, new Date(after), count).map((run) =>
    run.toISOString().slice(0, 16),
  );
}

function cron(expression: string): TaskSchedule {
  return TaskScheduleSchema.parse({ kind: "cron", expression });
}

function cronError(expression: string): string {
  const result = TaskScheduleSchema.safeParse({ kind: "cron", expression });
  if (result.success) throw new Error(`${expression} was accepted`);
  return result.error.issues[0]!.message;
}

describe("plain schedules", () => {
  it("runs every few minutes on round times of the clock", () => {
    expect(
      moments({ kind: "minutes", every: 15 }, "UTC", "2026-12-23T10:07:12Z"),
    ).toEqual(["2026-12-23T10:15", "2026-12-23T10:30", "2026-12-23T10:45"]);
  });

  it("never returns the moment it was asked about", () => {
    const at = new Date("2026-12-23T10:15:00Z");
    expect(
      nextRun({ kind: "minutes", every: 15 }, "UTC", at)?.toISOString(),
    ).toBe("2026-12-23T10:30:00.000Z");
  });

  it("counts hours from midnight in the chosen time zone", () => {
    expect(
      runs({ kind: "hours", every: 6 }, "America/New_York", "2026-12-23T10:07:00Z"),
    ).toEqual([
      "Wed 23 Dec 2026, 06:00",
      "Wed 23 Dec 2026, 12:00",
      "Wed 23 Dec 2026, 18:00",
    ]);
  });

  it("runs daily at the local time, not at the UTC time", () => {
    expect(
      moments({ kind: "daily", time: "08:00" }, MADRID, "2026-12-23T07:00:00Z", 2),
    ).toEqual(["2026-12-24T07:00", "2026-12-25T07:00"]);
    expect(
      moments({ kind: "daily", time: "08:00" }, MADRID, "2026-07-01T05:00:00Z", 1),
    ).toEqual(["2026-07-01T06:00"]);
  });

  it("supports zones with half and quarter hours, and zones a day ahead", () => {
    expect(
      moments(
        { kind: "daily", time: "08:00" },
        "Asia/Kathmandu",
        "2026-12-23T00:00:00Z",
        1,
      ),
    ).toEqual(["2026-12-23T02:15"]);
    expect(
      moments(
        { kind: "hours", every: 1 },
        "Asia/Kolkata",
        "2026-12-23T10:00:00Z",
        2,
      ),
    ).toEqual(["2026-12-23T10:30", "2026-12-23T11:30"]);
    expect(
      runs(
        { kind: "daily", time: "00:30" },
        "Pacific/Kiritimati",
        "2026-12-23T12:00:00Z",
        1,
      ),
    ).toEqual(["Fri 25 Dec 2026, 00:30"]);
  });

  it("runs on the chosen weekdays", () => {
    expect(
      runs(
        { kind: "weekly", days: ["mon", "thu"], time: "09:30" },
        MADRID,
        "2026-12-23T10:00:00Z",
      ),
    ).toEqual([
      "Thu 24 Dec 2026, 09:30",
      "Mon 28 Dec 2026, 09:30",
      "Thu 31 Dec 2026, 09:30",
    ]);
  });

  it("uses the last day when a month has no 31st", () => {
    expect(
      runs(
        { kind: "monthly", day: 31, time: "23:00" },
        MADRID,
        "2028-01-31T23:00:00Z",
        4,
      ),
    ).toEqual([
      "Tue 29 Feb 2028, 23:00",
      "Fri 31 Mar 2028, 23:00",
      "Sun 30 Apr 2028, 23:00",
      "Wed 31 May 2028, 23:00",
    ]);
  });

  it("puts weekdays in order and drops repeated ones", () => {
    expect(
      TaskScheduleSchema.parse({
        kind: "weekly",
        days: ["fri", "mon", "fri"],
        time: "08:00",
      }),
    ).toEqual({ kind: "weekly", days: ["mon", "fri"], time: "08:00" });
  });

  it("refuses values outside the choices", () => {
    for (const bad of [
      { kind: "minutes", every: 7 },
      { kind: "minutes", every: 0 },
      { kind: "hours", every: 5 },
      { kind: "daily", time: "24:00" },
      { kind: "daily", time: "8:00" },
      { kind: "weekly", days: [], time: "08:00" },
      { kind: "weekly", days: ["monday"], time: "08:00" },
      { kind: "monthly", day: 32, time: "08:00" },
      { kind: "monthly", day: 0, time: "08:00" },
      { kind: "daily", time: "08:00", extra: true },
      { kind: "yearly" },
    ]) {
      expect(TaskScheduleSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(
        false,
      );
    }
  });
});

describe("clock changes", () => {
  // Madrid: 29 March 2026 02:00 -> 03:00, 25 October 2026 03:00 -> 02:00.
  it("runs a time that does not exist just after the jump, once", () => {
    expect(
      runs({ kind: "daily", time: "02:30" }, MADRID, "2026-03-28T00:00:00Z"),
    ).toEqual([
      "Sat 28 Mar 2026, 02:30",
      "Sun 29 Mar 2026, 03:30",
      "Mon 30 Mar 2026, 02:30",
    ]);
  });

  it("runs a time that happens twice only the first time", () => {
    expect(
      moments({ kind: "daily", time: "02:30" }, MADRID, "2026-10-24T12:00:00Z", 2),
    ).toEqual(["2026-10-25T00:30", "2026-10-26T01:30"]);
    // Asked between the two 02:30s: the second one is not a new run.
    expect(
      moments({ kind: "daily", time: "02:30" }, MADRID, "2026-10-25T00:45:00Z", 1),
    ).toEqual(["2026-10-26T01:30"]);
  });

  it("keeps the pace of short intervals through both changes", () => {
    const spring = moments(
      { kind: "minutes", every: 30 },
      MADRID,
      "2026-03-29T00:15:00Z",
      4,
    );
    expect(spring).toEqual([
      "2026-03-29T00:30",
      "2026-03-29T01:00",
      "2026-03-29T01:30",
      "2026-03-29T02:00",
    ]);
    const autumn = moments(
      { kind: "minutes", every: 30 },
      MADRID,
      "2026-10-24T23:45:00Z",
      6,
    );
    expect(autumn).toEqual([
      "2026-10-25T00:00",
      "2026-10-25T00:30",
      "2026-10-25T01:00",
      "2026-10-25T01:30",
      "2026-10-25T02:00",
      "2026-10-25T02:30",
    ]);
    expect(
      moments({ kind: "hours", every: 1 }, MADRID, "2026-10-24T23:30:00Z", 4),
    ).toEqual([
      "2026-10-25T00:00",
      "2026-10-25T01:00",
      "2026-10-25T02:00",
      "2026-10-25T03:00",
    ]);
  });

  it("does not repeat an hour of a schedule that names its hours", () => {
    expect(
      moments(cron("0 1-3 * * *"), MADRID, "2026-10-24T22:30:00Z", 4),
    ).toEqual([
      "2026-10-24T23:00",
      "2026-10-25T00:00",
      "2026-10-25T02:00",
      "2026-10-26T00:00",
    ]);
  });

  it("handles a change at midnight and one of half an hour", () => {
    // Beirut: 29 March 2026 00:00 -> 01:00.
    expect(
      runs({ kind: "daily", time: "00:30" }, "Asia/Beirut", "2026-03-28T12:00:00Z", 2),
    ).toEqual(["Sun 29 Mar 2026, 01:30", "Mon 30 Mar 2026, 00:30"]);
    // Lord Howe: 4 October 2026 02:00 -> 02:30.
    expect(
      runs(
        { kind: "daily", time: "02:15" },
        "Australia/Lord_Howe",
        "2026-10-03T12:00:00Z",
        2,
      ),
    ).toEqual(["Sun 4 Oct 2026, 02:45", "Mon 5 Oct 2026, 02:15"]);
  });

  it("gives every day exactly one run for a whole year, in any zone", () => {
    for (const zone of [
      MADRID,
      "America/New_York",
      "Australia/Lord_Howe",
      "Africa/Casablanca",
      "Asia/Beirut",
      "UTC",
    ]) {
      for (const time of ["00:00", "00:30", "01:30", "02:30", "03:00", "23:59"]) {
        const days = nextRuns(
          { kind: "daily", time },
          zone,
          new Date("2026-01-01T12:00:00Z"),
          365,
        ).map((run) => formatRunTime(run, zone).split(",")[0]);
        expect(new Set(days).size, `${zone} ${time}`).toBe(365);
      }
    }
  });
});

describe("cron expressions", () => {
  it("reads ranges, lists, steps and names", () => {
    expect(runs(cron("*/20 8-9 * * mon-fri"), "UTC", "2026-12-25T09:30:00Z", 3)).toEqual([
      "Fri 25 Dec 2026, 09:40",
      "Mon 28 Dec 2026, 08:00",
      "Mon 28 Dec 2026, 08:20",
    ]);
    expect(runs(cron("5 4 1,15 JAN,jul *"), "UTC", "2026-12-23T00:00:00Z", 3)).toEqual([
      "Fri 1 Jan 2027, 04:05",
      "Fri 15 Jan 2027, 04:05",
      "Thu 1 Jul 2027, 04:05",
    ]);
    expect(runs(cron("40/10 6 * * *"), "UTC", "2026-12-23T00:00:00Z", 3)).toEqual([
      "Wed 23 Dec 2026, 06:40",
      "Wed 23 Dec 2026, 06:50",
      "Thu 24 Dec 2026, 06:40",
    ]);
  });

  it("knows Sunday as 0, 7 and the end of sat-sun", () => {
    for (const weekday of ["0", "7", "sun"]) {
      expect(runs(cron(`0 9 * * ${weekday}`), "UTC", "2026-12-23T00:00:00Z", 1)).toEqual([
        "Sun 27 Dec 2026, 09:00",
      ]);
    }
    for (const weekend of ["sat-sun", "6-7", "6,0"]) {
      expect(runs(cron(`0 9 * * ${weekend}`), "UTC", "2026-12-23T00:00:00Z", 2)).toEqual([
        "Sat 26 Dec 2026, 09:00",
        "Sun 27 Dec 2026, 09:00",
      ]);
    }
  });

  it("follows the classic rule for a day of the month together with a weekday", () => {
    // Either one is enough.
    expect(runs(cron("0 0 1 * fri"), "UTC", "2026-12-23T00:00:00Z", 3)).toEqual([
      "Fri 25 Dec 2026, 00:00",
      "Fri 1 Jan 2027, 00:00",
      "Fri 8 Jan 2027, 00:00",
    ]);
  });

  it("skips months without the chosen day, as cron does", () => {
    expect(runs(cron("0 0 31 * *"), "UTC", "2027-01-31T12:00:00Z", 2)).toEqual([
      "Wed 31 Mar 2027, 00:00",
      "Mon 31 May 2027, 00:00",
    ]);
    expect(runs(cron("0 0 29 2 *"), "UTC", "2096-03-01T00:00:00Z", 1)).toEqual([
      "Fri 29 Feb 2104, 00:00",
    ]);
  });

  it("explains what is wrong", () => {
    expect(cronError("0 8 * *")).toContain("five parts");
    expect(cronError("@reboot")).toContain("five parts");
    expect(cronError("60 8 * * *")).toContain("minute part");
    expect(cronError("0 24 * * *")).toContain("hour part");
    expect(cronError("0 8 0 * *")).toContain("day of the month part");
    expect(cronError("0 8 * foo *")).toContain("month part");
    expect(cronError("0 8 * * 8")).toContain("weekday part");
    expect(cronError("0 18-8 * * *")).toContain("backwards");
    expect(cronError("*/0 * * * *")).toContain('step after "/"');
    expect(cronError("1- * * * *")).toContain("minute part");
    expect(cronError("1,,2 * * * *")).toContain("not complete");
    expect(cronError("1-2-3 * * * *")).toContain("cannot be read");
    expect(cronError("0 0 30 2 *")).toContain("never happens");
    expect(cronError(`${"1,".repeat(60)}1 * * * *`)).toBeTruthy();
  });

  it("tidies the spaces", () => {
    expect(cron("  0   8 * *  * ")).toEqual({
      kind: "cron",
      expression: "0 8 * * *",
    });
  });
});

describe("time zones", () => {
  it("accepts known names and refuses the rest", () => {
    expect(normalizeTimeZone("europe/madrid")).toBe("Europe/Madrid");
    expect(normalizeTimeZone(" UTC ")).toBe("UTC");
    expect(normalizeTimeZone("Asia/Kolkata")).toBe("Asia/Kolkata");
    for (const bad of ["", "Mars/Base", "+02:00", "Europe/Madrid; rm", "x".repeat(80)]) {
      expect(normalizeTimeZone(bad), bad).toBeNull();
    }
    expect(TimeZoneSchema.safeParse("Nowhere/Town").success).toBe(false);
    expect(TimeZoneSchema.parse("utc")).toBe("UTC");
  });
});

describe("plain English", () => {
  it.each<[TaskSchedule, string]>([
    [{ kind: "minutes", every: 1 }, "Every minute"],
    [{ kind: "minutes", every: 10 }, "Every 10 minutes"],
    [{ kind: "hours", every: 1 }, "Every hour, on the hour"],
    [{ kind: "hours", every: 6 }, "Every 6 hours, counted from midnight"],
    [{ kind: "daily", time: "08:00" }, "Every day at 08:00"],
    [
      { kind: "weekly", days: ["mon", "wed", "fri"], time: "08:00" },
      "Every Monday, Wednesday and Friday at 08:00",
    ],
    [
      { kind: "weekly", days: ["mon", "tue", "wed", "thu", "fri"], time: "08:00" },
      "Monday to Friday at 08:00",
    ],
    [{ kind: "monthly", day: 1, time: "08:00" }, "On the 1st of every month at 08:00"],
    [
      { kind: "monthly", day: 31, time: "08:00" },
      "On the 31st of every month at 08:00 (the last day in shorter months)",
    ],
    [{ kind: "monthly", day: 12, time: "08:00" }, "On the 12th of every month at 08:00"],
    [{ kind: "cron", expression: "5 8 * * *" }, "Every day at 08:05"],
    [{ kind: "cron", expression: "0 18 * * 1-5" }, "Monday to Friday at 18:00"],
    [{ kind: "cron", expression: "*/7 * * * *" }, "Cron */7 * * * *"],
  ])("describes %j", (schedule, text) => {
    expect(describeSchedule(schedule)).toBe(text);
  });

  it("names the time zone", () => {
    expect(describeScheduleInZone({ kind: "daily", time: "08:00" }, MADRID)).toBe(
      "Every day at 08:00, Europe/Madrid time",
    );
  });
});
