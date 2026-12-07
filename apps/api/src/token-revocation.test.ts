import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_TOKEN_REVOKED_NOTE,
  ApprovalTokenRevokedError,
  RegistryStore,
  type RuntimeBridge,
  type RuntimeCommandResult,
} from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";

function createTestHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-revoke-"));
  const store = new RegistryStore(":memory:", {
    encryptionSecret: "revoke-test-encryption-secret",
  });
  const ranCommands: string[] = [];
  const bridge = {
    async health() {
      return { ok: true, service: "mock-bridge", hostAdminEnabled: true };
    },
    async runHostCommand(input: { command: string }): Promise<RuntimeCommandResult> {
      ranCommands.push(input.command);
      return {
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        durationMs: 1,
        truncated: false,
      };
    },
  } as unknown as RuntimeBridge;

  const claimToken = "revoke-claim-token";
  const { app, executor } = createVpsAgentApp({
    store,
    bridge,
    appsRoot: tmp,
    sessionSecret: "revoke-session-secret-32-bytes-ok",
    claimToken,
    trustProxy: true,
    isLocalListener: false,
    defaultPeerIp: "172.18.0.2",
  });

  return { tmp, store, app, executor, claimToken, ranCommands };
}

async function claimOwner(
  app: ReturnType<typeof createVpsAgentApp>["app"],
  store: RegistryStore,
  claimToken: string,
): Promise<string> {
  const res = await app.request("https://vps.example.com/api/setup/claim", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "vps.example.com",
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify({ claimToken, passphrase: "owner-password-2026" }),
  });
  expect(res.status).toBe(200);
  store.updateSetupState({
    domain: "vps.example.com",
    httpsActive: true,
    tlsStatus: "active",
  });
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

describe("Fix 3: pass revocation cancels pending approvals & risk levels", () => {
  it("cancels pending approvals, drops sealed payloads, logs audit, and returns 409 on approve when a pass is revoked", async () => {
    const { tmp, store, app, claimToken, ranCommands } = createTestHarness();
    try {
      const cookie = await claimOwner(app, store, claimToken);
      const tokenA = store.createMcpToken({
        name: "Pass A",
        scope: "approval-required",
      });
      const tokenB = store.createMcpToken({
        name: "Pass B",
        scope: "approval-required",
      });

      const reqA = store.createApproval({
        action: "run_host_command",
        targetSlug: null,
        summary: "Run echo A",
        payload: { command: "echo A" },
        executionPayload: { command: "echo A" },
        requestedBy: tokenA.record.name,
        tokenId: tokenA.record.id,
        tokenScope: "approval-required",
        riskLevel: "high",
      });
      const reqB = store.createApproval({
        action: "run_host_command",
        targetSlug: null,
        summary: "Run echo B",
        payload: { command: "echo B" },
        executionPayload: { command: "echo B" },
        requestedBy: tokenB.record.name,
        tokenId: tokenB.record.id,
        tokenScope: "approval-required",
        riskLevel: "high",
      });

      // Revoke Pass A via HTTP API
      const revokeRes = await app.request(
        `https://vps.example.com/api/mcp/tokens/${tokenA.record.id}`,
        {
          method: "DELETE",
          headers: {
            cookie,
            host: "vps.example.com",
            "x-forwarded-proto": "https",
            origin: "https://vps.example.com",
            "sec-fetch-site": "same-origin",
          },
        },
      );
      expect(revokeRes.status).toBe(200);

      // Pass A's pending request is now rejected with revocation note & sealed payload deleted
      const updatedA = store.getApproval(reqA.id)!;
      expect(updatedA.status).toBe("rejected");
      expect(updatedA.decisionNote).toBe(APPROVAL_TOKEN_REVOKED_NOTE);
      expect(store.consumeApprovalExecutionPayload(reqA.id)).toBeNull();

      // Audit recorded
      const audits = store.listAuditEvents({ limit: 20 });
      expect(
        audits.some(
          (e) =>
            e.action === "approval.cancelled_token_revoked" &&
            e.actorTokenId === tokenA.record.id,
        ),
      ).toBe(true);

      // Pass B's pending request is unaffected
      expect(store.getApproval(reqB.id)?.status).toBe("pending");

      // Approving Pass A's cancelled request returns 409 and does NOT run
      const approveRes = await app.request(
        `https://vps.example.com/api/approvals/${reqA.id}/approve`,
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
      expect(approveRes.status).toBe(409);
      const approveBody = (await approveRes.json()) as { error: string };
      expect(approveBody.error).toMatch(/revoked/i);
      expect(ranCommands).toHaveLength(0);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses approving or executing approvals tied to a missing or newly revoked pass", async () => {
    const { tmp, store, app, executor, claimToken, ranCommands } =
      createTestHarness();
    try {
      const cookie = await claimOwner(app, store, claimToken);

      // Case 1: approval points to a missing tokenId
      const missingTokReq = store.createApproval({
        action: "run_host_command",
        targetSlug: null,
        summary: "Orphan request",
        payload: { command: "echo orphan" },
        executionPayload: { command: "echo orphan" },
        requestedBy: "Ghost",
        tokenId: "mcp_does_not_exist",
        tokenScope: "approval-required",
        riskLevel: "high",
      });
      const missingRes = await app.request(
        `https://vps.example.com/api/approvals/${missingTokReq.id}/approve`,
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
      expect(missingRes.status).toBe(409);
      expect(ranCommands).toHaveLength(0);

      // Case 2: pass is revoked right between decideApproval and executeApprovedRequest
      const tok = store.createMcpToken({
        name: "Race Pass",
        scope: "approval-required",
      });
      const raceReq = store.createApproval({
        action: "run_host_command",
        targetSlug: null,
        summary: "Race request",
        payload: { command: "echo race" },
        executionPayload: { command: "echo race" },
        requestedBy: tok.record.name,
        tokenId: tok.record.id,
        tokenScope: "approval-required",
        riskLevel: "high",
      });
      store.decideApproval(raceReq.id, "approved", "owner");
      store.revokeMcpToken(tok.record.id);

      await expect(
        executor.executeApprovedRequest(raceReq.id),
      ).rejects.toBeInstanceOf(ApprovalTokenRevokedError);
      expect(ranCommands).toHaveLength(0);
      expect(store.getApproval(raceReq.id)?.status).toBe("failed");
      expect(store.consumeApprovalExecutionPayload(raceReq.id)).toBeNull();
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("logs host-admin and auto-approve pass creation as high risk", async () => {
    const { tmp, store, app, claimToken } = createTestHarness();
    try {
      const cookie = await claimOwner(app, store, claimToken);

      for (const [scope, expectedRisk] of [
        ["host-admin", "high"],
        ["auto-approve", "high"],
        ["approval-required", "medium"],
      ] as const) {
        const res = await app.request("https://vps.example.com/api/mcp/tokens", {
          method: "POST",
          headers: {
            cookie,
            host: "vps.example.com",
            "x-forwarded-proto": "https",
            origin: "https://vps.example.com",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: `Pass-${scope}`, scope }),
        });
        expect(res.status).toBe(201);
        const created = (await res.json()) as { token: { id: string } };
        const event = store
          .listAuditEvents({ limit: 20 })
          .find(
            (e) =>
              e.action === "mcp.token_created" &&
              e.actorTokenId === created.token.id,
          );
        expect(event?.riskLevel).toBe(expectedRisk);
      }
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("blocks an in-flight host-admin mutation if the pass is revoked while isHostAdminEnabled is awaited", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-revoke-race-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "revoke-race-encryption-secret",
    });
    try {
      const ranCommands: string[] = [];
      let tokenIdToRevoke: string | null = null;
      const bridge = {
        async health() {
          if (tokenIdToRevoke) {
            store.revokeMcpToken(tokenIdToRevoke);
          }
          return { ok: true, service: "mock-bridge", hostAdminEnabled: true };
        },
        async runHostCommand(input: { command: string }): Promise<RuntimeCommandResult> {
          ranCommands.push(input.command);
          return {
            exitCode: 0,
            stdout: "should-not-run",
            stderr: "",
            durationMs: 1,
            truncated: false,
          };
        },
      } as unknown as RuntimeBridge;

      const { app } = createVpsAgentApp({
        store,
        bridge,
        appsRoot: tmp,
        sessionSecret: "revoke-race-session-secret-32-ok",
        claimToken: "revoke-race-claim",
        trustProxy: true,
        isLocalListener: false,
        defaultPeerIp: "172.18.0.2",
      });
      store.updateSetupState({
        claimed: true,
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });

      const { record, rawToken } = store.createMcpToken({
        name: "Revoked Mid-Flight",
        scope: "host-admin",
      });
      tokenIdToRevoke = record.id;

      const res = await app.request("https://vps.example.com/mcp", {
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
          method: "tools/call",
          params: {
            name: "run_host_command",
            arguments: { command: "echo should-not-run" },
          },
        }),
      });
      expect(res.status).toBe(200);
      const rpc = (await res.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(rpc.result.isError).toBe(true);
      expect(rpc.result.content[0]?.text).toMatch(/revoked/i);
      expect(ranCommands).toHaveLength(0);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("blocks in-flight read_file and list_files if the AI pass is revoked while awaiting bridge health", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-file-revoke-race-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "file-revoke-race-secret",
    });
    try {
      let readCalls = 0;
      let listCalls = 0;
      let tokenIdToRevoke: string | null = null;
      const bridge = {
        async health() {
          if (tokenIdToRevoke) {
            store.revokeMcpToken(tokenIdToRevoke);
          }
          return {
            ok: true,
            service: "mock-bridge",
            hostAdminEnabled: false,
            appsRoot: tmp,
          };
        },
        async readHostFile() {
          readCalls += 1;
          return {
            path: `${tmp}/blog/index.html`,
            content: "secret",
            sizeBytes: 6,
            totalLines: 1,
            startLine: 1,
            endLine: 1,
            truncated: false,
          };
        },
        async listHostFiles() {
          listCalls += 1;
          return { path: `${tmp}/blog`, entries: [], truncated: false };
        },
      } as unknown as RuntimeBridge;

      const { app } = createVpsAgentApp({
        store,
        bridge,
        appsRoot: tmp,
        sessionSecret: "file-revoke-session-secret-32-ok",
        claimToken: "file-revoke-claim",
        trustProxy: true,
        isLocalListener: false,
        defaultPeerIp: "172.18.0.2",
      });
      store.updateSetupState({
        claimed: true,
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });

      const passRead = store.createMcpToken({
        name: "Revoked During Read",
        scope: "read-only",
        allowedSlugs: ["blog"],
      });
      tokenIdToRevoke = passRead.record.id;

      const readRes = await app.request("https://vps.example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${passRead.rawToken}`,
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "read_file",
            arguments: { path: `${tmp}/blog/index.html` },
          },
        }),
      });
      const readRpc = (await readRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(readRpc.result.isError).toBe(true);
      expect(readRpc.result.content[0]?.text).toMatch(/revoked/i);
      expect(readCalls).toBe(0);

      const passList = store.createMcpToken({
        name: "Revoked During List",
        scope: "read-only",
        allowedSlugs: ["blog"],
      });
      tokenIdToRevoke = passList.record.id;

      const listRes = await app.request("https://vps.example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${passList.rawToken}`,
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "list_files",
            arguments: { path: `${tmp}/blog` },
          },
        }),
      });
      const listRpc = (await listRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(listRpc.result.isError).toBe(true);
      expect(listRpc.result.content[0]?.text).toMatch(/revoked/i);
      expect(listCalls).toBe(0);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
