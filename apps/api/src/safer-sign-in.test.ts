import { afterEach, describe, expect, it, vi } from "vitest";
import { RegistryStore, generateTotpCode } from "@vpsagent/shared";
import { SessionManager } from "./auth.js";
import {
  type TestNode,
  createInProcessHubTransport,
  createNode,
  joinAndConnect,
  waitFor,
} from "./fleet.test-support.js";
import { SignInAlerts } from "./sign-in-alerts.js";

const DOMAIN = "main.example.com";
const PASSWORD = `Owner-of-${DOMAIN}`;
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
  vi.restoreAllMocks();
});

async function start() {
  const sent: any[] = [];
  const node = await createNode({
    domain: DOMAIN,
    app: {
      notificationFetchFn: (async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)));
        return new Response("ok");
      }) as unknown as typeof fetch,
      lookupFn: (async () => [{ address: "93.184.216.34", family: 4 }]) as any,
    },
  });
  cleanups.push(node.close);
  node.store.updateNotificationSettings({
    enabled: true,
    channel: "webhook",
    webhookUrl: "https://hooks.example.com/x",
  });
  return { node, sent };
}

const signIn = (node: TestNode, passphrase = PASSWORD, from = "203.0.113.7") =>
  node.call("POST", "/api/auth/login", { passphrase }, {
    cookie: "",
    "x-forwarded-for": from,
    "user-agent": CHROME,
  });
const cookieOf = (res: { headers: Headers }) => res.headers.get("set-cookie")!.split(";")[0]!;
const statusWith = async (node: TestNode, cookie: string) =>
  (await node.call("GET", "/api/auth/2fa/status", undefined, { cookie })).status;

describe("signing out", () => {
  it("refuses a copy of that sign-in everywhere, and keeps other devices signed in", async () => {
    const { node } = await start();
    const phone = cookieOf(await signIn(node));
    const laptop = cookieOf(await signIn(node));
    expect(await statusWith(node, phone)).toBe(200);

    await node.call("POST", "/api/auth/logout", {}, { cookie: phone });
    expect(await statusWith(node, phone)).toBe(401);
    const session = await node.call("GET", "/api/auth/session", undefined, { cookie: phone });
    expect(session.body).toMatchObject({ authenticated: false });
    expect(await statusWith(node, laptop)).toBe(200);
  });

  it("still counts after a restart, and stores no usable sign-in", async () => {
    const { node } = await start();
    const cookie = cookieOf(await signIn(node));
    await node.call("POST", "/api/auth/logout", {}, { cookie });

    const dbPath: string = (node.store as any).db.location();
    const secret = `encryption-secret-for-${DOMAIN}`;
    const reopened = new RegistryStore(dbPath, { encryptionSecret: secret });
    try {
      const sessions = new SessionManager({ store: reopened, sessionSecret: secret });
      const token = decodeURIComponent(cookie.split("=")[1]!);
      expect(sessions.verifySessionToken(token)).toBe(false);
      expect(sessions.verifySessionToken(sessions.createSessionToken())).toBe(true);
      const rows = (reopened as any).db.prepare("SELECT * FROM signed_out_sessions").all();
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain(token);
    } finally {
      reopened.close();
    }
  });

  it("does not claim to have signed you out when that could not be saved", async () => {
    const { node } = await start();
    const cookie = cookieOf(await signIn(node));
    const broken = () => {
      throw new Error("disk I/O error");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const step of ["isSignedOutSession", "addSignedOutSession"] as const) {
      const spy = vi.spyOn(node.store, step).mockImplementation(broken);
      const res = await node.call("POST", "/api/auth/logout", {}, { cookie });
      expect(res.status).toBe(500);
      expect(res.headers.get("set-cookie")).toBeNull();
      // Nobody gets in while it is unknown who signed out.
      if (step === "isSignedOutSession") expect(await statusWith(node, cookie)).toBe(401);
      spy.mockRestore();
    }
    expect((await node.call("POST", "/api/auth/logout", {}, { cookie })).status).toBe(200);
    expect(await statusWith(node, cookie)).toBe(401);
  });

  it("forgets a signed-out sign-in once it would have expired", async () => {
    const { node } = await start();
    node.store.addSignedOutSession("old", Date.now() - 1);
    node.store.addSignedOutSession("new", Date.now() + 60_000);
    expect(node.store.isSignedOutSession("old")).toBe(false);
    expect(node.store.isSignedOutSession("new")).toBe(true);
  });
});

describe("turning on two-step login", () => {
  const begin = (node: TestNode, body: unknown) =>
    node.call("POST", "/api/auth/2fa/setup/start", body);

  it("needs the password", async () => {
    const { node } = await start();
    expect((await begin(node, {})).status).toBe(400);
    expect((await begin(node, { currentPassword: "not-it" })).status).toBe(401);
    expect(node.store.getPendingTwoFactorSecret()).toBeNull();
    expect((await begin(node, { currentPassword: PASSWORD })).status).toBe(200);
  });

  it("cannot be used to guess the password", async () => {
    const { node } = await start();
    for (let i = 0; i < 10; i++) {
      expect((await begin(node, { currentPassword: `guess-${i}` })).status).toBe(401);
    }
    expect((await begin(node, { currentPassword: PASSWORD })).status).toBe(429);
  });
});

describe("sign-in alerts", () => {
  it("tell the owner about a sign-in, and can be switched off", async () => {
    const { node, sent } = await start();
    await signIn(node);
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toMatchObject({ event: "sign_in", dashboardUrl: `https://${DOMAIN}` });
    expect(sent[0].message).toContain("Chrome on Windows, from 203.0.113.7.");

    const saved = await node.call("PUT", "/api/notifications", { notifyOnSignIn: false });
    expect(saved.body).toMatchObject({ settings: { notifyOnSignIn: false, notifyOnAppDown: true } });
    await signIn(node);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toHaveLength(1);
  });

  it("report repeated wrong passwords once, also from different addresses", async () => {
    const { node, sent } = await start();
    for (let i = 1; i <= 12; i++) {
      expect((await signIn(node, "wrong-password", `203.0.113.${i}`)).status).toBe(401);
    }
    await waitFor(() => sent.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toHaveLength(1);
    expect(sent[0].event).toBe("sign_in_failed");
    expect(sent[0].message).toContain("5 failed attempts");
    expect(JSON.stringify(sent)).not.toContain("wrong-password");
  });

  it("work right after they are switched on, whatever happened before", async () => {
    const { node, sent } = await start();
    const fail = async () => {
      for (let i = 1; i <= 5; i++) await signIn(node, "wrong-password", `203.0.113.${i}`);
    };
    node.store.updateNotificationSettings({ notifyOnSignIn: false });
    await fail();
    expect(sent).toHaveLength(0);
    node.store.updateNotificationSettings({ notifyOnSignIn: true });
    await fail();
    await waitFor(() => sent.length === 1);
  });

  it("count the public address and the SSH tunnel together", async () => {
    const { node, sent } = await start();
    for (let i = 0; i < 3; i++) await signIn(node, "wrong-password");
    for (let i = 0; i < 2; i++) {
      const res = await node.local.request("http://127.0.0.1:3002/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3002" },
        body: JSON.stringify({ passphrase: "wrong-password" }),
      });
      expect(res.status).toBe(401);
    }
    await waitFor(() => sent.length === 1);
    expect(sent[0].event).toBe("sign_in_failed");
  });

  it("say that the password is known when only the code is wrong", async () => {
    const { node, sent } = await start();
    const setup = await node.call("POST", "/api/auth/2fa/setup/start", { currentPassword: PASSWORD });
    const { secret } = setup.body as { secret: string };
    const confirmed = await node.call("POST", "/api/auth/2fa/setup/confirm", {
      code: generateTotpCode(secret, { timestampMs: Date.now() }),
    });
    const { recoveryCodes } = confirmed.body as { recoveryCodes: string[] };

    const { challengeToken } = (await signIn(node)).body as { challengeToken: string };
    expect(sent).toHaveLength(0);
    const verify = (code: string) =>
      node.call("POST", "/api/auth/login/verify-2fa", { challengeToken, code }, { cookie: "" });
    for (let i = 0; i < 3; i++) expect((await verify("wrong")).status).toBe(401);
    await waitFor(() => sent.length === 1);
    expect(sent[0].title).toContain("Someone may know your password");

    expect((await verify(recoveryCodes[0]!)).status).toBe(200);
    await waitFor(() => sent.length === 2);
    expect(sent[1].message).toContain("A recovery code was used, and 7 are left.");
  });

  it("start again after an hour, or sooner when the alert did not arrive", async () => {
    let now = 1_000_000_000;
    let ok = false;
    let count = 0;
    const alerts = new SignInAlerts({
      now: () => now,
      notifier: { sendMessage: async () => (count++, { ok }) },
    });
    const series = async () => {
      for (let i = 0; i < 5; i++) alerts.failed("password", "203.0.113.7");
      await new Promise((resolve) => setImmediate(resolve));
    };
    await series();
    ok = true;
    await series();
    expect(count).toBe(2);
    await series();
    expect(count).toBe(2);
    now += 61 * 60_000;
    await series();
    expect(count).toBe(3);
    // Slow mistakes are not a series.
    now += 61 * 60_000;
    for (let i = 0; i < 10; i++) {
      now += 6 * 60_000;
      alerts.failed("password", "203.0.113.7");
    }
    expect(count).toBe(3);
  });

  it("put nothing a visitor made up into the message", async () => {
    const bodies: string[] = [];
    const alerts = new SignInAlerts({
      notifier: { sendMessage: async ({ body }) => (bodies.push(body), { ok: true }) },
    });
    const visitor = { req: { header: () => "Evil https://evil.example @everyone" } } as any;
    alerts.signedIn(visitor, "https://evil.example");
    expect(bodies[0]).toContain("Unknown browser, from an unknown address.");
    expect(bodies[0]).not.toContain("evil");
  });

  it("from a managed server go through the main server", async () => {
    const { node: main, sent } = await start();
    const london = await createNode({
      domain: "london.example.com",
      transport: createInProcessHubTransport(main.app),
    });
    cleanups.push(london.close);
    const id = await joinAndConnect(main, london, "London");
    await waitFor(() => (london.relayClient as any).sessionId !== null);
    sent.length = 0;
    await signIn(london, "Owner-of-london.example.com");
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toMatchObject({
      event: "sign_in",
      title: "[London] New sign-in to your dashboard",
      dashboardUrl: `https://${DOMAIN}/#servers/${id}/overview`,
    });
  });
});
