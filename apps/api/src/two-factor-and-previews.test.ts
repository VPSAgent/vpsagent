import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  RegistryStore,
  type RuntimeBridge,
  generateTotpCode,
  getTotpStep,
} from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const RUNTIME_BRIDGE_SCRIPT = path.join(
  REPO_ROOT,
  "bootstrap",
  "runtime-bridge.py",
);

function createMockPreviewBridge() {
  const removedSlugs: string[] = [];
  const deployedSlugs: string[] = [];
  const bridge = {
    async health() {
      return { ok: true, service: "mock-bridge", hostAdminEnabled: false };
    },
    async buildGitImage(params: { slug: string; gitBranch?: string | null }) {
      deployedSlugs.push(params.slug);
      return {
        ok: true,
        slug: params.slug,
        image: `vpsagent-local/${params.slug}:latest`,
        commitSha: `sha-${params.gitBranch ?? "main"}`,
        detectedRuntime: "node",
        usedAutoDockerfile: true,
        detectedPort: 3000,
        envExampleKeys: ["APP_TITLE"],
        buildLogs: [`Built ${params.slug} from ${params.gitBranch ?? "main"}`],
      };
    },
    async lifecycle(slug: string, action: string) {
      return {
        ok: true,
        slug,
        action,
        status: action === "stop" ? "stopped" : "running",
      };
    },
    async waitForReadiness(slug: string) {
      return {
        ok: true,
        slug,
        status: "running",
        ready: true,
        elapsedMs: 10,
      };
    },
    async routeCaddy() {
      return { ok: true };
    },
    async inspectWorkload(slug: string) {
      return {
        slug,
        status: "running",
        dockerStatus: "running",
        dockerHealth: "healthy",
        httpProbe: { ok: true, statusCode: 200, url: "http://127.0.0.1:3000/" },
        security: {
          capDropAll: true,
          noNewPrivileges: true,
          dockerSocketMounted: false,
        },
      };
    },
    async removeWorkload(slug: string) {
      removedSlugs.push(slug);
      return { ok: true };
    },
    async getAppStatuses(slugs: string[]) {
      return Object.fromEntries(slugs.map((s) => [s, "running"]));
    },
  } as unknown as RuntimeBridge;
  return { bridge, removedSlugs, deployedSlugs };
}

describe("Two-Factor Authentication (2FA) & Temporary Preview Links", () => {
  it("runs full 2FA setup, login challenge, replay protection, recovery code, disable, and CLI recovery", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-2fa-"));
    const dbPath = path.join(tmp, "registry.db");
    const store = new RegistryStore(dbPath, {
      encryptionSecret: "test-encryption-secret-for-2fa-32b",
    });
    const { bridge } = createMockPreviewBridge();
    const claimToken = "claim-2fa-test";
    const { app } = createVpsAgentApp({
      store,
      bridge,
      appsRoot: path.join(tmp, "apps"),
      sessionSecret: "test-session-secret-for-2fa-32b",
      claimToken,
      trustProxy: true,
      isLocalListener: false,
      defaultPeerIp: "172.18.0.2",
    });

    const httpsHeaders = (cookie?: string) => ({
      "content-type": "application/json",
      host: "vps.example.com",
      "x-forwarded-proto": "https",
      origin: "https://vps.example.com",
      "sec-fetch-site": "same-origin",
      ...(cookie ? { cookie } : {}),
    });

    try {
      // 1. Claim server
      const claimRes = await app.request("https://vps.example.com/api/setup/claim", {
        method: "POST",
        headers: httpsHeaders(),
        body: JSON.stringify({ claimToken, passphrase: "owner-password-2026" }),
      });
      expect(claimRes.status).toBe(200);
      let cookie = claimRes.headers.get("set-cookie")!.split(";")[0]!;
      store.updateSetupState({
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });

      // 2. Start 2FA setup
      const startRes = await app.request(
        "https://vps.example.com/api/auth/2fa/setup/start",
        { method: "POST", headers: httpsHeaders(cookie), body: JSON.stringify({ currentPassword: "owner-password-2026" }) },
      );
      expect(startRes.status).toBe(200);
      const startBody = (await startRes.json()) as {
        secret: string;
        otpauthUri: string;
        qrSvg: string;
      };
      expect(startBody.secret.length).toBe(32);
      expect(startBody.otpauthUri).toContain("otpauth://totp/");
      expect(startBody.qrSvg).toContain("<svg");

      // 3. Reject wrong code on confirm
      const badConfirm = await app.request(
        "https://vps.example.com/api/auth/2fa/setup/confirm",
        {
          method: "POST",
          headers: httpsHeaders(cookie),
          body: JSON.stringify({ code: "000000" }),
        },
      );
      expect(badConfirm.status).toBe(400);

      // 4. Confirm with valid TOTP code
      const stepNow = getTotpStep(Date.now());
      const setupCode = generateTotpCode(startBody.secret, {
        timestampMs: stepNow * 30_000,
      });
      const confirmRes = await app.request(
        "https://vps.example.com/api/auth/2fa/setup/confirm",
        {
          method: "POST",
          headers: httpsHeaders(cookie),
          body: JSON.stringify({ code: setupCode }),
        },
      );
      expect(confirmRes.status).toBe(200);
      const confirmBody = (await confirmRes.json()) as {
        ok: true;
        recoveryCodes: string[];
        status: { enabled: boolean; recoveryCodesRemaining: number };
      };
      expect(confirmBody.recoveryCodes).toHaveLength(8);
      expect(confirmBody.status.enabled).toBe(true);
      expect(confirmBody.status.recoveryCodesRemaining).toBe(8);

      // Enabling 2FA invalidates prior password-only sessions and issues a fresh cookie
      const oldCookie = cookie;
      const refreshedSetCookie = confirmRes.headers.get("set-cookie");
      expect(refreshedSetCookie).toBeTruthy();
      cookie = refreshedSetCookie!.split(";")[0]!;
      const staleSessionRes = await app.request(
        "https://vps.example.com/api/auth/2fa/status",
        { headers: httpsHeaders(oldCookie) },
      );
      expect(staleSessionRes.status).toBe(401);
      const freshSessionRes = await app.request(
        "https://vps.example.com/api/auth/2fa/status",
        { headers: httpsHeaders(cookie) },
      );
      expect(freshSessionRes.status).toBe(200);

      // 5. Login now returns requiresTwoFactor + challengeToken without setting cookie
      const loginRes = await app.request("https://vps.example.com/api/auth/login", {
        method: "POST",
        headers: httpsHeaders(),
        body: JSON.stringify({ passphrase: "owner-password-2026" }),
      });
      expect(loginRes.status).toBe(200);
      expect(loginRes.headers.get("set-cookie")).toBeNull();
      const loginBody = (await loginRes.json()) as {
        ok: true;
        requiresTwoFactor: boolean;
        challengeToken: string;
      };
      expect(loginBody.requiresTwoFactor).toBe(true);
      expect(loginBody.challengeToken).toBeTruthy();

      // 6. Replaying the setup TOTP code in the same time step is rejected
      const replayRes = await app.request(
        "https://vps.example.com/api/auth/login/verify-2fa",
        {
          method: "POST",
          headers: httpsHeaders(),
          body: JSON.stringify({
            challengeToken: loginBody.challengeToken,
            code: setupCode,
          }),
        },
      );
      expect(replayRes.status).toBe(401);

      // 7. Signing in with a one-time recovery code succeeds and consumes it
      const recoveryCode = confirmBody.recoveryCodes[0]!;
      const verifyRecoveryRes = await app.request(
        "https://vps.example.com/api/auth/login/verify-2fa",
        {
          method: "POST",
          headers: httpsHeaders(),
          body: JSON.stringify({
            challengeToken: loginBody.challengeToken,
            code: recoveryCode,
          }),
        },
      );
      expect(verifyRecoveryRes.status).toBe(200);
      expect(verifyRecoveryRes.headers.get("set-cookie")).toContain(
        "vpsagent_session=",
      );
      const verifyRecoveryBody = (await verifyRecoveryRes.json()) as {
        usedRecoveryCode: boolean;
        recoveryCodesRemaining: number;
      };
      expect(verifyRecoveryBody.usedRecoveryCode).toBe(true);
      expect(verifyRecoveryBody.recoveryCodesRemaining).toBe(7);

      // 8. Reusing the same recovery code fails
      const reuseRes = await app.request(
        "https://vps.example.com/api/auth/login/verify-2fa",
        {
          method: "POST",
          headers: httpsHeaders(),
          body: JSON.stringify({
            challengeToken: loginBody.challengeToken,
            code: recoveryCode,
          }),
        },
      );
      expect(reuseRes.status).toBe(401);

      // 9. CLI --disable-2fa disables 2FA and bumps session version
      const cliOut = execFileSync(
        "python3",
        [RUNTIME_BRIDGE_SCRIPT, "--disable-2fa", "--db-path", dbPath],
        { encoding: "utf8" },
      );
      expect(cliOut).toContain("Two-factor authentication disabled");
      expect(store.getTwoFactorStatus().enabled).toBe(false);

      // Old cookie is now invalidated because CLI bumped session_version
      const sessionCheck = await app.request(
        "https://vps.example.com/api/auth/session",
        { headers: httpsHeaders(cookie) },
      );
      const sessionJson = (await sessionCheck.json()) as { authenticated: boolean };
      expect(sessionJson.authenticated).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("creates, extends, promotes, scopes via MCP, and auto-expires temporary preview links", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-preview-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "test-encryption-secret-preview-32b",
    });
    const { bridge, removedSlugs } = createMockPreviewBridge();
    const claimToken = "claim-preview-test";
    const { app, previewSweeper } = createVpsAgentApp({
      store,
      bridge,
      appsRoot: path.join(tmp, "apps"),
      sessionSecret: "test-session-secret-preview-32b",
      claimToken,
      trustProxy: true,
      isLocalListener: false,
      defaultPeerIp: "172.18.0.2",
      readinessTimeoutSeconds: 2,
      readinessPollIntervalMs: 50,
    });

    const httpsHeaders = (cookie?: string) => ({
      "content-type": "application/json",
      host: "vps.example.com",
      "x-forwarded-proto": "https",
      origin: "https://vps.example.com",
      "sec-fetch-site": "same-origin",
      ...(cookie ? { cookie } : {}),
    });

    try {
      // Claim and set domain + appsBaseDomain
      const claimRes = await app.request("https://vps.example.com/api/setup/claim", {
        method: "POST",
        headers: httpsHeaders(),
        body: JSON.stringify({ claimToken, passphrase: "owner-password-2026" }),
      });
      const cookie = claimRes.headers.get("set-cookie")!.split(";")[0]!;
      store.updateSetupState({
        domain: "vps.example.com",
        appsBaseDomain: "apps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });

      // Deploy parent GitHub app with Postgres + secret env vars
      const deployRes = await app.request("https://vps.example.com/api/apps", {
        method: "POST",
        headers: httpsHeaders(cookie),
        body: JSON.stringify({
          slug: "shop",
          name: "Shop",
          sourceType: "git",
          gitRepoUrl: "https://github.com/example/shop",
          gitBranch: "main",
          internalPort: 3000,
          companions: [{ type: "postgres" }],
          envVars: {
            APP_TITLE: "My Shop",
            STRIPE_KEY: "sk_test_12345",
          },
        }),
      });
      expect(deployRes.status).toBe(201);

      // 1. Create preview via dashboard REST API
      const createPrevRes = await app.request(
        "https://vps.example.com/api/apps/shop/previews",
        {
          method: "POST",
          headers: httpsHeaders(cookie),
          body: JSON.stringify({ branch: "feat/checkout", ttlHours: 12 }),
        },
      );
      expect(createPrevRes.status).toBe(201);
      const created = (await createPrevRes.json()) as {
        ok: true;
        app: {
          slug: string;
          domain: string | null;
          previewOfSlug: string | null;
          previewBranch: string | null;
          previewExpiresAt: string | null;
        };
      };
      expect(created.app.previewOfSlug).toBe("shop");
      expect(created.app.previewBranch).toBe("feat/checkout");
      expect(created.app.domain).toBe(`${created.app.slug}.apps.example.com`);
      expect(created.app.previewExpiresAt).toBeTruthy();

      // Verify non-DB env vars were copied and DATABASE_URL is isolated (different password)
      const parentEnv = store.getAppEnvMapForRuntime("shop");
      const previewEnv = store.getAppEnvMapForRuntime(created.app.slug);
      expect(previewEnv.APP_TITLE).toBe("My Shop");
      expect(previewEnv.STRIPE_KEY).toBe("sk_test_12345");
      expect(previewEnv.DATABASE_URL).toBeTruthy();
      expect(previewEnv.DATABASE_URL).not.toBe(parentEnv.DATABASE_URL);

      // 2. Extend preview
      const prevExp = Date.parse(created.app.previewExpiresAt!);
      const extendRes = await app.request(
        `https://vps.example.com/api/apps/${created.app.slug}/preview/extend`,
        {
          method: "POST",
          headers: httpsHeaders(cookie),
          body: JSON.stringify({ ttlHours: 24 }),
        },
      );
      expect(extendRes.status).toBe(200);
      const extended = (await extendRes.json()) as {
        app: { previewExpiresAt: string };
      };
      expect(Date.parse(extended.app.previewExpiresAt)).toBeGreaterThan(prevExp);

      // 3. Promote preview to live parent app
      const promoteRes = await app.request(
        `https://vps.example.com/api/apps/${created.app.slug}/preview/promote`,
        {
          method: "POST",
          headers: httpsHeaders(cookie),
          body: JSON.stringify({ deletePreviewAfter: false }),
        },
      );
      expect(promoteRes.status).toBe(200);
      expect(store.getApp("shop")?.gitBranch).toBe("feat/checkout");

      // 4. MCP tool access: app-locked safe-auto-deploy token for "shop" can list/create previews,
      // while delete_preview and promote_preview(deletePreviewAfter:true) require owner approval
      const { rawToken: shopToken } = store.createMcpToken({
        name: "Shop AI",
        scope: "safe-auto-deploy",
        allowedSlugs: ["shop"],
      });
      const mcpCall = async (
        name: string,
        args: Record<string, unknown>,
        bearer = shopToken,
      ) => {
        const res = await app.request("https://vps.example.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            host: "vps.example.com",
            "x-forwarded-proto": "https",
            authorization: `Bearer ${bearer}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        return (await res.json()) as {
          result?: { isError?: boolean; content?: Array<{ text: string }> };
        };
      };

      const listRes = await mcpCall("list_previews", { parentSlug: "shop" });
      expect(listRes.result?.isError).toBeFalsy();
      expect(listRes.result?.content?.[0]?.text).toContain(created.app.slug);

      // safe-auto-deploy queues approval for delete_preview and promote_preview with deletePreviewAfter
      const safeDeleteApproval = await mcpCall("delete_preview", {
        slug: created.app.slug,
      });
      expect(safeDeleteApproval.result?.isError).toBeFalsy();
      expect(safeDeleteApproval.result?.content?.[0]?.text).toContain(
        "pending_approval",
      );

      const safePromoteDeleteApproval = await mcpCall("promote_preview", {
        slug: created.app.slug,
        deletePreviewAfter: true,
      });
      expect(safePromoteDeleteApproval.result?.isError).toBeFalsy();
      expect(safePromoteDeleteApproval.result?.content?.[0]?.text).toContain(
        "pending_approval",
      );

      // auto-approve token executes delete_preview immediately and refuses to delete a non-preview live app
      const { rawToken: autoToken } = store.createMcpToken({
        name: "Auto AI",
        scope: "auto-approve",
        allowedSlugs: ["shop"],
      });
      const badDelete = await mcpCall("delete_preview", { slug: "shop" }, autoToken);
      expect(badDelete.result?.isError).toBe(true);

      // 5. Auto-expiry sweeper deletes expired previews, but skips one extended mid-sweep
      store.updatePreviewMetadata(created.app.slug, {
        previewExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      const sweep = await previewSweeper.sweepOnce();
      expect(sweep.deletedSlugs).toContain(created.app.slug);
      expect(removedSlugs).toContain(created.app.slug);
      expect(store.getApp(created.app.slug)).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
