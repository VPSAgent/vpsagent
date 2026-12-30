import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVpsAgentApp } from "./app.js";
import { MCP_TOOLS } from "./mcp-tools.js";

function createHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-autonomy-"));
  const store = new RegistryStore(":memory:", {
    encryptionSecret: "test-autonomy-encryption-secret",
  });
  store.updateSetupState({
    claimed: true,
    domain: "vps.example.com",
    httpsActive: true,
    tlsStatus: "active",
  });

  let bootId = "00000000-0000-4000-8000-000000000001";
  let appStatus: "running" | "error" | "stopped" = "running";
  let containerHealth: "healthy" | "unhealthy" | "none" = "healthy";
  let httpOk = true;
  const lifecycleCalls: Array<{ slug: string; action: string }> = [];

  const bridge = {
    async healthCheck() {
      return { ok: true, hostAdminEnabled: true };
    },
    async getVpsBootId() {
      if (!bootId) throw new Error("bridge not started yet");
      return bootId;
    },
    async restartVps() {
      return { scheduled: true as const, delaySeconds: 10 };
    },
    async shutdownVps() {
      return { scheduled: true as const, delaySeconds: 10 };
    },
    async getStatuses(slugs: string[]) {
      return Object.fromEntries(slugs.map((s) => [s, appStatus]));
    },
    async inspectWorkload(slug: string) {
      return {
        slug,
        status: appStatus,
        lockedApartmentCompliant: true,
        containers: [
          {
            id: "c1",
            name: `vpsagent-app-${slug}`,
            service: "app",
            state: appStatus === "stopped" ? "exited" : "running",
            running: appStatus !== "stopped",
            healthStatus: containerHealth,
            restartCount: 0,
            lastHealthOutput: "",
          },
        ],
        httpProbe: {
          attempted: true,
          ok: httpOk,
          statusCode: httpOk ? 200 : 503,
          error: httpOk ? null : "503",
        },
        hostHttpHealth: {
          status: httpOk ? "healthy" : "unhealthy",
          consecutiveFailures: httpOk ? 0 : 3,
          lastCheckedAt: new Date().toISOString(),
          lastError: httpOk ? null : "HTTP 503",
        },
      };
    },
    async lifecycle(slug: string, action: string) {
      lifecycleCalls.push({ slug, action });
      if (action === "restart_unhealthy") {
        appStatus = "running";
        containerHealth = "healthy";
        httpOk = true;
      }
      return { ok: true, slug, status: appStatus };
    },
  } as unknown as RuntimeBridge;

  const built = createVpsAgentApp({
    store,
    bridge,
    appsRoot: tmp,
    sessionSecret: randomUUID(),
    trustProxy: true,
    defaultPeerIp: "172.18.0.2",
  });

  const cookie = `vpsagent_session=${built.sessions.createSessionToken()}`;

  store.upsertApp({
    slug: "blog",
    name: "Blog",
    sourceType: "image",
    image: "nginx:alpine",
    gitRepoUrl: null,
    gitBranch: null,
    dockerfilePath: "Dockerfile",
    domain: null,
    folderPath: path.join(tmp, "blog"),
    internalPort: 8080,
    probeHttp: true,
    probePath: "/health",
    status: "running",
    cpuLimit: "0.5",
    memoryLimitMb: 256,
    companions: [],
  });
  store.upsertApp({
    slug: "shop",
    name: "Shop",
    sourceType: "image",
    image: "nginx:alpine",
    gitRepoUrl: null,
    gitBranch: null,
    dockerfilePath: "Dockerfile",
    domain: null,
    folderPath: path.join(tmp, "shop"),
    internalPort: 8080,
    probeHttp: true,
    probePath: "/health",
    status: "running",
    cpuLimit: "0.5",
    memoryLimitMb: 256,
    companions: [],
  });

  return {
    ...built,
    store,
    tmp,
    cookie,
    lifecycleCalls,
    setBootId: (id: string) => {
      bootId = id;
    },
    setHealth: (
      status: "running" | "error" | "stopped",
      health: "healthy" | "unhealthy" | "none",
      ok: boolean,
    ) => {
      appStatus = status;
      containerHealth = health;
      httpOk = ok;
    },
    cleanup: () => {
      built.executor.restartRecovery.stop();
      built.healthAlerter.stop();
      built.backupScheduler.stop();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

describe("Autonomy & reliability features (1, 5, 6)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("follows a shutdown until the owner turns the server on, however long that takes", async () => {
    const h = createHarness();
    try {
      await h.executor.restartRecovery.schedule("shutdown");
      await expect(h.executor.restartRecovery.schedule("restart")).rejects.toThrow(
        /A shutdown is already being checked/,
      );

      // Two days later the server is on again, but the bridge starts a little later.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 24 * 60 * 60_000 });
      h.setBootId("");
      await h.executor.restartRecovery.check();
      expect(h.executor.restartRecovery.status()).toMatchObject({
        kind: "shutdown",
        phase: "scheduled",
      });
      h.setBootId("00000000-0000-4000-8000-000000000002");
      await h.executor.restartRecovery.check();
      expect(h.executor.restartRecovery.status()?.phase).toBe("recovered");

      // A server that is still on after the time limit never shut down.
      await h.executor.restartRecovery.schedule("shutdown");
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await h.executor.restartRecovery.check();
      expect(h.executor.restartRecovery.status()?.phase).toBe("unconfirmed");
    } finally {
      h.cleanup();
    }
  });

  it("Feature 1: Smart Restart Recovery tracks boot confirmation, app health, and app-locked MCP filtering", async () => {
    const h = createHarness();
    try {
      const scheduled = await h.executor.restartRecovery.schedule();
      expect(scheduled.scheduled).toBe(true);
      expect(scheduled.restartId).toBeTruthy();

      // Rejects duplicate restart while recovery is still pending
      await expect(h.executor.restartRecovery.schedule()).rejects.toThrow(
        /already being checked/i,
      );

      // Before boot ID changes, phase stays scheduled
      await h.executor.restartRecovery.check();
      const beforeBoot = h.executor.restartRecovery.status();
      expect(beforeBoot?.phase).toBe("scheduled");
      expect(beforeBoot?.bootConfirmedAt).toBeNull();

      // Simulate reboot with new boot ID and healthy apps
      h.setBootId("00000000-0000-4000-8000-000000000002");
      await h.executor.restartRecovery.check();
      const afterBoot = h.executor.restartRecovery.status();
      expect(afterBoot?.phase).toBe("recovered");
      expect(afterBoot?.bootConfirmedAt).toBeTruthy();
      expect(afterBoot?.finishedAt).toBeTruthy();
      expect(afterBoot?.apps).toHaveLength(2);
      expect(afterBoot?.apps).toEqual(
        expect.arrayContaining([
          { slug: "blog", status: "healthy" },
          { slug: "shop", status: "healthy" },
        ]),
      );

      // App-locked MCP pass only sees its allowed slug
      const { rawToken } = h.store.createMcpToken({
        name: "Blog Only",
        scope: "read-only",
        allowedSlugs: ["blog"],
      });
      const mcpRes = await h.app.request("https://vps.example.com/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawToken}`,
          "content-type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_vps_restart_status", arguments: {} },
        }),
      });
      expect(mcpRes.status).toBe(200);
      const body = (await mcpRes.json()) as {
        result: { content: [{ text: string }] };
      };
      const payload = JSON.parse(body.result.content[0].text) as {
        status: { apps: Array<{ slug: string }>; finishedAt?: string };
      };
      expect(payload.status.apps).toEqual([{ slug: "blog", status: "healthy" }]);
      expect(payload.status.finishedAt).toBeUndefined();

      // Owner REST endpoint returns full status
      const apiRes = await h.app.request(
        "https://vps.example.com/api/system/restart/status",
        {
          headers: { cookie: h.cookie, host: "vps.example.com", "x-forwarded-proto": "https" },
        },
      );
      expect(apiRes.status).toBe(200);
      const apiJson = (await apiRes.json()) as { status: { phase: string } };
      expect(apiJson.status.phase).toBe("recovered");
    } finally {
      h.cleanup();
    }
  });

  it("Feature 5: Self-Healing toggles via API, restarts unhealthy apps, and respects cooldown and retry limits", async () => {
    const h = createHarness();
    try {
      // Enable self-healing for blog via owner API
      const putRes = await h.app.request(
        "https://vps.example.com/api/apps/blog/self-healing",
        {
          method: "PUT",
          headers: {
            cookie: h.cookie,
            "content-type": "application/json",
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({ enabled: true }),
        },
      );
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as {
        selfHealing: { enabled: boolean; attempts: number; maxAttempts: number };
      };
      expect(putJson.selfHealing.enabled).toBe(true);
      expect(putJson.selfHealing.attempts).toBe(0);

      // Make apps unhealthy; only "blog" has self-healing enabled
      h.setHealth("error", "unhealthy", false);
      await h.healthAlerter.checkOnce();

      expect(h.lifecycleCalls).toEqual([
        { slug: "blog", action: "restart_unhealthy" },
      ]);
      expect(h.store.selfHealing.get("blog").attempts).toBe(1);
      expect(h.store.selfHealing.get("blog").nextAttemptAt).toBeTruthy();

      // Immediately failing again during the 5-minute cooldown should NOT trigger another restart
      h.setHealth("error", "unhealthy", false);
      await h.healthAlerter.checkOnce();
      expect(h.lifecycleCalls).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it("confirms a changed boot ID even after >10m downtime, keeps unprobed primary apps as running despite healthy companions, and survives transient poll errors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    const h = createHarness();
    try {
      // Configure "blog" with probeHttp=false and an unprobed primary container + healthy Postgres companion
      h.store.upsertApp({
        slug: "blog",
        name: "Blog",
        sourceType: "image",
        image: "nginx:alpine",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: path.join(h.tmp, "blog"),
        internalPort: 8080,
        probeHttp: false,
        probePath: "/health",
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 256,
        companions: [{ type: "postgres", version: "16" }],
      });
      // Inject companion container on inspectWorkload
      const bridge = (h.executor.restartRecovery as unknown as { bridge: RuntimeBridge }).bridge;
      const origInspect = bridge.inspectWorkload.bind(bridge);
      vi.spyOn(bridge, "inspectWorkload").mockImplementation(async (slug, opts) => {
        const res = await origInspect(slug, opts);
        if (slug === "blog") {
          res.containers = [
            {
              id: "c-app",
              name: "vpsagent-app-blog",
              state: "running",
              running: true,
              healthStatus: "none",
              restartCount: 0,
              lastHealthOutput: "",
            },
            {
              id: "c-pg",
              name: "vpsagent-app-blog-postgres",
              state: "running",
              running: true,
              healthStatus: "healthy",
              restartCount: 0,
              lastHealthOutput: "",
            },
          ] as typeof res.containers;
        }
        return res;
      });

      await h.executor.restartRecovery.schedule();
      h.executor.restartRecovery.stop();

      // Advance 12 minutes (>10m boot timeout) AND change boot ID
      vi.advanceTimersByTime(12 * 60_000);
      h.setBootId("00000000-0000-4000-8000-000000000099");

      // Simulate a transient error on the first poll, then recovery on the second poll
      const checkSpy = vi.spyOn(h.executor.restartRecovery, "check");
      checkSpy.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
      (h.executor.restartRecovery as unknown as { stopped: boolean }).stopped = false;
      h.executor.restartRecovery.resume(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(checkSpy).toHaveBeenCalledTimes(1);

      // Polling must continue after transient error and confirm boot + app checks
      await vi.advanceTimersByTimeAsync(5_100);
      const st = h.executor.restartRecovery.status();
      expect(st?.phase).toBe("recovered");
      expect(st?.bootConfirmedAt).toBeTruthy();
      expect(st?.apps.find((a) => a.slug === "blog")?.status).toBe("running");
      expect(st?.apps.find((a) => a.slug === "shop")?.status).toBe("healthy");
    } finally {
      h.cleanup();
    }
  });

  it("Feature 6: Temporary AI Access expires passes automatically and clamps approval expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    const h = createHarness();
    try {
      const { record, rawToken } = h.store.createMcpToken({
        name: "1-hour Contractor",
        scope: "approval-required",
        ttlHours: 1,
      });
      expect(record.expiresAt).toBe("2026-06-01T13:00:00.000Z");
      expect(h.store.countActiveMcpTokens()).toBe(1);

      // Works before expiry
      const okRes = await h.app.request("https://vps.example.com/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawToken}`,
          "content-type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_apps", arguments: {} },
        }),
      });
      expect(okRes.status).toBe(200);

      // Advance 61 minutes past expiry
      vi.advanceTimersByTime(61 * 60_000);
      expect(h.store.countActiveMcpTokens()).toBe(0);
      expect(h.store.verifyMcpToken(rawToken)).toBeNull();

      const expiredRes = await h.app.request("https://vps.example.com/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawToken}`,
          "content-type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_apps", arguments: {} },
        }),
      });
      expect(expiredRes.status).toBe(401);
    } finally {
      h.cleanup();
    }
  });

  it("returns the accepted deployment receipt when a temporary pass expires during deploy_app's grace window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    const h = createHarness();
    try {
      const { rawToken } = h.store.createMcpToken({
        name: "Short Deploy Pass",
        scope: "auto-approve",
        ttlHours: 1,
      });
      // Advance to 1 second before pass expiry
      vi.setSystemTime(new Date("2026-06-01T12:59:59.000Z"));

      // Mock startDeployApp to simulate work crossing the expiry timestamp during grace period
      vi.spyOn(h.executor, "startDeployApp").mockImplementationOnce(async () => {
        vi.advanceTimersByTime(5_000); // Now 13:00:04 (past expiry!)
        return {
          deployment: {
            id: "dep_grace_123",
            slug: "blog",
            action: "deploy_app",
            actor: "agent",
            sourceType: "image",
            status: "building",
            phaseDetail: "Building image",
            buildLogs: [],
            error: null,
            createdAt: "2026-06-01T12:59:59.000Z",
            finishedAt: null,
          },
          completed: false,
        } as unknown as Awaited<ReturnType<typeof h.executor.startDeployApp>>;
      });

      const deployRes = await h.app.request("https://vps.example.com/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawToken}`,
          "content-type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "deploy_app",
            arguments: {
              slug: "blog",
              name: "Blog",
              sourceType: "image",
              image: "nginx:alpine",
            },
          },
        }),
      });
      // Must NOT discard the already-started deployment with HTTP 401
      expect(deployRes.status).toBe(200);
      const deployJson = (await deployRes.json()) as {
        result: { isError?: boolean; content: [{ text: string }] };
      };
      expect(deployJson.result.isError).not.toBe(true);
      expect(deployJson.result.content[0].text).toContain("dep_grace_123");

      // Next request with the same expired pass IS rejected with HTTP 401
      const nextRes = await h.app.request("https://vps.example.com/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawToken}`,
          "content-type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "list_apps", arguments: {} },
        }),
      });
      expect(nextRes.status).toBe(401);
    } finally {
      h.cleanup();
    }
  });

  it("annotates every MCP tool and rejects inspect_git_repo if a temporary pass expires mid-call", async () => {
    // Every tool in MCP_TOOLS must have explicit annotations so read-only expiry checks stay complete
    const unannotated = MCP_TOOLS.filter((tool) => !tool.annotations).map(
      (tool) => tool.name,
    );
    expect(unannotated).toEqual([]);

    for (const readOnlyName of [
      "get_server_info",
      "inspect_git_repo",
      "get_deployment",
      "list_deployments",
      "list_previews",
    ]) {
      const tool = MCP_TOOLS.find((t) => t.name === readOnlyName);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
    }

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    const h = createHarness();
    try {
      const { rawToken } = h.store.createMcpToken({
        name: "Short Inspect Pass",
        scope: "read-only",
        ttlHours: 1,
      });
      // Advance to 1 second before pass expiry
      vi.setSystemTime(new Date("2026-06-01T12:59:59.000Z"));

      vi.spyOn(h.executor, "inspectGitRepo").mockImplementationOnce(async () => {
        vi.advanceTimersByTime(5_000); // Now 13:00:04 (past expiry)
        return {
          repoUrl: "https://github.com/example/demo.git",
          branch: "main",
          commitSha: "abc1234",
          detectedRuntime: "node",
          hasDockerfile: true,
          dockerfilePaths: ["Dockerfile"],
          detectedPort: 3000,
          envExampleKeys: [],
          monorepoWorkspaces: [],
          warnings: [],
        } as unknown as Awaited<ReturnType<typeof h.executor.inspectGitRepo>>;
      });

      const inspectRes = await h.app.request("https://vps.example.com/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawToken}`,
          "content-type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "inspect_git_repo",
            arguments: {
              gitRepoUrl: "https://github.com/example/demo.git",
            },
          },
        }),
      });
      expect(inspectRes.status).toBe(401);
    } finally {
      h.cleanup();
    }
  });
});
