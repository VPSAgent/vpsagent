import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  RegistryStore,
  type RuntimeBridge,
  type RuntimeBuildGitInput,
} from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";

function createHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-approval-"));
  const store = new RegistryStore(path.join(tmp, "registry.db"), {
    encryptionSecret: "t3-approval-test-secret-32-bytes!",
  });
  const bridge = {
    async health() {
      return { ok: true, service: "mock-bridge", hostAdminEnabled: false };
    },
    async execInApp() {
      return { exitCode: 0, stdout: "0.1.17\n", stderr: "", durationMs: 1, truncated: false };
    },
    async buildGitImage(input: RuntimeBuildGitInput) {
      return {
        ok: true,
        slug: input.slug,
        image: `vpsagent-app-${input.slug}:latest`,
        commitSha: "abc1234",
        durationMs: 10,
        buildLogTail: ["built"],
        detectedRuntime: "dockerfile",
        usedAutoDockerfile: false,
        suggestedPort: 3773,
        envExampleKeys: [],
        previousImageSaved: false,
      };
    },
    async lifecycle(slug: string, action: string) {
      return { slug, status: action === "stop" ? "stopped" : "running" };
    },
    async waitForReadiness(slug: string) {
      return { ready: true, slug, status: "running", attempts: 1, elapsedMs: 1, httpProbe: null, reason: null };
    },
    async routeCaddy(input: { slug: string; domain: string | null }) {
      return { ok: true, slug: input.slug, domain: input.domain, routed: false };
    },
    async getStatuses(slugs: string[]) {
      return Object.fromEntries(slugs.map((s) => [s, "running" as const]));
    },
  } as unknown as RuntimeBridge;
  const claimToken = "t3-approval-claim-token";
  const { app } = createVpsAgentApp({
    store,
    bridge,
    appsRoot: tmp,
    sessionSecret: "t3-approval-session-secret-32-bytes",
    claimToken,
    trustProxy: true,
    isLocalListener: false,
    defaultPeerIp: "172.18.0.2",
    lookupFn: async () => [{ address: "140.82.121.4", family: 4 }],
  });
  return { tmp, store, app, claimToken };
}

type App = ReturnType<typeof createVpsAgentApp>["app"];

const ownerHeaders = (cookie: string) => ({
  cookie,
  host: "vps.example.com",
  "x-forwarded-proto": "https",
  origin: "https://vps.example.com",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
});

async function mcpCall(app: App, rawToken: string, name: string, args: Record<string, unknown>) {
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
      params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const rpc = (await res.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return { isError: Boolean(rpc.result.isError), text: rpc.result.content[0]?.text ?? "" };
}

describe("approval-required t3-code deploys", () => {
  it("returns the T3 follow-up steps from wait_for_approval once the owner approves", async () => {
    const { tmp, store, app, claimToken } = createHarness();
    try {
      const claimRes = await app.request("https://vps.example.com/api/setup/claim", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ claimToken, passphrase: "owner-test-password-2026" }),
      });
      expect(claimRes.status).toBe(200);
      store.updateSetupState({ domain: "vps.example.com", httpsActive: true, tlsStatus: "active" });
      const cookie = claimRes.headers.get("set-cookie")!.split(";")[0]!;
      const { rawToken } = store.createMcpToken({
        name: "Agent",
        scope: "approval-required",
      });

      const deployRes = await mcpCall(app, rawToken, "deploy_app", {
        template: "t3-code",
        slug: "t3",
      });
      const approvalId = /apr_[A-Za-z0-9_-]+|[0-9a-f-]{36}/.exec(deployRes.text)?.[0];
      expect(approvalId, deployRes.text).toBeTruthy();

      const pending = await mcpCall(app, rawToken, "wait_for_approval", {
        approvalId,
        timeoutSeconds: 1,
      });
      expect(pending.text).not.toContain("afterDeploySteps");

      const ownerRes = await app.request("https://vps.example.com/api/approvals", {
        headers: ownerHeaders(cookie),
      });
      const approvals = ((await ownerRes.json()) as {
        approvals: Array<{ id: string; executionReview?: { payloadSha256: string } }>;
      }).approvals;
      const sha = approvals.find((a) => a.id === approvalId)?.executionReview?.payloadSha256;
      const approveRes = await app.request(
        `https://vps.example.com/api/approvals/${approvalId}/approve`,
        {
          method: "POST",
          headers: ownerHeaders(cookie),
          body: JSON.stringify(sha ? { expectedPayloadSha256: sha } : {}),
        },
      );
      expect(approveRes.status).toBe(200);

      const done = await mcpCall(app, rawToken, "wait_for_approval", {
        approvalId,
        timeoutSeconds: 1,
      });
      expect(done.isError).toBe(false);
      const outcome = JSON.parse(done.text) as Record<string, unknown>;
      expect(outcome.afterDeploySteps).toEqual(expect.arrayContaining([expect.stringContaining("t3 connect")]));
      expect(outcome.pairingDashboardUrl).toBe("https://vps.example.com/#apps/t3/pairing");
      expect(String(outcome.nextStep)).toContain("succeeded");
      // Only links and instructions: no pairing credential reaches MCP.
      expect(done.text).not.toMatch(/#token=/);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
