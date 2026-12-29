import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  RegistryStore,
  type HostGpuSupport,
  type RuntimeBridge,
  type RuntimeHostStatsResult,
} from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";
import { createStubBridge } from "./bridge.test-support.js";
import { AppExecutor } from "./executor.js";
import { readServerList } from "./server-rows.js";

const RTX_4060_GPU: HostGpuSupport = {
  available: true,
  provider: "nvidia",
  driverPresent: true,
  toolkitConfigured: true,
  devices: [{ name: "NVIDIA GeForce RTX 4060", memoryMb: 8192 }],
  reason: null,
};

const NO_GPU: HostGpuSupport = {
  available: false,
  provider: null,
  driverPresent: false,
  toolkitConfigured: false,
  devices: [],
  reason:
    "This server does not have a usable NVIDIA GPU or the NVIDIA Container Toolkit installed.",
};

const NEEDS_TOOLKIT_GPU: HostGpuSupport = {
  available: false,
  provider: "nvidia",
  driverPresent: true,
  toolkitConfigured: false,
  devices: [{ name: "NVIDIA GeForce RTX 4060", memoryMb: 8192 }],
  reason:
    "Found NVIDIA GeForce RTX 4060 on this server, but the NVIDIA Container Toolkit is not configured for Docker yet.",
};

function makeHostStats(gpu?: HostGpuSupport): RuntimeHostStatsResult {
  return {
    metrics: {
      hostname: "gpu-box",
      platform: "linux",
      uptimeSeconds: 3600,
      cpuCount: 8,
      loadAverage1m: 0.4,
      memoryTotalMb: 16384,
      memoryUsedMb: 2048,
      memoryUsagePercent: 12.5,
      collectedAt: new Date().toISOString(),
    },
    disk: {
      totalGb: 200,
      usedGb: 40,
      freeGb: 160,
      usedPercent: 20,
      mount: "/",
    },
    ...(gpu !== undefined ? { gpu } : {}),
  };
}

function makeFakeBridge(initialGpu: HostGpuSupport | undefined) {
  let currentGpu = initialGpu;
  const lifecycleCalls: Array<{ slug: string; action: string }> = [];
  const rollbackCalls: string[] = [];

  const bridge: RuntimeBridge = createStubBridge({
    getHostStats: async () => makeHostStats(currentGpu),
    lifecycle: async (slug, action) => {
      lifecycleCalls.push({ slug, action });
      return { slug, status: action === "stop" ? "stopped" : "running" };
    },
    buildGitImage: async ({ slug }) => ({
      ok: true,
      slug,
      image: `vpsagent-app-${slug}:latest`,
      commitSha: "abcdef1234567890",
      durationMs: 250,
      buildLogTail: ["build ok"],
      detectedRuntime: "dockerfile",
      usedAutoDockerfile: false,
      previousImageSaved: true,
    }),
    rollbackApp: async (slug) => {
      rollbackCalls.push(slug);
      return { ok: true, slug, status: "running", swapped: true };
    },
    execInApp: async () => ({
      exitCode: 0,
      stdout: "0.1.17-nightly.20261229.1\n",
      stderr: "",
      durationMs: 20,
      truncated: false,
    }),
    waitForReadiness: async (slug) => ({
      ready: true,
      slug,
      status: "running",
      attempts: 1,
      elapsedMs: 100,
      httpProbe: {
        attempted: true,
        ok: true,
        statusCode: 200,
        latencyMs: 10,
        contentType: "text/html",
        error: null,
      },
      reason: null,
    }),
    inspectWorkload: async (slug) => ({
      slug,
      status: "running",
      workspaceExists: true,
      composeExists: true,
      caddyRouteConfigured: false,
      caddyDomains: [],
      containers: [
        {
          id: "abc123456789",
          name: `vpsagent-app-${slug}`,
          image: `vpsagent-app-${slug}:latest`,
          state: "running",
          running: true,
          exitCode: 0,
          restartCount: 0,
          startedAt: new Date().toISOString(),
          healthStatus: "healthy",
          lastHealthOutput: null,
          networks: [`vpsagent-${slug}_app_net`],
          ipAddress: "172.20.0.2",
          gpuEnabled: true,
          security: {
            capDropAll: true,
            noNewPrivileges: true,
            privileged: false,
            hasDockerSocketMount: false,
            isolatedNetworkOnly: true,
            memoryLimitMb: 4096,
            nanoCpus: 2_000_000_000,
            lockedApartmentCompliant: true,
          },
        },
      ],
      lockedApartmentCompliant: true,
      httpProbe: null,
    }),
  });

  return {
    bridge,
    lifecycleCalls,
    rollbackCalls,
    setGpu: (next: HostGpuSupport | undefined) => {
      currentGpu = next;
    },
  };
}

async function mcpCall(
  app: ReturnType<typeof createVpsAgentApp>["app"],
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      Host: "localhost:3001",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text: string }> };
    error?: { message?: string };
  };
  return {
    status: res.status,
    isError: Boolean(body.result?.isError || body.error),
    text: body.result?.content?.[0]?.text ?? body.error?.message ?? "",
  };
}

describe("Per-app NVIDIA GPU support", () => {
  it("enables GPU on T3 Code, preserves it across rebuilds, updates, env edits, and rollbacks, and lets it be turned off even if the host GPU disappears", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-gpu-t3-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "gpu-test-encryption-secret-32-bytes",
    });
    const fake = makeFakeBridge(RTX_4060_GPU);
    const executor = new AppExecutor({
      store,
      bridge: fake.bridge,
      appsRoot: tmp,
      readinessPollIntervalMs: 10,
    });

    try {
      // 1. Deploy T3 Code with gpu: true
      const deployed = await executor.deployApp(
        { template: "t3-code", slug: "t3", gpu: true },
        "user",
      );
      expect(deployed.app.runtimeOptions.gpu).toBe(true);
      expect(deployed.app.runtimeOptions.template).toBe("t3-code");
      const compose1 = fs.readFileSync(path.join(tmp, "t3", "docker-compose.yml"), "utf8");
      expect(compose1).toContain('runtime: "nvidia"');
      expect(compose1).toContain('NVIDIA_VISIBLE_DEVICES: "all"');
      expect(compose1).toContain('NVIDIA_DRIVER_CAPABILITIES: "compute,utility,video"');
      expect(compose1).toContain('user: "1000:1000"');
      expect(compose1).toContain("cap_drop:\n      - ALL");
      expect(compose1).toContain("security_opt:\n      - no-new-privileges:true");

      // 2. Survives rebuild_app
      const rebuilt = await executor.rebuildApp("t3", "agent");
      expect(rebuilt.runtimeOptions.gpu).toBe(true);
      const composeAfterRebuild = fs.readFileSync(
        path.join(tmp, "t3", "docker-compose.yml"),
        "utf8",
      );
      expect(composeAfterRebuild).toContain('runtime: "nvidia"');
      expect(composeAfterRebuild).toContain(
        'NVIDIA_DRIVER_CAPABILITIES: "compute,utility,video"',
      );

      // 3. Survives re-deploying the template without mentioning gpu
      const redeployed = await executor.deployApp(
        { template: "t3-code", slug: "t3", cpuLimit: "4" },
        "agent",
      );
      expect(redeployed.app.cpuLimit).toBe("4");
      expect(redeployed.app.runtimeOptions.gpu).toBe(true);

      // 4. Survives env variable update
      await executor.updateAppEnv(
        "t3",
        { vars: [{ key: "MY_FLAG", value: "1", isSecret: false }] },
        "user",
      );
      const composeAfterEnv = fs.readFileSync(
        path.join(tmp, "t3", "docker-compose.yml"),
        "utf8",
      );
      expect(composeAfterEnv).toContain('runtime: "nvidia"');

      // 5. Survives Git rollback
      const rolledBack = await executor.rollbackApp("t3", "user");
      expect(rolledBack.app.runtimeOptions.gpu).toBe(true);
      expect(fake.rollbackCalls).toEqual(["t3"]);
      const composeAfterRollback = fs.readFileSync(
        path.join(tmp, "t3", "docker-compose.yml"),
        "utf8",
      );
      expect(composeAfterRollback).toContain('runtime: "nvidia"');

      // 6. Metadata-only rename still works even if the host GPU later goes offline
      fake.setGpu(NO_GPU);
      const renamed = await executor.updateAppSettings("t3", { name: "Home T3" }, "user");
      expect(renamed.app.name).toBe("Home T3");
      expect(renamed.app.runtimeOptions.gpu).toBe(true);

      // 6b. Creating a brand-new preview while GPU is unavailable cleans up the preview row
      await expect(
        executor.createPreview({ parentSlug: "t3", branch: "feat-gpu-test" }, "user"),
      ).rejects.toThrow(/usable NVIDIA GPU/i);
      expect(store.listPreviewsForApp("t3")).toHaveLength(0);

      // 7. Turning GPU OFF works even when the host GPU is currently unavailable
      const disabled = await executor.updateAppSettings("t3", { gpu: false }, "user");
      expect(disabled.app.runtimeOptions.gpu).toBe(false);
      const composeOff = fs.readFileSync(
        path.join(tmp, "t3", "docker-compose.yml"),
        "utf8",
      );
      expect(composeOff).not.toContain('runtime: "nvidia"');
      expect(composeOff).not.toContain("NVIDIA_VISIBLE_DEVICES");

      // 8. Turning GPU back ON fails clearly while the host GPU is unavailable
      await expect(
        executor.updateAppSettings("t3", { gpu: true }, "user"),
      ).rejects.toThrow(/usable NVIDIA GPU/i);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves gpu across image app updates and rollbacks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-gpu-img-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "gpu-test-encryption-secret-32-bytes",
    });
    const fake = makeFakeBridge(RTX_4060_GPU);
    const executor = new AppExecutor({
      store,
      bridge: fake.bridge,
      appsRoot: tmp,
      readinessPollIntervalMs: 10,
    });

    try {
      await executor.deployApp(
        {
          slug: "ml-api",
          name: "ML API",
          sourceType: "image",
          image: "ghcr.io/example/ml:v1",
          internalPort: 8080,
          gpu: true,
        },
        "user",
      );
      // Update image to v2 so rollback becomes available
      await executor.updateAppSettings("ml-api", { image: "ghcr.io/example/ml:v2" }, "user");
      const rolled = await executor.rollbackApp("ml-api", "user");
      expect(rolled.app.image).toBe("ghcr.io/example/ml:v1");
      expect(rolled.app.runtimeOptions.gpu).toBe(true);
      const compose = fs.readFileSync(path.join(tmp, "ml-api", "docker-compose.yml"), "utf8");
      expect(compose).toContain('image: "ghcr.io/example/ml:v1"');
      expect(compose).toContain('runtime: "nvidia"');
      expect(compose).toContain('NVIDIA_DRIVER_CAPABILITIES: "compute,utility,video"');
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects gpu: true with clear messages on servers with no GPU, missing toolkit, or older bridge", async () => {
    const cases: Array<{ label: string; gpu: HostGpuSupport | undefined; pattern: RegExp }> = [
      { label: "no GPU", gpu: NO_GPU, pattern: /usable NVIDIA GPU/i },
      { label: "missing toolkit", gpu: NEEDS_TOOLKIT_GPU, pattern: /NVIDIA Container Toolkit/i },
      { label: "older bridge", gpu: undefined, pattern: /Runtime Bridge does not report GPU/i },
    ];

    for (const c of cases) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-gpu-deny-"));
      const store = new RegistryStore(":memory:", {
        encryptionSecret: "gpu-test-encryption-secret-32-bytes",
      });
      const fake = makeFakeBridge(c.gpu);
      const executor = new AppExecutor({
        store,
        bridge: fake.bridge,
        appsRoot: tmp,
        readinessPollIntervalMs: 10,
      });

      try {
        await expect(
          executor.deployApp({ template: "t3-code", slug: "t3", gpu: true }, "user"),
        ).rejects.toThrow(c.pattern);
        expect(store.getApp("t3")).toBeNull();

        // Deploying without gpu still works fine on a small VPS.
        const normal = await executor.deployApp(
          {
            slug: "web",
            name: "Web",
            sourceType: "image",
            image: "nginxinc/nginx-unprivileged:alpine",
            internalPort: 8080,
          },
          "user",
        );
        expect(normal.app.runtimeOptions.gpu).toBe(false);

        await expect(
          executor.updateAppSettings("web", { gpu: true }, "user"),
        ).rejects.toThrow(c.pattern);
        expect(store.getApp("web")?.runtimeOptions.gpu).toBe(false);
      } finally {
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("exposes GPU availability and per-app controls through MCP tools and dashboard API", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-gpu-mcp-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "gpu-test-encryption-secret-32-bytes",
    });
    const fake = makeFakeBridge(RTX_4060_GPU);
    const { app } = createVpsAgentApp({
      store,
      bridge: fake.bridge,
      appsRoot: tmp,
      sessionSecret: "session-secret-for-gpu-tests-32-bytes",
      claimToken: "claim-token-gpu-tests",
      publicIp: "127.0.0.1",
      isLocalListener: true,
      defaultPeerIp: "127.0.0.1",
      readinessPollIntervalMs: 10,
      mcpDeployGraceMs: 5_000,
    });

    try {
      const claimRes = await app.request("http://localhost:3001/api/setup/claim", {
        method: "POST",
        headers: {
          Host: "localhost:3001",
          Origin: "http://localhost:3001",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          claimToken: "claim-token-gpu-tests",
          passphrase: "super-secure-passphrase-123",
        }),
      });
      expect(claimRes.status).toBe(200);
      const cookieHeader = claimRes.headers.get("set-cookie")!.split(";")[0]!;

      // Dashboard overview reports host GPU support
      const ovRes = await app.request("/api/overview", {
        headers: { Host: "localhost:3001", Cookie: cookieHeader },
      });
      expect(ovRes.status).toBe(200);
      const ovBody = (await ovRes.json()) as { gpu?: HostGpuSupport };
      expect(ovBody.gpu?.available).toBe(true);
      expect(ovBody.gpu?.devices[0]?.name).toBe("NVIDIA GeForce RTX 4060");

      // Dashboard API creates an app with gpu: true and toggles it via PATCH
      const createRes = await app.request("/api/apps", {
        method: "POST",
        headers: {
          Host: "localhost:3001",
          Origin: "http://localhost:3001",
          Cookie: cookieHeader,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          slug: "dash-gpu",
          name: "Dash GPU",
          sourceType: "image",
          image: "nginxinc/nginx-unprivileged:alpine",
          internalPort: 8080,
          gpu: true,
        }),
      });
      expect(createRes.status).toBe(201);
      expect(store.getApp("dash-gpu")?.runtimeOptions.gpu).toBe(true);

      const patchRes = await app.request("/api/apps/dash-gpu", {
        method: "PATCH",
        headers: {
          Host: "localhost:3001",
          Origin: "http://localhost:3001",
          Cookie: cookieHeader,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ gpu: false }),
      });
      expect(patchRes.status).toBe(200);
      expect(store.getApp("dash-gpu")?.runtimeOptions.gpu).toBe(false);

      const { rawToken: autoToken } = store.createMcpToken({
        name: "Auto Agent",
        scope: "auto-approve",
      });
      const { rawToken: approvalToken } = store.createMcpToken({
        name: "Supervised Agent",
        scope: "approval-required",
      });

      // 1. get_server_info reports NVIDIA GPU details
      const info = await mcpCall(app, autoToken, "get_server_info", {});
      expect(info.isError).toBe(false);
      const parsedInfo = JSON.parse(info.text) as {
        server: { gpuAvailable: boolean; gpu: HostGpuSupport };
      };
      expect(parsedInfo.server.gpuAvailable).toBe(true);
      expect(parsedInfo.server.gpu.devices[0]?.name).toBe("NVIDIA GeForce RTX 4060");

      // 2. deploy_app with gpu: true over MCP
      const deployed = await mcpCall(app, autoToken, "deploy_app", {
        template: "t3-code",
        slug: "t3-gpu",
        gpu: true,
      });
      expect(deployed.isError).toBe(false);
      expect(store.getApp("t3-gpu")?.runtimeOptions.gpu).toBe(true);

      // 3. update_app_settings toggles gpu off and back on over MCP
      const off = await mcpCall(app, autoToken, "update_app_settings", {
        slug: "t3-gpu",
        gpu: false,
      });
      expect(off.isError).toBe(false);
      expect(store.getApp("t3-gpu")?.runtimeOptions.gpu).toBe(false);

      const on = await mcpCall(app, autoToken, "update_app_settings", {
        slug: "t3-gpu",
        gpu: true,
      });
      expect(on.isError).toBe(false);
      expect(store.getApp("t3-gpu")?.runtimeOptions.gpu).toBe(true);

      // 4. On a GPU-less server, approval-required fails immediately instead of queueing a doomed approval
      fake.setGpu(NO_GPU);
      const denied = await mcpCall(app, approvalToken, "deploy_app", {
        template: "t3-code",
        slug: "t3-no-gpu",
        gpu: true,
      });
      expect(denied.isError).toBe(true);
      expect(denied.text).toMatch(/usable NVIDIA GPU/i);
      expect(store.listApprovals({ status: "pending" })).toHaveLength(0);

      // 4b. Renaming an already GPU-enabled app with unchanged gpu: true still succeeds even when GPU is offline
      const renamedKeepGpu = await mcpCall(app, autoToken, "update_app_settings", {
        slug: "t3-gpu",
        name: "T3 GPU Renamed",
        gpu: true,
      });
      expect(renamedKeepGpu.isError).toBe(false);
      expect(store.getApp("t3-gpu")?.name).toBe("T3 GPU Renamed");
      expect(store.getApp("t3-gpu")?.runtimeOptions.gpu).toBe(true);

      // 5. Multi-server app list parsing preserves runtimeOptions.gpu
      const appRow = store.getApp("t3-gpu")!;
      const parsedList = readServerList("apps", JSON.stringify({ apps: [appRow] }));
      expect(parsedList).not.toBeNull();
      const firstRow = parsedList!.rows[0] as { runtimeOptions?: { gpu?: boolean } };
      expect(firstRow.runtimeOptions?.gpu).toBe(true);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
