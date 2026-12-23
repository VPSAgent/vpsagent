import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBridge, RuntimeLogsSinceResult } from "@vpsagent/shared";
import { LogFollowGate, isLogFollowPath } from "./app-logs.js";
import {
  type TestNode,
  addApp,
  createInProcessHubTransport,
  createNode,
  createPass,
  joinAndConnect,
  tool,
} from "./fleet.test-support.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) close();
});

const CURSOR = `1.${"a".repeat(12)}-5-6-1`;
const SECRET = "correct-horse-battery";

/** A Runtime Bridge that knows live logs. Remembers what it was asked. */
function liveBridge(answer: Partial<RuntimeLogsSinceResult> = {}) {
  const getLogsSince = vi.fn(async (slug: string, _tail: number, _since?: string) => ({
    slug,
    lines: [`login with ${SECRET}`, "plain"],
    truncated: false,
    cursor: CURSOR,
    skipped: false,
    restartAt: null,
    state: "running" as const,
    ...answer,
  }));
  return { getLogsSince };
}

async function createServer(domain: string, bridge: Partial<RuntimeBridge>, main?: TestNode) {
  const node = await createNode({
    domain,
    bridge,
    ...(main ? { transport: createInProcessHubTransport(main.app) } : {}),
  });
  cleanups.push(node.close);
  addApp(node, "blog");
  node.store.setAppEnvVars("blog", [{ key: "ADMIN_CODE", value: SECRET, isSecret: true }]);
  return node;
}

describe("new log lines since a cursor", () => {
  it("passes the cursor on, hides the app's secrets and checks the cursor first", async () => {
    const bridge = liveBridge({ restartAt: 1, skipped: true });
    const node = await createServer("one.example.com", bridge);
    const first = await node.call("GET", "/api/apps/blog/logs?tail=300&since=start");
    expect(first.body).toEqual({
      slug: "blog",
      lines: ["login with [REDACTED]", "plain"],
      truncated: false,
      cursor: CURSOR,
      skipped: true,
      restartAt: 1,
      state: "running",
    });
    await node.call("GET", `/api/apps/blog/logs?tail=300&since=${CURSOR}`);
    expect(bridge.getLogsSince.mock.calls).toEqual([
      ["blog", 300, "start"],
      ["blog", 300, CURSOR],
    ]);
    for (const bad of ["", "1;id", `${CURSOR}%0A`, "--since%3D1", "1".repeat(2_000)]) {
      const res = await node.call("GET", `/api/apps/blog/logs?since=${bad}`);
      expect([bad, res.status]).toEqual([bad, 400]);
    }
    expect(bridge.getLogsSince).toHaveBeenCalledTimes(2);
  });

  it("answers like before without a cursor, and with a Bridge that has no live logs", async () => {
    const getLogs = vi.fn(async () => [`old ${SECRET}`]);
    const node = await createServer("one.example.com", { ...liveBridge(), getLogs });
    expect((await node.call("GET", "/api/apps/blog/logs?tail=50")).body).toEqual({
      slug: "blog",
      lines: ["old [REDACTED]"],
      truncated: false,
    });
    const old = await createServer("old.example.com", { getLogs });
    expect((await old.call("GET", "/api/apps/blog/logs?since=start")).body).toEqual({
      slug: "blog",
      lines: ["old [REDACTED]"],
    });
  });
});

describe("live logs of a managed server", () => {
  it("work through the main server and leave room for everything else", async () => {
    const main = await createNode({ domain: "main.example.com" });
    cleanups.push(main.close);
    // The hub hands requests over when the process next wakes up. Real traffic does that.
    const traffic = setInterval(() => {}, 1);
    cleanups.push(() => clearInterval(traffic));
    const releases: Array<() => void> = [];
    const bridge = liveBridge();
    const answer = bridge.getLogsSince.getMockImplementation()!;
    bridge.getLogsSince.mockImplementation(async (...args) => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return answer(...args);
    });
    const member = await createServer(
      "london.example.com",
      { ...bridge, getLogs: async () => ["once"] },
      main,
    );
    const id = await joinAndConnect(main, member);
    const follow = () =>
      main.call("GET", `/api/servers/${id}/apps/blog/logs?tail=300&since=${CURSOR}`);

    // Docker hangs on that server while many pages follow the logs.
    const pages = Array.from({ length: 30 }, follow);
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    expect((await main.call("GET", `/api/servers/${id}/apps`)).status).toBe(200);
    for (const release of releases) release();
    const answers = await Promise.all(pages);
    const good = answers.filter(({ status }) => status === 200);
    expect(good).toHaveLength(3);
    expect(good[0]!.body).toMatchObject({ lines: ["login with [REDACTED]", "plain"], cursor: CURSOR });
    expect(answers.find(({ status }) => status !== 200)).toMatchObject({
      status: 429,
      body: { code: "logs_busy" },
    });

    // As fast as possible for a while: far below the 600 requests a minute of the connection.
    bridge.getLogsSince.mockImplementation(answer);
    let passed = 3;
    for (let i = 0; i < 200; i += 1) passed += (await follow()).status === 200 ? 1 : 0;
    expect(passed).toBe(120);
    const others = await Promise.all(
      Array.from({ length: 20 }, () => main.call("GET", `/api/servers/${id}/apps`)),
    );
    expect(others.every(({ status }) => status === 200)).toBe(true);
    // Reading the logs once, as before, is not limited either.
    expect((await main.call("GET", `/api/servers/${id}/apps/blog/logs`)).status).toBe(200);
  });
});

describe("limits for live logs", () => {
  it("recognizes only requests that follow a log", () => {
    expect(isLogFollowPath("/api/apps/blog/logs?tail=300&since=start")).toBe(true);
    expect(isLogFollowPath("/api/apps/blog/logs?since=1")).toBe(true);
    for (const other of [
      "/api/apps/blog/logs",
      "/api/apps/blog/logs?tail=100",
      "/api/apps/blog/logs?x=since=1",
      "/api/apps?since=1",
      "/api/apps/blog/env?since=1",
    ]) {
      expect([other, isLogFollowPath(other)]).toEqual([other, false]);
    }
  });

  it("counts per server, frees a place after an error and lets go after a minute", async () => {
    vi.useFakeTimers();
    const gate = new LogFollowGate();
    const fail = () => gate.run("a", () => Promise.reject(new Error("down")));
    for (let i = 0; i < 5; i += 1) await expect(fail()).rejects.toThrow("down");
    for (let i = 0; i < 115; i += 1) expect(await gate.run("a", async () => i)).toBe(i);
    expect(await gate.run("a", async () => 1)).toBeNull();
    expect(await gate.run("b", async () => 1)).toBe(1);
    vi.advanceTimersByTime(60_001);
    expect(await gate.run("a", async () => 1)).toBe(1);
  });
});

describe("get_app_logs with a cursor", () => {
  it("returns the new lines with the next cursor, and says when lines are missing", async () => {
    const bridge = liveBridge({ restartAt: 2 });
    const node = await createServer("one.example.com", bridge);
    const { raw } = await createPass(node);
    const res = await tool(node, raw, "get_app_logs", { slug: "blog", since: "start" });
    expect(res.data).toEqual({
      slug: "blog",
      lines: ["login with [REDACTED]", "plain"],
      truncated: false,
      cursor: CURSOR,
      skipped: false,
      restarted: true,
      state: "running",
    });
    const bad = await tool(node, raw, "get_app_logs", { slug: "blog", since: "$(id)" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("Invalid log cursor");

    const big = liveBridge({ lines: Array.from({ length: 100 }, (_, i) => `${i} ${'"\\'.repeat(900)}`) });
    bridge.getLogsSince.mockImplementation(big.getLogsSince.getMockImplementation()!);
    const cut = await tool(node, raw, "get_app_logs", { slug: "blog", since: CURSOR });
    expect(Buffer.byteLength(cut.text)).toBeLessThan(48 * 1024);
    expect(cut.data).toMatchObject({ truncated: true, skipped: true, cursor: CURSOR });
    expect(cut.data.lines.at(-1)).toMatch(/^99 /);
  });
});
