import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  INTERVALS,
  TIME_LIMITS,
  emptyTaskForm,
  formFields,
  formSchedule,
  formatDuration,
  formatInZone,
  readSchedulePreview,
  readTaskList,
  readTaskRuns,
  taskToForm,
  timeUntil,
} from "../src/apps/tasks.ts";
import { readableApprovals } from "../src/data/readable-rows.ts";
import { formatRoute, parseRoute } from "../src/server/routes.ts";

const task = (change: object = {}) => ({
  id: "task_0123456789abcdef",
  name: "Report",
  command: "node report.js",
  schedule: { kind: "daily", time: "08:00" },
  timeZone: "Europe/Madrid",
  timeoutSeconds: 300,
  enabled: true,
  offReason: null,
  revision: 3,
  savedBy: { tokenId: null, name: "Owner", reviewed: true },
  scheduleText: "Every day at 08:00, Europe/Madrid time",
  nextRunAt: "2026-12-24T07:00:00.000Z",
  nextRunText: "Thu 24 Dec 2026, 08:00",
  isRunning: false,
  waitingReason: null,
  lastRun: null,
  ...change,
});
const run = (change: object = {}) => ({
  id: 1,
  trigger: "schedule",
  status: "failed",
  startedAt: "2026-12-23T07:00:00.000Z",
  finishedAt: "2026-12-23T07:00:02.000Z",
  durationMs: 2000,
  exitCode: 1,
  detail: "It ended with exit code 1.",
  output: "boom",
  outputCut: false,
  repeatCount: 1,
  ...change,
});

describe("what a server says about tasks", () => {
  it("reads a normal answer", () => {
    const list = readTaskList({
      tasks: [task({ lastRun: { ...run(), output: undefined } })],
      limits: { perApp: 10, maxTimeoutSeconds: 1800 },
    });
    assert.equal(list.unreadable, 0);
    assert.equal(list.perApp, 10);
    assert.equal(list.tasks[0]?.lastRun?.detail, "It ended with exit code 1.");
    assert.deepEqual(list.tasks[0]?.savedBy, { isAi: false, name: "Owner", reviewed: true });
    assert.equal(readTaskRuns({ runs: [run()] })[0]?.output, "boom");
  });

  it("counts what it cannot read instead of breaking the page", () => {
    const list = readTaskList({
      tasks: [
        task(),
        null,
        "x",
        task({ name: { toString: "x" } }),
        task({ schedule: { kind: "every full moon" } }),
        task({ schedule: { kind: "weekly", days: "mon", time: "08:00" } }),
        task({ revision: "1" }),
      ],
    });
    assert.equal(list.tasks.length, 1);
    assert.equal(list.unreadable, 6);
    assert.equal(list.perApp, 10);
    assert.throws(() => readTaskList({ tasks: "none" }), /could not be read/);
    assert.throws(() => readTaskList(null), /could not be read/);
  });

  it("limits the size of texts and lists", () => {
    const long = "x".repeat(1_000_000);
    const [only] = readTaskList({ tasks: [task({ command: long, offReason: long })] }).tasks;
    assert.equal(only?.command.length, 8_000);
    assert.equal(only?.offReason?.length, 600);
    const many = Array.from({ length: 5_000 }, () => run({ output: long }));
    const runs = readTaskRuns({ runs: many });
    assert.equal(runs.length, 100);
    assert.equal(runs[0]?.output?.length, 8_000);
    assert.deepEqual(readTaskRuns({ runs: [run({ status: "<b>" }), run({ id: "1" })] }), []);
    assert.deepEqual(readTaskRuns("nothing"), []);
  });

  it("reads the preview of a schedule", () => {
    assert.deepEqual(
      readSchedulePreview({
        preview: { scheduleText: "Every hour", nextRuns: [{ text: "Thu" }, 5, { text: 1 }] },
      }),
      { scheduleText: "Every hour", nextRuns: ["Thu"] },
    );
    assert.deepEqual(readSchedulePreview(undefined), { scheduleText: "", nextRuns: [] });
  });
});

describe("the form", () => {
  it("gives back every schedule exactly as it was", () => {
    for (const schedule of [
      { kind: "minutes", every: 10 },
      { kind: "hours", every: 6 },
      { kind: "daily", time: "23:59" },
      { kind: "weekly", days: ["mon", "sun"], time: "07:30" },
      { kind: "monthly", day: 31, time: "00:00" },
      { kind: "cron", expression: "*/7 * * * *" },
    ]) {
      const [read] = readTaskList({ tasks: [task({ schedule })] }).tasks;
      assert.deepEqual(formSchedule(taskToForm(read!)), schedule);
    }
  });

  it("starts with sensible choices", () => {
    const form = { ...emptyTaskForm("Europe/Madrid"), name: "x", command: "y" };
    assert.deepEqual(formFields(form), {
      name: "x",
      command: "y",
      schedule: { kind: "daily", time: "08:00" },
      timeZone: "Europe/Madrid",
      timeoutSeconds: 300,
    });
    assert.ok(INTERVALS.some(([value]) => value === form.interval));
    assert.ok(TIME_LIMITS.some(([seconds]) => seconds === form.timeoutSeconds));
  });

  it("sends weekdays in order, however they were clicked", () => {
    const form = { ...emptyTaskForm("UTC"), repeat: "weekly" as const, days: ["fri" as const, "mon" as const] };
    assert.deepEqual(formSchedule(form), { kind: "weekly", days: ["mon", "fri"], time: "08:00" });
  });
});

describe("words and links", () => {
  it("says how long something took and when it comes", () => {
    assert.equal(formatDuration(12), "less than a second");
    assert.equal(formatDuration(1000), "1 second");
    assert.equal(formatDuration(59_400), "59 seconds");
    assert.equal(formatDuration(125_000), "2 min 5 s");
    assert.equal(formatDuration(1_800_000), "30 min");
    const now = Date.parse("2026-12-23T22:00:00Z");
    assert.equal(timeUntil("2026-12-23T22:00:10Z", now), "in less than a minute");
    assert.equal(timeUntil("2026-12-23T22:20:00Z", now), "in 20 min");
    assert.equal(timeUntil("2026-12-24T07:00:00Z", now), "in 9 h");
    assert.equal(timeUntil("2027-01-01T07:00:00Z", now), "in 8 days");
    assert.equal(timeUntil("nonsense", now), "");
  });

  it("shows run times in the time zone of the task", () => {
    const at = "2026-09-23T22:05:00.000Z";
    assert.equal(formatInZone(at, "Europe/Madrid"), "Thu 24 Sep 2026, 00:05");
    assert.equal(formatInZone(at, "America/New_York"), "Wed 23 Sep 2026, 18:05");
    assert.equal(formatInZone(at, "Mars/Base"), "Wed 23 Sep 2026, 22:05 UTC");
    assert.equal(formatInZone("nonsense", "UTC"), "nonsense");
  });

  it("opens the Tasks section from an alert", () => {
    const local = parseRoute("#/apps/shop/tasks");
    assert.deepEqual(local?.app, { slug: "shop", section: "tasks" });
    const other = parseRoute("#servers/srv_1/apps/blog/tasks");
    assert.equal(other?.scope, "srv_1");
    assert.deepEqual(other?.app, { slug: "blog", section: "tasks" });
    assert.match(formatRoute(local!), /apps\/shop\/tasks$/);
  });
});

it("refuses an approval whose schedule is not text", () => {
  const request = (schedule: unknown) => ({
    id: "apr_1",
    action: "save_task",
    summary: "Add a task",
    requestedBy: "Cursor",
    createdAt: "2026-12-23T07:00:00.000Z",
    targetSlug: "shop",
    status: "pending",
    riskLevel: "medium",
    payload: {},
    serverId: "srv_1",
    serverName: "London",
    executionReview: { kind: "app_command", label: "x", text: "y", payloadSha256: "", schedule },
  });
  const servers = [{ serverId: "srv_1", serverName: "London" }];
  const read = (schedule: unknown) =>
    readableApprovals({ approvals: [request(schedule)], servers } as never);
  assert.equal(read("Every day at 08:00").approvals.length, 1);
  assert.deepEqual(read({ evil: true }).unreadable, ["London"]);
});
