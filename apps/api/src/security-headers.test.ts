import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { createVpsAgentApp, DASHBOARD_CSP } from "./app.js";

describe("dashboard security headers", () => {
  it("sends CSP and browser hardening headers, and HSTS only over HTTPS", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-headers-"));
    const store = new RegistryStore(":memory:");
    const bridge = {
      async health() {
        return { ok: true, service: "mock-bridge" };
      },
    } as unknown as RuntimeBridge;
    const { app } = createVpsAgentApp({
      store,
      bridge,
      appsRoot: tmp,
      sessionSecret: "headers-test-session-secret",
    });

    try {
      const plain = await app.request("http://localhost/api/health");
      expect(plain.headers.get("content-security-policy")).toBe(DASHBOARD_CSP);
      expect(DASHBOARD_CSP).toContain("script-src 'self'");
      expect(DASHBOARD_CSP).toContain("frame-ancestors 'none'");
      expect(plain.headers.get("x-frame-options")).toBe("DENY");
      expect(plain.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(plain.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(plain.headers.get("permissions-policy")).toContain("camera=()");
      expect(plain.headers.get("strict-transport-security")).toBeNull();

      const secure = await app.request("http://localhost/api/health", {
        headers: { "x-forwarded-proto": "https" },
      });
      expect(secure.headers.get("strict-transport-security")).toBe(
        "max-age=31536000",
      );

      // Malformed percent-encoding in cookies must never crash auth/session handlers
      store.updateSetupState({ claimed: true });
      const badCookieSession = await app.request("http://localhost/api/auth/session", {
        headers: { cookie: "vpsagent_session=%E0%A4%A; __proto__=1; other=%ZZ" },
      });
      expect(badCookieSession.status).toBe(200);
      expect(((await badCookieSession.json()) as { authenticated: boolean }).authenticated).toBe(
        false,
      );

      const badCookieAuthed = await app.request("http://localhost/api/overview", {
        headers: { cookie: "vpsagent_session=%E0%A4%A" },
      });
      expect(badCookieAuthed.status).toBe(401);
    } finally {
      store.close?.();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores spoofed X-Forwarded-For for rate-limit client keys when trustProxy is false", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-xff-"));
    const store = new RegistryStore(":memory:");
    const bridge = {
      async health() {
        return { ok: true, service: "mock-bridge" };
      },
    } as unknown as RuntimeBridge;
    const { app } = createVpsAgentApp({
      store,
      bridge,
      appsRoot: tmp,
      sessionSecret: "xff-test-session-secret",
      trustProxy: false,
      defaultPeerIp: "198.51.100.77",
    });

    try {
      store.setAdminPassphrase("correct-password-123");
      store.updateSetupState({ claimed: true });
      // Send 10 failed logins with different spoofed X-Forwarded-For headers; 11th must hit 429.
      for (let i = 0; i < 10; i += 1) {
        const res = await app.request("https://localhost/api/auth/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `203.0.113.${i + 1}`,
          },
          body: JSON.stringify({ passphrase: "wrong-password" }),
        });
        expect(res.status).toBe(401);
      }
      const blocked = await app.request("https://localhost/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.250",
        },
        body: JSON.stringify({ passphrase: "wrong-password" }),
      });
      expect(blocked.status).toBe(429);
    } finally {
      store.close?.();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
