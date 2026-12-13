import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVpsAgentApp } from "./app.js";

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
      return bootId;
    },
    async restartVps() {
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

  for (const [slug, name] of [
    ["blog", "Blog"],
    ["shop", "Shop"],
  ] as const) {
    store.upsertApp({
      slug,
      name,
      sourceType: "image",
      image: "nginx:alpine",
      gitRepoUrl: null,
      gitBranch: null,
      dockerfilePath: "Dockerfile",
      domain: null,
      folderPath: path.join(tmp, slug),
      internalPort: 8080,
      probeHttp: true,
      probePath: "/health",
      status: "running",
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      companions: [],
    });
  }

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
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

describe("Smart restart recovery & self-healing apps", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("tracks boot confirmation, app health, and app-locked MCP filtering", async () => {
    const h = createHarness();
    try {
      const scheduled = await h.executor.restartRecovery.schedule();
      expect(scheduled.scheduled).toBe(true);
      expect(scheduled.restartId).toBeTruthy();

      await expect(h.executor.restartRecovery.schedule()).rejects.toThrow(
        /already being checked/i,
      );

      await h.executor.restartRecovery.check();
      expect(h.executor.restartRecovery.status()?.phase).toBe("scheduled");

      h.setBootId("00000000-0000-4000-8000-000000000002");
      await h.executor.restartRecovery.check();
      const afterBoot = h.executor.restartRecovery.status();
      expect(afterBoot?.phase).toBe("recovered");
      expect(afterBoot?.apps).toHaveLength(2);
      expect(afterBoot?.apps).toEqual(
        expect.arrayContaining([
          { slug: "blog", status: "healthy" },
          { slug: "shop", status: "healthy" },
        ]),
      );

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

      const apiRes = await h.app.request(
        "https://vps.example.com/api/system/restart/status",
        {
          headers: { cookie: h.cookie, host: "vps.example.com", "x-forwarded-proto": "https" },
        },
      );
      expect(apiRes.status).toBe(200);
      expect(((await apiRes.json()) as { status: { phase: string } }).status.phase).toBe("recovered");
    } finally {
      h.cleanup();
    }
  });

  it("toggles self-healing via API, restarts unhealthy apps, and enforces cooldown", async () => {
    const h = createHarness();
    try {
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

      h.setHealth("error", "unhealthy", false);
      await h.healthAlerter.checkOnce();
      expect(h.lifecycleCalls).toEqual([
        { slug: "blog", action: "restart_unhealthy" },
      ]);
      expect(h.store.selfHealing.get("blog").attempts).toBe(1);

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
});
