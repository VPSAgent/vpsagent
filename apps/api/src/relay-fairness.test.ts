import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RELAY_MAX_AI_REQUESTS,
  RELAY_MAX_AI_REQUESTS_PER_PASS,
  RELAY_MAX_CONCURRENT_AI_REQUESTS,
  type RuntimeBridge,
} from "@vpsagent/shared";
import {
  type TestNode,
  addApp,
  createInProcessHubTransport,
  createNode,
  createPass,
  joinAndConnect,
  tool,
  waitFor,
} from "./fleet.test-support.js";
import type { RelayOutcome } from "./relay-hub.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) close();
});

const lifecycle = vi.fn(async (slug: string) => ({ slug, status: "running" }));

async function connectedPair(bridge: Partial<Record<keyof RuntimeBridge, unknown>> = {}) {
  lifecycle.mockClear();
  const main = await createNode({ domain: "main.example.com" });
  cleanups.push(main.close);
  const london = await createNode({
    domain: "london.example.com",
    transport: createInProcessHubTransport(main.app),
    bridge: { lifecycle, ...bridge } as unknown as Partial<RuntimeBridge>,
  });
  cleanups.push(london.close);
  const id = await joinAndConnect(main, london);
  addApp(london, "blog");
  // Let the pass list that is sent on connect finish.
  await waitFor(() => pendingOn(main, id) === 0);
  return { main, london, id };
}

const pendingOn = (main: TestNode, id: string) => {
  const hub = main.relayHub as unknown as { sessions: Map<string, { pending: Map<string, unknown> }> };
  return hub.sessions.get(id)?.pending.size;
};
const isMirrored = (node: TestNode, passId: string) => node.store.isMcpTokenActive(`main:${passId}`);
const waitingOn = (node: TestNode) =>
  (node.relayClient as unknown as { waiting: unknown[] }).waiting.length;

/** Commands that run until they are released. */
function slowCommands() {
  const releases: Array<() => void> = [];
  const execInApp = () =>
    new Promise((resolve) => {
      releases.push(() => resolve({ exitCode: 0, stdout: "", stderr: "" }));
    });
  return { execInApp, releases, releaseAll: () => releases.splice(0).forEach((release) => release()) };
}

describe("requests that share a batch", () => {
  it("runs the others when one cannot be read, and answers that one with 400", async () => {
    const { main, id } = await connectedPair();
    const owner = (method: "GET" | "POST", path: string, timeoutMs: number) =>
      main.relayHub.send(
        id,
        { kind: "http", method, path, body: method === "POST" ? "{}" : null, ownerConfirmed: false },
        timeoutMs,
      );
    // Hold the batch back until all three wait in it.
    const session = (
      main.relayHub as unknown as { sessions: Map<string, { parked: unknown }> }
    ).sessions.get(id)!;
    await waitFor(() => session.parked !== null);
    const { parked } = session;
    session.parked = null;
    const before = owner("POST", "/api/apps/blog/restart", 20_000);
    const bad = main.relayHub.send(id, { kind: "http", method: "TRACE", path: "/api/apps" } as never, 20_000);
    const after = owner("GET", "/api/apps", 20_000.75);
    session.parked = parked;
    (main.relayHub as unknown as { flush: (s: unknown) => void }).flush(session);

    expect(await bad).toMatchObject({
      kind: "answered",
      response: { status: 400, body: expect.stringContaining("Nothing was changed") },
    });
    for (const outcome of [await before, await after] as RelayOutcome[]) {
      expect(outcome).toMatchObject({ kind: "answered", response: { status: 200 } });
    }
    expect(lifecycle).toHaveBeenCalledTimes(1);
    expect(main.relayHub.isConnected(id)).toBe(true);
  });

  it("accepts a fractional wait time from an AI", async () => {
    const { main, id } = await connectedPair();
    const pass = await createPass(main, { scope: "read-only", serverAccess: [id] });
    const send = vi.spyOn(main.relayHub, "send");
    const waited = await tool(main, pass.raw, "wait_for_approval", {
      approvalId: "x",
      timeoutSeconds: 1.2345,
    });
    expect(waited.text).toContain('"x" not found');
    expect(send.mock.calls[0]![2]).toBe(21_000);
  });
});

describe("a revoked pass", () => {
  it("does not run a call that was already waiting on a busy server", async () => {
    const slow = slowCommands();
    const { main, london, id } = await connectedPair({ execInApp: slow.execInApp });
    const busy = await createPass(main, { serverAccess: [id], name: "Busy" });
    const revoked = await createPass(main, { serverAccess: [id], name: "Revoked" });
    await tool(main, revoked.raw, "list_apps");
    expect(isMirrored(london, revoked.id)).toBe(true);
    const running = Array.from({ length: RELAY_MAX_CONCURRENT_AI_REQUESTS }, () =>
      tool(main, busy.raw, "exec_in_app", { slug: "blog", command: "sleep 100" }),
    );
    await waitFor(() => slow.releases.length === RELAY_MAX_CONCURRENT_AI_REQUESTS);
    const late = tool(main, revoked.raw, "restart_app", { slug: "blog" });
    const kept = tool(main, busy.raw, "restart_app", { slug: "blog" });
    await waitFor(() => waitingOn(london) === 2);

    expect((await main.call("DELETE", `/api/mcp/tokens/${revoked.id}`)).status).toBe(200);
    // Answered while every slot is still taken.
    expect((await late).text).toContain("expired or been revoked. Nothing was changed.");
    expect(isMirrored(london, revoked.id)).toBe(false);
    expect(waitingOn(london)).toBe(1);

    slow.releaseAll();
    await Promise.all(running);
    expect((await kept).isError).toBe(false);
    expect(lifecycle).toHaveBeenCalledTimes(1);
    expect(isMirrored(london, revoked.id)).toBe(false);
  });

  it("does not run a waiting call from before the connection was lost", async () => {
    const slow = slowCommands();
    const { main, london, id } = await connectedPair({ execInApp: slow.execInApp });
    const pass = await createPass(main, { serverAccess: [id] });
    const running = Array.from({ length: RELAY_MAX_CONCURRENT_AI_REQUESTS }, () =>
      tool(main, pass.raw, "exec_in_app", { slug: "blog", command: "sleep 100" }),
    );
    await waitFor(() => slow.releases.length === RELAY_MAX_CONCURRENT_AI_REQUESTS);
    const late = tool(main, pass.raw, "restart_app", { slug: "blog" });
    await waitFor(() => waitingOn(london) === 1);
    main.relayHub.closeSession(id);
    expect((await late).text).toContain("may or may not have finished");
    await waitFor(() => main.relayHub.isConnected(id));
    slow.releaseAll();
    await Promise.all(running);
    await waitFor(() => waitingOn(london) === 0);
    expect(lifecycle).not.toHaveBeenCalled();
  });

  it("is sent again until the server confirms it", async () => {
    const { main, london, id } = await connectedPair();
    const pass = await createPass(main, { serverAccess: [id] });
    await tool(main, pass.raw, "list_apps");
    await waitFor(() => pendingOn(main, id) === 0);
    const realSend = main.relayHub.send.bind(main.relayHub);
    let failures = 1;
    const send = vi.spyOn(main.relayHub, "send").mockImplementation((...args) => {
      if (args[1].kind === "sync-passes" && failures > 0) {
        failures -= 1;
        return Promise.resolve({ kind: "unknown" });
      }
      return realSend(...args);
    });
    await main.call("DELETE", `/api/mcp/tokens/${pass.id}`);
    expect(isMirrored(london, pass.id)).toBe(true);
    await waitFor(() => !isMirrored(london, pass.id));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["link_revoked", "revoked"],
    ["member_quarantined", "repair_required"],
  ])("ends with the link when main answers %s", async (code, status) => {
    const { main, london, id } = await connectedPair();
    const pass = await createPass(main, { scope: "approval-required", serverAccess: [id] });
    const { approvalId } = (await tool(main, pass.raw, "restart_app", { slug: "blog" })).data;
    if (status === "revoked") {
      await main.call("POST", `/api/fleet/members/${id}/revoke`, { passphrase: main.passphrase });
    } else {
      main.store.fleet.quarantineMember(id, "clone_detected", "test");
    }
    vi.spyOn(london.fleetService, "buildOutboundReportPayload").mockReturnValue({} as never);
    await expect(london.fleetService.sendMemberReportNow()).rejects.toMatchObject({ code });
    expect(london.store.fleet.getMemberLink()?.status).toBe(status);
    expect(isMirrored(london, pass.id)).toBe(false);
    expect(london.store.getApproval(approvalId)?.status).toBe("rejected");
    const approve = await london.call("POST", `/api/approvals/${approvalId}/approve`, {});
    expect(approve.status).toBeGreaterThanOrEqual(400);
    expect(lifecycle).not.toHaveBeenCalled();
  });
});

describe("room for the owner", () => {
  it("is kept while many AIs wait, on both servers", async () => {
    const slow = slowCommands();
    const { main, london, id } = await connectedPair({ execInApp: slow.execInApp });
    const asking = await createPass(main, { scope: "approval-required", serverAccess: [id] });
    const { approvalId } = (await tool(main, asking.raw, "restart_app", { slug: "blog" })).data;
    const run = (raw: string) => tool(main, raw, "exec_in_app", { slug: "blog", command: "sleep 100" });

    const settled: string[] = [];
    const started: Array<Promise<unknown>> = [];
    for (const name of ["One", "Two", "Three"]) {
      const { raw } = await createPass(main, { serverAccess: [id], name });
      for (let i = 0; i <= RELAY_MAX_AI_REQUESTS_PER_PASS; i += 1) {
        started.push(run(raw).then((res) => settled.push(res.text)));
      }
    }
    // One too many from each of the first two passes, and all from the third.
    const refused = started.length - RELAY_MAX_AI_REQUESTS;
    await waitFor(() => settled.length === refused);
    expect(settled.every((text) => text.includes("busy with other requests. Nothing was changed"))).toBe(true);
    await waitFor(() => slow.releases.length === RELAY_MAX_CONCURRENT_AI_REQUESTS);

    const approved = await main.call("POST", `/api/servers/${id}/approvals/${approvalId}/approve`, {});
    expect(approved.status).toBe(200);
    expect(lifecycle).toHaveBeenCalledTimes(1);
    expect(isMirrored(london, asking.id)).toBe(true);
    await main.call("DELETE", `/api/mcp/tokens/${asking.id}`);
    await waitFor(() => !isMirrored(london, asking.id));

    const drain = setInterval(slow.releaseAll, 2);
    await Promise.all(started);
    clearInterval(drain);
  });
});

it("shortens a very long answer from another server for the AI", async () => {
  const { main, id } = await connectedPair();
  const pass = await createPass(main, { scope: "read-only", serverAccess: [id] });
  vi.spyOn(main.relayHub, "send").mockResolvedValue({
    kind: "answered",
    response: {
      id: "x".repeat(20),
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        content: [200_000, 200_000, 10].map((n) => ({ type: "text", text: "a".repeat(n) })),
        isError: false,
      }),
    },
  });
  const { text } = await tool(main, pass.raw, "list_apps");
  expect(text.match(/a{100,}/g)!.join("")).toHaveLength(256 * 1024);
  expect(text).toContain("[shortened: this answer was longer than 256 KB");
  expect(text).toContain("Ran on server");
});
