import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";

/**
 * Every route that answers without the owner's sign-in. Written out again on purpose, so that
 * nobody makes a route public by accident. Each must have its own protection.
 */
const PUBLIC_ROUTES = [
  "GET /api/health",
  "GET /api/auth/session",
  "POST /api/auth/login",
  "POST /api/auth/login/verify-2fa",
  "POST /api/auth/logout",
  "POST /api/setup/claim",
  "GET /api/setup/link",
  "POST /api/setup/join",
  "POST /api/setup/join/status",
  "POST /api/webhooks/github/:slug",
  "POST /api/webhooks/servers/:serverId/github/:slug",
  "POST /api/fleet/ingress/pair-hello",
  "POST /api/fleet/ingress/pair-activate",
  "POST /api/fleet/ingress/report",
  "POST /api/fleet/ingress/poll-proposals",
  "POST /api/fleet/ingress/confirm-proposal",
  "POST /api/fleet/ingress/proposal-status",
  "POST /api/fleet/ingress/rotate-key",
  "POST /api/fleet/ingress/relay-open",
  "POST /api/fleet/ingress/relay-poll",
  "POST /api/fleet/ingress/relay-respond",
  "POST /api/fleet/ingress/relay-event",
  "GET /api/fleet/ingress/relay-screen",
].sort();

const REFUSED = { error: "Authentication required." };

describe("sign-in for /api/*", () => {
  let tmp: string;
  let store: RegistryStore;
  let built: ReturnType<typeof createVpsAgentApp>;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-default-deny-"));
    store = new RegistryStore(":memory:");
    store.updateSetupState({ claimed: true });
    built = createVpsAgentApp({
      store,
      bridge: { health: async () => ({ ok: true, service: "mock-bridge" }) } as unknown as RuntimeBridge,
      appsRoot: tmp,
      sessionSecret: "default-deny-test-session-secret",
    });
  });
  afterEach(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const request = (method: string, url: string, headers: Record<string, string> = {}) =>
    built.app.request(`http://localhost${url}`, {
      method,
      headers: { ...(method === "GET" ? {} : { "content-type": "application/json" }), ...headers },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
  const isRefused = async (res: Response) =>
    res.status === 401 && JSON.stringify(await res.json()) === JSON.stringify(REFUSED);

  it("refuses a new route that nobody put on the public list", async () => {
    built.app.get("/api/brand-new", (c) => c.json({ secret: true }));

    const signedOut = await request("GET", "/api/brand-new");
    expect(signedOut.status).toBe(401);
    expect(await signedOut.json()).toEqual(REFUSED);

    const signedIn = await request("GET", "/api/brand-new", {
      cookie: `vpsagent_session=${built.sessions.createSessionToken()}`,
    });
    expect(signedIn.status).toBe(200);
  });

  it("answers only the known public routes without sign-in", async () => {
    const routes = new Set(
      built.app.routes
        .filter((route) => route.method !== "ALL" && route.path.startsWith("/api/"))
        .map((route) => `${route.method} ${route.path}`),
    );
    expect(routes.size).toBeGreaterThan(100);

    const answered: string[] = [];
    for (const route of routes) {
      const [method, pattern] = route.split(" ") as [string, string];
      const url = pattern.replace(/:\w+/g, "example").replace("*", "apps");
      if (!(await isRefused(await request(method, url)))) answered.push(route);
    }
    expect(answered.sort()).toEqual(PUBLIC_ROUTES);
  });

  it.each([
    "/api/does-not-exist",
    "/api/health/more",
    "/api/healthy",
    "/api/auth/login/other",
    "/api/setup/join/other",
    "/api/setup/domain",
    "/api/webhooks",
    "/api/webhooks-other",
    "/api/fleet/ingress",
    "/api/webhooks/../overview",
    "/api/webhooks/%2e%2e/overview",
    "/API/overview/../../api/overview",
  ])("does not let %s through as a public path", async (url) => {
    expect(await isRefused(await request("GET", url))).toBe(true);
  });
});
