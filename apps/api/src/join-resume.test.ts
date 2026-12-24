import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLAIM_TOKEN,
  type TestNode,
  createInProcessHubTransport,
  createJoinCode,
  createNode,
  memberId,
  waitFor,
} from "./fleet.test-support.js";

const HOUR_MS = 60 * 60_000;
const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) close();
});

async function pair(options: { claimed?: boolean } = {}) {
  const main = await createNode({ domain: "main.example.com" });
  cleanups.push(main.close);
  const member = await createNode({
    domain: "london.example.com",
    claimed: options.claimed ?? true,
    transport: createInProcessHubTransport(main.app),
  });
  cleanups.push(member.close);
  return { main, member };
}

/** What a dashboard gets when it is opened again: only what the server still knows. */
const reload = async (node: TestNode) => (await node.call("GET", "/api/fleet/status")).body;
const auditOf = (node: TestNode) => JSON.stringify(node.store.listAuditEvents({ limit: 100 }));

const joinFromDashboard = (member: TestNode, joinCode: string) =>
  member.call("POST", "/api/fleet/member/join", { joinCode, passphrase: member.passphrase });
const joinFromInstaller = (member: TestNode, joinCode: string) =>
  member.local.request("http://127.0.0.1:3002/api/setup/join", {
    method: "POST",
    headers: { "content-type": "application/json", host: "127.0.0.1:3002" },
    body: JSON.stringify({ claimToken: CLAIM_TOKEN, joinCode }),
  });
const confirm = (main: TestNode, id: string) =>
  main.call("POST", `/api/fleet/invites/${id}/confirm`);
const replace = (main: TestNode, replaces: string, passphrase = main.passphrase) =>
  main.call("POST", "/api/fleet/join-codes", { label: "London", replaces, passphrase });

function later(ms: number) {
  const now = Date.now() + ms;
  vi.spyOn(Date, "now").mockImplementation(() => now);
}

describe("opening the dashboard again while a server is being added", () => {
  it("command not used: still listed, without the secret", async () => {
    const { main } = await pair();
    const { inviteId, joinCode } = await createJoinCode(main);
    const status = await reload(main);
    expect(status.invites).toHaveLength(1);
    expect(status.invites[0]).toMatchObject({ id: inviteId, label: "London", status: "open" });
    expect(Date.parse(status.invites[0].expiresAt)).toBeGreaterThan(Date.now());

    const { c: secret } = JSON.parse(
      Buffer.from(joinCode.slice("vpsjoin_".length), "base64url").toString(),
    );
    for (const text of [JSON.stringify(status), auditOf(main)]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain("vpsjoin_");
      expect(text).not.toContain("inviteHash");
    }
  });

  it("waiting for confirmation: the same check code, and confirming still works", async () => {
    const { main, member } = await pair({ claimed: false });
    const { inviteId, joinCode } = await createJoinCode(main);
    const { checkCode } = (await (await joinFromInstaller(member, joinCode)).json()) as {
      checkCode: string;
    };
    expect((await reload(main)).invites[0]).toMatchObject({
      status: "pending_confirmation",
      sasCode: checkCode,
    });
    expect((await confirm(main, inviteId)).status).toBe(200);
    await waitFor(() => member.fleetService.getManagedIdentity() !== null);
    // Completed: it is a server now, and can no longer be cancelled or replaced.
    const status = await reload(main);
    expect(status.invites[0]).toMatchObject({
      status: "consumed",
      memberServerId: memberId(member),
    });
    expect((await main.call("DELETE", `/api/fleet/invites/${inviteId}`)).status).toBe(404);
    expect((await replace(main, inviteId)).body.code).toBe("invite_in_use");
    expect(status.members).toHaveLength(1);
  });

  it("cancelled: gone from the list and in the history, and the code is refused", async () => {
    const { main, member } = await pair();
    const { inviteId, joinCode } = await createJoinCode(main);
    expect((await main.call("DELETE", `/api/fleet/invites/${inviteId}`)).status).toBe(200);
    expect((await reload(main)).invites).toEqual([]);
    expect(auditOf(main)).toContain('Cancelled adding server \\"London\\"');
    expect((await joinFromDashboard(member, joinCode)).status).toBe(404);
    expect((await confirm(main, inviteId)).status).not.toBe(200);
  });

  it("expired: refuses to confirm, and can be cleared without a 'cancelled' in the history", async () => {
    const { main, member } = await pair();
    const { inviteId, joinCode } = await createJoinCode(main);
    await joinFromDashboard(member, joinCode);
    later(HOUR_MS + 1_000);
    expect(() => main.fleetService.confirmPairingOnHub(inviteId)).toThrow(/expired/);
    main.fleetService.cancelInvite(inviteId);
    expect(main.store.fleet.listInvites()).toEqual([]);
    expect(main.store.fleet.listMembers()).toEqual([]);
    expect(auditOf(main)).not.toContain("fleet.join_cancelled");
  });
});

describe("a new command for the same request", () => {
  it("needs the password, and ends the old command", async () => {
    const { main, member } = await pair();
    const old = await createJoinCode(main);
    expect((await replace(main, old.inviteId, "wrong")).status).toBe(401);
    expect((await reload(main)).invites[0].id).toBe(old.inviteId);

    const next = await replace(main, old.inviteId);
    expect(next.status).toBe(200);
    expect(next.body.joinCode).not.toBe(old.joinCode);
    expect((await reload(main)).invites.map((i: { id: string }) => i.id)).toEqual([
      next.body.inviteId,
    ]);
    expect((await joinFromDashboard(member, old.joinCode)).status).toBe(404);
    expect((await joinFromDashboard(member, next.body.joinCode)).status).toBe(200);
  });

  it("never pushes out a server that already answered", async () => {
    const { main, member } = await pair();
    const { inviteId, joinCode } = await createJoinCode(main);
    await joinFromDashboard(member, joinCode);
    expect(await replace(main, inviteId)).toMatchObject({
      status: 409,
      body: { code: "invite_in_use" },
    });
    expect((await reload(main)).invites).toHaveLength(1);
    expect((await confirm(main, inviteId)).status).toBe(200);
  });

  it("keeps the old command when no new one can be made", async () => {
    const { main } = await pair();
    const { inviteId } = await createJoinCode(main);
    vi.spyOn(main.store.fleet, "createInvite").mockImplementation(() => {
      throw new Error("limit reached");
    });
    expect((await replace(main, inviteId)).status).not.toBe(200);
    expect(main.store.fleet.getInvite(inviteId)?.status).toBe("open");
    expect((await replace(main, "inv_unknown")).body.code).toBe("invite_not_found");
  });
});

describe("opening the dashboard of the server that joins again", () => {
  it("shows the same code and how long it can be used, and can still finish", async () => {
    const { main, member } = await pair();
    const { inviteId, joinCode } = await createJoinCode(main);
    const { checkCode } = (await joinFromDashboard(member, joinCode)).body;
    const { memberLink } = await reload(member);
    expect(memberLink).toMatchObject({ status: "pending_confirmation", sasCode: checkCode });
    const left = Date.parse(memberLink.joinExpiresAt) - Date.now();
    expect(left).toBeGreaterThan(HOUR_MS - 60_000);
    expect(left).toBeLessThanOrEqual(HOUR_MS);

    // Too early: nothing changes.
    expect((await member.call("POST", "/api/fleet/member/confirm")).body.code).toBe(
      "awaiting_hub_confirmation",
    );
    expect((await reload(member)).memberLink.status).toBe("pending_confirmation");
    await confirm(main, inviteId);
    expect((await member.call("POST", "/api/fleet/member/confirm")).status).toBe(200);
    expect((await reload(member)).memberLink).toMatchObject({
      status: "active",
      joinExpiresAt: null,
    });
  });

  it("lets go of a request that was cancelled on the main server", async () => {
    const { main, member } = await pair();
    const { inviteId, joinCode } = await createJoinCode(main);
    await joinFromDashboard(member, joinCode);
    await main.call("DELETE", `/api/fleet/invites/${inviteId}`);
    expect((await member.call("POST", "/api/fleet/member/confirm")).body.code).toBe(
      "invite_expired",
    );
    expect((await reload(member)).memberLink.status).toBe("revoked");
    // And it can join again at once.
    const next = await createJoinCode(main);
    expect((await joinFromDashboard(member, next.joinCode)).status).toBe(200);
  });
});
