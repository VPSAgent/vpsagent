import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AppStatus,
  RegistryStore,
  type RuntimeAppVisits,
  type RuntimeBridge,
  RuntimeBridgeError,
  isAsleep,
} from "@vpsagent/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVpsAgentApp } from "./app.js";
import { OWNER_REQUESTER } from "./app-tasks.js";
import { createStubBridge } from "./bridge.test-support.js";
import type { AppExecutor } from "./executor.js";
import { diagnoseApp } from "./mcp-diagnostics.js";

const START = Date.parse("2026-12-27T10:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let tmp: string;
let store: RegistryStore;
let executor: AppExecutor;
let built: ReturnType<typeof createVpsAgentApp>;
/** What the bridge was told to do, in order. */
let done: string[];
let live: Record<string, AppStatus>;
let visits: RuntimeAppVisits;
let freeMb: number;
let ready: boolean;
let alerts: string[];
let bridge: RuntimeBridge;

function addApp(slug: string, change: Record<string, unknown> = {}) {
  live[slug] = "running";
  visits[slug] = { lastVisitAt: null, notesSince: null, openRequests: 0, wakesOnVisit: true };
  store.upsertApp({
    slug,
    name: slug,
    sourceType: "image",
    image: "nginx",
    gitRepoUrl: null,
    gitBranch: null,
    dockerfilePath: "Dockerfile",
    domain: `${slug}.example.com`,
    folderPath: path.join(tmp, slug),
    internalPort: 3000,
    status: "running",
    cpuLimit: "0.5",
    memoryLimitMb: 256,
    companions: [],
    ...change,
  } as Parameters<RegistryStore["upsertApp"]>[0]);
}

const app = (slug = "shop") => store.getApp(slug)!;
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
const visited = (slug: string, at = Date.now()) => {
  visits[slug] = { lastVisitAt: at / 1000, notesSince: null, openRequests: 0, wakesOnVisit: true };
};

/** An app that fell asleep the normal way. */
async function asleep(slug = "shop", change: Record<string, unknown> = {}) {
  addApp(slug, change);
  await executor.updateAppSettings(slug, { sleepAfterHours: 1 }, "user");
  pass(HOUR);
  await executor.sleeping.check();
  expect(isAsleep(app(slug))).toBe(true);
  done = [];
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-sleep-"));
  store = new RegistryStore(":memory:", { encryptionSecret: "sleeping-apps-test-secret-32-bytes" });
  done = [];
  live = {};
  visits = {};
  freeMb = 2000;
  ready = true;
  alerts = [];
  bridge = createStubBridge({
    getStatuses: async () => ({ ...live }),
    getAppVisits: async (slugs) => {
      done.push(`visits ${slugs.join(",")}`);
      return Object.fromEntries(slugs.map((slug) => [slug, visits[slug]!]));
    },
    getHostPerformance: async () => {
      throw new Error("no numbers");
    },
    getHostStats: async () =>
      ({ metrics: { memoryAvailableMb: freeMb } }) as Awaited<ReturnType<RuntimeBridge["getHostStats"]>>,
    lifecycle: async (slug, action) => {
      done.push(`${action} ${slug}`);
      live[slug] = action === "stop" ? "stopped" : "running";
      return { ok: true, slug, status: live[slug] } as Awaited<ReturnType<RuntimeBridge["lifecycle"]>>;
    },
    waitForReadiness: async () =>
      ({ ready, reason: ready ? null : "It did not answer." }) as Awaited<
        ReturnType<RuntimeBridge["waitForReadiness"]>
      >,
    routeCaddy: async ({ slug, domain, wakeOnVisit }) => {
      done.push(`route ${slug}${wakeOnVisit ? " wakes" : ""}`);
      return { ok: true, slug, domain, routed: Boolean(domain), wakesOnVisit: wakeOnVisit === true };
    },
    execInApp: async ({ slug }) => {
      done.push(`exec ${slug}`);
      return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 1, truncated: false, timedOut: false };
    },
  } as Partial<RuntimeBridge>);
  built = createVpsAgentApp({
    store,
    bridge,
    appsRoot: tmp,
    sessionSecret: "sleep-test-session-secret",
    trustProxy: true,
    defaultPeerIp: "172.18.0.2",
  });
  executor = built.executor;
  vi.spyOn(built.notifier, "sendMessage").mockImplementation(async (event) => {
    alerts.push(event.title);
    return { ok: true };
  });
});
afterEach(() => {
  built.healthAlerter.stop();
  built.backupScheduler.stop();
  vi.useRealTimers();
  store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("choosing when an app sleeps", () => {
  it("changes the route only when sleeping goes on or off", async () => {
    addApp("shop");
    const on = await executor.updateAppSettings("shop", { sleepAfterHours: 6 }, "user");
    expect(on.app.sleep?.afterHours).toBe(6);
    expect(done).toEqual(["route shop wakes"]);
    await executor.updateAppSettings("shop", { sleepAfterHours: 24 }, "user");
    expect(done).toHaveLength(1);
    await executor.updateAppSettings("shop", { sleepAfterHours: null }, "user");
    expect(done).toEqual(["route shop wakes", "route shop"]);
  });

  it("keeps waking on visits after a change of the address", async () => {
    addApp("shop");
    await executor.updateAppSettings("shop", { sleepAfterHours: 6 }, "user");
    done = [];
    await executor.setAppDomain("shop", { domain: "new.example.com" }, "user");
    expect(done).toContain("route shop wakes");
  });

  it("begins the time again when an app gets an address back", async () => {
    addApp("shop");
    await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
    await executor.setAppDomain("shop", { domain: null }, "user");
    pass(5 * HOUR);
    await executor.setAppDomain("shop", { domain: "new.example.com" }, "user");
    pass(50 * MINUTE);
    await executor.sleeping.check();
    expect(app().status).toBe("running");
    pass(10 * MINUTE);
    await executor.sleeping.check();
    expect(isAsleep(app())).toBe(true);
  });

  it("refuses other times and apps that cannot sleep", async () => {
    addApp("shop");
    addApp("bot", { domain: null });
    const set = (slug: string, sleepAfterHours: number) =>
      executor.updateAppSettings(slug, { sleepAfterHours }, "user");
    await expect(set("shop", 2)).rejects.toThrow(/1, 6, 24, 72, 168/);
    await expect(set("bot", 6)).rejects.toThrow(/no web address/);
    expect(done).toEqual([]);
  });

  it("changes nothing when another field of the same change is refused", async () => {
    addApp("shop");
    await expect(
      executor.updateAppSettings("shop", { sleepAfterHours: 1, gitBranch: "main" }, "user"),
    ).rejects.toThrow(/only apply to GitHub apps/);
    expect(app().sleep?.afterHours).toBeNull();
    await expect(
      executor.updateAppSettings("shop", { sleepAfterHours: 2, name: "New name" }, "user"),
    ).rejects.toThrow(/1, 6, 24/);
    expect(app().name).toBe("shop");
    const both = await executor.updateAppSettings("shop", { sleepAfterHours: 1, name: "New name" }, "user");
    expect(both.app).toMatchObject({ name: "New name", sleep: { afterHours: 1 } });
  });

  it("stays off when the server helper is too old or refuses", async () => {
    addApp("shop");
    bridge.routeCaddy = async () => {
      throw new RuntimeBridgeError(501, "The host Runtime Bridge needs a one-time update.");
    };
    await expect(
      executor.updateAppSettings("shop", { sleepAfterHours: 6 }, "user"),
    ).rejects.toThrow(/one-time update/);
    expect(app().sleep?.afterHours).toBeNull();
  });

  it("wakes the app when sleeping is switched off", async () => {
    await asleep();
    await executor.updateAppSettings("shop", { sleepAfterHours: null }, "user");
    expect(app().status).toBe("running");
    expect(done).toEqual(["start shop", "route shop"]);
  });
});

describe("falling asleep", () => {
  it("waits for the chosen time, counted from the last visit", async () => {
    addApp("shop");
    await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
    pass(50 * MINUTE);
    visited("shop");
    await executor.sleeping.check();
    pass(50 * MINUTE);
    await executor.sleeping.check();
    expect(app().status).toBe("running");
    pass(10 * MINUTE);
    await executor.sleeping.check();
    expect(isAsleep(app())).toBe(true);
    expect(done.at(-1)).toBe("stop shop");
    expect(app().sleep?.lastVisitAt).toBe(new Date(START + 50 * MINUTE).toISOString());
  });

  it("leaves apps alone that never got the setting", async () => {
    addApp("shop");
    pass(1000 * HOUR);
    await executor.sleeping.check();
    expect(done).toEqual([]);
    expect(app().status).toBe("running");
  });

  it("stays awake while somebody is connected, however long that takes", async () => {
    addApp("chat");
    await executor.updateAppSettings("chat", { sleepAfterHours: 1 }, "user");
    visits.chat = { lastVisitAt: null, notesSince: null, openRequests: 1, wakesOnVisit: true };
    for (let i = 0; i < 5; i += 1) {
      pass(HOUR);
      await executor.sleeping.check();
    }
    expect(app("chat").status).toBe("running");
  });

  it("notices a visitor who comes while the round is going on", async () => {
    addApp("shop");
    await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
    pass(HOUR);
    bridge.getHostPerformance = async () => {
      visited("shop");
      throw new Error("no numbers");
    };
    await executor.sleeping.check();
    expect(app().status).toBe("running");
    expect(done).not.toContain("stop shop");
  });

  it("does nothing when nobody can say whether there were visitors", async () => {
    addApp("shop");
    await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
    pass(HOUR);
    bridge.getAppVisits = async () => {
      throw new RuntimeBridgeError(502, "Caddy's answer about visits could not be read.");
    };
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    await executor.sleeping.check();
    expect(app().status).toBe("running");
    expect(said).toHaveBeenCalled();
  });

  it("does not count an app without readable notes as an app without visitors", async () => {
    addApp("shop");
    addApp("blog");
    await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
    await executor.updateAppSettings("blog", { sleepAfterHours: 1 }, "user");
    pass(HOUR);
    bridge.getAppVisits = async () => ({ blog: visits.blog! });
    await executor.sleeping.check();
    expect(app("shop").status).toBe("running");
    expect(isAsleep(app("blog"))).toBe(true);
  });

  it("stays awake when notes were lost that nobody had read yet", async () => {
    addApp("shop");
    await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
    const lostBefore = (at: number) => {
      visits.shop = { lastVisitAt: null, notesSince: at / 1000, openRequests: 0, wakesOnVisit: true };
    };
    pass(50 * MINUTE);
    await executor.sleeping.check();
    pass(10 * MINUTE);
    // A flood of failed requests pushed out what came between the last look and 2 minutes ago.
    const since = Date.now() - 2 * MINUTE;
    lostBefore(since);
    await executor.sleeping.check();
    expect(app().status).toBe("running");
    expect(app().sleep?.lastVisitAt).toBeNull();
    // The flood goes on, but from now on every note is read before it is lost.
    for (let i = 0; i < 11; i += 1) {
      pass(5 * MINUTE);
      lostBefore(Date.now() - 6 * MINUTE);
      await executor.sleeping.check();
      expect(app().status).toBe("running");
    }
    pass(5 * MINUTE);
    lostBefore(Date.now() - 6 * MINUTE);
    await executor.sleeping.check();
    expect(isAsleep(app())).toBe(true);
  });

  it("leaves the app awake while a task started by hand runs, also after the task is deleted", async () => {
    addApp("shop");
    await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
    let end!: () => void;
    bridge.execTask = () =>
      new Promise((resolve) => {
        end = () => resolve({ exitCode: 0, stdout: "", stderr: "", durationMs: 1, truncated: false, timedOut: false, containerChanged: false });
      });
    const { tasks } = executor;
    const task = tasks.save(
      tasks.prepareSave("shop", null, {
        name: "Report",
        command: "node report.js",
        schedule: { kind: "daily", time: "08:00" },
        timeZone: "UTC",
        timeoutSeconds: 1800,
      }),
      OWNER_REQUESTER,
    );
    pass(HOUR);
    let finished: Promise<unknown> = Promise.resolve();
    // It starts after the round looked at the tasks, but before the app is stopped.
    bridge.getHostPerformance = async () => {
      finished = tasks.runner.runNow(task).finished;
      throw new Error("no numbers");
    };
    await executor.sleeping.check();
    expect(app().status).toBe("running");

    store.tasks.delete(task.id);
    pass(10 * MINUTE);
    await executor.sleeping.check();
    expect(app().status).toBe("running");
    end();
    await finished;
    pass(2 * HOUR);
    bridge.getHostPerformance = async () => {
      throw new Error("no numbers");
    };
    await executor.sleeping.check();
    expect(isAsleep(app())).toBe(true);
  });

  it("repairs a route that would not wake the app, instead of falling asleep", async () => {
    addApp("shop");
    // VPSAgent stopped after saving the choice and before telling Caddy.
    store.sleeping.setAfterHours("shop", 1, Date.now());
    visits.shop!.wakesOnVisit = false;
    pass(HOUR);
    await executor.sleeping.check();
    expect(app().status).toBe("running");
    expect(done.at(-1)).toBe("route shop wakes");
    visits.shop!.wakesOnVisit = true;
    // Visits before the repair were not written down, so its hour begins again.
    await executor.sleeping.check();
    expect(app().status).toBe("running");
    pass(HOUR);
    await executor.sleeping.check();
    expect(isAsleep(app())).toBe(true);
  });

  it("is not an app that went down", async () => {
    addApp("shop");
    store.updateNotificationSettings({
      enabled: true,
      channel: "webhook",
      webhookUrl: "https://hooks.example.com/alerts",
      notifyOnAppDown: true,
    });
    await built.healthAlerter.checkOnce();
    await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
    pass(HOUR);
    await executor.sleeping.check();
    // Many programs end with an error code when they are told to stop.
    live.shop = "error";
    await built.healthAlerter.checkOnce();
    expect(isAsleep(app())).toBe(true);
    expect(alerts).toEqual([]);
  });
});

describe("waking up", () => {
  it("starts the app once for many visitors, and no other app", async () => {
    await asleep("shop");
    await asleep("blog");
    const all = await Promise.all(
      Array.from({ length: 20 }, () => executor.sleeping.wake("shop", "visit")),
    );
    expect(new Set(all.map((one) => one.state))).toEqual(new Set(["awake"]));
    expect(done).toEqual(["start shop"]);
    expect(app("shop").sleep).toMatchObject({ asleepSince: null, wakesLastDay: 1 });
    expect(isAsleep(app("blog"))).toBe(true);
    // Its hour begins again.
    pass(50 * MINUTE);
    await executor.sleeping.check();
    expect(app("shop").status).toBe("running");
  });

  /** Runs `meanwhile` while the app is being stopped for its nap. */
  async function duringTheStop(meanwhile: () => void, stopFails = false) {
    addApp("shop");
    await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
    pass(HOUR);
    done = [];
    const { lifecycle } = bridge;
    bridge.lifecycle = async (slug, action) => {
      if (action === "stop") {
        meanwhile();
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (stopFails) throw new RuntimeBridgeError(502, "Docker did not answer.");
      }
      return lifecycle(slug, action);
    };
    await executor.sleeping.check();
  }

  it.each([false, true])("keeps a visitor who comes while the app falls asleep (stop fails: %s)", async (stopFails) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let visit!: Promise<{ state: string }>;
    await duringTheStop(() => (visit = executor.sleeping.wake("shop", "visit")), stopFails);
    expect((await visit).state).toBe("awake");
    expect(app().status).toBe("running");
    expect(app().sleep?.asleepSince).toBeNull();
    expect(done.filter((step) => !step.startsWith("visits"))).toEqual(stopFails ? [] : ["stop shop", "start shop"]);
  });

  describe("when a nap was written down but never finished", () => {
    /** VPSAgent stopped after marking the app, before or after Docker stopped it. */
    async function halfway(docker: AppStatus) {
      addApp("shop");
      await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
      store.sleeping.markAsleep("shop", null);
      live.shop = docker;
      done = [];
    }

    it.each(["stopped", "error"] as const)("wakes an app that Docker calls %s, before and after a round", async (docker) => {
      await halfway(docker);
      expect((await executor.sleeping.wake("shop", "visit")).state).toBe("awake");
      expect(done).toEqual(["start shop"]);

      await halfway(docker);
      await executor.sleeping.check();
      expect(isAsleep(app())).toBe(true);
      expect((await executor.sleeping.wake("shop", "visit")).state).toBe("awake");
    });

    it("leaves an app alone that still runs", async () => {
      await halfway("running");
      await executor.sleeping.check();
      expect(app()).toMatchObject({ status: "running", sleep: { asleepSince: null } });
      await halfway("running");
      expect((await executor.sleeping.wake("shop", "visit")).state).toBe("awake");
      expect(done).toEqual([]);
    });

    it("keeps the mark while Docker cannot say", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await halfway("stopped");
      const { getStatuses } = bridge;
      bridge.getStatuses = async () => {
        throw new Error("no answer");
      };
      await executor.sleeping.check();
      expect(app().sleep?.asleepSince).not.toBeNull();
      bridge.getStatuses = getStatuses;
      expect((await executor.sleeping.wake("shop", "visit")).state).toBe("awake");
    });

    it("counts an app as asleep that stopped although the stop reported an error", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await duringTheStop(() => (live.shop = "stopped"), true);
      expect(isAsleep(app())).toBe(true);
    });
  });

  it("runs a command only after the app that was falling asleep is awake again", async () => {
    let command!: Promise<unknown>;
    await duringTheStop(() => (command = executor.execInApp({ slug: "shop", command: "ls" }, "user")));
    await command;
    expect(done.slice(-3)).toEqual(["stop shop", "start shop", "exec shop"]);
  });

  it("never starts an app that a person stopped, also while it was asleep", async () => {
    addApp("shop");
    await executor.updateAppSettings("shop", { sleepAfterHours: 1 }, "user");
    await executor.lifecycleApp("shop", "stop", "user");
    done = [];
    expect((await executor.sleeping.wake("shop", "visit")).state).toBe("not_asleep");

    await asleep("blog");
    await executor.lifecycleApp("blog", "stop", "user");
    done = [];
    expect((await executor.sleeping.wake("blog", "visit")).state).toBe("not_asleep");
    expect((await executor.sleeping.wake("unknown", "visit")).state).toBe("not_asleep");
    expect(done).toEqual([]);
  });

  it("does not wake without enough free memory, and tells the owner once", async () => {
    await asleep();
    freeMb = 200;
    for (let i = 0; i < 5; i += 1) {
      expect((await executor.sleeping.wake("shop", "visit")).state).toBe("no_memory");
      pass(2 * MINUTE);
    }
    expect(done).toEqual([]);
    expect(isAsleep(app())).toBe(true);
    expect(alerts).toEqual(['VPSAgent: "shop" could not wake up']);
    freeMb = 2000;
    expect((await executor.sleeping.wake("shop", "visit")).state).toBe("awake");
  });

  it.each(["start", "restart"] as const)("checks the free memory for the owner's %s too", async (action) => {
    await asleep();
    freeMb = 200;
    await expect(executor.lifecycleApp("shop", action, "user")).rejects.toThrow(/too little free memory/);
    expect(done).toEqual([]);
    expect(isAsleep(app())).toBe(true);
    freeMb = 2000;
    expect((await executor.lifecycleApp("shop", action, "user")).status).toBe("running");
    expect(app().sleep?.wakesLastDay).toBe(0);
  });

  it("does not promise the same free memory to two apps", async () => {
    await asleep("shop");
    await asleep("blog");
    // Each needs 256 MB and 64 MB to spare: enough for one, not for both.
    freeMb = 400;
    const states = await Promise.all(
      ["shop", "blog"].map((slug) => executor.sleeping.wake(slug, "visit")),
    );
    expect(states.map((one) => one.state).sort()).toEqual(["awake", "no_memory"]);
  });

  it("reports an app that starts but does not answer, and does not start it again and again", async () => {
    await asleep();
    ready = false;
    expect((await executor.sleeping.wake("shop", "visit")).state).toBe("failed");
    expect(app().status).toBe("error");
    expect((await executor.sleeping.wake("shop", "visit")).state).toBe("not_asleep");
    expect(done).toEqual(["start shop"]);
    expect(alerts).toHaveLength(1);
  });
});

describe("VPSAgent's own work in a sleeping app", () => {
  it("wakes it for a command", async () => {
    await asleep();
    await executor.execInApp({ slug: "shop", command: "ls" }, "user");
    expect(done).toEqual(["start shop", "exec shop"]);
    expect(app().sleep?.wakesLastDay).toBe(0);
  });

  it("wakes it for a scheduled task, after which it sleeps again", async () => {
    await asleep();
    bridge.execTask = async ({ slug }) => {
      done.push(`task ${slug}`);
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, truncated: false, timedOut: false, containerChanged: false };
    };
    const { tasks } = executor;
    const task = tasks.save(
      tasks.prepareSave("shop", null, {
        name: "Report",
        command: "node report.js",
        schedule: { kind: "daily", time: "08:00" },
        timeZone: "UTC",
      }),
      OWNER_REQUESTER,
    );
    const run = await tasks.runner.runNow(task).finished;
    expect(run?.status).toBe("succeeded");
    expect(done).toEqual(["start shop", "task shop"]);
    pass(5 * MINUTE);
    await executor.sleeping.check();
    expect(isAsleep(app())).toBe(true);
  });

  it("wakes it for a backup only when there is a database to copy", async () => {
    await asleep("notes");
    await executor.wakeForBackup("notes");
    expect(isAsleep(app("notes"))).toBe(true);
    await asleep("crm", { companions: [{ type: "postgres" }] });
    await executor.wakeForBackup("crm");
    expect(app("crm").status).toBe("running");
    pass(5 * MINUTE);
    await executor.sleeping.check();
    expect(isAsleep(app("crm"))).toBe(true);
  });

  it("has only its database started for a downloaded backup", async () => {
    await asleep("crm", { companions: [{ type: "postgres" }] });
    await asleep("notes");
    addApp("off", { companions: [{ type: "postgres" }] });
    await executor.updateAppSettings("off", { sleepAfterHours: 1 }, "user");
    await executor.lifecycleApp("off", "stop", "user");
    // Its wake-up failed. The next try must not leave the database out.
    addApp("broken", { companions: [{ type: "postgres" }] });
    await executor.updateAppSettings("broken", { sleepAfterHours: 1 }, "user");
    store.updateAppStatus("broken", "error");
    done = [];

    const asked: unknown[] = [];
    bridge.downloadAppBackupStream = async (slug, options) => {
      asked.push([slug, options?.startDatabase]);
      throw new RuntimeBridgeError(502, "far enough");
    };
    bridge.downloadCoreBackupStream = async (options) => {
      asked.push(options?.startDatabases?.sort());
      throw new RuntimeBridgeError(502, "far enough");
    };
    store.updateSetupState({ claimed: true });
    const download = async (url: string, body: object) => {
      const response = await built.app.request(`https://vps.example.com${url}`, {
        method: "POST",
        headers: {
          cookie: `vpsagent_session=${built.sessions.createSessionToken()}`,
          host: "vps.example.com",
          origin: "https://vps.example.com",
          "x-forwarded-proto": "https",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(await response.text()).toContain("far enough");
    };
    for (const slug of ["crm", "notes", "off", "broken"]) await download(`/api/apps/${slug}/backup`, {});
    await download("/api/system/backup", { includeAppData: true });
    await download("/api/system/backup", {});
    expect(asked).toEqual([
      ["crm", true],
      ["notes", false],
      ["off", false],
      ["broken", true],
      ["broken", "crm"],
      [],
    ]);
    expect(done).toEqual([]);
    expect(isAsleep(app("crm"))).toBe(true);
  });

  it("allows a task the longest wake-up on top of its own time", async () => {
    await asleep();
    const { tasks } = executor;
    const task = tasks.save(
      tasks.prepareSave("shop", null, {
        name: "Report",
        command: "node report.js",
        schedule: { kind: "daily", time: "08:00" },
        timeZone: "UTC",
        timeoutSeconds: 600,
      }),
      OWNER_REQUESTER,
    );
    const { lifecycle } = bridge;
    bridge.lifecycle = async (slug, action) => {
      // 1 minute for the lock, 3 to start and 1 until it answers.
      pass(5 * MINUTE);
      return lifecycle(slug, action);
    };
    let isCovered = false;
    bridge.execTask = async () => {
      // As if VPSAgent restarts while the command runs, so only the written time protects it.
      store.tasks.interruptRunning("VPSAgent restarted.", Date.now());
      isCovered = store.tasks.isStillGoing(task.id, Date.now() + 10 * MINUTE);
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, truncated: false, timedOut: false, containerChanged: false };
    };
    await tasks.runner.runNow(task).finished;
    expect(isCovered).toBe(true);
  });

  it("does not hide a failed update from the AI check-up", async () => {
    await asleep();
    const deployment = store.createDeployment({
      slug: "shop",
      action: "deploy_app",
      actor: "user",
      sourceType: "image",
    });
    store.updateDeployment(deployment.id, { status: "failed" });
    const report = await diagnoseApp(store, bridge, "shop");
    expect(report?.findings.map((finding) => finding.code)).toEqual(
      expect.arrayContaining(["deployment-failed", "app-asleep"]),
    );
    store.updateDeployment(deployment.id, { status: "building" });
    const during = await diagnoseApp(store, bridge, "shop");
    expect(during?.findings.map((finding) => finding.code)).toEqual(["deployment-pending", "app-asleep"]);
  });
});
