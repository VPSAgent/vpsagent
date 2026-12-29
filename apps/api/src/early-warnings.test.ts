import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  HostFilesystemMetrics,
  RegistryStore,
  RuntimeCoreUpdateStatus,
  RuntimeHostStatsResult,
  RuntimeTlsCheckResult,
} from "@vpsagent/shared";
import { EarlyWarnings } from "./early-warnings.js";
import type { FleetHttpTransport } from "./fleet-transport.js";
import {
  type TestNode,
  addApp,
  createInProcessHubTransport,
  createNode,
  joinAndConnect,
  waitFor,
} from "./fleet.test-support.js";
import { TelemetryCollector } from "./telemetry.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse("2026-03-01T12:00:00Z");

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});

let clock: number;
let disk: number;
let memory: number;
let filesystems: HostFilesystemMetrics[] | undefined;
let restartRequired: boolean | undefined;
let bridgeIsDown: boolean;
let update: Partial<RuntimeCoreUpdateStatus> | null;
let lookups: number;
let tls: Record<string, Partial<RuntimeTlsCheckResult> | null>;
let tlsChecks: string[];
let channelIsDown: boolean;
let sent: any[];

beforeEach(() => {
  clock = START;
  disk = 40;
  memory = 50;
  filesystems = undefined;
  restartRequired = false;
  bridgeIsDown = false;
  update = null;
  lookups = 0;
  tls = {};
  tlsChecks = [];
  channelIsDown = false;
  sent = [];
});

const iso = (ms: number) => new Date(ms).toISOString();
const certificate = (issuedMs: number, expiresMs: number): Partial<RuntimeTlsCheckResult> => ({
  tlsStatus: "active",
  issuedAt: iso(issuedMs),
  expiresAt: iso(expiresMs),
});

const bridge = () => ({
  getHostStats: async () => {
    if (bridgeIsDown) throw new Error("bridge is down");
    return {
      metrics: {
        hostname: "vps",
        platform: "linux",
        uptimeSeconds: 1,
        cpuCount: 1,
        loadAverage1m: 0,
        memoryTotalMb: 1000,
        memoryUsedMb: memory * 10,
        memoryUsagePercent: memory,
        collectedAt: iso(clock),
      },
      disk: { totalGb: 100, usedGb: disk, freeGb: 100 - disk, usedPercent: disk, mount: "/" },
      ...(filesystems ? { filesystems } : {}),
      ...(restartRequired === undefined ? {} : { restartRequired }),
    } as RuntimeHostStatsResult;
  },
  checkCoreTls: async (domain: string) => {
    tlsChecks.push(domain);
    const result = tls[domain];
    if (!result) throw new Error("no answer");
    return { domain, httpsActive: false, tlsStatus: "active", tlsError: null, ...result } as RuntimeTlsCheckResult;
  },
  getCoreUpdateStatus: async () => {
    if (!update) throw new Error("no answer");
    return { state: "idle", releaseStatus: "unchecked", ...update } as RuntimeCoreUpdateStatus;
  },
  checkCoreUpdate: async () => {
    lookups += 1;
    update = { ...update, checkedAt: iso(clock) };
    return { state: "idle", ...update } as RuntimeCoreUpdateStatus;
  },
});

const app = {
  notificationFetchFn: (async (_url: string, init: RequestInit) => {
    if (channelIsDown) {
      clock += 5_000; // Giving up takes a while.
      throw new Error("network down");
    }
    sent.push(JSON.parse(String(init.body)));
    return new Response("ok");
  }) as unknown as typeof fetch,
  lookupFn: (async () => [{ address: "93.184.216.34", family: 4 }]) as any,
};

const enable = (store: RegistryStore) =>
  store.updateNotificationSettings({
    enabled: true,
    channel: "webhook",
    webhookUrl: "https://hooks.example.com/x",
  });

const events = () => sent.map((m) => m.event);

/** What VPSAgent starts with, on the same database. */
function start({ store, notifier }: TestNode) {
  const host = bridge();
  const telemetryCollector = new TelemetryCollector({ store, bridge: host as any, minRecordGapMs: 0 });
  const warnings = new EarlyWarnings({
    store,
    bridge: host as any,
    notifier,
    telemetryCollector,
    now: () => clock,
  });
  /** Measures and checks once a minute. */
  const pass = async (minutes = 1) => {
    for (let i = 0; i < minutes; i += 1) {
      // On the minute, also when the round before took a while.
      clock = (Math.floor(clock / MINUTE) + 1) * MINUTE;
      const stats = await host.getHostStats().catch(() => null);
      if (stats) telemetryCollector.recordFromStats(stats, { force: true, nowMs: clock });
      await warnings.checkNow();
    }
  };
  return { pass, warnings, host };
}

async function createServer(options: Parameters<typeof createNode>[0] = { domain: "vps.example.com" }) {
  const node = await createNode({ ...options, app });
  cleanups.push(node.close);
  return node;
}

async function setUp() {
  const node = await createServer();
  enable(node.store);
  return { node, ...start(node) };
}

describe("disk warning", () => {
  it("starts at 90%, ends at 85%, and is not repeated in between or after a restart", async () => {
    const { node, pass } = await setUp();
    disk = 89.9;
    await pass(3);
    expect(sent).toEqual([]);
    disk = 90;
    await pass(3);
    expect(events()).toEqual(["disk_full"]);
    expect(sent[0]).toMatchObject({
      title: "VPSAgent: Disk is almost full",
      dashboardUrl: "https://vps.example.com/#/monitor",
    });
    expect(sent[0].message).toContain("90% full");
    expect(sent[0].message).toContain("What to do:");

    for (const percent of [89, 91, 86, 95]) {
      disk = percent;
      await pass();
    }
    const restarted = start(node);
    await restarted.pass(3);
    expect(sent).toHaveLength(1);

    disk = 85;
    await restarted.pass();
    disk = 92;
    await restarted.pass();
    expect(events()).toEqual(["disk_full", "disk_full"]);
  });

  it("tells about a second disk of its own, and once about disks an older bridge cannot name", async () => {
    const { pass } = await setUp();
    const fs = (deviceId: string, role: HostFilesystemMetrics["coveredRoles"][0], used: number) => ({
      deviceId,
      coveredRoles: [role],
      totalMb: 1000,
      freeMb: 1000 - used * 10,
      totalInodes: null,
      freeInodes: null,
    });
    disk = 95;
    filesystems = [fs("dev:1", "app_data", 95), fs("dev:2", "docker", 50)];
    await pass(2);
    expect(sent).toHaveLength(1);
    filesystems = [fs("dev:1", "app_data", 95), fs("dev:2", "docker", 97)];
    await pass(2);
    expect(sent).toHaveLength(2);
    expect(sent[1].message).toContain("97% full");
    // A disk that is missing for a while is not a disk with room again.
    filesystems = [fs("dev:1", "app_data", 95)];
    await pass(2);
    filesystems = [fs("dev:1", "app_data", 95), fs("dev:2", "docker", 97)];
    await pass(2);
    expect(sent).toHaveLength(2);
  });

  it("neither starts nor ends while there are no measurements", async () => {
    const { pass } = await setUp();
    disk = 95;
    await pass();
    bridgeIsDown = true;
    disk = 10;
    await pass(20);
    bridgeIsDown = false;
    disk = 95;
    await pass();
    expect(sent).toHaveLength(1);
  });
});

describe("memory warning", () => {
  it("needs 15 minutes without a break, and as long to end", async () => {
    const { node, pass } = await setUp();
    memory = 95;
    await pass(10);
    memory = 70;
    await pass();
    memory = 95;
    await pass(12);
    expect(sent).toEqual([]);
    // The measurements are kept, so a restart does not start the wait again.
    const restarted = start(node);
    await restarted.pass(5);
    expect(events()).toEqual(["memory_low"]);
    expect(sent[0].message).toContain("for 15 minutes");

    memory = 70;
    await restarted.pass(5);
    memory = 95;
    await restarted.pass(20);
    expect(sent).toHaveLength(1);

    memory = 85;
    await restarted.pass(20);
    memory = 90;
    await restarted.pass(20);
    expect(sent).toHaveLength(2);
  });

  it("stays quiet with a hole in the measurements or when memory could not be read", async () => {
    const { pass } = await setUp();
    memory = 95;
    await pass(10);
    bridgeIsDown = true;
    await pass(4);
    bridgeIsDown = false;
    await pass(10);
    expect(sent).toEqual([]);
    // What an older bridge reports when it cannot read the memory.
    memory = 100;
    await pass(20);
    expect(sent).toEqual([]);
  });
});

describe("restart warning", () => {
  it("is sent once until the server has restarted; an older bridge says nothing", async () => {
    const { pass } = await setUp();
    restartRequired = undefined;
    await pass(2);
    restartRequired = true;
    await pass(3);
    restartRequired = undefined;
    await pass(2);
    restartRequired = true;
    await pass(2);
    expect(events()).toEqual(["restart_needed"]);
    expect(sent[0].dashboardUrl).toBe("https://vps.example.com/#/settings/general");
    restartRequired = false;
    await pass();
    restartRequired = true;
    await pass();
    expect(sent).toHaveLength(2);
  });
});

describe("certificate warning", () => {
  const checkAgain = async (pass: (n?: number) => Promise<void>) => {
    clock += 6 * HOUR;
    await pass();
  };

  it("comes in the last week of a normal certificate and ends with a new one", async () => {
    const { node, pass } = await setUp();
    const expires = START + 9 * DAY;
    tls["vps.example.com"] = certificate(expires - 90 * DAY, expires);
    await pass(3);
    expect(tlsChecks).toHaveLength(1);
    clock = expires - 7 * DAY;
    await pass();
    expect(events()).toEqual(["certificate_problem"]);
    expect(sent[0].message).toContain("vps.example.com");
    expect(sent[0].message).toContain("ports 80 and 443");
    // Expired, or not answering: still the same problem.
    tls["vps.example.com"] = { tlsStatus: "failed", tlsError: "certificate has expired" };
    await checkAgain(start(node).pass);
    tls["vps.example.com"] = { tlsStatus: "pending" };
    await checkAgain(pass);
    tls["vps.example.com"] = certificate(clock - 80 * DAY, clock + 10 * DAY);
    await checkAgain(pass);
    tls["vps.example.com"] = { tlsStatus: "failed", tlsError: "certificate has expired" };
    await checkAgain(pass);
    expect(sent).toHaveLength(1);

    tls["vps.example.com"] = certificate(clock, clock + 90 * DAY);
    await checkAgain(pass);
    tls["vps.example.com"] = { tlsStatus: "failed", tlsError: "certificate has expired" };
    await checkAgain(pass);
    expect(sent).toHaveLength(2);
  });

  it("knows that short-lived certificates always have few days left", async () => {
    const { pass } = await setUp();
    tls["vps.example.com"] = certificate(START - 4 * DAY, START + 2 * DAY);
    await pass();
    expect(sent).toEqual([]);
    clock = START + 1.2 * DAY;
    await pass();
    expect(sent).toHaveLength(1);
  });

  it("covers apps, in one message, and leaves a new address time for its first certificate", async () => {
    const { node, pass } = await setUp();
    const expired = { tlsStatus: "failed", tlsError: "certificate has expired" } as const;
    addApp(node, "shop", { domain: "shop.example.com" });
    addApp(node, "blog", { domain: "blog.example.com", extraDomains: [{ domain: "www.example.com", redirect: true }] });
    addApp(node, "new", { domain: "new.example.com" });
    tls = {
      "vps.example.com": certificate(START, START + 90 * DAY),
      "shop.example.com": expired,
      "blog.example.com": certificate(START, START + 90 * DAY),
      "www.example.com": expired,
      "new.example.com": { tlsStatus: "failed", tlsError: "internal error" },
    };
    await pass();
    await checkAgain(pass);
    await checkAgain(pass);
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toContain("2 addresses");
    expect(sent[0].message).toMatch(/shop\.example\.com|www\.example\.com/);
    expect(sent[0].message).not.toMatch(/blog\.|new\./);

    // One that used to work has to fail twice, half an hour apart.
    tls["blog.example.com"] = { tlsStatus: "failed", tlsError: "internal error" };
    await checkAgain(pass);
    expect(sent).toHaveLength(1);
    await pass(31);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      slug: "blog",
      dashboardUrl: "https://vps.example.com/#/apps/blog/domain",
    });
    // Once it is told, there is no hurry any more.
    const checked = tlsChecks.length;
    await pass(5 * 60);
    expect(tlsChecks).toHaveLength(checked);
  });

  it("stays quiet without dates from an older bridge or without an answer", async () => {
    const { pass } = await setUp();
    tls["vps.example.com"] = { tlsStatus: "active" };
    await pass();
    tls["vps.example.com"] = null;
    await checkAgain(pass);
    await checkAgain(pass);
    expect(tlsChecks).toHaveLength(3);
    expect(sent).toEqual([]);
  });
});

describe("update warning", () => {
  const release = (version: string): Partial<RuntimeCoreUpdateStatus> => ({
    updateSource: "release",
    releaseStatus: "available",
    updateAvailable: true,
    currentVersion: "0.3.1",
    latestVersion: version,
    latestReleaseTag: `v${version}`,
    checkedAt: iso(clock),
  });

  it("is sent once for each version, also when nobody opens the dashboard", async () => {
    const { node, pass } = await setUp();
    update = { ...release("0.4.0"), checkedAt: null };
    await pass(40);
    expect(lookups).toBe(1);
    expect(events()).toEqual(["update_waiting"]);
    expect(sent[0]).toMatchObject({
      title: "VPSAgent: Version 0.4.0 is ready to install",
      dashboardUrl: "https://vps.example.com/#/settings/updates",
    });
    clock += DAY;
    const restarted = start(node);
    await restarted.pass();
    expect(lookups).toBe(2);
    // GitHub not answering says nothing about the update.
    update = { ...release("0.4.0"), updateAvailable: false, releaseStatus: "unavailable" };
    await restarted.pass(31);
    update = release("0.4.0");
    await restarted.pass(31);
    expect(sent).toHaveLength(1);
    update = release("0.5.0");
    await restarted.pass(31);
    expect(sent).toHaveLength(2);
  });

  it("is quiet when up to date, already installed, updating or unknown", async () => {
    const { pass } = await setUp();
    for (const status of [
      { ...release("0.3.1"), updateAvailable: false, releaseStatus: "up_to_date" as const },
      release("0.3.1"),
      { ...release("0.4.0"), state: "updating" as const },
      null,
    ]) {
      update = status;
      await pass(31);
    }
    expect(sent).toEqual([]);
  });

  it("does not repeat itself for every change of a source checkout", async () => {
    const { pass } = await setUp();
    const git = { updateSource: "git", releaseStatus: "no_releases", updateAvailable: true } as const;
    update = { ...git, latestCommit: "a", checkedAt: iso(clock) };
    await pass();
    update = { ...git, latestCommit: "b", checkedAt: iso(clock) };
    await pass(31);
    // Git did not answer, which does not mean that the update was installed.
    update = { ...git, updateAvailable: false, latestCommit: null, checkedAt: iso(clock) };
    await pass(31);
    update = { ...git, latestCommit: "b", checkedAt: iso(clock) };
    await pass(31);
    expect(sent.map((m) => m.title)).toEqual(["VPSAgent: An update is ready to install"]);
  });
});

describe("sending", () => {
  const allBad = () => {
    disk = 95;
    memory = 95;
    restartRequired = true;
    tls["vps.example.com"] = { tlsStatus: "failed", tlsError: "certificate has expired" };
    update = {
      updateSource: "release",
      releaseStatus: "available",
      updateAvailable: true,
      latestVersion: "9.0.0",
      checkedAt: iso(clock),
    };
  };
  const SWITCHES = {
    disk_full: "notifyOnDiskFull",
    memory_low: "notifyOnMemoryLow",
    certificate_problem: "notifyOnCertificateProblem",
    update_waiting: "notifyOnUpdateWaiting",
    restart_needed: "notifyOnRestartNeeded",
  } as const;

  it.each(Object.entries(SWITCHES))("%s has its own switch, which works later too", async (kind, name) => {
    const { node, pass } = await setUp();
    const saved = await node.call("PUT", "/api/notifications", { [name]: false });
    expect(saved.body.settings).toMatchObject({ [name]: false, notifyOnAppDown: true });
    allBad();
    await pass(20);
    expect(events().sort()).toEqual(Object.keys(SWITCHES).filter((k) => k !== kind).sort());
    await node.call("PUT", "/api/notifications", { [name]: true });
    await pass(20);
    expect(events().sort()).toEqual(Object.keys(SWITCHES).sort());
  });

  it("does not ask GitHub or visit addresses while alerts are off", async () => {
    const { node, pass } = await setUp();
    node.store.updateNotificationSettings({ enabled: false });
    allBad();
    await pass(20);
    expect([sent.length, lookups, tlsChecks.length]).toEqual([0, 0, 0]);
  });

  it("counts as told only when it was delivered", async () => {
    const { pass } = await setUp();
    disk = 95;
    channelIsDown = true;
    await pass(5);
    channelIsDown = false;
    await pass(20);
    expect(sent).toEqual([]);
    await pass(10);
    expect(events()).toEqual(["disk_full"]);
  });

  it("tries again after half an hour, also for what is not looked at every minute", async () => {
    const { pass } = await setUp();
    tls["vps.example.com"] = { tlsStatus: "failed", tlsError: "certificate has expired" };
    update = { checkedAt: iso(START), updateAvailable: true, releaseStatus: "available", latestVersion: "9.0.0" };
    channelIsDown = true;
    await pass();
    channelIsDown = false;
    await pass(32);
    expect(events().sort()).toEqual(["certificate_problem", "update_waiting"]);
  });

  it("goes through the main server, whose switch counts", async () => {
    const main = await createServer({ domain: "main.example.com" });
    enable(main.store);
    const london = await createServer({
      domain: "london.example.com",
      transport: createInProcessHubTransport(main.app),
    });
    const id = await joinAndConnect(main, london);
    await waitFor(() => (london.relayClient as unknown as { sessionId: string | null }).sessionId !== null);
    main.store.updateNotificationSettings({ notifyOnRestartNeeded: false });
    const { pass } = start(london);
    disk = 95;
    restartRequired = true;
    await pass(3);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      event: "disk_full",
      title: "[London] Disk is almost full",
      dashboardUrl: `https://main.example.com/#servers/${id}/monitor`,
    });
  });

  it("still arrives through a main server that is one version older", async () => {
    const main = await createServer({ domain: "main.example.com" });
    enable(main.store);
    const transport: FleetHttpTransport = createInProcessHubTransport(main.app);
    const post = transport.postJson.bind(transport);
    transport.postJson = async (message) =>
      message.body.includes('"kind":"disk_full"')
        ? { status: 400, bodyText: JSON.stringify({ code: "invalid_body", error: "Invalid." }) }
        : post(message);
    const london = await createServer({ domain: "london.example.com", transport });
    await joinAndConnect(main, london);
    await waitFor(() => (london.relayClient as unknown as { sessionId: string | null }).sessionId !== null);
    const { pass } = start(london);
    disk = 95;
    await pass(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ event: "app_down", title: "[London] Disk is almost full" });
  });
});
