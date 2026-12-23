import {
  type AppTaskRun,
  RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  type RuntimeExecTaskInput,
  type RuntimeTaskResult,
  TASK_LIMITS,
  type TaskDefinition,
} from "@vpsagent/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppChangeLog } from "./app-changes.js";
import { AppTasks, OWNER_REQUESTER } from "./app-tasks.js";
import type { NotificationMessageEvent, NotificationResult } from "./notifications.js";
import { storedOutput } from "./task-runner.js";

const START = Date.parse("2026-12-23T10:00:30Z");
const MINUTE = 60_000;

const OK: RuntimeTaskResult = {
  exitCode: 0,
  stdout: "done\n",
  stderr: "",
  durationMs: 12.4,
  truncated: false,
  timedOut: false,
  containerChanged: false,
};

interface Call {
  input: RuntimeExecTaskInput;
  finish: (result?: Partial<RuntimeTaskResult>) => void;
  fail: (error: unknown) => void;
}

let store: RegistryStore;
let tasks: AppTasks;
let changes: AppChangeLog;
let clock: number;
let calls: Call[];
/** Answers at once when set; otherwise each test finishes its calls itself. */
let answer: ((input: RuntimeExecTaskInput) => Partial<RuntimeTaskResult> | Error) | null;
let busy: Set<string>;
let sent: NotificationMessageEvent[];
let delivery: NotificationResult;

function newTasks(): AppTasks {
  return new AppTasks({
    store,
    bridge: {
      execTask: (input: RuntimeExecTaskInput) => {
        const quick = answer?.(input);
        if (quick instanceof Error) return Promise.reject(quick);
        if (quick) return Promise.resolve({ ...OK, ...quick });
        return new Promise<RuntimeTaskResult>((resolve, reject) => {
          calls.push({
            input,
            finish: (result) => resolve({ ...OK, ...result }),
            fail: reject,
          });
        });
      },
    } as unknown as RuntimeBridge,
    changes,
    isAppBusy: (slug) => busy.has(slug),
    notifier: {
      sendMessage: async (event) => {
        sent.push(event);
        return delivery;
      },
    },
    now: () => clock,
    sleep: async () => {},
  });
}

function addApp(slug: string, status: "running" | "stopped" = "running") {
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
    status,
    cpuLimit: "1.0",
    memoryLimitMb: 256,
  } as Parameters<RegistryStore["upsertApp"]>[0]);
}

function add(change: Partial<TaskDefinition> = {}, slug = "shop") {
  const fields = {
    name: "Report",
    command: "node report.js",
    schedule: { kind: "minutes", every: 1 },
    timeZone: "UTC",
    ...change,
  };
  return tasks.save(tasks.prepareSave(slug, null, fields), OWNER_REQUESTER);
}

/** Moves the clock and looks at it, as the timer would. */
async function at(time: number) {
  clock = time;
  tasks.runner.tick();
  await settle();
}

/** Lets finished commands be written down, without waiting for running ones. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const history = (taskId: string) =>
  store.tasks.runs(taskId).map((run) => [run.status, run.detail, run.repeatCount] as const);
const last = (taskId: string) => store.tasks.lastRun(taskId) as AppTaskRun;
const nextRunAt = (taskId: string) => store.tasks.get(taskId)?.nextRunAt?.slice(0, 19);

beforeEach(() => {
  store = new RegistryStore(":memory:", { encryptionSecret: "test-secret" });
  changes = new AppChangeLog();
  clock = START;
  calls = [];
  answer = () => ({});
  busy = new Set();
  sent = [];
  delivery = { ok: true };
  addApp("shop");
  tasks = newTasks();
});
afterEach(() => {
  tasks.runner.stop();
  store.close();
});

describe("running on time", () => {
  it("runs a due task once, inside its app, and keeps the result", async () => {
    answer = null;
    const task = add({ timeoutSeconds: 600 });
    expect(nextRunAt(task.id)).toBe("2026-12-23T10:01:00");
    await at(START + 20_000);
    expect(calls).toHaveLength(0);

    await at(START + 31_000);
    expect(calls.map((call) => call.input)).toEqual([
      { slug: "shop", command: "node report.js", timeoutSeconds: 600 },
    ]);
    expect(tasks.list("shop")[0]).toMatchObject({ isRunning: true });
    // Written down before the command ends: a crash cannot repeat it.
    expect(nextRunAt(task.id)).toBe("2026-12-23T10:02:00");
    clock += 5000;
    calls[0]!.finish({ stdout: "sent 3 mails\n" });
    await settle();
    expect(last(task.id)).toMatchObject({
      status: "succeeded",
      trigger: "schedule",
      exitCode: 0,
      durationMs: 12,
      output: "sent 3 mails",
      startedAt: "2026-12-23T10:01:01.000Z",
      finishedAt: "2026-12-23T10:01:06.000Z",
    });
  });

  it("sets its own alarm for the next task", async () => {
    vi.useFakeTimers({ now: START });
    try {
      const task = add();
      tasks.runner.stop();
      // The runner reads the test's clock; let it follow the fake timers.
      const follow = setInterval(() => {
        clock = Date.now();
      }, 10);
      tasks.runner.start({ schedule: true });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(store.tasks.runs(task.id)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(store.tasks.runs(task.id)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(store.tasks.runs(task.id)).toHaveLength(6);
      clearInterval(follow);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does nothing for a task that is off, and removes one that was deleted", async () => {
    const off = add({ name: "off", enabled: false });
    const gone = add({ name: "gone" });
    tasks.delete(tasks.prepareAction("shop", gone.id), OWNER_REQUESTER);
    await at(START + 5 * MINUTE);
    expect(store.tasks.runs(off.id)).toEqual([]);
    expect(store.tasks.runs(gone.id)).toEqual([]);
  });

  it("lets one broken task not stop the others", async () => {
    const broken = add({ name: "broken" });
    const fine = add({ name: "fine" });
    (store as unknown as { db: import("node:sqlite").DatabaseSync }).db
      .prepare("UPDATE app_tasks SET command_enc = 'junk' WHERE id = ?")
      .run(broken.id);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await at(START + MINUTE);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
    expect(last(fine.id).status).toBe("succeeded");
  });
});

describe("the previous run is still going", () => {
  it("skips, never piles up, and shows the skips as one entry", async () => {
    answer = null;
    const task = add();
    for (let i = 1; i <= 5; i += 1) await at(START + i * MINUTE);
    expect(calls).toHaveLength(1);
    expect(history(task.id)).toEqual([
      ["skipped", "The run before it was still going, or may have been.", 4],
      ["running", null, 1],
    ]);
    calls[0]!.finish();
    await settle();
    await at(START + 6 * MINUTE);
    expect(calls).toHaveLength(2);
  });
});

describe("the app is not ready", () => {
  it("skips while the app is stopped, without calling it a failure", async () => {
    addApp("shop", "stopped");
    const task = add();
    for (let i = 1; i <= 3; i += 1) await at(START + i * MINUTE);
    expect(history(task.id)).toEqual([["skipped", "The app was stopped.", 3]]);
    expect(sent).toEqual([]);
  });

  it("skips when the container turns out not to be running", async () => {
    answer = () => new RuntimeBridgeError(409, 'App "shop" is not running.');
    const task = add();
    await at(START + MINUTE);
    expect(history(task.id)).toEqual([["skipped", "The app was not running.", 1]]);
    expect(sent).toEqual([]);
  });

  it("waits for a build to end, then runs once and not for every missed minute", async () => {
    const task = add();
    busy.add("shop");
    for (let i = 1; i <= 8; i += 1) await at(START + i * MINUTE);
    expect(store.tasks.runs(task.id)).toEqual([]);
    expect(tasks.list("shop")[0]?.waitingReason).toContain("updated or backed up");
    busy.clear();
    await at(START + 8 * MINUTE + 5000);
    expect(history(task.id)).toEqual([["succeeded", null, 1]]);
    expect(tasks.list("shop")[0]?.waitingReason).toBeNull();
    expect(nextRunAt(task.id)).toBe("2026-12-23T10:09:00");
  });

  it("gives up a run that is too late and says why", async () => {
    const task = add({ schedule: { kind: "hours", every: 1 } });
    busy.add("shop");
    await at(Date.parse("2026-12-23T11:00:00Z"));
    await at(Date.parse("2026-12-23T11:15:01Z"));
    expect(history(task.id)).toEqual([
      [
        "skipped",
        "It could not start within 15 minutes: the app was being updated or backed up.",
        1,
      ],
    ]);
    expect(nextRunAt(task.id)).toBe("2026-12-23T12:00:00");
  });

  it("tries again when the app or the helper was busy at the last moment", async () => {
    const task = add();
    for (const error of [
      new RuntimeBridgeError(423, 'App "shop" is busy with another change.'),
      new RuntimeBridgeError(
        503,
        "Host runtime bridge is unavailable: connect ECONNREFUSED /run/x.sock",
      ),
    ]) {
      answer = () => error;
      await at(clock + MINUTE);
      expect(store.tasks.runs(task.id)).toEqual([]);
      expect(tasks.list("shop")[0]?.waitingReason).toBeTruthy();
      const callsAfterFail = calls.length;
      // Calling tick() again before RETRY_MS must NOT busy-loop against the bridge.
      await at(clock + 100);
      expect(calls.length).toBe(callsAfterFail);
      answer = () => ({});
      await at(clock + 10_000);
      expect(last(task.id).status).toBe("succeeded");
      store.tasks.forgetRun(last(task.id));
    }
  });
});

describe("the app changes during a run", () => {
  it("does not report a failure when the app was rebuilt under the command", async () => {
    answer = null;
    const task = add();
    await at(START + MINUTE);
    changes.begin("shop", "restart");
    calls[0]!.finish({ exitCode: 137, containerChanged: true });
    await settle();
    expect(last(task.id)).toMatchObject({ status: "interrupted" });
    expect(last(task.id).detail).toContain("updated, restarted or stopped");
    expect(sent).toEqual([]);
  });

  it("still counts a success that ended before the rebuild", async () => {
    answer = null;
    const task = add();
    await at(START + MINUTE);
    changes.begin("shop", "restart");
    calls[0]!.finish({});
    await settle();
    expect(last(task.id).status).toBe("succeeded");
  });

  it("reports a failure during a backup, because a backup leaves the app running", async () => {
    answer = null;
    const task = add();
    await at(START + MINUTE);
    changes.begin("shop", "backup");
    calls[0]!.finish({ exitCode: 1 });
    await settle();
    expect(last(task.id).status).toBe("failed");
    // Unless the container was replaced, as when a backup is put back.
    await at(clock + MINUTE);
    changes.begin("shop", "backup");
    calls[1]!.finish({ exitCode: 1, containerChanged: true });
    await settle();
    expect(last(task.id).status).toBe("interrupted");
  });

  it("reports an app that went down by itself, for example out of memory", async () => {
    answer = () => ({ exitCode: 137, containerChanged: true });
    const task = add();
    await at(START + MINUTE);
    expect(last(task.id)).toMatchObject({ status: "failed" });
    expect(last(task.id).detail).toContain("app itself stopped or restarted");
    expect(sent).toHaveLength(1);
  });

  it("survives the app being deleted during a run", async () => {
    answer = null;
    const task = add();
    await at(START + MINUTE);
    store.deleteApp("shop");
    calls[0]!.finish({ exitCode: 137, containerChanged: true });
    await tasks.runner.whenIdle();
    expect(store.tasks.get(task.id)).toBeNull();
    expect(sent).toEqual([]);
  });
});

describe("restarts, missed runs and the clock", () => {
  it("marks a run as interrupted after a restart and waits for its time limit", async () => {
    answer = null;
    const task = add({ timeoutSeconds: 120 });
    await at(START + MINUTE);
    tasks.runner.stop();

    // A new process: nobody waits for the old command any more.
    answer = () => ({});
    tasks = newTasks();
    clock = START + MINUTE + 10_000;
    tasks.runner.start({ schedule: true });
    expect(last(task.id)).toMatchObject({ status: "interrupted" });
    expect(last(task.id).detail).toContain("VPSAgent was restarted");
    await at(START + 2 * MINUTE);
    expect(last(task.id).status).toBe("skipped");
    await at(START + 4 * MINUTE);
    expect(last(task.id).status).toBe("succeeded");
    expect(sent).toEqual([]);
  });

  it("does not run a backlog after a long pause", async () => {
    const hourly = add({ name: "hourly", schedule: { kind: "hours", every: 1 } });
    const daily = add({ name: "daily", schedule: { kind: "daily", time: "11:30" } });
    // Off from before 11:00 until 13:40.
    clock = Date.parse("2026-12-23T13:40:00Z");
    tasks.runner.start({ schedule: true });
    await settle();
    for (const task of [hourly, daily]) {
      expect(history(task.id)).toEqual([
        ["skipped", "VPSAgent was not running at the time.", 1],
      ]);
    }
    expect(nextRunAt(hourly.id)).toBe("2026-12-23T14:00:00");
    expect(nextRunAt(daily.id)).toBe("2026-12-24T11:30:00");
  });

  it("starts one late run after a short pause, such as an update of VPSAgent", async () => {
    const task = add();
    clock = START + 6 * MINUTE;
    tasks.runner.start({ schedule: true });
    await settle();
    expect(history(task.id)).toEqual([["succeeded", null, 1]]);
  });

  it("finds its way back when the server's clock was wrong", async () => {
    const task = add({ schedule: { kind: "hours", every: 1 } });
    // The clock was years ahead for a moment.
    await at(Date.parse("2031-01-01T00:00:00Z"));
    expect(nextRunAt(task.id)).toBe("2031-01-01T01:00:00");
    await at(START + MINUTE);
    expect(nextRunAt(task.id)).toBe("2026-12-23T11:00:00");
    // A small correction changes nothing.
    await at(Date.parse("2026-12-23T11:00:00Z"));
    await at(Date.parse("2026-12-23T10:59:59Z"));
    expect(nextRunAt(task.id)).toBe("2026-12-23T12:00:00");
  });
});

describe("many tasks at the same second", () => {
  it("runs two at a time and starts the others as soon as there is room", async () => {
    answer = null;
    const saved = ["a", "b", "c", "d"].map((name) => add({ name, command: `run ${name}` }));
    await at(START + MINUTE);
    expect(calls.map((call) => call.input.command)).toHaveLength(TASK_LIMITS.runningAtOnce);
    expect(tasks.list("shop").filter((task) => task.waitingReason)).toHaveLength(2);
    calls[0]!.finish();
    await settle();
    await at(clock + 100);
    expect(calls).toHaveLength(3);
    calls[1]!.finish();
    calls[2]!.finish();
    await settle();
    await at(clock + 100);
    expect(new Set(calls.map((call) => call.input.command)).size).toBe(4);
    calls[3]!.finish();
    await tasks.runner.whenIdle();
    for (const task of saved) expect(last(task.id).status).toBe("succeeded");
  });
});

describe("run now", () => {
  it("runs a task that is off without changing its schedule", async () => {
    const task = add({ enabled: false });
    const { run, finished } = tasks.runNow(
      tasks.prepareAction("shop", task.id),
      OWNER_REQUESTER,
    );
    expect(run).toMatchObject({ status: "running", trigger: "manual" });
    expect((await finished)?.status).toBe("succeeded");
    expect(store.tasks.get(task.id)).toMatchObject({ enabled: false, nextRunAt: null });
  });

  it("explains why it cannot start", async () => {
    answer = null;
    const task = add();
    const other = add({ name: "other" });
    const run = (id: string) =>
      tasks.runNow(tasks.prepareAction("shop", id), OWNER_REQUESTER);
    const first = run(task.id);
    expect(() => run(task.id)).toThrow(/still running/);
    expect(() => run(other.id)).toThrow(/started by hand is still running/);
    calls[0]!.finish();
    await first.finished;
    busy.add("shop");
    expect(() => run(task.id)).toThrow(/updated or backed up/);
    busy.clear();
    addApp("shop", "stopped");
    expect(() => run(task.id)).toThrow(/is stopped/);
    addApp("shop");
    answer = () => new RuntimeBridgeError(423, "busy");
    expect(await run(task.id).finished).toMatchObject({
      status: "skipped",
      detail: "It could not start: the app or the server was busy.",
    });
  });
});

describe("how a run ended", () => {
  it.each<[string, Partial<RuntimeTaskResult> | Error, string, string]>([
    ["an exit code", { exitCode: 2 }, "failed", "It ended with exit code 2."],
    ["a missing command", { exitCode: 127 }, "failed", "not found inside the app"],
    ["the time limit", { exitCode: 143, timedOut: true }, "failed", "time limit of 5 minutes"],
    [
      "an older Runtime Bridge",
      new RuntimeBridgeError(501, "needs a one-time update"),
      "failed",
      "needs a one-time update",
    ],
    [
      "a lost connection",
      new RuntimeBridgeError(503, "Host runtime bridge is unavailable: socket hang up"),
      "interrupted",
      "not known",
    ],
    [
      "another problem, without secrets",
      new RuntimeBridgeError(500, "boom TOKEN=abcdef123456"),
      "failed",
      "It could not run: boom TOKEN=[REDACTED]",
    ],
  ])("explains %s", async (_name, result, status, detail) => {
    answer = () => result;
    const task = add();
    await at(START + MINUTE);
    expect(last(task.id).status).toBe(status);
    expect(last(task.id).detail).toContain(detail);
  });
});

describe("stored output", () => {
  it("removes the app's own keys before anything is stored", async () => {
    store.setAppEnvVars("shop", [
      { key: "MAIL_CODE", value: "plain-looking-value", isSecret: true },
    ]);
    answer = () => {
      // Changed while the command runs: both values must go.
      store.setAppEnvVars("shop", [
        { key: "MAIL_CODE", value: "the-newer-value", isSecret: true },
      ]);
      return { stdout: "a plain-looking-value b", stderr: "c the-newer-value d", exitCode: 1 };
    };
    const task = add();
    await at(START + MINUTE);
    expect(last(task.id).output).toBe("a [REDACTED] b\nc [REDACTED] d");
  });

  it("keeps the end and always leaves room for errors", () => {
    const text = (length: number, end: string) => "x".repeat(length) + end;
    const cut = storedOutput(
      { stdout: text(9000, "OUT"), stderr: text(9000, "ERR"), truncated: false },
      [],
    );
    expect(cut.output!.length).toBeLessThanOrEqual(TASK_LIMITS.outputChars);
    expect(cut.output).toContain("OUT\n");
    expect(cut.output!.endsWith("ERR")).toBe(true);
    expect(cut.outputCut).toBe(true);
    expect(storedOutput({ stdout: "", stderr: "", truncated: false }, [])).toEqual({
      output: null,
      outputCut: false,
    });
  });

  it("never shows the second half of a key that was cut in two", () => {
    const secret = `K${"abcdefgh".repeat(20)}`;
    const { output } = storedOutput(
      { stdout: `${secret.slice(80)}${"-".repeat(3000)}end`, stderr: "", truncated: true },
      [secret],
    );
    expect(output).not.toContain("abcdefgh");
    expect(output!.endsWith("end")).toBe(true);
  });
});

describe("alerts", () => {
  const failing = () => ({ exitCode: 1 });
  const working = () => ({});

  it("tells once when a task starts to fail and once when it works again", async () => {
    add();
    answer = failing;
    for (let i = 1; i <= 30; i += 1) await at(START + i * MINUTE);
    expect(sent.map((event) => event.kind)).toEqual(["task_failed"]);
    expect(sent[0]).toMatchObject({ slug: "shop", linkPath: "/#/apps/shop/tasks" });
    expect(sent[0]!.body).toContain("exit code 1");
    expect(sent[0]!.body).toContain("Every minute, UTC time");
    answer = working;
    for (let i = 31; i <= 40; i += 1) await at(START + i * MINUTE);
    expect(sent.map((event) => event.kind)).toEqual(["task_failed", "task_recovered"]);
  });

  it("does not flood when a task fails and works in turns", async () => {
    add();
    for (let i = 1; i <= 59; i += 1) {
      answer = i % 2 ? failing : working;
      await at(START + i * MINUTE);
    }
    expect(sent.map((event) => event.kind)).toEqual(["task_failed", "task_recovered"]);
    for (let i = 60; i <= 64; i += 1) {
      answer = failing;
      await at(START + i * MINUTE);
    }
    expect(sent.map((event) => event.kind)).toEqual([
      "task_failed",
      "task_recovered",
      "task_failed",
    ]);
  });

  it("counts as told only when the message was delivered", async () => {
    add();
    answer = failing;
    delivery = { ok: false, error: "HTTP 500" };
    for (let i = 1; i <= 9; i += 1) await at(START + i * MINUTE);
    expect(sent).toHaveLength(1);
    delivery = { ok: true };
    for (let i = 10; i <= 20; i += 1) await at(START + i * MINUTE);
    expect(sent).toHaveLength(2);
    // A restart of VPSAgent does not repeat it.
    tasks = newTasks();
    await at(START + 21 * MINUTE);
    expect(sent).toHaveLength(2);
  });

  it("owes nothing when the alerts are switched off", async () => {
    const task = add();
    answer = failing;
    delivery = { ok: false, isMuted: true };
    await at(START + MINUTE);
    expect(store.tasks.alertState(task.id).told).toBe(false);
    store.tasks.setAlertState(task.id, { told: true, toldAt: clock });
    answer = working;
    await at(START + 2 * MINUTE);
    expect(store.tasks.alertState(task.id).told).toBe(false);
  });

  it("stays silent about skipped and interrupted runs", async () => {
    add();
    answer = () => new RuntimeBridgeError(504, "timed out");
    await at(START + MINUTE);
    expect(sent).toEqual([]);
  });
});
