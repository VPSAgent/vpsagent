import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBridge } from "@vpsagent/shared";
import type { VpsAgentAppOptions } from "./app.js";
import {
  type TestNode,
  addApp,
  createInProcessHubTransport,
  createNode,
  joinAndConnect,
  waitFor,
} from "./fleet.test-support.js";
import { MCP_TOOLS } from "./mcp-tools.js";

// Several full servers per test, each with its own database and password hash.
vi.setConfig({ testTimeout: 30_000 });

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
  vi.restoreAllMocks();
});

const execInApp = vi.fn(async () => ({ exitCode: 0, stdout: "done", stderr: "" }));
const lifecycle = vi.fn(async (slug: string) => ({ slug, status: "running" }));
beforeEach(() => {
  execInApp.mockClear();
  lifecycle.mockClear();
});
const bridge = { execInApp, lifecycle } as unknown as Partial<RuntimeBridge>;

async function startMain(app: Partial<VpsAgentAppOptions> = {}) {
  const main = await createNode({ domain: "main.example.com", bridge, app });
  cleanups.push(main.close);
  return main;
}

async function addServer(
  main: TestNode,
  label: string,
  app: Partial<VpsAgentAppOptions> = {},
) {
  const node = await createNode({
    domain: `${label.trim().toLowerCase()}.example.com`,
    transport: createInProcessHubTransport(main.app),
    bridge,
    app,
  });
  cleanups.push(node.close);
  return { node, id: await joinAndConnect(main, node, label) };
}

async function createPass(main: TestNode, body: Record<string, unknown> = {}) {
  const res = await main.call("POST", "/api/mcp/tokens", {
    name: "Cursor",
    scope: "auto-approve",
    ...body,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.token.id as string, token: res.body.token, raw: res.body.rawToken as string };
}

async function rpc(node: TestNode, raw: string, method: string, params: unknown = {}) {
  const res = await node.app.request(`https://${node.domain}/mcp`, {
    method: "POST",
    headers: {
      host: node.domain,
      "x-forwarded-proto": "https",
      "content-type": "application/json",
      authorization: `Bearer ${raw}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function tool(node: TestNode, raw: string, name: string, args: Record<string, unknown> = {}) {
  const { status, body } = await rpc(node, raw, "tools/call", { name, arguments: args });
  const content: string[] = body.result?.content?.map((c: any) => c.text) ?? [];
  let data: any = null;
  try {
    data = JSON.parse(content[0]!);
  } catch {
    // an error message
  }
  return { status, error: body.error, isError: body.result?.isError, text: content.join("\n"), data };
}

const slugs = (res: { data: any }) => res.data.apps.map((a: any) => a.slug);
const mirrored = (node: TestNode, id: string) => node.store.isMcpTokenActive(`main:${id}`);

describe("which servers a pass covers", () => {
  it("leaves passes for the main server exactly as they were", async () => {
    const main = await startMain();
    const { node: london } = await addServer(main, "London");
    addApp(main, "shop");
    addApp(london, "blog");
    const pass = await createPass(main);
    expect(pass.token.serverAccess).toBe("main");
    expect((await createPass(main, { serverAccess: ["main", "main"] })).token.serverAccess).toBe("main");

    const list = await rpc(main, pass.raw, "tools/list");
    expect(list.body.result.tools).toEqual(JSON.parse(JSON.stringify(MCP_TOOLS)));
    const init = await rpc(main, pass.raw, "initialize", {});
    expect(init.body.result.instructions).not.toContain("London");
    expect(init.body.result.serverInfo.version).toMatch(/^\d+\.\d+\.\d+/);
    const apps = await tool(main, pass.raw, "list_apps");
    expect(slugs(apps)).toEqual(["shop"]);
    expect(apps.text).not.toContain("Ran on server");

    const denied = await tool(main, pass.raw, "list_apps", { server: "London" });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain('Servers this pass can use: "Main server" (id: main).');
    expect((await tool(main, pass.raw, "find_room")).isError).toBe(true);
  });

  it("refuses unknown servers, removed servers and app limits across servers", async () => {
    const main = await startMain();
    const { id } = await addServer(main, "London");
    const create = (body: Record<string, unknown>) =>
      main.call("POST", "/api/mcp/tokens", { name: "x", scope: "read-only", ...body });
    expect((await create({ serverAccess: ["srv_unknown"] })).status).toBe(400);
    expect((await create({ serverAccess: [] })).status).toBe(400);
    expect((await create({ serverAccess: "everything" })).status).toBe(400);
    for (const serverAccess of ["all", ["main", id]]) {
      const res = await create({ serverAccess, allowedSlugs: ["blog"] });
      expect([res.status, res.body.error]).toEqual([400, expect.stringContaining("exactly one server")]);
    }
    expect((await create({ serverAccess: [id], allowedSlugs: ["blog"] })).status).toBe(201);
    const listed = await main.call("GET", "/api/mcp/tokens");
    expect(listed.body.tokens[0].serverAccess).toEqual([id]);

    await main.call("POST", `/api/fleet/members/${id}/revoke`, { passphrase: main.passphrase });
    expect((await create({ serverAccess: [id] })).status).toBe(400);
  });

  it("picks the default and refuses unclear, unknown and forbidden servers", async () => {
    const main = await startMain();
    const london = await addServer(main, "London");
    const paris = await addServer(main, "Paris");
    const paris2 = await addServer(main, "paris ");
    addApp(main, "shop");
    addApp(london.node, "blog");
    addApp(paris.node, "wiki");

    const only = await createPass(main, { serverAccess: [london.id] });
    const fromLondon = await tool(main, only.raw, "list_apps");
    expect(slugs(fromLondon)).toEqual(["blog"]);
    expect(fromLondon.text).toContain(`Ran on server "London" (id: ${london.id})`);
    for (const server of ["Paris", paris.id, "nowhere", "main"]) {
      const res = await tool(main, only.raw, "list_apps", { server });
      expect(res.isError).toBe(true);
      expect(res.text).toContain("London");
      expect(res.text).not.toContain("Paris");
    }
    expect((await rpc(main, only.raw, "resources/list")).body.result.resources).toEqual([]);
    const resource = await rpc(main, only.raw, "resources/read", { uri: "vpsagent://apps/list" });
    expect(resource.body.error.message).toContain("does not cover");

    const all = await createPass(main, { serverAccess: "all" });
    expect(slugs(await tool(main, all.raw, "list_apps"))).toEqual(["shop"]);
    expect(slugs(await tool(main, all.raw, "list_apps", { server: "LONDON" }))).toEqual(["blog"]);
    expect(slugs(await tool(main, all.raw, "list_apps", { server: "Main server" }))).toEqual(["shop"]);
    const unclear = await tool(main, all.raw, "list_apps", { server: "Paris" });
    expect(unclear.text).toContain("More than one server has that name");
    expect(unclear.text).toContain(paris2.id);
    expect(slugs(await tool(main, all.raw, "list_apps", { server: paris.id }))).toEqual(["wiki"]);

    const two = await createPass(main, { serverAccess: [london.id, paris.id] });
    expect((await tool(main, two.raw, "list_apps")).text).toContain("Say which server");

    const tools = (await rpc(main, all.raw, "tools/list")).body.result.tools;
    expect(tools).toHaveLength(MCP_TOOLS.length + 2);
    expect(tools.slice(0, MCP_TOOLS.length).every((t: any) => t.inputSchema.properties.server)).toBe(true);
    expect((await tool(main, all.raw, "diagnose", { slug: "x!", server: "main" })).text).toBe("Invalid app slug.");
  });

  it("stops covering a removed server and never widens", async () => {
    const main = await startMain();
    const { id } = await addServer(main, "London");
    addApp(main, "shop");
    const pass = await createPass(main, { serverAccess: [id] });
    await main.call("POST", `/api/fleet/members/${id}/revoke`, { passphrase: main.passphrase });
    const res = await tool(main, pass.raw, "list_apps");
    expect(res.isError).toBe(true);
    expect(res.text).toContain("does not cover any server");
    expect(main.store.listMcpTokens()[0]?.serverAccess).toEqual([]);
  });

  it("lists servers and finds room only among covered servers", async () => {
    const main = await startMain();
    const london = await addServer(main, "London");
    await addServer(main, "Paris");
    addApp(london.node, "blog");
    addApp(london.node, "secret-app");
    const send = vi.spyOn(main.relayHub, "send");

    const pass = await createPass(main, { serverAccess: ["main", london.id] });
    const { data } = await tool(main, pass.raw, "list_servers");
    expect(data.servers).toEqual([
      expect.objectContaining({ id: "main", isDefault: true, appCount: 0, room: expect.any(Object) }),
      expect.objectContaining({ id: london.id, name: "London", connection: "connected", appCount: 2 }),
    ]);
    const calls = send.mock.calls.length;
    await tool(main, pass.raw, "list_servers");
    expect(send).toHaveBeenCalledTimes(calls);

    const room = await tool(main, pass.raw, "find_room", { memoryLimitMb: 256, diskGrowthMb: 500 });
    const { fits, needsReview, excluded } = room.data;
    expect([...fits, ...needsReview, ...excluded].map((s: any) => s.id).sort()).toEqual(
      ["main", london.id].sort(),
    );
    expect(room.text).not.toContain("Paris");

    const locked = await createPass(main, { serverAccess: [london.id], allowedSlugs: ["blog"] });
    const limited = await tool(main, locked.raw, "list_servers");
    expect(limited.data.servers).toEqual([
      { id: london.id, name: "London", connection: "connected", isDefault: true, appCount: 1 },
    ]);
    const names = (await rpc(main, locked.raw, "tools/list")).body.result.tools.map((t: any) => t.name);
    expect(names).toContain("list_servers");
    expect(names).not.toContain("find_room");
  });
});

describe("tools on a managed server", () => {
  it("runs a change there and keeps an app limit", async () => {
    const main = await startMain();
    const london = await addServer(main, "London");
    addApp(main, "blog");
    addApp(london.node, "blog");
    addApp(london.node, "other");
    const pass = await createPass(main, { serverAccess: [london.id], allowedSlugs: ["blog"] });
    const done = await tool(main, pass.raw, "restart_app", { slug: "blog" });
    expect(done.data.status).toBe("executed");
    expect(lifecycle).toHaveBeenCalledTimes(1);
    expect(main.store.listAuditEvents({ targetSlug: "blog" })).toEqual([]);
    expect(london.node.store.listAuditEvents({ targetSlug: "blog" })[0]?.actorTokenId).toBe(
      `main:${pass.id}`,
    );
    const denied = await tool(main, pass.raw, "restart_app", { slug: "other" });
    expect(denied.text).toContain("Permission denied");
    expect(slugs(await tool(main, pass.raw, "list_apps"))).toEqual(["blog"]);
    expect(lifecycle).toHaveBeenCalledTimes(1);
  });

  it("queues, approves on main and reports back to a waiting AI", async () => {
    const main = await startMain();
    const london = await addServer(main, "London");
    addApp(london.node, "blog");
    const pass = await createPass(main, { scope: "approval-required", serverAccess: "all" });
    const asked = await tool(main, pass.raw, "exec_in_app", {
      slug: "blog",
      command: "echo hi",
      server: "London",
    });
    expect(asked.data).toMatchObject({
      status: "pending_approval",
      dashboardUrl: "https://main.example.com/#approvals",
    });
    const { approvalId } = asked.data;
    expect((await tool(main, pass.raw, "wait_for_approval", { approvalId, timeoutSeconds: 1 })).text).toContain(
      "not found",
    );

    const other = await createPass(main, { serverAccess: "all" });
    const wait = { approvalId, server: "London", timeoutSeconds: 10 };
    expect((await tool(main, other.raw, "wait_for_approval", wait)).text).toContain("not found");
    const waiting = tool(main, pass.raw, "wait_for_approval", wait);
    const list = await main.call("GET", "/api/fleet/approvals");
    expect(list.body.approvals[0]).toMatchObject({ id: approvalId, serverId: london.id, requestedBy: "Cursor" });
    const approved = await main.call("POST", `/api/servers/${london.id}/approvals/${approvalId}/approve`, {});
    expect(approved.status).toBe(200);
    expect((await waiting).data).toMatchObject({ done: true, status: "executed" });
    expect(execInApp).toHaveBeenCalledTimes(1);
  });

  it("does not let many waiting AIs hold up the owner's approval", async () => {
    const main = await startMain();
    const london = await addServer(main, "London");
    addApp(london.node, "blog");
    const pass = await createPass(main, { scope: "approval-required", serverAccess: [london.id] });
    const { approvalId } = (await tool(main, pass.raw, "restart_app", { slug: "blog" })).data;
    const waits = Array.from({ length: 10 }, () =>
      tool(main, pass.raw, "wait_for_approval", { approvalId, timeoutSeconds: 10 }),
    );
    const approved = await main.call("POST", `/api/servers/${london.id}/approvals/${approvalId}/approve`, {});
    expect(approved.status).toBe(200);
    for (const res of await Promise.all(waits)) expect(res.data.status).toBe("executed");
  });

  it("tells not sent and unknown outcomes apart and never retries", async () => {
    const main = await startMain({ relayOfflineGraceMs: 50 });
    const london = await addServer(main, "London");
    addApp(london.node, "blog");
    const pass = await createPass(main, { serverAccess: [london.id] });
    let release = () => {};
    lifecycle.mockImplementationOnce(
      () => new Promise((_, reject) => { release = () => reject(new Error("stopped")); }),
    );
    const pending = tool(main, pass.raw, "restart_app", { slug: "blog" });
    await waitFor(() => lifecycle.mock.calls.length === 1);
    main.relayHub.closeSession(london.id);
    expect((await pending).text).toContain("may or may not have finished");
    release();
    london.node.relayClient.stop();
    await waitFor(() => !main.relayHub.isConnected(london.id));
    const offline = await tool(main, pass.raw, "restart_app", { slug: "blog" });
    expect(offline.isError).toBe(true);
    expect(offline.text).toContain("Nothing was changed");
    expect(lifecycle).toHaveBeenCalledTimes(1);
  });

  it("refuses unknown tools on both sides and host tools while they are off", async () => {
    const main = await startMain();
    const london = await addServer(main, "London");
    const pass = await createPass(main, { serverAccess: [london.id] });
    expect((await tool(main, pass.raw, "drop_everything")).error.message).toContain("Unknown MCP tool");
    const call = (name: string) =>
      main.relayHub.send(
        london.id,
        {
          kind: "mcp",
          pass: { id: pass.id, name: "x", scope: "host-admin", allowedSlugs: [], expiresAt: null },
          tool: name,
          args: {},
        },
        5_000,
      );
    for (const name of ["list_servers", "find_room", "drop_everything"]) {
      expect(await call(name)).toMatchObject({ kind: "answered", response: { status: 404 } });
    }
    expect(london.node.store.isMcpTokenActive(`main:${pass.id}`)).toBe(false);
    const host = await tool(main, pass.raw, "run_host_command", { command: "id" });
    expect(host.text).toContain("Host administration is turned off");
  });
});

describe("mirrored passes", () => {
  it("cannot sign in, are not listed and never touch a local pass", async () => {
    const main = await startMain();
    const { node: london, id } = await addServer(main, "London");
    const local = await createPass(london, { name: "Local" });
    const pass = await createPass(main, { serverAccess: [id] });
    await tool(main, pass.raw, "list_apps");
    expect(mirrored(london, pass.id)).toBe(true);

    expect((await rpc(london, pass.raw, "ping")).status).toBe(401);
    expect((await rpc(london, `main:${pass.id}`, "ping")).status).toBe(401);
    const listed = await london.call("GET", "/api/mcp/tokens");
    expect(listed.body.tokens.map((t: any) => t.name)).toEqual(["Local"]);
    expect(london.store.countActiveMcpTokens()).toBe(1);
    expect((await london.call("DELETE", `/api/mcp/tokens/main:${pass.id}`)).status).toBe(404);

    // A main server that claims a local pass id gets its own row, not the local pass.
    await main.relayHub.send(
      id,
      {
        kind: "mcp",
        pass: { id: local.id, name: "Fake", scope: "host-admin", allowedSlugs: [], expiresAt: null },
        tool: "list_apps",
        args: {},
      },
      5_000,
    );
    await main.relayHub.send(id, { kind: "sync-passes", activePassIds: [] }, 5_000);
    expect(london.store.listMcpTokens()).toEqual([expect.objectContaining({ id: local.id, name: "Local", scope: "auto-approve" })]);
    expect((await rpc(london, local.raw, "ping")).status).toBe(200);
    expect(mirrored(london, pass.id)).toBe(false);
  });

  it("cancels waiting requests when the pass is revoked", async () => {
    const main = await startMain();
    const { node: london, id } = await addServer(main, "London");
    addApp(london, "blog");
    const pass = await createPass(main, { scope: "approval-required", serverAccess: "all" });
    const { approvalId } = (await tool(main, pass.raw, "restart_app", { slug: "blog", server: id })).data;
    expect((await main.call("DELETE", `/api/mcp/tokens/${pass.id}`)).status).toBe(200);
    await waitFor(() => london.store.getApproval(approvalId)?.status === "rejected");
    expect((await tool(main, pass.raw, "list_apps", { server: id })).status).toBe(401);
  });

  it("applies a revocation made while the server was away, before any approval", async () => {
    const main = await startMain({ relayOfflineGraceMs: 50 });
    const { node: london, id } = await addServer(main, "London");
    addApp(london, "blog");
    const pass = await createPass(main, { scope: "approval-required", serverAccess: [id] });
    const ask = async () => (await tool(main, pass.raw, "restart_app", { slug: "blog" })).data.approvalId;
    const first = await ask();
    london.relayClient.stop();
    await waitFor(() => !main.relayHub.isConnected(id));
    await main.call("DELETE", `/api/mcp/tokens/${pass.id}`);
    expect(mirrored(london, pass.id)).toBe(true);
    // The list sent on reconnect is lost, so only the check before approving is left.
    const push = vi.spyOn(main.passSync, "push").mockResolvedValueOnce(false);
    london.relayClient.sync();
    await waitFor(() => push.mock.calls.length === 1);
    expect(london.store.getApproval(first)?.status).toBe("pending");
    const res = await main.call("POST", `/api/servers/${id}/approvals/${first}/approve`, {});
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("revoked");
    expect(lifecycle).not.toHaveBeenCalled();
  });

  it("ends with the link when the managed server leaves", async () => {
    const main = await startMain();
    const { node: london, id } = await addServer(main, "London");
    const pass = await createPass(main, { serverAccess: [id] });
    await tool(main, pass.raw, "list_apps");
    await london.call("POST", "/api/fleet/member/management", {
      mode: "monitor",
      passphrase: london.passphrase,
    });
    expect(mirrored(london, pass.id)).toBe(false);
    await waitFor(() => !main.store.fleet.getMember(id)?.relayOpenedAt);
    expect((await tool(main, pass.raw, "list_apps")).text).toContain("watch only");
  });
});

describe("links to the main dashboard", () => {
  it("sends the owner to the right server on the main dashboard", async () => {
    const main = await startMain();
    const { node: london, id } = await addServer(main, "London");
    addApp(london, "shop");
    const pass = await createPass(main, { serverAccess: "all" });
    const asked = await tool(main, pass.raw, "request_app_env", {
      slug: "shop",
      keys: [{ key: "API_KEY" }],
      server: id,
    });
    const base = `https://main.example.com/#servers/${id}`;
    expect(asked.data.envSettingsUrl).toBe(`${base}/apps/shop/env`);
    expect(asked.data.message).toContain(`${base}/apps/shop/env`);
    const repos = await tool(main, pass.raw, "list_github_repos", { server: id });
    expect(repos.data.githubSettingsUrl).toBe(`${base}/keys/github`);
    const own = await tool(main, pass.raw, "list_github_repos");
    expect(own.data.githubSettingsUrl).toBe("https://main.example.com/#keys/github");
  });
});

describe("alerts from managed servers", () => {
  const recorder = () => {
    const sent: any[] = [];
    const notificationFetchFn = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response("ok");
    }) as unknown as typeof fetch;
    const lookupFn = (async () => [{ address: "93.184.216.34", family: 4 }]) as any;
    return { sent, app: { notificationFetchFn, lookupFn } };
  };
  const enable = (node: TestNode) =>
    node.store.updateNotificationSettings({
      enabled: true,
      channel: "webhook",
      webhookUrl: "https://hooks.example.com/x",
    });

  it("go through main only, with the server's name, link and no secrets", async () => {
    const onMain = recorder();
    const onLondon = recorder();
    const main = await startMain(onMain.app);
    const { node: london, id } = await addServer(main, "London", onLondon.app);
    enable(main);
    enable(london);
    addApp(london, "blog");
    const pass = await createPass(main, { scope: "approval-required", serverAccess: [id] });
    await tool(main, pass.raw, "restart_app", { slug: "blog" });
    await waitFor(() => onMain.sent.length === 1);
    expect(onMain.sent[0]).toMatchObject({
      event: "approval",
      title: expect.stringMatching(/^\[London\] AI Approval Needed/),
      dashboardUrl: "https://main.example.com/#approvals",
    });

    const token = `ghp_${"a".repeat(36)}`;
    const down = {
      kind: "app_down" as const,
      title: 'VPSAgent: "Blog" looks offline',
      body: `@everyone ${token} ${"x".repeat(5000)}`,
      slug: "blog",
      linkPath: "/#/apps/blog/security",
    };
    await london.notifier.sendMessage(down);
    await london.notifier.sendMessage(down);
    await waitFor(() => onMain.sent.length === 2);
    expect(onMain.sent[1].dashboardUrl).toBe(
      `https://main.example.com/#servers/${id}/apps/blog/security`,
    );
    expect(onMain.sent[1].message.length).toBeLessThanOrEqual(1200);
    expect(onMain.sent[1].message).not.toContain("@everyone");
    expect(JSON.stringify(onMain.sent)).not.toContain(token);
    expect(onLondon.sent).toEqual([]);
    expect(onMain.sent).toHaveLength(2);
  });

  it("use the server's own channel only while main is unreachable", async () => {
    const onLondon = recorder();
    const main = await startMain();
    const { node: london, id } = await addServer(main, "London", onLondon.app);
    london.relayClient.stop();
    const alert = {
      kind: "backup_failed" as const,
      title: "VPSAgent: Daily backup failed",
      body: "No space left",
      linkPath: "/#/settings/backups",
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await london.notifier.sendMessage(alert)).ok).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    enable(london);
    expect((await london.notifier.sendMessage(alert)).ok).toBe(true);
    expect(onLondon.sent[0].dashboardUrl).toBe(
      `https://main.example.com/#servers/${id}/settings/backups`,
    );
  });

  it("report a silent server once and its return once, also across a restart of main", async () => {
    const onMain = recorder();
    const main = await startMain({
      ...onMain.app,
      relayOfflineGraceMs: 20,
      serverOfflineAlertMs: 150,
    });
    enable(main);
    const { node: london, id } = await addServer(main, "London");
    const events = () => onMain.sent.map((m) => m.event);
    const cycle = async () => {
      london.relayClient.stop();
      await waitFor(() => !main.relayHub.isConnected(id));
    };
    const back = async () => {
      london.relayClient.sync();
      await waitFor(() => main.relayHub.isConnected(id));
    };
    // A short interruption, and a restart of main, stay quiet.
    await cycle();
    await back();
    main.managedAlerts!.stop();
    main.managedAlerts!.start();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(events()).toEqual([]);

    await cycle();
    await waitFor(() => events().length === 1);
    main.managedAlerts!.start();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(events()).toEqual(["server_offline"]);
    expect(onMain.sent[0].title).toBe("[London] Server cannot be reached");
    await back();
    await waitFor(() => events().length === 2);
    expect(events()).toEqual(["server_offline", "server_back"]);
  });
});

describe("copying saved GitHub access", () => {
  it("saves it on the other server without ever showing it", async () => {
    const secret = `ghp_${"S3cret".repeat(6)}`;
    const githubFetchFn = (async () =>
      new Response(JSON.stringify({ login: "acme" }), {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const main = await startMain();
    const { node: london, id } = await addServer(main, "London", { githubFetchFn });
    const { id: credentialId } = main.store.createGitCredential({ label: "Work", token: secret });
    const path = `/api/fleet/members/${id}/git-credentials`;
    const output = ["log", "warn", "error"].map((m) => vi.spyOn(console, m as "log"));

    const copied = await main.call("POST", path, { credentialId });
    expect(copied).toMatchObject({ status: 201, body: { ok: true, serverId: id, label: "Work" } });
    const [saved] = london.store.listGitCredentials();
    expect(london.store.getGitCredentialSecretForRuntime(saved!.id)?.token).toBe(secret);
    expect((await main.call("POST", path, { credentialId: "ghc_nope" })).status).toBe(404);
    expect((await main.call("POST", path, { credentialId }, { cookie: "" })).status).toBe(401);

    // Even a server that sends the token back cannot make main show it.
    vi.spyOn(main.relayHub, "send").mockResolvedValue({
      kind: "answered",
      response: { id: "x".repeat(20), status: 400, contentType: "application/json", body: JSON.stringify({ error: `Bad token ${secret}` }) },
    });
    const echoed = await main.call("POST", path, { credentialId });
    expect(echoed.status).toBe(400);
    const everything = JSON.stringify([
      copied.body,
      echoed.body,
      main.store.listAuditEvents(),
      london.store.listAuditEvents(),
      output.map((spy) => spy.mock.calls),
    ]);
    expect(everything).not.toContain(secret);
    expect(main.store.listAuditEvents().some((e) => e.action === "git.credential_copied")).toBe(true);
  });
});
