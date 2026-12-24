import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type ExtraDomain,
  RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
} from "@vpsagent/shared";
import { describeExtraDomains } from "./app-addresses.js";
import { createVpsAgentApp } from "./app.js";

interface Route {
  slug: string;
  domain: string | null;
  extraDomains?: readonly ExtraDomain[];
  internalPort: number;
}

const HOST = "vps.example.com";
const www = { domain: "www.blog.com", redirect: true };
const shop = { domain: "shop.blog.com", redirect: false };

let tmp: string;
let store: RegistryStore;
let app: ReturnType<typeof createVpsAgentApp>["app"];
let cookie: string;
let routes: Route[];
let outdatedBridge: boolean;

const bridge = {
  health: async () => ({ ok: true, service: "mock-bridge", hostAdminEnabled: false }),
  lifecycle: async (slug: string) => ({ slug, status: "running" }),
  waitForReadiness: async (slug: string) => ({
    ready: true,
    slug,
    status: "running",
    attempts: 1,
    elapsedMs: 1,
    httpProbe: null,
    reason: null,
  }),
  routeCaddy: async (route: Route) => {
    routes.push(route);
    if (outdatedBridge && route.extraDomains?.length) {
      throw new RuntimeBridgeError(501, "The host Runtime Bridge needs a one-time update.");
    }
    return { ok: true, slug: route.slug, domain: route.domain, routed: Boolean(route.domain) };
  },
  getStatuses: async (slugs: string[]) =>
    Object.fromEntries(slugs.map((slug) => [slug, "running" as const])),
} as unknown as RuntimeBridge;

const owner = async (method: string, url: string, body?: unknown) => {
  const res = await app.request(`https://${HOST}${url}`, {
    method,
    headers: {
      cookie,
      host: HOST,
      "x-forwarded-proto": "https",
      origin: `https://${HOST}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const saveAddresses = (body: unknown) => owner("PUT", "/api/apps/blog/domain", body);

const agent = async (pass: string, args: Record<string, unknown>) => {
  const res = await app.request(`https://${HOST}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${pass}`,
      host: HOST,
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "set_app_domain", arguments: { slug: "blog", ...args } },
    }),
  });
  const rpc = (await res.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return { isError: Boolean(rpc.result.isError), text: rpc.result.content[0]?.text ?? "" };
};

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-addresses-"));
  store = new RegistryStore(path.join(tmp, "registry.db"), {
    encryptionSecret: "addresses-test-secret-32-bytes!!",
  });
  routes = [];
  outdatedBridge = false;
  ({ app } = createVpsAgentApp({
    store,
    bridge,
    appsRoot: tmp,
    sessionSecret: "addresses-session-secret-32-bytes",
    claimToken: "addresses-claim-token",
    trustProxy: true,
    isLocalListener: false,
    defaultPeerIp: "172.18.0.2",
  }));
  const claimed = await app.request(`https://${HOST}/api/setup/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", host: HOST, "x-forwarded-proto": "https" },
    body: JSON.stringify({
      claimToken: "addresses-claim-token",
      passphrase: "owner-test-password-2026",
    }),
  });
  cookie = claimed.headers.get("set-cookie")!.split(";")[0]!;
  store.updateSetupState({ domain: HOST, httpsActive: true, tlsStatus: "active" });
  store.upsertApp({
    slug: "blog",
    name: "Blog",
    sourceType: "image",
    image: "nginxinc/nginx-unprivileged:alpine",
    gitRepoUrl: null,
    gitBranch: null,
    dockerfilePath: "Dockerfile",
    domain: "blog.com",
    folderPath: path.join(tmp, "blog"),
    internalPort: 8080,
    status: "running",
    cpuLimit: "0.5",
    memoryLimitMb: 256,
    companions: [],
  });
});

afterEach(() => {
  store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

it("saves, keeps and removes extra web addresses from the dashboard", async () => {
  const saved = await saveAddresses({ domain: "blog.com", extraDomains: [www, shop] });
  expect(saved.status).toBe(200);
  expect(saved.body.app).toMatchObject({ domain: "blog.com", extraDomains: [www, shop] });
  expect(routes).toEqual([
    { slug: "blog", domain: "blog.com", extraDomains: [www, shop], internalPort: 8080 },
  ]);

  // An older dashboard only sends the main address.
  const newMain = await saveAddresses({ domain: "shop.blog.com" });
  expect(newMain.body.app).toMatchObject({ domain: "shop.blog.com", extraDomains: [www] });

  const removed = await saveAddresses({ domain: null });
  expect(removed.body.app).toMatchObject({ domain: null, extraDomains: [] });
  expect(routes.at(-1)).toMatchObject({ domain: null, extraDomains: [] });
});

it("refuses addresses that make no sense before anything changes", async () => {
  for (const body of [
    { domain: null, extraDomains: [www] },
    { domain: "www.blog.com", extraDomains: [www] },
    { domain: "blog.com", extraDomains: [{ domain: "not a domain" }] },
    {
      domain: "blog.com",
      extraDomains: Array.from({ length: 11 }, (_, n) => ({ domain: `a${n}.blog.com` })),
    },
  ]) {
    expect((await saveAddresses(body)).status, JSON.stringify(body)).toBe(400);
  }
  expect(routes).toEqual([]);
  expect(store.getApp("blog")).toMatchObject({ domain: "blog.com", extraDomains: [] });
});

it("puts the old address back when the Runtime Bridge is too old for several", async () => {
  outdatedBridge = true;
  const res = await saveAddresses({ domain: "new-blog.com", extraDomains: [www] });
  expect(res.status).toBe(501);
  expect(routes.map((route) => route.domain)).toEqual(["new-blog.com", "blog.com"]);
  expect(store.getApp("blog")).toMatchObject({ domain: "blog.com", extraDomains: [] });
});

it("keeps every address when the app moves to another port or is launched again", async () => {
  await saveAddresses({ domain: "blog.com", extraDomains: [www, shop] });

  const moved = await owner("PATCH", "/api/apps/blog", { internalPort: 9090 });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect(routes.at(-1)).toEqual({
    slug: "blog",
    domain: "blog.com",
    extraDomains: [www, shop],
    internalPort: 9090,
  });

  const again = await owner("POST", "/api/apps", {
    slug: "blog",
    name: "Blog",
    sourceType: "image",
    image: "nginxinc/nginx-unprivileged:alpine",
    internalPort: 8080,
    domain: "blog.com",
  });
  expect(again.status, JSON.stringify(again.body)).toBeLessThan(300);
  await expect.poll(() => routes.at(-1)?.internalPort).toBe(8080);
  expect(routes.at(-1)?.extraDomains).toEqual([www, shop]);
  await expect.poll(() => store.getApp("blog")?.status).toBe("running");
  expect(store.getApp("blog")?.extraDomains).toEqual([www, shop]);
});

it("shows the owner every address an AI asks for, and applies exactly those", async () => {
  const { rawToken } = store.createMcpToken({ name: "Agent", scope: "approval-required" });
  const refused = await agent(rawToken, { domain: null, extraDomains: [www] });
  expect(refused.isError).toBe(true);
  expect(store.listApprovals()).toEqual([]);

  await agent(rawToken, {
    domain: "blog.com",
    extraDomains: [www, { domain: "SHOP.blog.com" }],
  });
  const [waiting] = store.listApprovals();
  expect(waiting?.summary).toBe(
    'Connect domain blog.com to "blog", plus www.blog.com (forwards to it), shop.blog.com',
  );
  expect(waiting?.payload).toEqual({ slug: "blog", domain: "blog.com", extraDomains: [www, shop] });
  expect(routes).toEqual([]);

  const approved = await owner("POST", `/api/approvals/${waiting!.id}/approve`, {});
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  expect(store.getApp("blog")?.extraDomains).toEqual([www, shop]);
});

it("lets an AI change the main address alone, or remove the extra ones", async () => {
  await saveAddresses({ domain: "blog.com", extraDomains: [www] });
  const { rawToken } = store.createMcpToken({ name: "Agent", scope: "auto-approve" });
  await agent(rawToken, { domain: "new-blog.com" });
  expect(store.getApp("blog")).toMatchObject({ domain: "new-blog.com", extraDomains: [www] });
  await agent(rawToken, { domain: "new-blog.com", extraDomains: [] });
  expect(store.getApp("blog")).toMatchObject({ domain: "new-blog.com", extraDomains: [] });
});

it("fits the longest list of addresses in a summary", async () => {
  const label = "a".repeat(60);
  const extraDomains = Array.from({ length: 10 }, (_, n) => ({
    domain: `${label}${n}.${label}.${label}.com`,
    redirect: false,
  }));
  expect(describeExtraDomains(extraDomains)).toBe("10 more web addresses");
  expect((await saveAddresses({ domain: "blog.com", extraDomains })).status).toBe(200);
});
