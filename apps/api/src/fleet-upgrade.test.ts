import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type FleetMemberReportPayload,
  RELAY_MAX_SYNCED_PASSES,
  canonicalJson,
  sha256Base64Url,
} from "@vpsagent/shared";
import {
  type TestNode,
  createInProcessHubTransport,
  createJoinCode,
  createNode,
  joinAndConnect,
  memberId,
} from "./fleet.test-support.js";

// Several full servers per test, each with its own database and password hash.
vi.setConfig({ testTimeout: 30_000 });

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) close();
});

async function createMain() {
  const main = await createNode({ domain: "main.example.com" });
  cleanups.push(main.close);
  return main;
}

async function createMember(main: TestNode, name: string, onSend?: (path: string) => void) {
  const member = await createNode({
    domain: `${name}.example.com`,
    transport: createInProcessHubTransport(main.app, (m) => onSend?.(m.path)),
    app: { githubFetchFn: (async () => Response.json({ login: "acme" })) as typeof fetch },
  });
  cleanups.push(member.close);
  return member;
}

const report = (): FleetMemberReportPayload => ({
  operationalState: "active",
  arch: "amd64",
  collectedAtMs: Date.now(),
  cpuWarmupComplete: true,
  heavyWorkActive: false,
  counts: {
    appsTotal: 0,
    appsRunning: 0,
    appsStopped: 0,
    appsError: 0,
    appsProvisioningOrBuilding: 0,
    previewsActive: 0,
    companionsPostgres: 0,
    companionsRedis: 0,
  },
  cpu: { cores: 2, committedMcpu: 0, pendingMcpu: 0, avgUtilization1mPercent: 1 },
  memory: { totalMb: 2048, availableMb: 1024, committedMb: 0, pendingMb: 0 },
  filesystems: [],
});

describe("a server that still runs version 0.1.0", () => {
  it.each([
    ["poll-proposals", {}, { proposal: null }],
    ["proposal-status", { operationId: "op_12345678", status: "expired" }, { acknowledged: true }],
    ["confirm-proposal", { operationId: "op_12345678" }, { confirmed: false, reasonCode: "expired" }],
  ])("gets an answer to %s and keeps reporting", async (name, body, answer) => {
    const main = await createMain();
    const answers: string[] = [];
    const member = await createMember(main, "paris", (path) => answers.push(path));
    const id = await joinAndConnect(main, member, "Paris");
    member.fleetService.stopMemberReporter();
    member.relayClient.stop();
    await member.fleetService.sendMemberReportNow(report());

    // What such a server keeps after an unanswered request, and repeats before each report.
    const link = member.store.fleet.getMemberLink()!;
    const pending = {
      path: `/api/fleet/ingress/${name}`,
      operation: name.replace("-", "_"),
      seq: link.lastSeq + 1,
      pairingGeneration: link.pairingGeneration,
      hubServerId: link.hubServerId,
      bootNonce: member.fleetService.getInstanceBootNonce(),
      prevAckHash: sha256Base64Url(link.nextAckToken!),
      bodyDigest: sha256Base64Url(canonicalJson(body)),
      body,
      createdAtMs: Date.now(),
    };
    member.store.fleet.setPendingMemberExchange(pending);
    await member.fleetService.sendMemberReportNow(report());
    expect(answers.slice(-2)).toEqual([pending.path, "/api/fleet/ingress/report"]);
    expect(member.store.fleet.getMemberLink()).toMatchObject({
      status: "active",
      lastSeq: link.lastSeq + 2,
      pendingExchange: null,
    });
    const seen = main.store.fleet.getMember(id)!;
    expect(seen).toMatchObject({ status: "active", lastSeq: link.lastSeq + 2 });
    expect(seen.latestReport).not.toBeNull();

    const commit = vi.spyOn(main.store.fleet, "commitMemberExchange");
    const next = member.store.fleet.getMemberLink()!;
    member.store.fleet.setPendingMemberExchange({
      ...pending,
      seq: next.lastSeq + 1,
      prevAckHash: sha256Base64Url(next.nextAckToken!),
    });
    await member.fleetService.sendMemberReportNow(report());
    const signed = JSON.parse(commit.mock.calls[0]![0].lastAckCache.signedResponseJson);
    expect(signed.body).toEqual(answer);
  });

  it("does not answer an unsigned message", async () => {
    const main = await createMain();
    main.fleetService.enableHub("https://main.example.com");
    const res = await main.call("POST", "/api/fleet/ingress/poll-proposals", {});
    expect(res.status).toBe(400);
  });
});

describe("joining with the id of a server that is known already", () => {
  const useIdOf = (joining: TestNode, id: string) => {
    const { keyStore } = joining.fleetService as unknown as {
      keyStore: { read: () => object; write: (ring: object) => void };
    };
    keyStore.write({ member: { serverId: id, publicKeyB64: "A".repeat(44), privateKeyB64: "A".repeat(64) } });
  };
  const join = (member: TestNode, joinCode: string) =>
    member.call("POST", "/api/fleet/member/join", { joinCode, passphrase: member.passphrase });

  it("refuses to replace a connected or paused server", async () => {
    const main = await createMain();
    const good = await createMember(main, "good");
    const id = await joinAndConnect(main, good, "Good");
    const evil = await createMember(main, "evil");
    useIdOf(evil, id);
    const { joinCode } = await createJoinCode(main, "New");
    for (const action of ["resume", "pause"]) {
      await main.call("POST", `/api/fleet/members/${id}/${action}`);
      const refused = await join(evil, joinCode);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/already connected\. Disconnect it/);
    }
    expect(main.store.fleet.getMember(id)).toMatchObject({ label: "Good", pairingGeneration: 1 });
    expect(main.relayHub.isConnected(id)).toBe(true);
  });

  it("refuses a second waiting invite for the same id once the first is confirmed", async () => {
    const main = await createMain();
    const [one, two] = [await createMember(main, "one"), await createMember(main, "two")];
    const first = await createJoinCode(main, "One");
    const second = await createJoinCode(main, "Two");
    await join(one, first.joinCode);
    useIdOf(two, idOf(one));
    expect((await join(two, second.joinCode)).status).toBe(200);
    expect((await main.call("POST", `/api/fleet/invites/${first.inviteId}/confirm`)).status).toBe(200);
    const late = await main.call("POST", `/api/fleet/invites/${second.inviteId}/confirm`);
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect(late.body.error).toMatch(/already connected/);
    expect(main.store.fleet.listMembers().map((m) => m.label)).toEqual(["One"]);
  });

  it("names the blocked server that would be replaced and takes it off passes", async () => {
    const main = await createMain();
    const old = await createMember(main, "old");
    const id = await joinAndConnect(main, old, "Old name");
    old.relayClient.stop();
    const pass = (serverAccess: "all" | string[]) =>
      main.store.createMcpToken({ name: "AI", scope: "read-only", serverAccess }).record.id;
    const chosen = pass(["main", id]);
    const all = pass("all");
    main.store.fleet.quarantineMember(id, "clone_detected", "test");

    const joining = await createMember(main, "joining");
    useIdOf(joining, id);
    const { inviteId, joinCode } = await createJoinCode(main, "New name");
    const invites = async () => (await main.call("GET", "/api/fleet/status")).body.invites;
    expect((await invites())[0].replacesServer).toBeNull();
    expect((await join(joining, joinCode)).status).toBe(200);
    expect((await invites())[0]).toMatchObject({ id: inviteId, replacesServer: "Old name" });

    expect((await main.call("POST", `/api/fleet/invites/${inviteId}/confirm`)).status).toBe(200);
    expect((await invites())[0].replacesServer).toBeNull();
    const access = new Map(main.store.listMcpTokens().map((t) => [t.id, t.serverAccess]));
    expect(access.get(chosen)).toEqual(["main"]);
    expect(access.get(all)).toBe("all");
    expect(main.store.listAuditEvents()[0]?.summary).toBe(
      '"New name" joined in place of "Old name". 1 AI pass(es) limited to chosen servers no longer include it.',
    );
  });
});

function idOf(member: TestNode): string {
  const { keyStore } = member.fleetService as unknown as {
    keyStore: { read: () => { member: { serverId: string } } };
  };
  return keyStore.read().member.serverId;
}

it("never sends a partial pass list and stops at the most passes it can list", async () => {
  const main = await createMain();
  const member = await createMember(main, "london");
  const id = await joinAndConnect(main, member);
  expect(memberId(member)).toBe(id);
  expect(await main.passSync.push(id)).toBe(true);

  const create = () =>
    main.call("POST", "/api/mcp/tokens", { name: "AI", scope: "read-only", serverAccess: "all" });
  const count = vi.spyOn(main.store, "countActiveMcpTokens").mockReturnValue(RELAY_MAX_SYNCED_PASSES);
  expect(await create()).toMatchObject({ status: 400, body: { error: expect.stringContaining("Revoke some") } });
  count.mockRestore();
  const { body } = await create();
  const { token } = body;
  const list = vi.spyOn(main.store, "listActiveMcpTokens");
  list.mockReturnValue(Array(RELAY_MAX_SYNCED_PASSES).fill(token));
  expect(await main.passSync.push(id)).toBe(true);
  list.mockReturnValue(Array(RELAY_MAX_SYNCED_PASSES + 1).fill(token));
  const send = vi.spyOn(main.relayHub, "send");
  expect(await main.passSync.push(id)).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it("copies the same GitHub access twice without adding it twice", async () => {
  const main = await createMain();
  const member = await createMember(main, "london");
  const id = await joinAndConnect(main, member);
  const { id: credentialId } = main.store.createGitCredential({
    label: "Work",
    token: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  });
  const copy = () => main.call("POST", `/api/fleet/members/${id}/git-credentials`, { credentialId });
  expect((await copy()).status).toBe(201);
  const [first] = member.store.listGitCredentials();
  main.store.updateGitCredentialMeta(credentialId, { label: "Work (new name)" });
  expect((await copy()).status).toBe(201);
  expect(member.store.listGitCredentials()).toEqual([
    { ...first, label: "Work (new name)", updatedAt: expect.any(String) },
  ]);
});
