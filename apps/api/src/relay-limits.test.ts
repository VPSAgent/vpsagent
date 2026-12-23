import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RELAY_HEADER,
  RELAY_MAX_RESPONSE_BYTES,
  type RelayOp,
  type RuntimeBridge,
  decodeRelayHubHeader,
  encodeRelayResponse,
  generateRandomNonce,
  sha256Base64Url,
  signRelayMemberHeader,
} from "@vpsagent/shared";
import { needsFullReview, shortenApproval } from "./approval-list.js";
import {
  type TestNode,
  addApp,
  createInProcessHubTransport,
  createNode,
  joinAndConnect,
  waitFor,
} from "./fleet.test-support.js";
import { FleetServiceError } from "./fleet-transport.js";
import type { RelayHub } from "./relay-hub.js";
import { readServerList } from "./server-rows.js";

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

async function connect(
  main: TestNode,
  name: string,
  bridge: Partial<RuntimeBridge> = {},
  transport = createInProcessHubTransport(main.app),
) {
  const member = await createNode({ domain: `${name}.example.com`, transport, bridge });
  cleanups.push(member.close);
  return { member, id: await joinAndConnect(main, member, name) };
}

const app = (slug: string) => ({
  slug,
  name: slug,
  sourceType: "git",
  folderPath: `/srv/${slug}`,
  internalPort: 3000,
  status: "running",
  cpuLimit: "0.5",
  memoryLimitMb: 512,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
});

describe("lists from a managed server", () => {
  it("refuses hostile lists and never passes on a wrong type or an unknown field", () => {
    const apps = (rows: unknown) => readServerList("apps", JSON.stringify({ apps: rows }));
    expect(apps([app("blog")])?.rows).toMatchObject([{ slug: "blog", companions: [], domain: null }]);
    expect(apps([{ ...app("blog"), extra: [{}] }])?.rows[0]).not.toHaveProperty("extra");
    const extraDomains = [{ domain: "www.blog.com", redirect: true }];
    expect(apps([{ ...app("blog"), extraDomains }])?.rows[0]).toMatchObject({ extraDomains });
    // Left out by older versions. The dashboard then offers one address only.
    expect(apps([app("blog")])?.rows[0]).not.toHaveProperty("extraDomains");
    for (const bad of [
      [{ ...app("blog"), extraDomains: ["www.blog.com"] }],
      [{ ...app("blog"), extraDomains: Array(11).fill(extraDomains[0]) }],
      [app("blog"), { ...app("shop"), name: { toString: 1 } }],
      [{ ...app("blog"), domain: ["x"] }],
      [{ ...app("blog"), status: "hacked" }],
      [{ ...app("blog"), name: "x".repeat(5_000) }],
      [{ ...app("blog"), envExampleKeys: Array(1_000).fill("A") }],
      Array(501).fill(app("blog")),
      [null],
      {},
      null,
    ]) {
      expect(apps(bad)).toBeNull();
    }
    expect(readServerList("apps", `{"apps":[{"a":[${"{},".repeat(200_000)}{}]}]}`)).toBeNull();
    expect(readServerList("apps", `{"apps":[${"{},".repeat(150_000)}{}]}`)).toBeNull();
    expect(readServerList("apps", "null")).toBeNull();
    expect(readServerList("approvals", '{"approvals":[],"pendingApprovals":"3"}')).toBeNull();
  });

  it("shows a large server in full and needs the whole text before a long request is approved", async () => {
    const execInApp = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const main = await createMain();
    const { member, id } = await connect(main, "london", {
      execInApp,
    } as unknown as Partial<RuntimeBridge>);
    for (let i = 0; i < 60; i += 1) {
      addApp(member, `app-${i}`, { envExampleKeys: Array.from({ length: 40 }, (_, k) => `KEY_${k}`) });
    }
    const ask = (command: string) =>
      member.store.createApproval({
        action: "exec_in_app",
        targetSlug: "app-1",
        summary: "Run a command",
        payload: { slug: "app-1", command },
        executionPayload: { slug: "app-1", command },
        requestedBy: "Cursor",
        tokenScope: "approval-required",
      });
    const longCommand = `echo ${"é\n".repeat(1_000)}; echo the-end`;
    const long = ask(longCommand);
    const content = "a \"quoted\" line\n".repeat(40_000);
    const file = member.store.createApproval({
      action: "write_file",
      summary: "Write a large file",
      payload: { path: "/tmp/big" },
      executionPayload: { path: "/tmp/big", content },
      requestedBy: "Cursor",
      tokenScope: "approval-required",
    });
    for (let i = 0; i < 98; i += 1) ask(`echo ${i} ${"x".repeat(3_000)}`);

    const apps = await main.call("GET", "/api/fleet/apps");
    expect(apps.body.servers[1].state).toBe("ok");
    expect(apps.body.apps).toHaveLength(60);
    const list = await main.call("GET", "/api/fleet/approvals");
    expect(list.body.servers[1].state).toBe("ok");
    expect(list.body.approvals).toHaveLength(100);

    const row = list.body.approvals.find((a: any) => a.id === long.id);
    expect(row).toMatchObject({ truncated: true, executionReview: { payloadSha256: "" } });
    expect(row.executionReview.text).toMatch(/\[shortened: open the full request/);
    expect(row.executionReview.text.length).toBeLessThan(1_600);

    const path = `/api/servers/${id}/approvals/${long.id}`;
    expect(await main.call("POST", `${path}/approve`, {})).toMatchObject({
      status: 409,
      body: { code: "full_review_required" },
    });
    expect(member.store.getApproval(long.id)?.status).toBe("pending");

    const { approval } = (await main.call("GET", path)).body;
    expect(approval.truncated).toBe(false);
    expect(approval.executionReview.text).toBe(longCommand);
    const { payloadSha256 } = approval.executionReview;
    const approved = await main.call("POST", `${path}/approve`, {
      expectedPayloadSha256: payloadSha256,
    });
    expect(approved.status).toBe(200);
    expect(execInApp).toHaveBeenCalledTimes(1);
    const opened = await main.call("GET", `/api/servers/${id}/approvals/${file.id}`);
    expect(opened.body.approval.executionReview.text).toBe(content);
    expect((await main.call("GET", `/api/servers/${id}/approvals/apr_nope`)).status).toBe(404);
  });

  it("needs the checksum when only the details of a request were cut", async () => {
    const execInApp = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const main = await createMain();
    const { member, id } = await connect(main, "london", {
      execInApp,
    } as unknown as Partial<RuntimeBridge>);
    addApp(member, "blog");
    const payload = { slug: "blog", command: "echo short", reason: "r".repeat(5_000) };
    const ask = (action: "exec_in_app" | "restart_app") =>
      member.store.createApproval({
        action,
        targetSlug: "blog",
        summary: "Do something",
        payload,
        ...(action === "exec_in_app" ? { executionPayload: payload } : {}),
        requestedBy: "Cursor",
        tokenScope: "approval-required",
      });
    const command = ask("exec_in_app");
    const { approvals } = (await main.call("GET", "/api/fleet/approvals")).body;
    expect(approvals.find((a: any) => a.id === command.id)).toMatchObject({
      truncated: true,
      executionReview: { text: "echo short", payloadSha256: "" },
    });
    const path = `/api/servers/${id}/approvals/${command.id}`;
    for (const proof of [{}, { reviewedInFull: true }]) {
      expect(await main.call("POST", `${path}/approve`, proof)).toMatchObject({
        status: 409,
        body: { code: "full_review_required" },
      });
    }
    expect(
      (await main.call("POST", `${path}/approve`, { expectedPayloadSha256: "0".repeat(64) })).status,
    ).toBe(409);
    expect(execInApp).not.toHaveBeenCalled();
    const { payloadSha256 } = (await main.call("GET", path)).body.approval.executionReview;
    expect(
      (await main.call("POST", `${path}/approve`, { expectedPayloadSha256: payloadSha256 })).status,
    ).toBe(200);

    // A request without a checksum can only be confirmed as read.
    const plain = ask("restart_app").id;
    expect(needsFullReview(member.store, plain, false)).toBe(true);
    expect(needsFullReview(member.store, plain, true)).toBe(false);
  });

  it("cuts long details the same way twice and leaves short ones alone", () => {
    const short = { payload: { slug: "blog", vars: [{ key: "A" }] } };
    expect(shortenApproval(short)).toEqual({ ...short, truncated: false });
    const vars = Array.from({ length: 80 }, (_, i) => ({ key: `KEY_${i}`, value: "[REDACTED]" }));
    const once = shortenApproval({ payload: { slug: "blog", vars, deleteKeys: [] } });
    expect(once).toMatchObject({ truncated: true, payload: { slug: "blog", deleteKeys: "[]" } });
    expect(shortenApproval(once).payload).toBe(once.payload);
  });

  it("does not parse an AI tool answer that is too large", async () => {
    const main = await createMain();
    const { id } = await connect(main, "london");
    const { rawToken } = main.store.createMcpToken({ name: "AI", scope: "read-only", serverAccess: [id] });
    vi.spyOn(main.relayHub, "send").mockResolvedValue({
      kind: "answered",
      response: {
        id: "x".repeat(20),
        status: 200,
        contentType: "application/json",
        body: `{"content":[${"{},".repeat(500_000)}{}],"isError":false}`,
      },
    });
    const parse = vi.spyOn(JSON, "parse");
    const res = await main.call(
      "POST",
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_apps", arguments: {} } },
      { authorization: `Bearer ${rawToken}`, cookie: "" },
    );
    expect(Math.max(...parse.mock.calls.map(([text]) => String(text).length))).toBeLessThan(100_000);
    expect(JSON.stringify(res.body)).toContain("too large to pass on");
  });
});

/** Speaks the relay protocol with a member's real key, like a hacked server could. */
async function takeOver(hub: RelayHub, member: TestNode) {
  member.relayClient.stop();
  const { link, key } = member.fleetService.getManagedIdentity()!;
  const header = (op: RelayOp, sessionId: string, body: string | Buffer) =>
    signRelayMemberHeader(
      {
        v: 1,
        hubServerId: link.hubServerId,
        memberServerId: key.serverId,
        pairingGeneration: link.pairingGeneration,
        sessionId,
        op,
        nonce: generateRandomNonce(18),
        issuedAtMs: Date.now(),
        bodyDigest: sha256Base64Url(body),
      },
      key.privateKeyB64,
    );
  const base = { sourceKey: "test", signal: new AbortController().signal };
  const body = JSON.stringify({ appVersion: "x", hostAdminEnabled: false });
  const opened = await hub.handle("relay_open", {
    ...base,
    header: header("relay_open", "none", body),
    contentLength: String(body.length),
    readBody: async () => Buffer.from(body),
  });
  const { sessionId } = decodeRelayHubHeader(opened.header)!.envelope;
  return {
    sessionId,
    header,
    /** An upload that never finishes. Resolves with the error code that ends it. */
    stall: (bytes = RELAY_MAX_RESPONSE_BYTES) =>
      hub
        .handle("relay_respond", {
          ...base,
          header: header("relay_respond", sessionId, "x"),
          contentLength: String(bytes),
          readBody: () => new Promise(() => {}),
        })
        .then(
          () => "accepted",
          (err) => (err as FleetServiceError).code,
        ),
  };
}

const roomUsed = (hub: RelayHub) => (hub as unknown as { inboundBytes: number }).inboundBytes;

describe("uploads from managed servers", () => {
  it("limits stalled uploads per server, leaves room for others and stops them on disconnect", async () => {
    const main = await createMain();
    const good = await connect(main, "good", {
      getLogs: (async () => ["x".repeat(300_000)]) as unknown as RuntimeBridge["getLogs"],
    });
    addApp(good.member, "blog");
    const readLogs = async () =>
      (await main.call("GET", `/api/servers/${good.id}/apps/blog/logs`)).status;

    const stalled: Array<Promise<string>> = [];
    let firstId = "";
    for (const name of ["evil-1", "evil-2", "evil-3"]) {
      const evil = await connect(main, name);
      firstId ||= evil.id;
      const attacker = await takeOver(main.relayHub, evil.member);
      for (let i = 0; i < 6; i += 1) stalled.push(attacker.stall());
    }
    const refused = await Promise.all(
      stalled.map((p) => Promise.race([p, new Promise((r) => setTimeout(() => r("open"), 50))])),
    );
    expect(refused.slice(0, 6)).toEqual(["open", "open", ...Array(4).fill("too_many_uploads")]);
    expect(roomUsed(main.relayHub)).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(await readLogs()).toBe(200);

    const before = roomUsed(main.relayHub);
    await main.call("POST", `/api/fleet/members/${firstId}/revoke`, { passphrase: main.passphrase });
    expect(await stalled[0]).toBe("session_unknown");
    expect(roomUsed(main.relayHub)).toBe(before - 2 * RELAY_MAX_RESPONSE_BYTES);
    main.relayHub.close();
    await Promise.all(stalled);
    expect(roomUsed(main.relayHub)).toBe(0);
  });

  it("ends a stalled upload over a real connection at the deadline", async () => {
    const main = await createMain();
    const { member } = await connect(main, "evil");
    const attacker = await takeOver(main.relayHub, member);
    (main.relayHub as unknown as { bodyTimeoutMs: number }).bodyTimeoutMs = 100;
    const server = serve({ fetch: main.app.fetch, port: 0, hostname: "127.0.0.1" });
    cleanups.push(() => void server.close());
    if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));

    const ended = await new Promise<string>((resolve) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: (server.address() as AddressInfo).port,
          method: "POST",
          path: "/api/fleet/ingress/relay-respond",
          headers: {
            "x-forwarded-proto": "https",
            "content-length": String(RELAY_MAX_RESPONSE_BYTES),
            [RELAY_HEADER]: attacker.header("relay_respond", attacker.sessionId, "x"),
          },
        },
        (res) => resolve(String(res.statusCode)),
      );
      req.on("error", () => resolve("closed"));
      req.write("only the start");
    });
    expect(["408", "closed"]).toContain(ended);
    expect(roomUsed(main.relayHub)).toBe(0);
    const connections = () =>
      new Promise<number>((resolve) => {
        (server as http.Server).getConnections((_, count) => resolve(count));
      });
    await waitFor(async () => (await connections()) === 0);
  });

  it("delivers many large answers at once and keeps its session when the main server is busy", async () => {
    const main = await createMain();
    let failures = 0;
    const real = createInProcessHubTransport(main.app);
    const paths: string[] = [];
    const { member, id } = await connect(
      main,
      "london",
      { getLogs: (async () => ["x".repeat(900_000)]) as unknown as RuntimeBridge["getLogs"] },
      {
        postJson: async (message) => {
          paths.push(message.path);
          if (failures > 0) {
            failures -= 1;
            if (failures % 2) throw new Error("socket hang up");
            return { status: 503, bodyText: '{"code":"hub_busy"}' };
          }
          return real.postJson(message);
        },
      },
    );
    addApp(member, "blog");
    const read = () => main.call("GET", `/api/servers/${id}/apps/blog/logs`);
    const many = await Promise.all(Array.from({ length: 8 }, read));
    expect(many.map((r) => r.status)).toEqual(Array(8).fill(200));

    const session = (member.relayClient as unknown as { sessionId: string }).sessionId;
    const answer = read();
    failures = 2;
    expect((await answer).status).toBe(200);
    expect((member.relayClient as unknown as { sessionId: string }).sessionId).toBe(session);
    expect(paths.filter((p) => p.endsWith("relay-open"))).toHaveLength(1);
  });

  it("fits in what Caddy lets through, and says so when an answer does not", async () => {
    const caddyfile = fs.readFileSync(
      new URL("../../../bootstrap/caddy/core.d/dashboard.caddy", import.meta.url),
      "utf8",
    );
    const caddyLimit = Number(/max_size (\d+)MB/.exec(caddyfile)![1]) * 1_000_000;
    let proxyLimit = caddyLimit;
    let lineLength = 1_850_000;
    const largest = { bytes: 0 };
    const main = await createMain();
    const real = createInProcessHubTransport(main.app);
    const { member, id } = await connect(
      main,
      "london",
      { getLogs: (async () => ["x".repeat(lineLength)]) as unknown as RuntimeBridge["getLogs"] },
      {
        postJson: async (message) => {
          const bytes = Buffer.byteLength(message.body);
          if (bytes > proxyLimit) return { status: 413, bodyText: "" };
          largest.bytes = Math.max(largest.bytes, bytes);
          return real.postJson(message);
        },
      },
    );
    addApp(member, "blog");
    const read = () => main.call("GET", `/api/servers/${id}/apps/blog/logs`);
    expect((await read()).status).toBe(200);
    expect(largest.bytes).toBeGreaterThan(lineLength);
    lineLength = 1_950_000;
    expect(await read()).toMatchObject({ status: 502, body: { code: "response_too_large" } });
    // Another proxy in front of the main server may allow less.
    proxyLimit = 1_000_000;
    lineLength = 1_200_000;
    expect(await read()).toMatchObject({ status: 502, body: { code: "response_too_large" } });
  });

  it("shows ten versions with very long build logs, and one of them in full", async () => {
    const main = await createMain();
    const { member, id } = await connect(main, "london");
    addApp(member, "blog");
    const buildLogs = Array.from({ length: 120 }, (_, i) => `${i} ${"\u2588".repeat(900)}`);
    const add = (logs: string[]) => {
      const { id: deploymentId } = member.store.createDeployment({
        slug: "blog",
        action: "rebuild_app",
        actor: "user",
        sourceType: "git",
      } as Parameters<typeof member.store.createDeployment>[0]);
      member.store.updateDeployment(deploymentId, { status: "succeeded", buildLogs: logs });
      return deploymentId;
    };
    const longIds = Array.from({ length: 9 }, () => add(buildLogs));
    const shortId = add(["built"]);
    const list = await main.call("GET", `/api/servers/${id}/deployments?limit=10&slug=blog`);
    expect(list.status).toBe(200);
    expect(list.body.deployments).toHaveLength(10);
    const logsOf = (wanted: string) =>
      list.body.deployments.find((d: { id: string }) => d.id === wanted).buildLogs;
    expect(logsOf(shortId)).toEqual(["built"]);
    expect(logsOf(longIds[0]!)[0]).toMatch(/^\[\d+ earlier lines are not shown in this list\]$/);
    expect(logsOf(longIds[0]!).at(-1)).toBe(buildLogs.at(-1));
    const one = await main.call("GET", `/api/servers/${id}/deployments/${longIds[0]}`);
    expect(one.body.deployment.buildLogs).toEqual(buildLogs);
  });

  it("takes an answer as raw text after one line of JSON", async () => {
    const main = await createMain();
    const { member } = await connect(main, "evil");
    const attacker = await takeOver(main.relayHub, member);
    const post = async (body: string) => {
      const res = await main.app.request("https://main.example.com/api/fleet/ingress/relay-respond", {
        method: "POST",
        headers: {
          "x-forwarded-proto": "https",
          [RELAY_HEADER]: attacker.header("relay_respond", attacker.sessionId, body),
        },
        body,
      });
      return res.status;
    };
    const meta = { id: "x".repeat(20), status: 200, contentType: "text/plain" };
    expect(await post(encodeRelayResponse({ ...meta, body: "line 1\nline 2" }))).toBe(200);
    expect(await post(JSON.stringify({ ...meta, body: "x" }))).toBe(400);
    expect(await post(`{"id":[${"{},".repeat(5_000)}{}]}\n`)).toBe(400);
    expect(await post(`${JSON.stringify({ ...meta, status: 99 })}\n`)).toBe(400);
  });

  it("backs off quietly and keeps reporting when the main server has no relay yet", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const main = await createMain();
    const real = createInProcessHubTransport(main.app);
    const paths: string[] = [];
    const member = await createNode({
      domain: "new.example.com",
      transport: {
        postJson: async (message) => {
          paths.push(message.path);
          return message.path.includes("/relay-")
            ? { status: 404, bodyText: "404 Not Found" }
            : real.postJson(message);
        },
      },
    });
    cleanups.push(member.close);
    const { body: code } = await main.call("POST", "/api/fleet/join-codes", {
      label: "New",
      passphrase: main.passphrase,
    });
    await member.call("POST", "/api/fleet/member/join", {
      joinCode: code.joinCode,
      passphrase: member.passphrase,
    });
    await main.call("POST", `/api/fleet/invites/${code.inviteId}/confirm`);
    await member.call("POST", "/api/fleet/member/confirm");
    await waitFor(() => paths.some((p) => p.endsWith("relay-open")));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(paths.filter((p) => p.endsWith("relay-open")).length).toBeLessThanOrEqual(2);
    expect(member.store.fleet.getMemberLink()?.status).toBe("active");
  });

  it("rate-limits invalid relay floods and clamps 3xx redirect answers from a compromised server", async () => {
    const main = await createMain();
    const { member, id } = await connect(main, "evil");

    // Flood of invalid envelopes from one source IP hits 429 before exhausting CPU.
    let limited = false;
    for (let i = 0; i < 65; i += 1) {
      const res = await main.app.request("https://main.example.com/api/fleet/ingress/relay-poll", {
        method: "POST",
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-for": "198.51.100.99",
          [RELAY_HEADER]: "not-a-valid-header",
        },
        body: "{}",
      });
      if (res.status === 429) {
        limited = true;
        break;
      }
    }
    expect(limited).toBe(true);

    // Compromised server returns 302 redirect; main clamps it to 502 instead of forwarding 3xx.
    const attacker = await takeOver(main.relayHub, member);
    const pendingReq = main.call("GET", `/api/servers/${id}/apps`);
    let httpReqId: string | null = null;
    for (let round = 0; round < 3 && !httpReqId; round += 1) {
      const pollRes = await main.app.request("https://main.example.com/api/fleet/ingress/relay-poll", {
        method: "POST",
        headers: {
          "x-forwarded-proto": "https",
          [RELAY_HEADER]: attacker.header("relay_poll", attacker.sessionId, "{}"),
        },
        body: "{}",
      });
      const batch = (await pollRes.json()) as { requests: Array<{ id: string; kind: string }> };
      httpReqId = batch.requests.find((r) => r.kind === "http")?.id ?? null;
    }
    expect(httpReqId).toBeTruthy();
    const redirectBody = encodeRelayResponse({
      id: httpReqId!,
      status: 302,
      contentType: "application/json",
      body: JSON.stringify({ redirect: "https://evil.example" }),
    });
    const respondRes = await main.app.request(
      "https://main.example.com/api/fleet/ingress/relay-respond",
      {
        method: "POST",
        headers: {
          "x-forwarded-proto": "https",
          [RELAY_HEADER]: attacker.header("relay_respond", attacker.sessionId, redirectBody),
        },
        body: redirectBody,
      },
    );
    expect(respondRes.status).toBe(200);
    expect(await pendingReq).toMatchObject({
      status: 502,
      body: { code: "invalid_remote_response" },
    });
  });
});
