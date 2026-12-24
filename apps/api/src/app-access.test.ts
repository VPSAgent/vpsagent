import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type RuntimeAddressCheck,
  type RuntimeAppPasswordInput,
  type RuntimeBridge,
  RuntimeBridgeError,
} from "@vpsagent/shared";
import {
  type TestNode,
  addApp,
  createInProcessHubTransport,
  createNode,
  createPass,
  joinAndConnect,
  rpc,
  tool,
} from "./fleet.test-support.js";
import { isRelayAllowed } from "./relay-policy.js";
import { readServerList } from "./server-rows.js";

const PASSWORD = "Blue-tiger/42 rides";
const HOST_HASH = "$2a$10$RccE7U9llzbjBExgqinOAOiPIosYzEOOF7gFt7MRJfXcfvIKGi1ae";

interface Route {
  slug: string;
  domain: string | null;
  internalPort: number;
  requirePassword?: boolean;
}

/** Behaves like the Runtime Bridge: it keeps the passwords and puts them on every route. */
function createHost() {
  const passwords = new Map<string, string>();
  const live = new Map<string, { domain: string; port: number; password: string | null }>();
  const host = {
    passwords,
    live,
    routes: [] as Route[],
    received: [] as RuntimeAppPasswordInput[],
    /** "ignores": an old bridge that does not mention the password in its answer. */
    mode: "current" as "current" | "outdated" | "ignores" | "caddy-fails",
    checks: [] as RuntimeAddressCheck[],
    checked: [] as unknown[][],
  };
  const outdated = () =>
    new RuntimeBridgeError(501, "The host Runtime Bridge needs a one-time update.");
  const bridge = {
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
    buildGitImage: async ({ slug }: { slug: string }) => ({
      ok: true,
      slug,
      image: `vpsagent-app-${slug}:latest`,
      commitSha: "a".repeat(40),
      buildLogTail: [],
      previousImageSaved: true,
    }),
    rollbackApp: async (slug: string) => ({ ok: true, slug, status: "running", swapped: true }),
    inspectWorkload: async (slug: string) => ({ slug, status: "running", containers: [] }),
    getStatuses: async (slugs: string[]) =>
      Object.fromEntries(slugs.map((slug) => [slug, "running" as const])),
    routeCaddy: async (route: Route) => {
      host.routes.push(route);
      const { slug, domain, requirePassword } = route;
      if (host.mode === "outdated" && requirePassword) throw outdated();
      if (host.mode === "caddy-fails") throw new RuntimeBridgeError(422, "Caddy said no.");
      const isOld = host.mode === "outdated" || host.mode === "ignores";
      const user = isOld ? null : (passwords.get(slug) ?? null);
      if (requirePassword && !isOld && user === null) {
        throw new RuntimeBridgeError(409, `The password of "${slug}" is no longer on this server.`);
      }
      if (domain === null) live.delete(slug);
      else live.set(slug, { domain, port: route.internalPort, password: user });
      return {
        ok: true,
        slug,
        domain,
        extraDomains: [],
        routed: domain !== null,
        ...(isOld ? {} : { passwordProtected: user !== null, passwordUser: user }),
      };
    },
    appPassword: async (input: RuntimeAppPasswordInput) => {
      host.received.push(input);
      if (host.mode === "outdated") throw outdated();
      if (host.mode === "caddy-fails" && input.action !== "status") {
        throw new RuntimeBridgeError(422, "Caddy did not accept the change, so nothing was changed.");
      }
      const { slug, action } = input;
      let user = passwords.get(slug) ?? null;
      if (action !== "status") {
        if (action === "copy") user = passwords.get(input.copyFrom) ?? null;
        else user = action === "set" ? input.user : null;
        if (action === "copy" && user === null) throw new RuntimeBridgeError(409, "No password.");
        for (const one of [slug, ...("alsoSlugs" in input ? input.alsoSlugs : [])]) {
          if (user === null) passwords.delete(one);
          else passwords.set(one, user);
          const route = live.get(one);
          if (route) route.password = user;
        }
      }
      return { slug, passwordProtected: user !== null, passwordUser: user };
    },
    removeWorkload: async (
      slug: string,
      options?: { removeFiles?: boolean; keepPassword?: boolean },
    ) => {
      live.delete(slug);
      if (options?.removeFiles && !options.keepPassword) passwords.delete(slug);
      return { ok: true, slug };
    },
    checkAppAddresses: async (slug: string, serverIp: string | null) => {
      if (host.mode === "outdated") throw outdated();
      host.checked.push([slug, serverIp]);
      return { slug, addresses: host.checks };
    },
  } as unknown as Partial<RuntimeBridge>;
  return { host, bridge };
}

let host: ReturnType<typeof createHost>["host"];
let node: TestNode;
const cleanups: Array<() => void> = [];

async function createServer(domain: string, publicIp?: string, more: object = {}) {
  const created = createHost();
  const server = await createNode({
    domain,
    bridge: created.bridge,
    app: {
      ...(publicIp ? { publicIp } : {}),
      lookupFn: async () => [{ address: "140.82.121.4", family: 4 }],
      mcpDeployGraceMs: 5_000,
    },
    ...more,
  });
  cleanups.push(server.close);
  return { server, host: created.host };
}

beforeEach(async () => {
  ({ server: node, host } = await createServer("vps.example.com", "93.184.215.14"));
  addApp(node, "blog");
  await expectOk(node.call("PUT", "/api/apps/blog/domain", { domain: "blog.com" }));
});
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});

async function expectOk(pending: Promise<{ status: number; body: any }>) {
  const res = await pending;
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body;
}
const turnOn = (user = "visitor", password = PASSWORD) =>
  node.call("PUT", "/api/apps/blog/password", { user, password });
const access = async (slug = "blog") => expectOk(node.call("GET", `/api/apps/${slug}/access`));

/** No address of this app may be reachable without a password. */
function expectClosed(slug = "blog") {
  const route = host.live.get(slug);
  if (route) expect(route.password, JSON.stringify(route)).not.toBeNull();
}

describe("a password on an app", () => {
  it("is turned on, changed and turned off by the owner, and is never kept or shown", async () => {
    expect(await access()).toEqual({
      serverIp: "93.184.215.14",
      password: { state: "off", user: null, fromApp: null },
    });
    const on = await turnOn();
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body.app.passwordProtected).toBe(true);
    expect(host.live.get("blog")).toMatchObject({ domain: "blog.com", password: "visitor" });
    expect((await access()).password).toEqual({ state: "on", user: "visitor", fromApp: null });
    await expectOk(turnOn("family", `${PASSWORD}!`));

    const { events } = await expectOk(node.call("GET", "/api/audit"));
    const summaries = events.map((event: { summary: string }) => event.summary);
    expect(summaries).toContain('Turned on a password for visitors of "blog"');
    expect(summaries).toContain('Changed the password that visitors of "blog" need');
    for (const shown of [on.body, events, node.store.listApps()]) {
      expect(JSON.stringify(shown)).not.toContain(PASSWORD);
    }

    const off = await expectOk(node.call("DELETE", "/api/apps/blog/password"));
    expect(off.app.passwordProtected).toBe(false);
    expect(host.live.get("blog")?.password).toBeNull();
  });

  it("refuses weak or unusable values without repeating them", async () => {
    for (const [user, password] of [
      ["visitor", "short"],
      ["visitor", "aaaaaaaaaaaaaaaa"],
      ["visitor", "MyPassword-2026"],
      ["visitor", "xK9-the-visitor-7"],
      ["visitor", "xK9-the-blog-app-7"],
      ["visitor", `contraseña-${"z".repeat(9)}`],
      ["visitor", ` ${PASSWORD}`],
      ["visitor", `Q1w-${"xyz987".repeat(12)}`],
      ["two words", PASSWORD],
      ["a:b", PASSWORD],
      ["", PASSWORD],
      ["visitor", 12345678901234],
    ] as const) {
      const res = await node.call("PUT", "/api/apps/blog/password", { user, password });
      expect(res.status, `${user} ${password}`).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain(String(password));
    }
    expect(host.received).toEqual([]);
    expect(node.store.getApp("blog")?.passwordProtected).toBe(false);
  });

  it("stays on whatever happens to the app", async () => {
    await expectOk(turnOn());
    const deploy = {
      slug: "blog",
      name: "Blog",
      sourceType: "git",
      gitRepoUrl: "https://github.com/acme/blog",
      domain: "blog.com",
    };
    const steps: Array<[string, () => Promise<{ status: number; body: any }>]> = [
      ["rebuild", () => node.call("POST", "/api/apps/blog/rebuild", {})],
      ["go back", () => node.call("POST", "/api/apps/blog/rollback", {})],
      ["port", () => node.call("PATCH", "/api/apps/blog", { internalPort: 9090 })],
      ["settings", () => node.call("PATCH", "/api/apps/blog", { memoryLimitMb: 300 })],
      ["restart", () => node.call("POST", "/api/apps/blog/restart", {})],
      ["new address", () => node.call("PUT", "/api/apps/blog/domain", { domain: "new.com" })],
      ["no address", () => node.call("PUT", "/api/apps/blog/domain", { domain: null })],
      ["address again", () => node.call("PUT", "/api/apps/blog/domain", { domain: "blog.com" })],
      ["launch again", () => node.call("POST", "/api/apps", deploy)],
    ];
    for (const [name, run] of steps) {
      host.routes.length = 0;
      const res = await run();
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
      await expect.poll(() => node.store.listDeployments({ slug: "blog", limit: 1 })[0]?.status ?? "succeeded").toBe("succeeded");
      expectClosed();
      for (const route of host.routes.filter((r) => r.domain)) {
        expect(route.requirePassword, name).toBe(true);
      }
      expect(node.store.getApp("blog")?.passwordProtected, name).toBe(true);
    }
    expect(host.live.get("blog")?.domain).toBe("blog.com");
  });

  it("switches the address off when the host does not confirm the password", async () => {
    await expectOk(turnOn());
    host.mode = "ignores";
    const res = await node.call("PUT", "/api/apps/blog/domain", { domain: "new.com" });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/switched off to keep the app private/);
    expect(host.live.has("blog")).toBe(false);
  });

  it("never asks an outdated Runtime Bridge to publish the app without the password", async () => {
    host.mode = "outdated";
    expect((await turnOn()).status).toBe(501);
    expect((await access()).password.state).toBe("unavailable");
    expect(node.store.getApp("blog")?.passwordProtected).toBe(false);

    host.mode = "current";
    await expectOk(turnOn());
    host.mode = "outdated";
    host.routes.length = 0;
    const www = { domain: "www.blog.com", redirect: true };
    for (const body of [{ domain: "new.com" }, { domain: "blog.com", extraDomains: [www] }]) {
      expect((await node.call("PUT", "/api/apps/blog/domain", body)).status).toBe(501);
    }
    expect((await node.call("PATCH", "/api/apps/blog", { internalPort: 9090 })).status).toBe(501);
    expect((await node.call("DELETE", "/api/apps/blog/password")).status).toBe(501);
    expect(host.routes.every((route) => route.requirePassword)).toBe(true);
    expect(host.live.get("blog")).toMatchObject({ domain: "blog.com", password: "visitor" });
    expect(node.store.getApp("blog")).toMatchObject({ domain: "blog.com", passwordProtected: true });
  });

  it("changes nothing when Caddy refuses", async () => {
    host.mode = "caddy-fails";
    const failed = await turnOn();
    expect(failed.status).toBe(422);
    expect(failed.body.error).toMatch(/nothing was changed/);
    expect(node.store.getApp("blog")?.passwordProtected).toBe(false);

    host.mode = "current";
    await expectOk(turnOn());
    host.mode = "caddy-fails";
    expect((await node.call("DELETE", "/api/apps/blog/password")).status).toBe(422);
    expect(node.store.getApp("blog")?.passwordProtected).toBe(true);
    expectClosed();
  });

  it("believes the host when only one side knows about the password", async () => {
    // The host saved it, but the answer was lost.
    host.passwords.set("blog", "visitor");
    expect((await access()).password).toMatchObject({ state: "on", user: "visitor" });
    expect(node.store.getApp("blog")?.passwordProtected).toBe(true);
    node.store.appPasswords.setUser("blog", null);
    await expectOk(node.call("PUT", "/api/apps/blog/domain", { domain: "blog.com" }));
    expect(node.store.getApp("blog")?.passwordProtected).toBe(true);

    // The database came to a new server, the password did not.
    host.passwords.clear();
    host.live.clear();
    expect((await access()).password.state).toBe("missing");
    const res = await node.call("PUT", "/api/apps/blog/domain", { domain: "blog.com" });
    expect(res.status).toBe(409);
    expect(host.live.has("blog")).toBe(false);
    await expectOk(turnOn());
    await expectOk(node.call("PUT", "/api/apps/blog/domain", { domain: "blog.com" }));
    expectClosed();
  });

  it("covers previews, old and new", async () => {
    const createPreview = (branch: string) =>
      expectOk(
        node.call("POST", "/api/apps/blog/previews", { branch, domain: `${branch}.blog.com` }),
      );
    const early = (await createPreview("early")).app?.slug ?? node.store.listPreviewsForApp("blog")[0]!.slug;
    await expect.poll(() => host.live.has(early)).toBe(true);
    expect(host.live.get(early)?.password).toBeNull();

    await expectOk(turnOn());
    expect(host.live.get(early)?.password).toBe("visitor");
    await createPreview("late");
    const late = node.store.listPreviewsForApp("blog").find((p) => p.slug !== early)!.slug;
    await expect.poll(() => host.live.has(late)).toBe(true);
    expectClosed(late);
    expect(node.store.getApp(late)?.passwordProtected).toBe(true);
    expect((await access(late)).password).toMatchObject({ state: "on", fromApp: "blog" });

    for (const method of ["PUT", "DELETE"]) {
      const body = method === "PUT" ? { user: "x1", password: PASSWORD } : undefined;
      const res = await node.call(method, `/api/apps/${late}/password`, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/main app/);
    }
    await expectOk(turnOn("family"));
    expect(host.live.get(late)?.password).toBe("family");
    await expectOk(node.call("DELETE", "/api/apps/blog/password"));
    expect([early, late].map((slug) => host.live.get(slug)?.password)).toEqual([null, null]);

    // If the host remembers a password on the parent that SQLite does not yet know,
    // a new preview still inherits it instead of opening publicly.
    host.passwords.set("blog", "hostonly");
    await createPreview("hostpw");
    const hostpw = node.store.listPreviewsForApp("blog").find((p) => p.slug !== early && p.slug !== late)!.slug;
    await expect.poll(() => host.live.has(hostpw)).toBe(true);
    expect(host.live.get(hostpw)?.password).toBe("hostonly");
    expect(node.store.getApp("blog")?.passwordProtected).toBe(true);
    expect(node.store.getApp(hostpw)?.passwordProtected).toBe(true);
  });
});

describe("an AI and the password", () => {
  it("sees that it is on, but has no way to read, set or remove it", async () => {
    await expectOk(turnOn());
    const { raw } = await createPass(node);
    const { body } = await rpc(node, raw, "tools/list");
    const tools = body.result.tools as Array<{ name: string; inputSchema: unknown }>;
    expect(tools.filter(({ name, inputSchema }) =>
      /password/i.test(name + JSON.stringify(Object.keys((inputSchema as any).properties ?? {}))),
    )).toEqual([]);

    const seen = await tool(node, raw, "inspect_app", { slug: "blog" });
    expect(seen.data.app.passwordProtected).toBe(true);
    const all = seen.text + (await tool(node, raw, "get_audit_history")).text;
    expect(all).not.toContain("visitor\"");
    expect(all).not.toContain(PASSWORD);

    // If the host no longer confirms password protection, inspect_app and list_apps report false + warning.
    host.passwords.delete("blog");
    const unconfirmed = await tool(node, raw, "inspect_app", { slug: "blog" });
    expect(unconfirmed.data.app.passwordProtected).toBe(false);
    expect(unconfirmed.data.passwordProtectionUnconfirmed).toBe(true);
    const listed = await tool(node, raw, "list_apps");
    expect(
      (listed.data.apps as Array<{ slug: string; passwordProtected: boolean }>).find(
        (a) => a.slug === "blog",
      )?.passwordProtected,
    ).toBe(false);
    const resList = await rpc(node, raw, "resources/read", { uri: "vpsagent://apps/list" });
    const resourceApps = JSON.parse(resList.body.result.contents[0].text).apps as Array<{
      slug: string;
      passwordProtected: boolean;
    }>;
    expect(resourceApps.find((a) => a.slug === "blog")?.passwordProtected).toBe(false);
    host.passwords.set("blog", "visitor");

    // The dashboard's own paths need the owner's session.
    for (const method of ["PUT", "DELETE"]) {
      const res = await node.app.request(`https://${node.domain}/api/apps/blog/password`, {
        method,
        headers: { host: node.domain, "x-forwarded-proto": "https", authorization: `Bearer ${raw}` },
      });
      expect([401, 403]).toContain(res.status);
    }
    expectClosed();
  });

  it("cannot get around it by moving, launching, previewing or deleting the app", async () => {
    await expectOk(turnOn());
    const { raw } = await createPass(node);
    const deploy = {
      slug: "blog",
      name: "Blog",
      sourceType: "git",
      gitRepoUrl: "https://github.com/acme/blog",
      domain: "blog.com",
    };
    const steps: Array<[string, Record<string, unknown>]> = [
      ["set_app_domain", { slug: "blog", domain: null }],
      ["set_app_domain", { slug: "blog", domain: "open.com" }],
      ["deploy_app", { ...deploy, passwordProtected: false, requirePassword: false }],
      ["create_preview", { parentSlug: "blog", branch: "main", domain: "pr.blog.com" }],
      ["delete_app", { slug: "blog", removeFiles: true }],
      ["deploy_app", deploy],
      ["delete_app", { slug: "blog", removeFiles: false }],
      ["deploy_app", deploy],
    ];
    for (const [name, args] of steps) {
      const res = await tool(node, raw, name, args);
      expect(res.isError, `${name}: ${res.text}`).toBeFalsy();
      for (const slug of host.live.keys()) expectClosed(slug);
    }
    expect(host.live.get("blog")).toMatchObject({ domain: "blog.com", password: "visitor" });
    expect(node.store.getApp("blog")?.passwordProtected).toBe(true);
    expect(host.live.size).toBe(2);
  });

  it("is forgotten when the owner deletes the app with its files", async () => {
    await expectOk(turnOn());
    await expectOk(node.call("DELETE", "/api/apps/blog?removeFiles=false"));
    expect(host.passwords.has("blog")).toBe(true);
    addApp(node, "blog");
    expect(node.store.getApp("blog")?.passwordProtected).toBe(true);
    await expectOk(node.call("DELETE", "/api/apps/blog"));
    expect(host.passwords.has("blog")).toBe(false);
    addApp(node, "blog");
    expect(node.store.getApp("blog")?.passwordProtected).toBe(false);
  });
});

describe("the address check", () => {
  const www = { domain: "www.blog.com", redirect: true };
  const seen = (state: RuntimeAddressCheck["state"], reason: string, more = {}) => ({
    domain: "blog.com",
    redirect: false,
    state,
    reason,
    pointsTo: ["104.16.1.1"],
    ...more,
  });

  it("explains every saved address, and only those", async () => {
    await expectOk(
      node.call("PUT", "/api/apps/blog/domain", { domain: "blog.com", extraDomains: [www] }),
    );
    host.checks = [seen("not_pointing", "other_site"), seen("working", "ok", { domain: "victim.net" })];
    const { addresses, checkedAt } = await expectOk(
      node.call("POST", "/api/apps/blog/address-check", { domain: "victim.net", addresses: ["victim.net"] }),
    );
    expect(host.checked).toEqual([["blog", "93.184.215.14"]]);
    expect(Date.parse(checkedAt)).toBeGreaterThan(0);
    expect(addresses).toMatchObject([
      { domain: "blog.com", state: "not_pointing", message: expect.stringContaining("93.184.215.14") },
      { ...www, state: "unknown", reason: "not_routed" },
    ]);

    const { raw } = await createPass(node, { scope: "read-only" });
    const inspected = await tool(node, raw, "inspect_app", { slug: "blog", checkAddresses: true });
    expect(inspected.data.addressCheck.addresses).toEqual(addresses);
    expect((await tool(node, raw, "inspect_app", { slug: "blog" })).data).not.toHaveProperty(
      "addressCheck",
    );
  });

  it("flags an unprotected address when the store expects a password but the host file is missing", async () => {
    await expectOk(turnOn());
    host.passwords.clear();
    host.checks = [seen("working", "ok")];
    const { addresses } = await expectOk(node.call("POST", "/api/apps/blog/address-check"));
    expect(addresses[0]).toMatchObject({
      state: "unprotected",
      reason: "no_password",
      message: expect.stringContaining("WITHOUT asking for the password"),
    });
  });

  it("does not guess when the host is too old or no address is saved", async () => {
    host.mode = "outdated";
    const old = await expectOk(node.call("POST", "/api/apps/blog/address-check"));
    expect(old.addresses).toMatchObject([{ state: "unknown", reason: "needs_update" }]);
    await expectOk(node.call("PUT", "/api/apps/blog/domain", { domain: null }));
    expect((await expectOk(node.call("POST", "/api/apps/blog/address-check"))).addresses).toEqual([]);
    expect((await node.call("POST", "/api/apps/nope/address-check")).status).toBe(404);
  });

  it("writes a short plain message for every reason the host can give", async () => {
    const fs = await import("node:fs");
    const source = fs.readFileSync(new URL("../../../bootstrap/runtime-bridge.py", import.meta.url), "utf8");
    const part = source.slice(source.indexOf("def _judge_address_probe"), source.indexOf("WHOLE_DISK_DEVICE_RE ="));
    const reasons = new Set(
      [...part.matchAll(/"(?:working|not_pointing|tls_failed|unprotected|unknown)", "(\w+)"/g)].map((m) => m[1]!),
    );
    expect(reasons.size).toBeGreaterThan(20);
    const messages = new Map<string, string>();
    for (const reason of reasons) {
      host.checks = [seen("unknown", reason)];
      const { addresses } = await expectOk(node.call("POST", "/api/apps/blog/address-check"));
      messages.set(reason, addresses[0].message);
      expect(addresses[0].message.length).toBeLessThan(300);
    }
    const general = [...messages].filter(([, text]) => /no answer in time/.test(text));
    expect(general.map(([reason]) => reason)).toEqual(["no_answer"]);
  });
});

describe("on a managed server", () => {
  it("uses that server's own address and passwords", async () => {
    const { server: member, host: memberHost } = await createServer("london.example.com", undefined, {
      transport: createInProcessHubTransport(node.app),
    });
    const id = await joinAndConnect(node, member);
    addApp(member, "shop", { domain: "shop.com" });
    const url = `/api/servers/${id}/apps/shop`;
    // Its address is not known there. The main server's own must never be shown instead.
    expect(await expectOk(node.call("GET", `${url}/access`))).toMatchObject({
      serverIp: null,
      password: { state: "off" },
    });
    const on = await node.call("PUT", `${url}/password`, { user: "team", password: PASSWORD });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(memberHost.received.at(-1)).toMatchObject({ action: "set", user: "team", password: PASSWORD });
    expect(host.passwords.size).toBe(0);
    expect(member.store.getApp("shop")?.passwordProtected).toBe(true);
    expect((await expectOk(node.call("GET", "/api/fleet/apps"))).apps).toMatchObject(
      expect.arrayContaining([expect.objectContaining({ slug: "shop", passwordProtected: true })]),
    );
    for (const { store } of [node, member]) {
      expect(JSON.stringify(store.listAuditEvents())).not.toContain(PASSWORD);
    }
    await expectOk(node.call("POST", `${url}/address-check`));
    expect(memberHost.checked).toEqual([["shop", null]]);
    await expectOk(node.call("DELETE", `${url}/password`));
    expect(memberHost.passwords.size).toBe(0);
  }, 30_000);

  it("allows the new paths over the relay and checks what comes back", () => {
    expect(isRelayAllowed("GET", "/api/apps/blog/access")).toBe(true);
    expect(isRelayAllowed("PUT", "/api/apps/blog/password")).toBe(true);
    expect(isRelayAllowed("DELETE", "/api/apps/blog/password")).toBe(true);
    expect(isRelayAllowed("POST", "/api/apps/blog/address-check")).toBe(true);
    const [row] = node.store.listApps();
    const read = (extra: object) => readServerList("apps", JSON.stringify({ apps: [{ ...row, ...extra }] }));
    expect(read({ passwordProtected: true, passwordHash: HOST_HASH })?.rows[0]).toMatchObject({
      passwordProtected: true,
    });
    expect(JSON.stringify(read({ passwordHash: HOST_HASH }))).not.toContain("$2a");
    expect(read({ passwordProtected: "yes" })).toBeNull();
    expect(read({ passwordProtected: undefined })?.rows[0]).not.toHaveProperty("passwordProtected");
  });
});
