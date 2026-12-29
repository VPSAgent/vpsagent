import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  AllApprovalsResponse,
  AllAppsResponse,
  FleetRecommendResponse,
  FleetServerOverviewEntry,
  NotificationSettings,
} from "../src/api/types.ts";
import { alertState } from "../src/settings/alert-state.ts";
import { countApps } from "../src/all/app-counts.ts";
import { buildAppRows, filterAppRows } from "../src/all/app-rows.ts";
import { buildAttention } from "../src/all/attention.ts";
import { buildServerChoices } from "../src/all/server-choice.ts";
import { readableApprovals, readableApps, withDecision } from "../src/data/readable-rows.ts";
import type { DashboardServer } from "../src/server/server-list.ts";
import {
  compareVersions,
  describeServer,
  isOlder,
  newestVersion,
} from "../src/servers/server-facts.ts";

const server = (id: string, o: Partial<DashboardServer> = {}): DashboardServer => ({
  id,
  name: id,
  isMain: id === "main",
  connection: "connected",
  managed: true,
  hostAdminEnabled: null,
  appVersion: "1.2.0",
  lastContactAgeSeconds: null,
  dashboardOrigin: null,
  ...o,
});
const alerts = (o: Partial<NotificationSettings> = {}): NotificationSettings => ({
  enabled: true,
  channel: "discord",
  hasTargetSecret: true,
  targetHint: null,
  telegramChatId: null,
  notifyOnApproval: true,
  notifyOnAppDown: true,
  notifyOnDeployFailure: true,
  notifyOnTaskFailure: true,
  notifyOnSignIn: true,
  notifyOnDiskFull: true,
  notifyOnMemoryLow: true,
  notifyOnCertificateProblem: true,
  notifyOnUpdateWaiting: true,
  notifyOnRestartNeeded: true,
  notifyOnServerBlocked: true,
  lastSentAt: null,
  lastError: null,
  ...o,
});
const entry = (serverId: string, o: Record<string, unknown> = {}) =>
  ({
    serverId,
    label: serverId,
    isLocal: serverId === "main",
    operationalState: "active",
    lastContactAgeSeconds: 5,
    pressureWarnings: [],
    placementPaused: false,
    snapshot: {
      cpu: { avgUtilization1mPercent: 20 },
      memory: { totalMb: 1000, availableMb: 600 },
      filesystems: [
        { totalMb: 100, freeMb: 60 },
        { totalMb: 100, freeMb: 5 },
      ],
    },
    ...o,
  }) as unknown as FleetServerOverviewEntry;
const app = (serverId: string, slug: string, o: Record<string, unknown> = {}) => ({
  serverId,
  serverName: serverId,
  slug,
  name: slug,
  status: "running",
  domain: null,
  updatedAt: "2026-01-01T00:00:00Z",
  ...o,
});
const apps = (rows: object[], states: Record<string, string>) =>
  ({
    apps: rows,
    servers: Object.entries(states).map(([serverId, state]) => ({
      serverId,
      serverName: serverId,
      state,
      asOf: null,
    })),
  }) as unknown as AllAppsResponse;
const approval = (serverId: string, id: string, o: Record<string, unknown> = {}) => ({
  serverId,
  serverName: serverId,
  id,
  action: "deploy_app",
  summary: `Do ${id}`,
  requestedBy: "AI",
  createdAt: "2026-01-01T00:00:00Z",
  status: "pending",
  riskLevel: "low",
  payload: {},
  ...o,
});

describe("apps of all servers", () => {
  const data = apps(
    [
      app("paris", "shop"),
      app("main", "shop", { status: "stopped" }),
      app("london", "crm", { status: "error" }),
      app("main", "blog", { domain: "blog.example.com" }),
    ],
    { main: "ok", paris: "ok", london: "stale" },
  );
  const rows = buildAppRows(data.apps, data.servers);

  it("puts equal names next to each other and marks them", () => {
    assert.deepEqual(
      rows.map((r) => `${r.app.slug}@${r.app.serverId}:${r.sameNameElsewhere}`),
      ["blog@main:false", "crm@london:false", "shop@main:true", "shop@paris:true"],
    );
  });

  it("does not claim to know the state on a server that is away", () => {
    const find = (state: "problem" | "running" | "unreachable") =>
      filterAppRows(rows, { query: "", serverId: "", state }).map((r) => r.app.slug);
    assert.deepEqual(find("problem"), []);
    assert.deepEqual(find("unreachable"), ["crm"]);
    assert.deepEqual(find("running"), ["blog", "shop"]);
  });

  it("searches name, address and server together", () => {
    const search = (query: string) =>
      filterAppRows(rows, { query, serverId: "", state: "all" }).map((r) => r.app.serverId);
    assert.deepEqual(search("shop paris"), ["paris"]);
    assert.deepEqual(search("blog.example"), ["main"]);
    const withExtra = rows.map((row) =>
      row.app.serverId === "paris"
        ? {
            ...row,
            app: {
              ...row.app,
              domain: "shop.fr",
              extraDomains: [{ domain: "boutique.fr", redirect: true }],
            },
          }
        : row,
    );
    const found = filterAppRows(withExtra, { query: "boutique", serverId: "", state: "all" });
    assert.deepEqual(found.map((r) => r.app.serverId), ["paris"]);
  });

  it("counts apps per server", () => {
    assert.deepEqual(countApps(data).get("main"), { total: 2, running: 1 });
    assert.equal(countApps(apps([], { x: "unavailable" })).has("x"), false);
  });
});

describe("what needs attention", () => {
  const base = { apps: null, approvals: null, alerts: null, newestVersion: null };

  it("is empty when all is well", () => {
    const calm = entry("main", {
      snapshot: { cpu: { avgUtilization1mPercent: 1 }, memory: { totalMb: 9, availableMb: 8 } },
    });
    assert.deepEqual(
      buildAttention({ ...base, servers: [server("main")], entries: [calm] }),
      [],
    );
  });

  it("starts with requests, then servers, apps, load and updates", () => {
    const items = buildAttention({
      ...base,
      servers: [
        server("main"),
        server("paris", { appVersion: "1.1.0" }),
        server("london", { connection: "offline" }),
      ],
      entries: [entry("main"), entry("paris"), entry("london", { operationalState: "offline" })],
      apps: apps([app("main", "shop", { status: "error" })], { main: "ok" }),
      approvals: {
        approvals: [approval("paris", "a")],
        servers: [],
      } as unknown as AllApprovalsResponse,
      newestVersion: "1.2.0",
    });
    assert.deepEqual(
      items.map((i) => i.id),
      ["approvals", "server:london", "app:main:shop", "load:main", "load:paris", "updates"],
    );
    assert.match(items[0]!.detail, /Do a · paris/);
    assert.equal(items.at(-1)!.href, "#servers/paris/keys/updates");
  });

  it("says when nobody is told about trouble on a managed server", () => {
    const titles = (alerts: NotificationSettings | null, ...others: DashboardServer[]) =>
      buildAttention({ ...base, alerts, servers: [server("main"), ...others], entries: [] }).map(
        (i) => `${i.title} ${i.href}`,
      );
    const paris = server("paris");
    assert.deepEqual(titles(alerts({ enabled: false }), paris), [
      "Alerts are not set up #all/keys/alerts",
    ]);
    assert.deepEqual(titles(alerts({ lastError: "404" }), paris), [
      "Alerts do not arrive #all/keys/alerts",
    ]);
    assert.deepEqual(titles(alerts(), paris), []);
    assert.deepEqual(titles(null, paris), [], "not loaded yet");
    assert.deepEqual(titles(alerts({ enabled: false })), [], "one server");
    assert.deepEqual(titles(alerts({ enabled: false }), server("oslo", { managed: false })), []);
  });

  it("counts half a setup as no alerts", () => {
    assert.equal(alertState(alerts()), "working");
    assert.equal(alertState(alerts({ hasTargetSecret: false })), "off");
    assert.equal(alertState(alerts({ channel: "none" })), "off");
    assert.equal(alertState(alerts({ channel: "telegram", telegramChatId: " " })), "off");
    assert.equal(alertState(alerts({ channel: "telegram", telegramChatId: "42" })), "working");
  });
});

describe("facts about a server", () => {
  it("reports the fullest disk and never invents numbers", () => {
    const facts = describeServer(entry("main"), "connected");
    assert.equal(facts.diskPercent, 95);
    assert.equal(facts.memoryPercent, 40);
    assert.match(facts.problems.join(), /disk is almost full/);
    const unknown = describeServer(
      entry("main", { operationalState: "metrics_unavailable" }),
      "connected",
    );
    assert.deepEqual(
      [unknown.cpuPercent, unknown.memoryPercent, unknown.diskPercent],
      [null, null, null],
    );
  });

  it("compares versions as numbers", () => {
    assert.ok(compareVersions("0.9.0", "0.10.0")! < 0);
    assert.equal(newestVersion(["v0.9.0", null, "0.10.1", "dev"]), "0.10.1");
    assert.equal(isOlder(null, "1.0.0"), false);
  });
});

describe("choosing a server for a new app", () => {
  const servers = [
    server("main"),
    server("paris"),
    server("london", { connection: "offline" }),
    server("oslo", { connection: "watch-only" }),
  ];
  const evaluation = (serverId: string, verdict: string, reasons: object[] = []) => ({
    serverId,
    verdict,
    pressureTier: 0,
    room: { ramAfterMb: 2048, minDiskAfterMb: 4096 },
    reasons,
  });

  it("suggests the best one that can be managed and explains the others", () => {
    const paris = evaluation("paris", "fit");
    const oslo = evaluation("oslo", "fit");
    const main = evaluation("srv_local", "excluded", [
      { code: "ram_insufficient", severity: "exclude", message: "x" },
    ]);
    const choices = buildServerChoices(servers, {
      shortlist: { fits: [oslo, paris], all: [oslo, paris, main] },
      serverMeta: { srv_local: { isLocal: true } },
    } as unknown as FleetRecommendResponse);
    assert.deepEqual(
      choices.map((c) => [c.server.id, c.fit]),
      [
        ["paris", "best"],
        ["main", "unsure"],
        ["london", "no"],
        ["oslo", "no"],
      ],
    );
    assert.equal(choices[0]!.reason, "About 2.0 GB memory and 4.0 GB disk would still be free.");
    assert.match(choices[1]!.reason, /Not enough free memory/);
  });

  it("still lets you choose without an answer", () => {
    assert.equal(buildServerChoices(servers, null)[0]!.fit, "good");
  });
});

describe("rows sent by a broken server", () => {
  const servers = [
    { serverId: "main", serverName: "Main server", state: "ok" as const, asOf: null },
    { serverId: "bad", serverName: "Bad", state: "ok" as const, asOf: null },
  ];

  it("leaves them out, keeps the rest and names the server", () => {
    const data = readableApprovals({
      approvals: [
        approval("main", "good"),
        approval("bad", "b1", { summary: { evil: true } }),
        approval("bad", "b2", { status: "constructor" }),
        approval("bad", "b3", { payload: null }),
        approval("bad", "b4", { executionReview: { text: 5 } }),
        null,
      ],
      servers,
      pendingApprovals: 99,
    } as unknown as AllApprovalsResponse);
    assert.deepEqual(data.approvals.map((a) => a.id), ["good"]);
    assert.equal(data.pendingApprovals, 1);
    assert.deepEqual(data.unreadable, ["Bad"]);
  });

  it("does the same for apps", () => {
    const data = readableApps({
      apps: [app("main", "shop"), app("bad", "x", { name: ["x"] })],
      servers,
    } as unknown as AllAppsResponse);
    assert.deepEqual(data.apps.map((a) => a.slug), ["shop"]);
    assert.deepEqual(data.unreadable, ["Bad"]);
  });
});

describe("showing a decision before the list is loaded again", () => {
  const list = () =>
    readableApprovals({
      approvals: [approval("paris", "a1"), approval("main", "a1")],
      pendingApprovals: 2,
      servers: [],
    } as unknown as AllApprovalsResponse);
  const decided = (o: object = {}) => approval("paris", "a1", { status: "executed", ...o }) as never;

  it("changes only the request on that server", () => {
    const next = withDecision(list(), "paris", decided());
    assert.deepEqual(
      next.approvals.map((r) => `${r.serverId}:${r.status}`),
      ["paris:executed", "main:pending"],
    );
    assert.equal(next.pendingApprovals, 1);
  });

  it("never lets a server pass its request off as one of another server", () => {
    const row = withDecision(
      list(),
      "paris",
      decided({ serverId: "main", serverName: "Main server" }),
    ).approvals[0]!;
    assert.deepEqual([row.serverId, row.serverName], ["paris", "paris"]);
  });

  it("ignores an answer that cannot be shown", () => {
    const before = list();
    assert.equal(withDecision(before, "paris", decided({ summary: { x: 1 } })), before);
    assert.equal(withDecision(before, "paris", null as never), before);
  });
});
