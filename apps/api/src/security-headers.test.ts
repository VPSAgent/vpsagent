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
      expect(plain.headers.get("permissions-policy")).toContain("camera=()");
      expect(plain.headers.get("strict-transport-security")).toBeNull();

      const secure = await app.request("http://localhost/api/health", {
        headers: { "x-forwarded-proto": "https" },
      });
      expect(secure.headers.get("strict-transport-security")).toBe(
        "max-age=31536000",
      );
    } finally {
      store.close?.();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
