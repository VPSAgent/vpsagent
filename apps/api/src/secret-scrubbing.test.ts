import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";

describe("Fix 6: app-scoped value-based secret scrubbing across MCP & dashboard", () => {
  it("scrubs app secret env values and companion passwords from logs, exec_in_app, inspect, and deployment build logs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-scrub-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "scrub-test-encryption-secret",
    });

    const appSecret = "opaqueCustomSecretValue999";
    const pgPass = "pgSecret+With/Chars42";
    const pgPassEncoded = encodeURIComponent(pgPass);
    const shortSecret = "12345";
    const publicVal = "PublicDisplayBanner2026";

    store.upsertApp({
      slug: "demo-app",
      name: "Demo App",
      sourceType: "image",
      image: "nginx:alpine",
      gitRepoUrl: null,
      gitBranch: null,
      dockerfilePath: "Dockerfile",
      domain: null,
      folderPath: path.join(tmp, "demo-app"),
      internalPort: 8080,
      probeHttp: true,
      probePath: "/",
      status: "running",
      cpuLimit: "0.5",
      memoryLimitMb: 512,
      companions: [{ type: "postgres" }],
      lastCommitSha: null,
      detectedRuntime: null,
      envExampleKeys: [],
      gitCredentialId: null,
      webhookEnabled: false,
      webhookLastTriggeredAt: null,
      previousCommitSha: null,
      previousImage: null,
      rollbackAvailable: false,
    });

    store.setAppEnvVars("demo-app", [
      { key: "OPAQUE_THING", value: appSecret, isSecret: true },
      { key: "POSTGRES_PASSWORD", value: pgPass, isSecret: true },
      { key: "SHORT_VAL", value: shortSecret, isSecret: true },
      { key: "PUBLIC_BANNER", value: publicVal, isSecret: false },
    ]);

    const dep = store.createDeployment({
      slug: "demo-app",
      action: "deploy_app",
      actor: "user",
      sourceType: "image",
    });
    store.updateDeployment(dep.id, {
      status: "failed",
      buildLogs: [
        `Connecting with ${appSecret} and encoded ${pgPassEncoded}`,
        `Banner=${publicVal} short=${shortSecret}`,
      ],
      error: `Failed auth for ${pgPass}`,
    });

    const bridge = {
      async health() {
        return { ok: true, service: "mock-bridge" };
      },
      async getLogsDetailed() {
        return {
          slug: "demo-app",
          lines: [
            `App printed ${appSecret} and pg=${pgPass} url=${pgPassEncoded}`,
            `Visible ${publicVal} and ${shortSecret}`,
          ],
          truncated: false,
        };
      },
      async execInApp() {
        return {
          exitCode: 0,
          stdout: `stdout leaked ${appSecret} and ${pgPassEncoded}`,
          stderr: `stderr leaked ${pgPass} public=${publicVal}`,
          durationMs: 3,
          truncated: false,
        };
      },
      async inspectWorkload() {
        return {
          slug: "demo-app",
          status: "running",
          workspaceExists: true,
          composeExists: true,
          caddyRouteConfigured: false,
          caddyDomains: [],
          containers: [
            {
              id: "c1",
              name: "demo-app-1",
              image: "nginx:alpine",
              state: "running",
              running: true,
              exitCode: 0,
              restartCount: 0,
              startedAt: new Date().toISOString(),
              healthStatus: "unhealthy",
              lastHealthOutput: `Health body leaked ${appSecret}`,
              networks: ["app_net"],
              ipAddress: "172.20.0.2",
              security: {
                capDropAll: true,
                noNewPrivileges: true,
                privileged: false,
                hasDockerSocketMount: false,
                isolatedNetworkOnly: true,
                memoryLimitMb: 512,
                nanoCpus: 500000000,
                lockedApartmentCompliant: true,
              },
            },
          ],
          lockedApartmentCompliant: true,
          httpProbe: {
            attempted: true,
            ok: false,
            statusCode: 500,
            latencyMs: 12,
            contentType: "text/plain",
            error: `Probe error leaked ${pgPass}`,
          },
          hostHttpHealth: {
            status: "unhealthy",
            consecutiveFailures: 1,
            lastOutput: `Host probe leaked ${pgPassEncoded}`,
          },
        };
      },
    } as unknown as RuntimeBridge;

    const claimToken = "scrub-claim-token";
    const { app } = createVpsAgentApp({
      store,
      bridge,
      appsRoot: tmp,
      sessionSecret: "scrub-session-secret-32-bytes-ok!",
      claimToken,
      trustProxy: true,
      isLocalListener: false,
      defaultPeerIp: "172.18.0.2",
    });

    try {
      const claimRes = await app.request(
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
            passphrase: "owner-password-2026",
          }),
        },
      );
      expect(claimRes.status).toBe(200);
      const cookie = claimRes.headers.get("set-cookie")!.split(";")[0]!;
      store.updateSetupState({
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });

      // 1. Dashboard logs, inspect, and deployment views
      const dashLogs = await app.request(
        "https://vps.example.com/api/apps/demo-app/logs",
        {
          headers: {
            cookie,
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
        },
      );
      const dashLogsText = await dashLogs.text();
      expect(dashLogsText).not.toContain(appSecret);
      expect(dashLogsText).not.toContain(pgPass);
      expect(dashLogsText).not.toContain(pgPassEncoded);
      expect(dashLogsText).toContain(publicVal);
      expect(dashLogsText).toContain(shortSecret);

      const dashInspect = await app.request(
        "https://vps.example.com/api/apps/demo-app/inspect",
        {
          headers: {
            cookie,
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
        },
      );
      const dashInspectText = await dashInspect.text();
      expect(dashInspectText).not.toContain(appSecret);
      expect(dashInspectText).not.toContain(pgPass);
      expect(dashInspectText).not.toContain(pgPassEncoded);
      expect(dashInspectText).toContain('"status":"running"');

      const dashDep = await app.request(
        `https://vps.example.com/api/deployments/${dep.id}`,
        {
          headers: {
            cookie,
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
        },
      );
      const dashDepText = await dashDep.text();
      expect(dashDepText).not.toContain(appSecret);
      expect(dashDepText).not.toContain(pgPass);
      expect(dashDepText).not.toContain(pgPassEncoded);
      expect(dashDepText).toContain(publicVal);

      // 2. MCP get_app_logs, inspect_app, exec_in_app, get_deployment
      const { rawToken } = store.createMcpToken({
        name: "Auto",
        scope: "auto-approve",
      });

      const callMcp = async (name: string, args: Record<string, unknown>) => {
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
        return res.text();
      };

      for (const [tool, args] of [
        ["get_app_logs", { slug: "demo-app" }],
        ["inspect_app", { slug: "demo-app" }],
        ["exec_in_app", { slug: "demo-app", command: "env" }],
        ["get_deployment", { deploymentId: dep.id }],
      ] as Array<[string, Record<string, unknown>]>) {
        const text = await callMcp(tool, args);
        expect(text, `${tool} leaked appSecret`).not.toContain(appSecret);
        expect(text, `${tool} leaked pgPass`).not.toContain(pgPass);
        expect(text, `${tool} leaked pgPassEncoded`).not.toContain(
          pgPassEncoded,
        );
      }
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
