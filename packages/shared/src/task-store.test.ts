import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EARLY_WARNING_SWITCH } from "./early-warnings.js";
import { RegistryStore, TASK_PASS_REVOKED_NOTE } from "./store.js";
import { TaskConflictError } from "./task-store.js";
import {
  TASK_LIMITS,
  TaskChangeSchema,
  TaskDefinitionSchema,
  type TaskDefinition,
  type TaskSaver,
} from "./tasks.js";

const NOW = Date.parse("2026-12-23T10:00:00Z");
const OWNER: TaskSaver = { tokenId: null, name: "You", reviewed: true };

function definition(change: Partial<TaskDefinition> = {}): TaskDefinition {
  return TaskDefinitionSchema.parse({
    name: "Report",
    command: "node report.js",
    schedule: { kind: "daily", time: "08:00" },
    timeZone: "Europe/Madrid",
    ...change,
  });
}

let store: RegistryStore;

function addApp(slug: string) {
  store.upsertApp({
    slug,
    name: slug,
    sourceType: "image",
    image: "nginx",
    gitRepoUrl: null,
    gitBranch: null,
    domain: null,
    folderPath: `/opt/vpsagent/apps/${slug}`,
    internalPort: 3000,
    status: "running",
    cpuLimit: "1.0",
    memoryLimitMb: 256,
  } as Parameters<RegistryStore["upsertApp"]>[0]);
}

function add(change: Partial<TaskDefinition> = {}, savedBy = OWNER, slug = "shop") {
  return store.tasks.create(
    slug,
    definition(change),
    savedBy,
    new Date(NOW + 60_000),
    NOW,
  );
}

beforeEach(() => {
  store = new RegistryStore(":memory:", { encryptionSecret: "test-secret" });
  addApp("shop");
});
afterEach(() => store.close());

describe("task definitions", () => {
  it("fills in the defaults and tidies the name", () => {
    expect(definition({ name: "  Send   report " })).toEqual({
      name: "Send report",
      command: "node report.js",
      schedule: { kind: "daily", time: "08:00" },
      timeZone: "Europe/Madrid",
      timeoutSeconds: 300,
      enabled: true,
    });
  });

  it("refuses what cannot run or cannot be shown", () => {
    for (const bad of [
      { name: "" },
      { name: "x".repeat(61) },
      { name: "a\u202eb" },
      { command: "   " },
      { command: "a\0b" },
      { command: "x".repeat(8001) },
      { timeoutSeconds: 1801 },
      { timeoutSeconds: 1 },
      { timeZone: "Mars/Base" },
      { extra: 1 },
    ]) {
      const input = { ...definition(), ...bad };
      expect(TaskDefinitionSchema.safeParse(input).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("changes only the fields that are present", () => {
    expect(TaskChangeSchema.parse({ enabled: false })).toEqual({ enabled: false });
  });
});

describe("TaskStore", () => {
  it("keeps a task and stores its command encrypted", () => {
    const task = add({ command: "curl -u me:hunter2 https://example.com" });
    expect(store.tasks.get(task.id)).toMatchObject({
      slug: "shop",
      command: "curl -u me:hunter2 https://example.com",
      revision: 1,
      offReason: null,
      savedBy: OWNER,
      nextRunAt: new Date(NOW + 60_000).toISOString(),
    });
    const raw = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db
      .prepare("SELECT command_enc FROM app_tasks")
      .get() as { command_enc: string };
    expect(raw.command_enc).toMatch(/^gcm:/);
    expect(raw.command_enc).not.toContain("hunter2");
  });

  it("limits the number of tasks per app and keeps names unique", () => {
    for (let i = 0; i < TASK_LIMITS.perApp; i += 1) add({ name: `Task ${i}` });
    expect(() => add({ name: "One more" })).toThrow(/already has 10 tasks/);
    addApp("blog");
    add({ name: "Task 0" }, OWNER, "blog");
    expect(() => add({ name: "TASK 0" }, OWNER, "blog")).toThrow(TaskConflictError);
  });

  it("refuses a change that was made from an older copy", () => {
    const task = add();
    const changed = store.tasks.update(
      task.id,
      1,
      definition({ command: "node new.js" }),
      OWNER,
      new Date(NOW + 1),
      NOW,
    );
    expect(changed).toMatchObject({ revision: 2, command: "node new.js" });
    expect(() =>
      store.tasks.update(task.id, 1, definition(), OWNER, null, NOW),
    ).toThrow(/changed in the meantime/);
    store.tasks.delete(task.id);
    expect(() =>
      store.tasks.update(task.id, 2, definition(), OWNER, null, NOW),
    ).toThrow(/deleted/);
  });

  it("has no next run while a task is off", () => {
    const task = add({ enabled: false });
    expect(task.nextRunAt).toBeNull();
    store.tasks.setNextRun(task.id, NOW);
    expect(store.tasks.get(task.id)?.nextRunAt).toBeNull();
    expect(store.tasks.due(NOW + 1e9)).toEqual([]);
  });

  it("lists due tasks, the longest waiting first", () => {
    const late = add({ name: "late" });
    const later = add({ name: "later" });
    store.tasks.setNextRun(late.id, NOW - 5000);
    store.tasks.setNextRun(later.id, NOW - 1000);
    add({ name: "future" });
    expect(store.tasks.due(NOW).map((task) => task.id)).toEqual([late.id, later.id]);
    expect(store.tasks.nextDueAfter(NOW)).toBe(NOW + 60_000);
  });

  it("removes tasks and history with their app, also during a run", () => {
    const task = add();
    const run = store.tasks.startRun(task.id, "schedule", NOW, NOW + 1000);
    store.deleteApp("shop");
    expect(store.tasks.get(task.id)).toBeNull();
    expect(store.tasks.runs(task.id)).toEqual([]);
    expect(
      store.tasks.finishRun(run, { status: "succeeded", finishedAt: NOW }),
    ).toBeNull();
  });

  it("keeps tasks when the app is saved again, as every deploy does", () => {
    const task = add();
    addApp("shop");
    expect(store.tasks.get(task.id)).not.toBeNull();
  });

  it("keeps the newest runs and the newest failures", () => {
    const task = add();
    for (let i = 0; i < 40; i += 1) {
      const run = store.tasks.startRun(task.id, "schedule", NOW + i, NOW + i + 1);
      store.tasks.finishRun(run, {
        status: i < 6 ? "failed" : "succeeded",
        finishedAt: NOW + i,
        exitCode: i < 6 ? 1 : 0,
      });
    }
    const runs = store.tasks.runs(task.id);
    expect(runs).toHaveLength(TASK_LIMITS.keptRuns + TASK_LIMITS.keptFailures);
    expect(runs.filter((run) => run.status === "failed")).toHaveLength(3);
  });

  it("counts the same skip in a row instead of filling the history", () => {
    const task = add();
    for (let i = 0; i < 50; i += 1) {
      store.tasks.recordSkip(task.id, "The app is stopped.", NOW + i * 60_000);
    }
    store.tasks.recordSkip(task.id, "Something else.", NOW);
    const runs = store.tasks.runs(task.id);
    expect(runs.map((run) => [run.detail, run.repeatCount])).toEqual([
      ["Something else.", 1],
      ["The app is stopped.", 50],
    ]);
  });

  it("marks runs as interrupted after a restart and remembers how long they may last", () => {
    const task = add();
    store.tasks.startRun(task.id, "schedule", NOW, NOW + 300_000);
    expect(store.tasks.interruptRunning("VPSAgent was restarted.", NOW + 1000)).toBe(1);
    expect(store.tasks.lastRun(task.id)).toMatchObject({
      status: "interrupted",
      detail: "VPSAgent was restarted.",
    });
    expect(store.tasks.isStillGoing(task.id, NOW + 1000)).toBe(true);
    expect(store.tasks.isStillGoing(task.id, NOW + 300_000)).toBe(false);
  });
});

describe("a revoked pass", () => {
  it("switches off only the tasks the owner never looked at", () => {
    const { record } = store.createMcpToken({ name: "Helper", scope: "auto-approve" });
    const other = store.createMcpToken({ name: "Other", scope: "auto-approve" }).record;
    const by = (tokenId: string, reviewed: boolean): TaskSaver => ({
      tokenId,
      name: "Helper",
      reviewed,
    });
    const unseen = add({ name: "unseen" }, by(record.id, false));
    const approved = add({ name: "approved" }, by(record.id, true));
    const others = add({ name: "others" }, by(other.id, false));
    const mine = add({ name: "mine" });

    expect(store.revokeMcpToken(record.id)).toBe(true);

    expect(store.tasks.get(unseen.id)).toMatchObject({
      enabled: false,
      nextRunAt: null,
      offReason: TASK_PASS_REVOKED_NOTE,
      revision: 2,
    });
    for (const kept of [approved, others, mine]) {
      expect(store.tasks.get(kept.id)?.enabled, kept.name).toBe(true);
    }
    expect(store.listAuditEvents({ limit: 5 }).map((event) => event.action)).toContain(
      "task.switched_off_pass_revoked",
    );
  });
});

it("has its own switch for alerts, on by default", () => {
  expect(store.getNotificationSettings().notifyOnTaskFailure).toBe(true);
  expect(
    store.updateNotificationSettings({ notifyOnTaskFailure: false }),
  ).toMatchObject({ notifyOnTaskFailure: false, notifyOnDeployFailure: true });
  expect(store.getNotificationConfigForRuntime().notifyOnTaskFailure).toBe(false);
  // Saving something else leaves it alone.
  expect(
    store.updateNotificationSettings({ notifyOnAppDown: false }).notifyOnTaskFailure,
  ).toBe(false);
});

it("switches early warnings on for settings saved by an older version, and keeps a choice", () => {
  const names = Object.values(EARLY_WARNING_SWITCH);
  store.setSetting("notification_settings", {
    enabled: true,
    channel: "webhook",
    notifyOnApproval: false,
    notifyOnDiskFull: "broken",
  });
  const old = store.getNotificationSettings();
  expect(old).toMatchObject({ enabled: true, channel: "webhook", notifyOnApproval: false });
  expect(names.map((name) => old[name])).toEqual(names.map(() => true));

  for (const name of names) {
    store.updateNotificationSettings({ [name]: false });
    // Neither saving something else nor sending an alert changes it.
    store.updateNotificationSettings({ notifyOnSignIn: false });
    store.recordNotificationDelivery(true);
    const { [name]: isOn, ...others } = store.getNotificationConfigForRuntime();
    expect(isOn).toBe(false);
    expect(names.filter((n) => n !== name).every((n) => others[n as keyof typeof others])).toBe(true);
    store.updateNotificationSettings({ [name]: true });
  }
});
