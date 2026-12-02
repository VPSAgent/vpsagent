import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";

describe("approval expiry over the dashboard API", () => {
  it("returns a clear 409 (not a server error) when approving or rejecting an expired request", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-expiry-"));
    const store = new RegistryStore(":memory:");
    const bridge = {
      async health() {
        return { ok: true, service: "mock-bridge" };
      },
    } as unknown as RuntimeBridge;
    const claimToken = "expiry-claim-token";
    const { app } = createVpsAgentApp({
      store,
      bridge,
      appsRoot: tmp,
      sessionSecret: "expiry-session-secret-32-bytes-ok",
      claimToken,
      trustProxy: true,
      isLocalListener: false,
      defaultPeerIp: "172.18.0.2",
    });

    try {
      const claimRes = await app.request("https://vps.example.com/api/setup/claim", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ claimToken, passphrase: "initial-password-2026" }),
      });
      expect(claimRes.status).toBe(200);
      const cookie = claimRes.headers.get("set-cookie")!.split(";")[0]!;
      store.updateSetupState({
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });

      const req = store.createApproval({
        action: "delete_app",
        targetSlug: "demo",
        summary: "Delete demo",
        payload: {},
        requestedBy: "Cursor",
        tokenScope: "approval-required",
      });
      store.expireStaleApprovals(new Date(Date.now() + 25 * 60 * 60 * 1000));

      for (const decision of ["approve", "reject"]) {
        const res = await app.request(
          `https://vps.example.com/api/approvals/${req.id}/${decision}`,
          {
            method: "POST",
            headers: {
              cookie,
              host: "vps.example.com",
              "x-forwarded-proto": "https",
              origin: "https://vps.example.com",
              "sec-fetch-site": "same-origin",
              "content-type": "application/json",
            },
            body: "{}",
          },
        );
        expect(res.status).toBe(409);
        const body = (await res.json()) as { error: string };
        expect(body.error).toMatch(/expired/);
      }
      expect(store.getApproval(req.id)?.status).toBe("rejected");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
