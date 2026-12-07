import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";

function createTestHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-limits-"));
  const store = new RegistryStore(":memory:");
  const bridge = {
    async health() {
      return { ok: true, service: "mock-bridge" };
    },
  } as unknown as RuntimeBridge;
  const claimToken = "limits-claim-token";
  const { app } = createVpsAgentApp({
    store,
    bridge,
    appsRoot: tmp,
    sessionSecret: "limits-session-secret-32-bytes-ok",
    claimToken,
    trustProxy: true,
    isLocalListener: false,
    defaultPeerIp: "172.18.0.2",
  });
  store.updateSetupState({
    domain: "vps.example.com",
    httpsActive: true,
    tlsStatus: "active",
  });
  return { tmp, store, app, claimToken };
}

describe("Fix 5: request body limits and async scrypt password checks", () => {
  it("returns 413 for oversized payloads on /api/auth/login, /api/setup/claim, /mcp, and /api/*", async () => {
    const { tmp, store, app, claimToken } = createTestHarness();
    try {
      const oversizedAuth = JSON.stringify({
        claimToken,
        passphrase: "a".repeat(20 * 1024),
      });

      const claimRes = await app.request(
        "https://vps.example.com/api/setup/claim",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
          body: oversizedAuth,
        },
      );
      expect(claimRes.status).toBe(413);
      const claimBody = (await claimRes.json()) as { error: string };
      expect(claimBody.error).toMatch(/too large/i);

      const loginRes = await app.request(
        "https://vps.example.com/api/auth/login",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({ passphrase: "b".repeat(20 * 1024) }),
        },
      );
      expect(loginRes.status).toBe(413);

      // Normal claim + login still work fine
      const okClaim = await app.request(
        "https://vps.example.com/api/setup/claim",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({
            claimToken,
            passphrase: "valid-owner-password-2026",
          }),
        },
      );
      expect(okClaim.status).toBe(200);
      const cookie = okClaim.headers.get("set-cookie")!.split(";")[0]!;

      // Oversized (>1 MB) /mcp request returns 413
      const { rawToken } = store.createMcpToken({
        name: "Big Body",
        scope: "read-only",
      });
      const bigMcp = await app.request("https://vps.example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawToken}`,
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          pad: "x".repeat(1024 * 1024 + 4096),
        }),
      });
      expect(bigMcp.status).toBe(413);

      // Oversized (>1 MB) /api/* request returns 413
      const bigApi = await app.request("https://vps.example.com/api/apps", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
          origin: "https://vps.example.com",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ pad: "y".repeat(1024 * 1024 + 4096) }),
      });
      expect(bigApi.status).toBe(413);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("interoperates seamlessly between sync and async scrypt password hashing/verification", async () => {
    const store = new RegistryStore(":memory:");
    try {
      await store.setAdminPassphraseAsync("async-secret-pass-2026");
      expect(store.verifyAdminPassphrase("async-secret-pass-2026")).toBe(true);
      expect(await store.verifyAdminPassphraseAsync("async-secret-pass-2026")).toBe(
        true,
      );
      expect(await store.verifyAdminPassphraseAsync("wrong-password-2026")).toBe(
        false,
      );

      store.setAdminPassphrase("sync-secret-pass-2026");
      expect(await store.verifyAdminPassphraseAsync("sync-secret-pass-2026")).toBe(
        true,
      );
      expect(store.verifyAdminPassphrase("sync-secret-pass-2026")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("blocks concurrent first-time claims, rejects old-password logins racing with password rotation, and caps in-flight login bursts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-auth-race-"));
    const store = new RegistryStore(":memory:");
    try {
      const claimToken = "single-use-race-claim-token";
      const { app } = createVpsAgentApp({
        store,
        bridge: {
          async health() {
            return { ok: true, service: "mock-bridge" };
          },
        } as unknown as RuntimeBridge,
        appsRoot: tmp,
        sessionSecret: "race-session-secret-32-bytes-ok!",
        claimToken,
        trustProxy: true,
        isLocalListener: false,
        defaultPeerIp: "172.18.0.2",
      });

      // 1. Overlapping first-time claims: only ONE may succeed (200); the other must get 409
      const [c1, c2] = await Promise.all([
        app.request("https://vps.example.com/api/setup/claim", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({
            claimToken,
            passphrase: "first-owner-password-2026",
          }),
        }),
        app.request("https://vps.example.com/api/setup/claim", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({
            claimToken,
            passphrase: "second-attacker-password-2026",
          }),
        }),
      ]);
      expect([c1.status, c2.status].sort()).toEqual([200, 409]);
      expect(store.verifyAdminPassphrase("first-owner-password-2026")).toBe(true);
      expect(store.verifyAdminPassphrase("second-attacker-password-2026")).toBe(
        false,
      );

      // 2. Old-password login racing with password rotation must NEVER receive a valid session
      const loginPromise = app.request("https://vps.example.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
          "x-forwarded-for": "203.0.113.50",
        },
        body: JSON.stringify({ passphrase: "first-owner-password-2026" }),
      });
      // Immediately rotate the password while the async login scrypt is in flight
      store.setAdminPassphrase("rotated-new-password-2026");
      store.bumpSessionVersion();
      const racedLogin = await loginPromise;
      expect(racedLogin.status).toBe(401);
      expect(racedLogin.headers.get("set-cookie")).toBeNull();

      // 3. Burst of concurrent wrong-password logins from one client is capped at MAX_FAILED_LOGINS (10)
      const burst = await Promise.all(
        Array.from({ length: 15 }, () =>
          app.request("https://vps.example.com/api/auth/login", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              host: "vps.example.com",
              "x-forwarded-proto": "https",
              "x-forwarded-for": "203.0.113.99",
            },
            body: JSON.stringify({ passphrase: "wrong-guess-password-2026" }),
          }),
        ),
      );
      const statuses = burst.map((r) => r.status);
      const authAttempts = statuses.filter((s) => s === 401).length;
      const rateLimited = statuses.filter((s) => s === 429).length;
      expect(authAttempts).toBeLessThanOrEqual(10);
      expect(rateLimited).toBeGreaterThanOrEqual(5);
      expect(authAttempts + rateLimited).toBe(15);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
