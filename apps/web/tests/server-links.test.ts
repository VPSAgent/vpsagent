import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FleetInviteSafeRecord, FleetMemberLinkSafeRecord } from "../src/api/types.ts";
import { classifyDecisionFailure, decisionBlocker } from "../src/approvals/decision.ts";
import { errorMessage, serverErrorMessage } from "../src/errors.ts";
import type { DashboardServer } from "../src/server/server-list.ts";
import {
  addServerStep,
  formatCountdown,
  joinRequests,
  unfinishedInvites,
} from "../src/servers/add-server.ts";
import { describeCutOff, findCutOff } from "../src/settings/address-change.ts";
import { currentLink, isJoinOver, linkForMenu, mainLinkKind } from "../src/servers/main-link.ts";
import { covers, describeAccess, onlyServerId } from "../src/settings/access/coverage.ts";

const NOW = Date.parse("2026-01-01T12:00:00Z");
const invite = (o: Partial<FleetInviteSafeRecord> = {}) =>
  ({
    id: "inv",
    label: "Rome",
    memberServerId: null,
    status: "open",
    createdAt: "2026-01-01T11:50:00Z",
    expiresAt: "2026-01-01T12:50:00Z",
    ...o,
  }) as FleetInviteSafeRecord;

describe("adding a server", () => {
  const step = (record: FleetInviteSafeRecord | null, connection?: string) =>
    addServerStep({
      inviteId: "inv",
      invites: record ? [record] : [],
      servers: connection ? [{ id: "srv_rome", connection } as DashboardServer] : [],
      nowMs: NOW,
    });

  it("follows what the main server knows", () => {
    assert.equal(
      addServerStep({ inviteId: null, invites: [invite()], servers: [], nowMs: NOW }),
      "name",
    );
    assert.equal(step(invite()), "command");
    assert.equal(step(invite({ status: "pending_confirmation" })), "compare");
    const used = invite({ status: "consumed", memberServerId: "srv_rome" });
    assert.equal(step(used), "finishing");
    assert.equal(step(used, "watch-only"), "finishing");
    assert.equal(step(used, "connected"), "connected");
  });

  it("notices when it stopped", () => {
    assert.equal(step(null), "gone");
    assert.equal(step(invite({ status: "locked" })), "locked");
    assert.equal(step(invite({ expiresAt: "2026-01-01T11:59:00Z" })), "expired");
  });

  it("knows a server that was connected and removed later", () => {
    const used = invite({ status: "consumed", memberServerId: "srv_rome" });
    assert.equal(step(used), "finishing");
    assert.equal(step({ ...used, expiresAt: "2026-01-01T11:59:00Z" }), "removed");
  });

  it("lists every request after a reload, the one that needs you first", () => {
    const servers = [
      { id: "srv_new", connection: "watch-only", lastContactAgeSeconds: null },
      { id: "srv_done", connection: "connected", lastContactAgeSeconds: 3 },
      { id: "srv_watch", connection: "watch-only", lastContactAgeSeconds: 3 },
    ] as DashboardServer[];
    const used = (id: string, memberServerId: string) =>
      invite({ id, status: "consumed", memberServerId });
    const list = [
      invite({ id: "locked", status: "locked" }),
      invite({ id: "expired", expiresAt: "2026-01-01T11:00:00Z" }),
      invite({ id: "old", status: "expired", expiresAt: "2025-12-31T11:00:00Z" }),
      used("finishing", "srv_new"),
      used("same-server-before", "srv_new"),
      used("connected", "srv_done"),
      used("watched", "srv_watch"),
      used("disconnected", "srv_gone"),
      invite({ id: "command" }),
      invite({ id: "compare", status: "pending_confirmation" }),
    ];
    assert.deepEqual(
      joinRequests(list, servers, NOW).map((r) => [r.invite.id, r.step]),
      [
        ["compare", "compare"],
        ["command", "command"],
        ["finishing", "finishing"],
        ["expired", "expired"],
        ["locked", "locked"],
      ],
    );
    // A cancelled request is not in the answer any more.
    assert.deepEqual(joinRequests([], servers, NOW), []);
  });

  it("knows which ones can still be used", () => {
    const list = [
      invite({ id: "a" }),
      invite({ id: "b", status: "pending_confirmation" }),
      invite({ id: "c", status: "consumed" }),
      invite({ id: "d", expiresAt: "2026-01-01T11:00:00Z" }),
    ];
    assert.deepEqual(unfinishedInvites(list, NOW).map((i) => i.id), ["b", "a"]);
  });

  it("counts down", () => {
    assert.equal(formatCountdown("2026-01-01T12:09:05Z", NOW), "9:05");
    assert.equal(formatCountdown("2026-01-01T11:00:00Z", NOW), "0:00");
  });
});

describe("a decision that did not come back normally", () => {
  const kind = (status?: number, code?: string) =>
    classifyDecisionFailure(Object.assign(new Error("x"), { status, code }));

  it("is only called safe when the main server says nothing was sent", () => {
    assert.equal(kind(503, "server_offline"), "not-sent");
    assert.equal(kind(503, "server_busy"), "not-sent");
    assert.equal(kind(503), "unknown");
    assert.equal(kind(504, "outcome_unknown"), "unknown");
    assert.equal(kind(), "unknown");
    assert.equal(kind(409), "refused");
    assert.equal(kind(500), "refused");
  });

  it("cannot be made for a server that is away", () => {
    assert.equal(decisionBlocker({ name: "Paris", connection: "connected" }), null);
    assert.match(decisionBlocker({ name: "Paris", connection: "offline" })!, /not reachable/);
    assert.match(
      decisionBlocker({ name: "Paris", connection: "connected", dataState: "stale" })!,
      /out of date/,
    );
  });
});

describe("where an access key works", () => {
  const servers = [
    { id: "main", name: "Main server" },
    { id: "p", name: "Paris" },
  ];

  it("is described in words", () => {
    assert.equal(describeAccess("main", servers), "Main server only");
    assert.equal(describeAccess("all", servers), "All servers");
    assert.equal(describeAccess(["p"], servers), "Paris only");
    assert.equal(describeAccess(["main", "p"], servers), "Main server, Paris");
    assert.equal(describeAccess(["p", "gone"], servers), "Paris (and 1 removed)");
    assert.equal(describeAccess([], servers), "No server any more");
  });

  it("knows when it is exactly one server", () => {
    assert.equal(onlyServerId("main"), "main");
    assert.equal(onlyServerId(["p"]), "p");
    assert.equal(onlyServerId("all"), null);
    assert.equal(onlyServerId(["main", "p"]), null);
    assert.equal(covers("main", "p"), false);
    assert.equal(covers("all", "p"), true);
  });
});

describe("error messages", () => {
  it("replaces words only developers know, but keeps useful ones", () => {
    const jargon = new Error("Fleet member relay is gone");
    assert.equal(serverErrorMessage(jargon, "Could not save."), "Could not save.");
    assert.equal(errorMessage(new Error("Docker Hub refused"), "x"), "Docker Hub refused");
    assert.match(errorMessage(new TypeError("Failed to fetch"), "x"), /internet connection/);
  });
});

describe("the connection to a main server", () => {
  const link = (status: string, managementMode?: string) =>
    ({ status, managementMode }) as FleetMemberLinkSafeRecord;

  it("is shown in every state except after it was ended", () => {
    assert.equal(currentLink(null), null);
    assert.equal(currentLink(link("revoked", "managed")), null);
    assert.equal(mainLinkKind(currentLink(link("active", "monitor"))!), "watch-only");
    assert.equal(mainLinkKind(link("active", "managed")), "managed");
    assert.equal(mainLinkKind(link("active")), "watch-only");
    assert.equal(mainLinkKind(link("repair_required", "managed")), "blocked");
    assert.equal(mainLinkKind(link("pending_confirmation", "managed")), "waiting");
  });

  it("leaves the menu when the time to compare the codes is over", () => {
    const waiting = (joinExpiresAt: string | null) => ({
      ...link("pending_confirmation", "managed"),
      joinExpiresAt,
    });
    const inTime = waiting("2026-01-01T12:00:01Z");
    const late = waiting("2026-01-01T12:00:00Z");
    assert.equal(linkForMenu(inTime, NOW), inTime);
    assert.equal(linkForMenu(late, NOW), null);
    assert.equal(isJoinOver(late, NOW), true);
    assert.equal(isJoinOver(waiting(null), NOW), false);
    const active = link("active", "managed");
    assert.equal(linkForMenu(active, NOW), active);
  });
});

describe("changing the address of the main server", () => {
  const main = { id: "main", name: "Main server", isMain: true } as DashboardServer;
  const paris = { id: "p", name: "Paris", isMain: false } as DashboardServer;
  const cutOff = (oldHost: string | null, newHost: string | null, servers = [main, paris]) =>
    findCutOff({ oldHost, newHost, hubOrigin: "https://a.example.com", servers });

  it("warns when servers joined with the address that goes away", () => {
    assert.deepEqual(cutOff("a.example.com", "b.example.com"), {
      host: "a.example.com",
      names: ["Paris"],
      certain: true,
    });
    assert.equal(cutOff("a.example.com", null)?.certain, true);
    assert.equal(cutOff("main.tail.ts.net", null)?.certain, false);
    assert.match(describeCutOff(cutOff("a.example.com", null)!), /^1 server will .*Paris/);
  });

  it("stays quiet when nobody is cut off", () => {
    assert.equal(cutOff("a.example.com", " A.example.com "), null);
    assert.equal(cutOff(null, "b.example.com"), null);
    assert.equal(cutOff("a.example.com", null, [main]), null);
  });
});
