import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RELAY_HEADER,
  type RelayMemberEnvelope,
  type RuntimeBridge,
  decodeJoinCode,
  decodeRelayMemberHeader,
  encodeJoinCode,
  encodeRelayResponse,
  generateFleetKeypair,
  sha256Base64Url,
  signRelayMemberHeader,
} from "@vpsagent/shared";
import type { VpsAgentAppOptions } from "./app.js";
import {
  CLAIM_TOKEN,
  type TestNode,
  addApp,
  createInProcessHubTransport,
  createJoinCode,
  createNode,
  joinAndConnect,
  memberId,
  waitFor,
} from "./fleet.test-support.js";

type WireMessage = { path: string; body: string; relayHeader?: string };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});

async function createMain(app: Partial<VpsAgentAppOptions> = {}): Promise<TestNode> {
  const main = await createNode({ domain: "main.example.com", app });
  cleanups.push(main.close);
  return main;
}

async function createMember(
  main: TestNode,
  options: {
    name?: string;
    claimed?: boolean;
    bridge?: Partial<RuntimeBridge>;
    onSend?: (message: WireMessage) => void;
  } = {},
): Promise<TestNode> {
  const member = await createNode({
    domain: `${options.name ?? "london"}.example.com`,
    claimed: options.claimed ?? true,
    transport: createInProcessHubTransport(main.app, options.onSend),
    ...(options.bridge ? { bridge: options.bridge } : {}),
  });
  cleanups.push(member.close);
  return member;
}

async function connectedPair(
  options: Parameters<typeof createMember>[1] & { main?: Partial<VpsAgentAppOptions> } = {},
) {
  const main = await createMain(options.main);
  const member = await createMember(main, options);
  const serverId = await joinAndConnect(main, member);
  return { main, member, serverId };
}

const setupJoin = (
  app: TestNode["app"],
  path: string,
  body: unknown,
  url = "http://127.0.0.1:3002",
) =>
  app.request(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", host: new URL(url).host },
    body: JSON.stringify(body),
  });

const idOfKey = (member: TestNode) =>
  member.fleetService.getManagedIdentity()?.key.serverId ?? "";

describe("joining", () => {
  it("joins from the installer end to end without using up the claim token", async () => {
    const main = await createMain();
    const member = await createMember(main, { claimed: false });
    const { inviteId, joinCode, installCommand } = await createJoinCode(main);
    expect(installCommand).toMatch(/\| sudo bash -s -- --join vpsjoin_[\w-]+$/);
    expect(decodeJoinCode(joinCode)).toMatchObject({
      hubOrigin: "https://main.example.com",
      inviteId,
    });

    const start = { claimToken: CLAIM_TOKEN, joinCode };
    // Only the loopback listener, only with a loopback Host, only with the right token.
    expect((await setupJoin(member.app, "/api/setup/join", start)).status).toBe(403);
    expect(
      (await setupJoin(member.app, "/api/setup/join", start, "https://london.example.com")).status,
    ).toBe(403);
    expect(
      (await setupJoin(member.local, "/api/setup/join", start, "http://evil.example")).status,
    ).toBe(403);
    expect(
      (await setupJoin(member.local, "/api/setup/join", { ...start, claimToken: "wrong" })).status,
    ).toBe(401);
    expect(member.store.fleet.getMemberLink()).toBeNull();

    const joined = await setupJoin(member.local, "/api/setup/join", start);
    expect(joined.status).toBe(200);
    const { checkCode, mainServer } = (await joined.json()) as Record<string, string>;
    expect(mainServer).toBe("https://main.example.com");
    const status = await main.call("GET", "/api/fleet/status");
    expect(status.body.invites[0]).toMatchObject({ sasCode: checkCode, status: "pending_confirmation" });

    const poll = async () =>
      (await setupJoin(member.local, "/api/setup/join/status", { claimToken: CLAIM_TOKEN })).json();
    expect(await poll()).toEqual({ state: "waiting" });
    // The join code alone never adds a server.
    expect(main.store.fleet.listMembers()).toEqual([]);

    expect((await main.call("POST", `/api/fleet/invites/${inviteId}/confirm`)).status).toBe(200);
    expect(await poll()).toEqual({ state: "connected" });
    await waitFor(() => main.relayHub.isConnected(memberId(member)));
    const servers = (await main.call("GET", "/api/fleet/status")).body.members;
    expect(servers).toHaveLength(1);

    expect(member.store.getSetupState().claimed).toBe(false);
    expect(member.sessions.verifyClaimToken(CLAIM_TOKEN)).toBe(true);
    // Relay works although nobody ever signed in to the managed server.
    addApp(member, "blog");
    const apps = await main.call("GET", `/api/servers/${memberId(member)}/apps`);
    expect(apps.body.apps[0].slug).toBe("blog");
  });

  it("tells the installer truthfully whether the link works, and joins again after a removal", async () => {
    const main = await createMain();
    let isMainDown = false;
    const real = createInProcessHubTransport(main.app);
    const member = await createNode({
      domain: "london.example.com",
      claimed: false,
      transport: {
        postJson: async (message) => {
          if (isMainDown) throw new Error("connect ECONNREFUSED");
          return real.postJson(message);
        },
      },
    });
    cleanups.push(member.close);
    const link = (app: TestNode["app"], url = "http://127.0.0.1:3002") =>
      app.request(`${url}/api/setup/link`, { headers: { host: new URL(url).host } });
    const linkState = async () => ((await (await link(member.local)).json()) as { state: string }).state;
    const join = async () => {
      const { inviteId, joinCode } = await createJoinCode(main);
      const joined = await setupJoin(member.local, "/api/setup/join", { claimToken: CLAIM_TOKEN, joinCode });
      expect(joined.status).toBe(200);
      expect((await main.call("POST", `/api/fleet/invites/${inviteId}/confirm`)).status).toBe(200);
      const status = await setupJoin(member.local, "/api/setup/join/status", { claimToken: CLAIM_TOKEN });
      expect(await status.json()).toEqual({ state: "connected" });
      await waitFor(async () => (await linkState()) === "connected", 5_000);
    };

    expect((await link(member.app)).status).toBe(403);
    expect((await link(member.app, "https://london.example.com")).status).toBe(403);
    expect((await link(member.local, "http://evil.example")).status).toBe(403);
    expect(await linkState()).toBe("not_linked");
    await join();
    member.fleetService.stopMemberReporter();

    isMainDown = true;
    expect(await linkState()).toBe("connecting");
    isMainDown = false;
    expect(await linkState()).toBe("connected");

    // Without the 30-second report, only the refused relay can tell this server.
    await main.call("POST", `/api/fleet/members/${memberId(member)}/revoke`, {
      passphrase: main.passphrase,
    });
    expect(await linkState()).not.toBe("connected");
    await waitFor(async () => (await linkState()) === "not_linked", 5_000);
    expect(member.store.fleet.getMemberLink()?.status).toBe("revoked");
    await join();
  });

  const installerJoin = async (member: TestNode, joinCode: string, extra: object = {}) => {
    const res = await setupJoin(member.local, "/api/setup/join", {
      claimToken: CLAIM_TOKEN,
      joinCode,
      ...extra,
    });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };
  const linkKey = (member: TestNode) =>
    (
      member.fleetService as unknown as { keyStore: { read: () => { member: unknown } } }
    ).keyStore.read().member;

  it("continues an interrupted join with the same code, and finishes it without the installer", async () => {
    const main = await createMain();
    const member = await createMember(main, { claimed: false });
    const { inviteId, joinCode } = await createJoinCode(main);
    const first = await installerJoin(member, joinCode);
    const key = linkKey(member);
    expect(await installerJoin(member, joinCode)).toEqual(first);
    expect(linkKey(member)).toEqual(key);

    // Neither a wrong code nor another server that has the same code changes anything.
    const { hubOrigin, inviteId: otherId } = decodeJoinCode((await createJoinCode(main)).joinCode);
    const wrong = encodeJoinCode({ hubOrigin, inviteId: otherId, inviteCode: "x".repeat(40) });
    expect((await installerJoin(member, wrong)).status).toBe(401);
    expect(linkKey(member)).toEqual(key);
    const other = await createMember(main, { name: "paris", claimed: false });
    expect((await installerJoin(other, joinCode)).status).toBe(409);
    expect(other.store.fleet.getMemberLink()).toBeNull();
    expect(linkKey(other)).toBeFalsy();

    // Nobody asks for the status any more: the installer was closed.
    expect((await main.call("POST", `/api/fleet/invites/${inviteId}/confirm`)).status).toBe(200);
    await waitFor(() => member.fleetService.getManagedIdentity() !== null);
    await waitFor(() => main.relayHub.isConnected(memberId(member)));
    expect(member.store.fleet.getMemberLink()?.autoConfirmUntil).toBeNull();
    expect(linkKey(member)).toEqual(key);
  });

  it("stops finishing a join when its code ends, and never does it for a dashboard join", async () => {
    const main = await createMain();
    const member = await createMember(main, { claimed: false });
    const { inviteId, joinCode } = await createJoinCode(main);
    await installerJoin(member, joinCode);
    expect(member.store.fleet.getMemberLink()?.autoConfirmUntil).toBeTruthy();
    await main.call("DELETE", `/api/fleet/invites/${inviteId}`);
    await waitFor(() => member.store.fleet.getMemberLink()?.autoConfirmUntil === null);

    const paris = await createMember(main, { name: "paris" });
    const second = await createJoinCode(main, "Paris");
    await paris.call("POST", "/api/fleet/member/join", {
      joinCode: second.joinCode,
      passphrase: paris.passphrase,
    });
    await main.call("POST", `/api/fleet/invites/${second.inviteId}/confirm`);
    paris.fleetService.finishJoinInBackground();
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(paris.store.fleet.getMemberLink()?.status).toBe("pending_confirmation");
    expect((await paris.call("POST", "/api/fleet/member/confirm")).status).toBe(200);
  });

  it("can repeat a join whose first answer was lost", async () => {
    const main = await createMain();
    const real = createInProcessHubTransport(main.app);
    let losesAnswer = true;
    const member = await createNode({
      domain: "london.example.com",
      claimed: false,
      transport: {
        postJson: async (message) => {
          const answer = await real.postJson(message);
          if (!losesAnswer) return answer;
          losesAnswer = false;
          throw new Error("socket hang up");
        },
      },
    });
    cleanups.push(member.close);
    const { joinCode } = await createJoinCode(main);
    expect((await installerJoin(member, joinCode)).status).not.toBe(200);
    const { status, body } = await installerJoin(member, joinCode);
    expect(status).toBe(200);
    const { invites } = (await main.call("GET", "/api/fleet/status")).body;
    expect(invites[0].sasCode).toBe(body.checkCode);
  });

  it("leaves a main server that is gone for a new one, but not one that answers", async () => {
    const old = await createMain();
    const next = await createNode({ domain: "next.example.com" });
    cleanups.push(next.close);
    let isOldGone = false;
    const member = await createNode({
      domain: "london.example.com",
      claimed: false,
      transport: {
        postJson: async (message) => {
          const isOld = message.origin === "https://main.example.com";
          if (isOld && isOldGone) throw new Error("connect ECONNREFUSED");
          return createInProcessHubTransport((isOld ? old : next).app).postJson(message);
        },
      },
    });
    cleanups.push(member.close);
    const { inviteId, joinCode } = await createJoinCode(old);
    await installerJoin(member, joinCode);
    await old.call("POST", `/api/fleet/invites/${inviteId}/confirm`);
    await waitFor(() => member.fleetService.getManagedIdentity() !== null);
    await waitFor(() => member.relayClient.confirmConnection());
    const link = () => member.store.fleet.getMemberLink();
    const [oldLink, oldKey] = [link(), linkKey(member)];

    const code = await createJoinCode(next);
    const replace = { replaceLostLink: true };
    expect((await installerJoin(member, code.joinCode)).body.code).toBe("already_paired");
    expect((await installerJoin(member, code.joinCode, replace)).body.code).toBe("link_works");
    isOldGone = true;
    const wrong = encodeJoinCode({ ...decodeJoinCode(code.joinCode), inviteCode: "x".repeat(40) });
    expect((await installerJoin(member, wrong, replace)).status).toBe(401);
    expect(link()).toMatchObject({ status: "active", hubServerId: oldLink!.hubServerId });
    expect(linkKey(member)).toEqual(oldKey);

    expect((await installerJoin(member, code.joinCode, replace)).status).toBe(200);
    expect(link()).toMatchObject({
      status: "pending_confirmation",
      hubOrigin: "https://next.example.com",
    });
    await next.call("POST", `/api/fleet/invites/${code.inviteId}/confirm`);
    await waitFor(() => next.relayHub.isConnected(idOfKey(member)));
    expect(link()).toMatchObject({ status: "active", hubOrigin: "https://next.example.com" });
  });

  it("stops guessing of the claim token and refuses a claimed server", async () => {
    const main = await createMain();
    const member = await createMember(main, { claimed: false });
    for (let i = 0; i < 10; i += 1) {
      const res = await setupJoin(member.local, "/api/setup/join/status", { claimToken: `no-${i}` });
      expect(res.status).toBe(401);
    }
    const locked = await setupJoin(member.local, "/api/setup/join/status", {
      claimToken: CLAIM_TOKEN,
    });
    expect(locked.status).toBe(429);
    member.store.updateSetupState({ claimed: true });
    const claimed = await setupJoin(member.local, "/api/setup/join/status", {
      claimToken: CLAIM_TOKEN,
    });
    expect(claimed.status).toBe(409);
  });

  it("needs HTTPS and the owner's password, and reports a cancelled code as failed", async () => {
    const main = await createMain();
    const member = await createMember(main, { claimed: false });
    main.store.updateSetupState({ httpsActive: false });
    const noHttps = await main.call("POST", "/api/fleet/join-codes", {
      label: "London",
      passphrase: main.passphrase,
    });
    expect(noHttps).toMatchObject({ status: 409, body: { code: "https_required" } });
    main.store.updateSetupState({
      tailscaleDomain: "main.tail1234.ts.net",
      tailscaleServeEnabled: true,
    });
    expect((await createJoinCode(main)).installCommand).toMatch(/ --tailscale$/);

    main.store.updateSetupState({ httpsActive: true });
    expect(
      (await main.call("POST", "/api/fleet/join-codes", { label: "x", passphrase: "nope" })).status,
    ).toBe(401);
    const { inviteId, joinCode } = await createJoinCode(main);
    await setupJoin(member.local, "/api/setup/join", { claimToken: CLAIM_TOKEN, joinCode });
    expect((await main.call("DELETE", `/api/fleet/invites/${inviteId}`)).status).toBe(200);
    const res = await setupJoin(member.local, "/api/setup/join/status", { claimToken: CLAIM_TOKEN });
    expect(await res.json()).toMatchObject({ state: "failed" });
  });

  it("keeps older links watch only until their own owner turns management on", async () => {
    const main = await createMain();
    const member = await createMember(main);
    main.fleetService.enableHub("https://main.example.com");
    const { invite, inviteCode } = main.fleetService.createPairingInvite({ label: "Old" });
    await member.fleetService.initiatePairingOnMember({
      hubOrigin: "https://main.example.com",
      inviteId: invite.id,
      inviteCode,
    });
    const { serverId } = main.fleetService.confirmPairingOnHub(invite.id);
    await member.fleetService.confirmPairingOnMember();
    member.relayClient.sync();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(main.store.fleet.getMember(serverId)?.relayOpenedAt).toBeNull();
    expect(await main.call("GET", `/api/servers/${serverId}/apps`)).toMatchObject({
      status: 409,
      body: { code: "watch_only" },
    });
    expect((await member.call("GET", "/api/auth/session")).body.managedBy).toBeNull();

    const setMode = (mode: string, passphrase = member.passphrase) =>
      member.call("POST", "/api/fleet/member/management", { mode, passphrase });
    expect((await setMode("managed", "wrong")).status).toBe(401);
    expect((await setMode("managed")).body).toEqual({ mode: "managed" });
    await waitFor(() => main.relayHub.isConnected(serverId));
    expect((await member.call("GET", "/api/auth/session")).body.managedBy).toEqual({
      origin: "https://main.example.com",
    });

    expect((await setMode("monitor")).body).toEqual({ mode: "monitor" });
    await waitFor(() => main.store.fleet.getMember(serverId)?.relayOpenedAt === null);
    expect(main.relayHub.isConnected(serverId)).toBe(false);
  });

  it("does not let a main server be managed, or a managed server manage", async () => {
    const { main, member } = await connectedPair();
    expect(
      await member.call("POST", "/api/fleet/join-codes", {
        label: "x",
        passphrase: member.passphrase,
      }),
    ).toMatchObject({ status: 409, body: { code: "managed_server" } });
    await expect(
      main.fleetService.initiatePairingOnMember({
        hubOrigin: "https://other.example.com",
        inviteId: "inv_12345678",
        inviteCode: "0".repeat(40),
        managementMode: "managed",
      }),
    ).rejects.toMatchObject({ code: "is_main_server" });
  });
});

describe("requests through the relay", () => {
  it("runs reads and changes as the main server's owner and says so in the audit log", async () => {
    const { main, member, serverId } = await connectedPair();
    addApp(member, "blog");
    const list = await main.call("GET", `/api/servers/${serverId}/apps`);
    expect(list.status).toBe(200);
    expect(list.body.apps[0].slug).toBe("blog");

    const change = await main.call("POST", `/api/servers/${serverId}/setup/apps-base-domain`, {
      appsBaseDomain: "apps.example.com",
    });
    expect(change.status).toBe(200);
    expect(member.store.getSetupState().appsBaseDomain).toBe("apps.example.com");
    expect(main.store.getSetupState().appsBaseDomain).toBeFalsy();
    expect(member.store.listAuditEvents()[0]?.summary).toContain("from the main server's owner");

    await member.call("POST", "/api/setup/apps-base-domain", { appsBaseDomain: null });
    expect(member.store.listAuditEvents()[0]?.summary).not.toContain("main server");

    const missing = await main.call("GET", `/api/servers/${serverId}/apps/nope`);
    expect(missing.status).toBe(404);
  });

  it("needs a signed-in owner and a same-origin request on the main server", async () => {
    const { main, serverId } = await connectedPair();
    const path = `/api/servers/${serverId}/setup/apps-base-domain`;
    const body = { appsBaseDomain: "x.example.com" };
    expect((await main.call("POST", path, body, { cookie: "" })).status).toBe(401);
    expect((await main.call("POST", path, body, { origin: "https://evil.example" })).status).toBe(403);
    expect((await main.call("GET", "/api/servers/srv_unknown/apps")).status).toBe(404);
  });

  it("refuses everything outside the fixed list on both sides", async () => {
    const { main, member, serverId } = await connectedPair();
    for (const [method, path] of [
      ["GET", "auth/session"],
      ["GET", "fleet/status"],
      ["GET", "mcp/tokens"],
      ["POST", "apps/blog/backup"],
      ["GET", "apps/%2e%2e%2fauth%2fsession"],
      ["GET", "apps/%252e%252e/auth/session"],
    ] as const) {
      const res = await main.call(method, `/api/servers/${serverId}/${path}`, method === "POST" ? {} : undefined);
      expect([path, res.status]).toEqual([path, 403]);
    }
    // A main server that skips its own check is still refused by the managed server.
    const outcome = await main.relayHub.send(
      serverId,
      {
        kind: "http",
        method: "POST",
        path: "/api/fleet/member/revoke",
        body: "{}",
        ownerConfirmed: true,
      },
      5_000,
    );
    expect(outcome).toMatchObject({ kind: "answered", response: { status: 403 } });
    expect(member.fleetService.getManagedIdentity()).not.toBeNull();
  });

  it("does not accept a forged owner identity from the network", async () => {
    const { member } = await connectedPair();
    const forged = { relayPrincipal: { ownerConfirmed: true } };
    const attempts: Array<[string, Record<string, string>, unknown]> = [
      ["/api/apps?relayPrincipal=1", {}, undefined],
      ["/api/apps", { relayPrincipal: JSON.stringify(forged), [RELAY_HEADER]: "x" }, undefined],
      ["/api/apps", { cookie: `relayPrincipal=${encodeURIComponent(JSON.stringify(forged))}` }, undefined],
      ["/api/apps", {}, forged],
    ];
    for (const [path, headers, env] of attempts) {
      const res = await member.app.request(`https://london.example.com${path}`, { headers }, env as object);
      expect(res.status).toBe(401);
    }
  });

  it("checks the password on the main server and never sends it on", async () => {
    const sentToMember: string[] = [];
    const { main, member, serverId } = await connectedPair();
    const originalSend = main.relayHub.send.bind(main.relayHub);
    vi.spyOn(main.relayHub, "send").mockImplementation((id, call, timeoutMs) => {
      sentToMember.push(JSON.stringify(call));
      return originalSend(id, call, timeoutMs);
    });
    const setAdmission = (passphrase: string) =>
      main.call("POST", `/api/servers/${serverId}/capacity/admission`, {
        enforced: true,
        passphrase,
        totpCode: "123456",
      });
    // The managed server's own password does not count here.
    expect((await setAdmission(member.passphrase)).status).toBe(401);
    expect(sentToMember).toEqual([]);

    expect((await setAdmission(main.passphrase)).status).toBe(200);
    expect(member.admissionController.isEnforced()).toBe(true);
    expect(sentToMember).toHaveLength(1);
    expect(sentToMember[0]).not.toContain(main.passphrase);
    expect(sentToMember[0]).not.toContain("123456");
    expect(JSON.parse(sentToMember[0]!)).toMatchObject({ ownerConfirmed: true });

    // Without confirmation the managed server refuses, whatever password is claimed.
    const outcome = await originalSend(
      serverId,
      {
        kind: "http",
        method: "POST",
        path: "/api/capacity/admission",
        body: JSON.stringify({ enforced: false, passphrase: member.passphrase }),
        ownerConfirmed: false,
      },
      5_000,
    );
    expect(outcome).toMatchObject({ kind: "answered", response: { status: 401 } });
  });

  it("never serves another server's answer as something a browser would run", async () => {
    const { main, serverId } = await connectedPair();
    vi.spyOn(main.relayHub, "send").mockResolvedValue({
      kind: "answered",
      response: {
        id: "x".repeat(20),
        status: 200,
        contentType: "text/html",
        body: "<script>1</script>",
      },
    });
    const res = await main.call("GET", `/api/servers/${serverId}/apps`);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("outcomes", () => {
  const change = (main: TestNode, serverId: string) =>
    main.relayHub.send(
      serverId,
      {
        kind: "http",
        method: "POST",
        path: "/api/apps/blog/restart",
        body: "{}",
        ownerConfirmed: false,
      },
      5_000,
    );

  it("says 503 when nothing was sent and 504 when it may have run", async () => {
    let release = () => {};
    const started = vi.fn();
    const { main, member, serverId } = await connectedPair({
      main: { relayOfflineGraceMs: 50 },
      bridge: {
        lifecycle: () => {
          started();
          return new Promise((_, reject) => {
            release = () => reject(new Error("stopped"));
          });
        },
      },
    });
    addApp(member, "blog");
    const pending = main.call("POST", `/api/servers/${serverId}/apps/blog/restart`, {});
    await waitFor(() => started.mock.calls.length === 1);
    main.relayHub.closeSession(serverId);
    expect(await pending).toMatchObject({ status: 504, body: { code: "outcome_unknown" } });
    release();

    member.relayClient.stop();
    await waitFor(() => !main.relayHub.isConnected(serverId));
    const offline = await main.call("POST", `/api/servers/${serverId}/apps/blog/restart`, {});
    expect(offline).toMatchObject({ status: 503, body: { code: "server_offline" } });
    expect(started).toHaveBeenCalledTimes(1);
  });

  it("moves a call that was never sent to the next session, but not a sent one", async () => {
    const lifecycle = vi.fn(async () => {
      throw new Error("stop here");
    });
    const { main, member, serverId } = await connectedPair({
      bridge: { lifecycle } as Partial<RuntimeBridge>,
    });
    addApp(member, "blog");
    interface Queue {
      pending: Map<string, { call: unknown }>;
      parked: unknown;
    }
    const hub = main.relayHub as unknown as { sessions: Map<string, Queue>; queuedBytes: number };
    const session = () => hub.sessions.get(serverId)!;
    await waitFor(() => session().pending.size === 0 && session().parked !== null);

    // A restart of the managed server: its poll ends, and main has not noticed yet.
    const away = async () => {
      member.relayClient.stop();
      await waitFor(() => session().parked === null);
    };
    await away();
    const old = session();
    const waiting = change(main, serverId);
    old.pending.set("sent", { ...[...old.pending.values()][0]!, call: null });
    const sent = new Promise((resolve) => Object.assign(old.pending.get("sent")!, { id: "sent", resolve }));
    member.relayClient.sync();
    expect(await waiting).toMatchObject({ kind: "answered" });
    expect(await sent).toEqual({ kind: "unknown" });
    expect(session()).not.toBe(old);
    expect(lifecycle).toHaveBeenCalledTimes(1);
    await waitFor(() => session().pending.size === 0);
    expect(hub.queuedBytes).toBe(0);

    // Management was switched off in between.
    await waitFor(() => session().parked !== null);
    await away();
    const refused = change(main, serverId);
    main.store.fleet.clearRelayOpened(serverId);
    member.relayClient.sync();
    expect(await refused).toMatchObject({ kind: "not_sent", code: "server_offline" });
    expect(lifecycle).toHaveBeenCalledTimes(1);
  });

  it("does not run a request twice when it is delivered twice", async () => {
    const lifecycle = vi.fn(async () => {
      throw new Error("stop here");
    });
    const { main, member, serverId } = await connectedPair({
      bridge: { lifecycle } as Partial<RuntimeBridge>,
    });
    addApp(member, "blog");
    const request = {
      id: "duplicate-request-id-1",
      timeoutMs: 5_000,
      kind: "http" as const,
      method: "POST" as const,
      path: "/api/apps/blog/restart",
      body: "{}",
      ownerConfirmed: false,
    };
    const client = member.relayClient as unknown as { accept: (requests: unknown[]) => void };
    client.accept([request, request]);
    client.accept([request]);
    await change(main, serverId);
    expect(lifecycle).toHaveBeenCalledTimes(2);
  });

  it("limits waiting requests and work in progress", async () => {
    let running = 0;
    let most = 0;
    const releases: Array<() => void> = [];
    const { main, member, serverId } = await connectedPair({
      bridge: {
        getLogs: (() => {
          running += 1;
          most = Math.max(most, running);
          return new Promise((resolve) => {
            releases.push(() => {
              running -= 1;
              resolve([]);
            });
          });
        }) as unknown as RuntimeBridge["getLogs"],
      },
    });
    addApp(member, "blog");
    // Let the pass list sent on connect finish, because it uses a waiting place too.
    const sessions = main.relayHub as unknown as {
      sessions: Map<string, { pending: Map<string, unknown> }>;
    };
    await waitFor(() => sessions.sessions.get(serverId)!.pending.size === 0);
    const calls = Array.from({ length: 33 }, () =>
      main.call("GET", `/api/servers/${serverId}/apps/blog/logs`),
    );
    await waitFor(() => running === 8);
    const drain = setInterval(() => releases.shift()?.(), 2);
    const statuses = (await Promise.all(calls)).map((r) => r.status);
    clearInterval(drain);
    expect(most).toBe(8);
    expect(statuses.filter((s) => s === 503)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(32);
  });
});

describe("relay message security", () => {
  const post = async (main: TestNode, path: string, body: string, header: string) => {
    const res = await main.app.request(`https://main.example.com/api/fleet/ingress/${path}`, {
      method: "POST",
      headers: { "x-forwarded-proto": "https", [RELAY_HEADER]: header },
      body,
    });
    return { status: res.status, code: ((await res.json()) as { code?: string }).code };
  };

  it("rejects replayed, forged, altered, stale and cross-server messages", async () => {
    const sent: WireMessage[] = [];
    const { main, member, serverId } = await connectedPair({ onSend: (m) => sent.push(m) });
    let finishParis: (() => void) | null = null;
    const paris = await createMember(main, {
      name: "paris",
      bridge: {
        getLogs: (() =>
          new Promise((resolve) => {
            finishParis = () => resolve([]);
          })) as unknown as RuntimeBridge["getLogs"],
      },
    });
    const parisId = await joinAndConnect(main, paris, "Paris");

    const open = sent.find((m) => m.path.endsWith("relay-open"))!;
    expect(await post(main, "relay-open", open.body, open.relayHeader!)).toEqual({
      status: 409,
      code: "replay_rejected",
    });
    const poll = sent.findLast((m) => m.path.endsWith("relay-poll"))!;
    expect((await post(main, "relay-poll", poll.body, poll.relayHeader!)).code).toBe("replay_rejected");

    const { envelope } = decodeRelayMemberHeader(poll.relayHeader)!;
    const key = member.fleetService.getManagedIdentity()!.key;
    const body = JSON.stringify({ type: "changed", what: "apps" });
    const make = (patch: Partial<RelayMemberEnvelope>, privateKey = key.privateKeyB64) =>
      signRelayMemberHeader(
        {
          ...envelope,
          op: "relay_event",
          nonce: crypto.randomBytes(18).toString("base64url"),
          issuedAtMs: Date.now(),
          bodyDigest: sha256Base64Url(body),
          ...patch,
        },
        privateKey,
      );
    const event = async (header: string, text = body) =>
      (await post(main, "relay-event", text, header)).code;

    expect(await event(make({}))).toBeUndefined();
    expect(await event(make({}, generateFleetKeypair().privateKeyB64))).toBe("invalid_signature");
    expect(await event(make({}), JSON.stringify({ type: "management_off" }))).toBe("digest_mismatch");
    expect(await event(make({ issuedAtMs: Date.now() - 61_000 }))).toBe("clock_skew_exceeded");
    expect(await event(make({ op: "relay_poll" }))).toBe("invalid_envelope");
    expect(await event(make({ sessionId: "not-the-session" }))).toBe("session_unknown");
    // London's key and session cannot speak for Paris.
    expect(await event(make({ memberServerId: parisId }))).toBe("session_unknown");
    expect(await event("garbage")).toBe("invalid_envelope");

    // London cannot answer a request that is waiting for Paris.
    addApp(paris, "blog");
    const forParis = main.call("GET", `/api/servers/${parisId}/apps/blog/logs`);
    await waitFor(() => finishParis !== null);
    const hub = main.relayHub as unknown as {
      sessions: Map<string, { pending: Map<string, unknown> }>;
    };
    const [requestId] = hub.sessions.get(parisId)!.pending.keys();
    const forged = encodeRelayResponse({
      id: requestId!,
      status: 200,
      contentType: "application/json",
      body: '{"forged":true}',
    });
    const header = make({ op: "relay_respond", bodyDigest: sha256Base64Url(forged) });
    expect((await post(main, "relay-respond", forged, header)).status).toBe(200);
    finishParis!();
    const parisAnswer = await forParis;
    expect(parisAnswer.status).toBe(200);
    expect(parisAnswer.body.forged).toBeUndefined();
    expect(main.relayHub.isConnected(serverId)).toBe(true);
  });

  it("drops the session at once when a server is disconnected or quarantined", async () => {
    const { main, member, serverId } = await connectedPair();
    const revoked = await main.call("POST", `/api/fleet/members/${serverId}/revoke`, {
      passphrase: main.passphrase,
    });
    expect(revoked.status).toBe(200);
    expect(main.relayHub.isConnected(serverId)).toBe(false);
    expect((await main.call("GET", `/api/servers/${serverId}/apps`)).status).toBe(404);
    member.relayClient.stop();

    const paris = await createMember(main, { name: "paris" });
    const parisId = await joinAndConnect(main, paris, "Paris");
    main.store.fleet.quarantineMember(parisId, "clone_detected", "test");
    (
      main.fleetService as unknown as { emitMemberChanged: (id: string) => void }
    ).emitMemberChanged(parisId);
    expect(main.relayHub.isConnected(parisId)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(main.relayHub.isConnected(parisId)).toBe(false);
  });

  it("reconnects by itself after a key rotation", async () => {
    const { main, member, serverId } = await connectedPair();
    member.fleetService.stopMemberReporter();
    await member.fleetService.rotateOwnLinkKey();
    await waitFor(() => main.relayHub.isConnected(serverId));
    expect((await main.call("GET", `/api/servers/${serverId}/apps`)).status).toBe(200);
  });
});

describe("lists for all servers", () => {
  const addApproval = (node: TestNode, command: string) =>
    node.store.createApproval({
      action: "exec_in_app",
      targetSlug: "blog",
      summary: `Run ${command}`,
      payload: { slug: "blog", command },
      executionPayload: { slug: "blog", command },
      requestedBy: "Cursor",
      tokenScope: "approval-required",
    });

  it("shows apps and approvals from every server and approves on the right one", async () => {
    const execInApp = vi.fn(async () => ({ exitCode: 0, stdout: "done", stderr: "" }));
    const { main, member, serverId } = await connectedPair({
      bridge: { execInApp } as unknown as Partial<RuntimeBridge>,
    });
    addApp(main, "shop");
    addApp(member, "blog");
    addApproval(main, "echo main");
    const remote = addApproval(member, "echo london");

    const apps = await main.call("GET", "/api/fleet/apps");
    expect(apps.body.apps.map((a: any) => [a.slug, a.serverId, a.serverName])).toEqual([
      ["shop", "main", "Main server"],
      ["blog", serverId, "London"],
    ]);
    expect(apps.body.servers.map((s: any) => s.state)).toEqual(["ok", "ok"]);

    const list = await main.call("GET", "/api/fleet/approvals");
    expect(list.body.pendingApprovals).toBe(2);
    const row = list.body.approvals.find((a: any) => a.serverId === serverId);
    expect(row.executionReview.text).toBe("echo london");

    const approve = (expectedPayloadSha256: string) =>
      main.call("POST", `/api/servers/${serverId}/approvals/${remote.id}/approve`, {
        expectedPayloadSha256,
      });
    expect((await approve("0".repeat(64))).status).toBe(409);
    expect(execInApp).not.toHaveBeenCalled();
    const approved = await approve(row.executionReview.payloadSha256);
    expect(approved.status).toBe(200);
    expect(execInApp).toHaveBeenCalledTimes(1);
    expect(member.store.getApproval(remote.id)?.status).toBe("executed");
    expect(main.store.countPendingApprovals()).toBe(1);

    const after = await main.call("GET", "/api/fleet/approvals");
    expect(after.body.pendingApprovals).toBe(1);
  });

  it("refreshes on a change hint and shows an offline server's last known data as stale", async () => {
    const { main, member, serverId } = await connectedPair({ main: { relayOfflineGraceMs: 50 } });
    const remoteApps = async () => {
      const { body } = await main.call("GET", "/api/fleet/apps");
      return {
        slugs: body.apps.filter((a: any) => a.serverId === serverId).map((a: any) => a.slug),
        server: body.servers.find((s: any) => s.serverId === serverId),
      };
    };
    expect(await remoteApps()).toMatchObject({ slugs: [], server: { state: "ok" } });
    addApp(member, "blog");
    await waitFor(async () => (await remoteApps()).slugs.includes("blog"));

    const remote = addApproval(member, "echo late");
    member.relayClient.stop();
    await waitFor(() => !main.relayHub.isConnected(serverId));
    const offline = await remoteApps();
    expect(offline.slugs).toEqual(["blog"]);
    expect(offline.server).toMatchObject({ state: "stale", serverName: "London" });
    expect(offline.server.asOf).toEqual(expect.any(String));
    const approvals = await main.call("GET", "/api/fleet/approvals");
    expect(approvals.body.servers[1]).toMatchObject({ state: "unavailable", asOf: null });

    const approve = await main.call(
      "POST",
      `/api/servers/${serverId}/approvals/${remote.id}/approve`,
      {},
    );
    expect(approve).toMatchObject({ status: 503, body: { code: "server_offline" } });
    // Refused, not queued: it must still be waiting after the server is back.
    member.relayClient.sync();
    await waitFor(() => main.relayHub.isConnected(serverId));
    expect(member.store.getApproval(remote.id)?.status).toBe("pending");
  });
});

describe("GitHub webhook through the main server", () => {
  it("passes a signed push on and lets the managed server check the signature", async () => {
    const { main, member, serverId } = await connectedPair();
    addApp(member, "blog");
    const created = await main.call("POST", `/api/servers/${serverId}/apps/blog/webhook`, {});
    expect(created.body.webhookUrl).toBe(
      `https://main.example.com/api/webhooks/servers/${serverId}/github/blog`,
    );
    const rebuild = vi
      .spyOn(member.executor, "queueOrStartWebhookRebuild")
      .mockResolvedValue({ triggered: true, queued: false } as never);

    // Unusual spacing: the bytes GitHub signed must arrive unchanged.
    const payload = '{ "ref":"refs/heads/main",  "repository":{"default_branch":"main"} }';
    const deliver = (secret: string, url = created.body.webhookUrl) =>
      main.app.request(url, {
        method: "POST",
        headers: {
          "x-forwarded-proto": "https",
          "content-type": "application/json",
          "x-github-event": "push",
          "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`,
        },
        body: payload,
      });
    expect((await deliver("wrong-secret")).status).toBe(401);
    expect(rebuild).not.toHaveBeenCalled();
    expect((await deliver(created.body.rawSecret)).status).toBe(202);
    expect(rebuild).toHaveBeenCalledWith("blog");
    const unknown = created.body.webhookUrl.replace(serverId, "srv_unknown");
    expect((await deliver(created.body.rawSecret, unknown)).status).toBe(404);
  });
});
