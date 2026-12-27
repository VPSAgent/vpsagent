import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sumCommittedWorkloads } from "./capacity.js";
import { type RuntimeBridge, syncAppStatuses } from "./runtime-bridge.js";
import { isAsleep, whyAppCannotSleep } from "./sleeping-apps.js";
import { RegistryStore } from "./store.js";
import { TaskDefinitionSchema } from "./tasks.js";
import type { AppRecord, AppStatus } from "./types.js";

const NOW = Date.parse("2026-12-27T10:00:00Z");
const HOUR = 60 * 60_000;
let store: RegistryStore;

function addApp(slug: string, change: Record<string, unknown> = {}): AppRecord {
  return store.upsertApp({
    slug,
    name: slug,
    sourceType: "image",
    image: "nginx",
    gitRepoUrl: null,
    gitBranch: null,
    domain: `${slug}.example.com`,
    folderPath: `/opt/vpsagent/apps/${slug}`,
    internalPort: 3000,
    status: "running",
    cpuLimit: "1.0",
    memoryLimitMb: 256,
    ...change,
  } as Parameters<RegistryStore["upsertApp"]>[0]);
}

const app = (slug: string) => store.getApp(slug)!;

function nap(slug: string) {
  store.sleeping.setAfterHours(slug, 6, NOW);
  store.sleeping.markAsleep(slug, 90, NOW);
  store.updateAppStatus(slug, "stopped");
}

beforeEach(() => {
  store = new RegistryStore(":memory:", { encryptionSecret: "test-secret" });
});
afterEach(() => store.close());

describe("which apps may sleep", () => {
  const plain = { domain: "a.com", previewOfSlug: null, runtimeOptions: { template: null } };
  const why = (change: object) =>
    whyAppCannotSleep({ ...plain, ...change } as unknown as Parameters<typeof whyAppCannotSleep>[0]);

  it("refuses apps that work without visitors or that no visit could wake", () => {
    expect(why({})).toBeNull();
    expect(why({ runtimeOptions: { template: "miniflux" } })).toBeNull();
    expect(why({ runtimeOptions: { template: "t3-code" } })).toMatch(/T3 Code/);
    expect(why({ runtimeOptions: { template: "uptime-kuma" } })).toMatch(/Uptime Kuma/);
    expect(why({ domain: null })).toMatch(/no web address/);
    expect(why({ previewOfSlug: "shop" })).toMatch(/Preview/);
  });
});

describe("the sleep mark", () => {
  it("is off for a new app", () => {
    expect(addApp("shop").sleep).toEqual({
      afterHours: null,
      asleepSince: null,
      lastVisitAt: null,
      wakesLastDay: 0,
      cannotSleepBecause: null,
    });
  });

  it("tells a sleeping app from one that a person stopped", () => {
    addApp("shop");
    nap("shop");
    expect(isAsleep(app("shop"))).toBe(true);
    store.sleeping.clearAsleep("shop");
    expect(app("shop").status).toBe("stopped");
    expect(isAsleep(app("shop"))).toBe(false);
  });

  it.each(["running", "error"] as AppStatus[])("ends when the app is %s", (status) => {
    addApp("shop");
    nap("shop");
    store.updateAppStatus("shop", status);
    expect(app("shop").sleep?.asleepSince).toBeNull();
    // Stopping it later is not a nap.
    store.updateAppStatus("shop", "stopped");
    expect(isAsleep(app("shop"))).toBe(false);
  });

  it("goes away with the app", () => {
    addApp("shop");
    nap("shop");
    store.deleteApp("shop");
    addApp("shop");
    expect(app("shop").sleep?.afterHours).toBeNull();
  });
});

describe("visits and wake-ups", () => {
  it("keeps the newest visit and never lets an old one shorten the wait", () => {
    addApp("shop");
    store.sleeping.setAfterHours("shop", 6, NOW);
    store.sleeping.noteVisit("shop", NOW - HOUR);
    expect(store.sleeping.get("shop")?.activeAt).toBe(NOW);
    store.sleeping.noteVisit("shop", NOW + HOUR);
    store.sleeping.noteVisit("shop", NOW + 1);
    expect(store.sleeping.get("shop")?.activeAt).toBe(NOW + HOUR);
    expect(app("shop").sleep?.lastVisitAt).toBe(new Date(NOW + HOUR).toISOString());
  });

  it("counts only the wake-ups of the last day", () => {
    const shop = addApp("shop");
    store.sleeping.setAfterHours("shop", 1, NOW);
    for (const at of [NOW - 30 * HOUR, NOW - 2 * HOUR, NOW - HOUR]) store.sleeping.noteWake("shop", at);
    expect(store.sleeping.view("shop", shop, NOW).wakesLastDay).toBe(2);
  });
});

describe("live state from Docker", () => {
  const bridgeSaying = (answer: AppStatus, meanwhile = () => {}) =>
    ({
      getStatuses: async () => {
        meanwhile();
        return { shop: answer };
      },
    }) as unknown as RuntimeBridge;

  it("does not take a program that ends with an error code for a crash while asleep", async () => {
    addApp("shop");
    nap("shop");
    await syncAppStatuses(store, bridgeSaying("error"));
    expect(isAsleep(app("shop"))).toBe(true);
  });

  it("sees that somebody started a sleeping app outside VPSAgent", async () => {
    addApp("shop");
    nap("shop");
    await syncAppStatuses(store, bridgeSaying("running"));
    expect(app("shop").status).toBe("running");
    expect(app("shop").sleep?.asleepSince).toBeNull();
  });

  it("drops an answer that is older than the nap", async () => {
    addApp("shop");
    await syncAppStatuses(store, bridgeSaying("running", () => nap("shop")));
    expect(isAsleep(app("shop"))).toBe(true);
  });
});

describe("room on the server", () => {
  it("counts sleeping apps together as the largest one", () => {
    addApp("on", { memoryLimitMb: 500 });
    for (const [slug, memoryLimitMb] of [["aa", 300], ["bb", 800], ["cc", 400]] as const) {
      addApp(slug, { memoryLimitMb, cpuLimit: "0.5" });
      nap(slug);
    }
    const sum = sumCommittedWorkloads(store.listApps());
    expect(sum).toMatchObject({ memoryMb: 1300, cpuMcpu: 1500 });
  });
});

describe("scheduled tasks", () => {
  it("keep an app awake while one runs or is about to", () => {
    addApp("shop");
    const task = store.tasks.create(
      "shop",
      TaskDefinitionSchema.parse({
        name: "Report",
        command: "node report.js",
        schedule: { kind: "daily", time: "08:00" },
        timeZone: "UTC",
      }),
      { tokenId: null, name: "You", reviewed: true },
      new Date(NOW + HOUR),
      NOW,
    );
    expect(store.tasks.keepsAppAwake("shop", NOW, NOW + 15 * 60_000)).toBe(false);
    expect(store.tasks.keepsAppAwake("shop", NOW, NOW + 2 * HOUR)).toBe(true);
    store.tasks.startRun(task.id, "schedule", NOW, NOW + 60_000);
    expect(store.tasks.keepsAppAwake("shop", NOW, NOW + 1)).toBe(true);
  });
});
