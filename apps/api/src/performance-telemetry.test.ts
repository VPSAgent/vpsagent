import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RegistryStore,
  type RuntimeBridge,
  type RuntimeHostPerformanceResult,
  type RuntimeHostStatsResult,
} from "@vpsagent/shared";
import { describe, expect, it } from "vitest";
import { createVpsAgentApp } from "./app.js";

function makeRichHostStats(overrides?: {
  cpuUsagePercent?: number;
  stealPercent?: number;
  iowaitPercent?: number;
  swapUsedMb?: number;
  collectedAt?: string;
}): RuntimeHostStatsResult {
  const cpuPct = overrides?.cpuUsagePercent ?? 78.4;
  const stealPct = overrides?.stealPercent ?? 14.2;
  const iowaitPct = overrides?.iowaitPercent ?? 16.5;
  const swapUsedMb = overrides?.swapUsedMb ?? 920;
  return {
    metrics: {
      hostname: "vps-4cpu-8gb",
      platform: "linux-x86_64",
      uptimeSeconds: 172800,
      cpuCount: 4,
      loadAverage1m: 3.4,
      loadAverage5m: 2.8,
      loadAverage15m: 2.1,
      cpuUsagePercent: cpuPct,
      cpuBreakdown: {
        userPercent: 39.2,
        systemPercent: 8.5,
        iowaitPercent: iowaitPct,
        stealPercent: stealPct,
        idlePercent: Math.max(0, 100 - cpuPct),
      },
      memoryTotalMb: 8192,
      memoryUsedMb: 7100,
      memoryAvailableMb: 1092,
      memoryCachedMb: 640,
      memoryUsagePercent: 86.7,
      swapTotalMb: 2048,
      swapUsedMb,
      swapUsagePercent: Number(((swapUsedMb / 2048) * 100).toFixed(1)),
      io: {
        diskReadKbPerSec: 420.5,
        diskWriteKbPerSec: 1850.2,
        netRxKbPerSec: 310.0,
        netTxKbPerSec: 520.4,
      },
      pressure: {
        cpu: {
          someAvg10: 12.4,
          someAvg60: 8.1,
          someAvg300: 4.5,
          fullAvg10: null,
          fullAvg60: null,
          fullAvg300: null,
        },
        memory: {
          someAvg10: 6.2,
          someAvg60: 4.0,
          someAvg300: 2.1,
          fullAvg10: 1.4,
          fullAvg60: 0.9,
          fullAvg300: 0.3,
        },
        io: {
          someAvg10: 22.5,
          someAvg60: 14.3,
          someAvg300: 9.0,
          fullAvg10: 5.1,
          fullAvg60: 3.2,
          fullAvg300: 1.5,
        },
      },
      collectedAt: overrides?.collectedAt ?? new Date().toISOString(),
    },
    disk: {
      totalGb: 80,
      usedGb: 44,
      freeGb: 36,
      usedPercent: 55,
      mount: "/",
    },
  };
}

function createPerfMockBridge(options?: {
  includePerformanceMethod?: boolean;
}): RuntimeBridge {
  const stats = makeRichHostStats();
  const perf: RuntimeHostPerformanceResult = {
    metrics: stats.metrics,
    disk: stats.disk,
    containers: [
      {
        id: "aaa111222333",
        name: "vpsagent-blog-app-1",
        appSlug: "blog",
        role: "app",
        cpuPercent: 142.5,
        memoryUsedMb: 468,
        memoryLimitMb: 512,
        memoryPercent: 91.4,
        netRxMb: 44.2,
        netTxMb: 120.5,
        blockReadMb: 18.0,
        blockWriteMb: 240.0,
        pids: 32,
      },
      {
        id: "bbb444555666",
        name: "vpsagent-billing-app-1",
        appSlug: "billing",
        role: "app",
        cpuPercent: 85.0,
        memoryUsedMb: 980,
        memoryLimitMb: 1024,
        memoryPercent: 95.7,
        netRxMb: 12.1,
        netTxMb: 22.4,
        blockReadMb: 5.0,
        blockWriteMb: 90.0,
        pids: 19,
      },
      {
        id: "ccc777888999",
        name: "vpsagent-api",
        appSlug: null,
        role: "core",
        cpuPercent: 4.1,
        memoryUsedMb: 112,
        memoryLimitMb: 512,
        memoryPercent: 21.9,
        netRxMb: 8.0,
        netTxMb: 9.0,
        blockReadMb: 1.2,
        blockWriteMb: 2.3,
        pids: 14,
      },
    ],
    topProcesses: [
      {
        pid: 1420,
        name: "node",
        cpuPercent: 138.4,
        memoryPercent: 14.2,
        memoryMb: 1160.5,
        state: "Rl",
      },
      {
        pid: 882,
        name: "postgres",
        cpuPercent: 41.2,
        memoryPercent: 18.5,
        memoryMb: 1515.0,
        state: "Ss",
      },
    ],
    dockerStatsAvailable: true,
    collectedAt: stats.metrics.collectedAt,
  };

  const bridge: RuntimeBridge = {
    async health() {
      return { ok: true, service: "mock", hostAdminEnabled: false };
    },
    async getHostStats() {
      return makeRichHostStats();
    },
    ...(options?.includePerformanceMethod !== false
      ? {
          async getHostPerformance() {
            return perf;
          },
        }
      : {}),
    async lifecycle(slug) {
      return { slug, status: "running" };
    },
    async buildGitImage(input) {
      return {
        ok: true,
        slug: input.slug,
        image: `vpsagent-app-${input.slug}:latest`,
        commitSha: "abc123",
        durationMs: 100,
        buildLogTail: [],
      };
    },
    async getLogs() {
      return [];
    },
    async routeCaddy(input) {
      return { ok: true, slug: input.slug, domain: input.domain, routed: false };
    },
    async routeCoreDomain(input) {
      return {
        ok: true,
        domain: input.domain,
        acmeEmail: input.acmeEmail ?? null,
        httpsActive: true,
        tlsStatus: "active",
        tlsError: null,
      };
    },
    async removeWorkload(slug) {
      return { ok: true, slug };
    },
    async getStatuses(slugs) {
      return Object.fromEntries(slugs.map((s) => [s, "running"]));
    },
    async inspectWorkload(slug) {
      return {
        slug,
        status: "running",
        workspaceExists: true,
        composeExists: true,
        caddyRouteConfigured: false,
        caddyDomains: [],
        containers: [],
        lockedApartmentCompliant: true,
        httpProbe: null,
      };
    },
    async waitForReadiness(slug) {
      return {
        ready: true,
        slug,
        status: "running",
        attempts: 1,
        elapsedMs: 10,
        httpProbe: null,
        reason: null,
      };
    },
    async execInApp() {
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 5, truncated: false };
    },
    async runHostCommand() {
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 5, truncated: false };
    },
    async listHostFiles(input) {
      return { path: input.path, entries: [], truncated: false };
    },
    async readHostFile(input) {
      return {
        path: input.path,
        content: "",
        sizeBytes: 0,
        totalLines: 0,
        startLine: 1,
        endLine: 0,
        truncated: false,
      };
    },
    async writeHostFile(input) {
      return { ok: true, path: input.path, bytesWritten: 0, appended: false };
    },
    async deleteHostFile(input) {
      return { ok: true, path: input.path, deletedType: "file" };
    },
    async listHostServices() {
      return { services: [], truncated: false };
    },
    async manageHostService(input) {
      return {
        ok: true,
        service: input.service,
        action: input.action,
        activeState: "active",
        output: "",
      };
    },
    async dockerCleanup() {
      return { ok: true, output: "", reclaimedSummary: "0B" };
    },
  };
  return bridge;
}

async function mcpPost(
  app: ReturnType<typeof createVpsAgentApp>["app"],
  token: string,
  method: string,
  params: Record<string, unknown>,
) {
  const res = await app.request("https://vps.example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      host: "vps.example.com",
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    result?: {
      content?: Array<{ text?: string }>;
      contents?: Array<{ text?: string }>;
      isError?: boolean;
    };
    error?: { message?: string };
  };
}

describe("Performance telemetry API & MCP tools", () => {
  it("serves owner /api/performance, persists history, and enforces app-lock boundaries in MCP", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-perf-api-"));
    const store = new RegistryStore(path.join(tmpDir, "registry.db"), {
      encryptionSecret: "perf-api-encryption-secret-32-by",
    });
    try {
      const bridge = createPerfMockBridge();
      const { app } = createVpsAgentApp({
        store,
        bridge,
        appsRoot: path.join(tmpDir, "apps"),
        sessionSecret: "perf-api-session-secret-32-bytes",
        claimToken: "claim-perf-token",
        trustProxy: true,
      });

      store.updateSetupState({
        claimed: true,
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });
      await store.setAdminPassphrase("super-secure-passphrase");
      store.upsertApp({
        slug: "blog",
        name: "Blog",
        sourceType: "image",
        image: "nginx:alpine",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: path.join(tmpDir, "apps", "blog"),
        internalPort: 80,
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 512,
        companions: [],
      });

      // Unauthenticated request to /api/performance must be rejected
      const unauth = await app.request("https://vps.example.com/api/performance", {
        headers: { host: "vps.example.com", "x-forwarded-proto": "https" },
      });
      expect(unauth.status).toBe(401);

      const loginRes = await app.request("https://vps.example.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://vps.example.com",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ passphrase: "super-secure-passphrase" }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
      const authHeaders = {
        cookie,
        host: "vps.example.com",
        "x-forwarded-proto": "https",
      };

      // Invalid range returns 400
      const badRange = await app.request(
        "https://vps.example.com/api/performance?range=7d",
        { headers: authHeaders },
      );
      expect(badRange.status).toBe(400);

      // Valid owner request returns rich telemetry, containers, top processes, history, summary & insights
      const perfRes = await app.request(
        "https://vps.example.com/api/performance?range=1h",
        { headers: authHeaders },
      );
      expect(perfRes.status).toBe(200);
      const perfBody = (await perfRes.json()) as {
        metrics: { cpuUsagePercent?: number; swapUsedMb?: number };
        containers: Array<{ appSlug: string | null }>;
        topProcesses: Array<{ name: string }>;
        history: Array<{ cpuPercent: number }>;
        summary: { sampleCount: number };
        insights: Array<{ id: string }>;
      };
      expect(perfBody.metrics.cpuUsagePercent).toBe(78.4);
      expect(perfBody.metrics.swapUsedMb).toBe(920);
      expect(perfBody.containers).toHaveLength(3);
      expect(perfBody.topProcesses).toHaveLength(2);
      expect(perfBody.history.length).toBeGreaterThanOrEqual(1);
      expect(perfBody.summary.sampleCount).toBeGreaterThanOrEqual(1);
      expect(perfBody.insights.map((i) => i.id)).toContain("cpu-steal");
      expect(perfBody.insights.map((i) => i.id)).toContain("swap-pressure");

      // Overview also returns persisted telemetryHistory + insights
      const ovRes = await app.request("https://vps.example.com/api/overview", {
        headers: authHeaders,
      });
      expect(ovRes.status).toBe(200);
      const ovBody = (await ovRes.json()) as {
        telemetryHistory: Array<{ cpuPercent: number }>;
        insights: Array<{ id: string }>;
      };
      expect(ovBody.telemetryHistory.length).toBeGreaterThanOrEqual(1);
      expect(ovBody.insights.length).toBeGreaterThanOrEqual(1);

      // Unrestricted read-only MCP token can read full performance & history
      const { rawToken: readOnlyToken } = store.createMcpToken({
        name: "Monitor AI",
        scope: "read-only",
      });

      const fullPerfCall = await mcpPost(app, readOnlyToken, "tools/call", {
        name: "get_host_performance",
        arguments: { range: "1h" },
      });
      expect(fullPerfCall.result?.isError).not.toBe(true);
      const fullPerfJson = JSON.parse(fullPerfCall.result!.content![0]!.text!) as {
        containers: Array<{ appSlug: string | null }>;
        topProcesses: Array<{ name: string }>;
        insights: Array<{ id: string }>;
      };
      expect(fullPerfJson.containers).toHaveLength(3);
      expect(fullPerfJson.topProcesses).toHaveLength(2);
      expect(fullPerfJson.insights.map((i) => i.id)).toContain("cpu-steal");

      const histCall = await mcpPost(app, readOnlyToken, "tools/call", {
        name: "get_telemetry_history",
        arguments: { range: "1h", maxPoints: 30 },
      });
      expect(histCall.result?.isError).not.toBe(true);
      const histJson = JSON.parse(histCall.result!.content![0]!.text!) as {
        range: string;
        samples: unknown[];
        summary: { sampleCount: number };
      };
      expect(histJson.range).toBe("1h");
      expect(histJson.samples.length).toBeGreaterThanOrEqual(1);
      expect(histJson.summary.sampleCount).toBeGreaterThanOrEqual(1);

      // App-locked MCP token (locked to "blog") MUST NOT see "billing" containers, "billing" insights, or host processes!
      const { rawToken: blogToken } = store.createMcpToken({
        name: "Blog Only",
        scope: "read-only",
        allowedSlugs: ["blog"],
      });

      const scopedCall = await mcpPost(app, blogToken, "tools/call", {
        name: "get_host_performance",
        arguments: {},
      });
      const scopedText = scopedCall.result!.content![0]!.text!;
      expect(scopedText).not.toContain("billing");
      expect(scopedText).not.toContain("vpsagent-api");
      const scopedJson = JSON.parse(scopedText) as {
        containers: Array<{ appSlug: string | null }>;
        topProcesses: unknown[];
        processesHiddenForAppScope?: boolean;
      };
      expect(scopedJson.containers.map((c) => c.appSlug)).toEqual(["blog"]);
      expect(scopedJson.topProcesses).toEqual([]);
      expect(scopedJson.processesHiddenForAppScope).toBe(true);

      // Same isolation on MCP resource vpsagent://server/performance
      const scopedRes = await mcpPost(app, blogToken, "resources/read", {
        uri: "vpsagent://server/performance",
      });
      const scopedResText = scopedRes.result!.contents![0]!.text!;
      expect(scopedResText).not.toContain("billing");
      expect(scopedResText).toContain("blog");
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("degrades gracefully when connected to a legacy Runtime Bridge without getHostPerformance", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-perf-legacy-"));
    const store = new RegistryStore(path.join(tmpDir, "registry.db"), {
      encryptionSecret: "legacy-perf-secret-32-bytes-long",
    });
    try {
      const bridge = createPerfMockBridge({ includePerformanceMethod: false });
      const { app } = createVpsAgentApp({
        store,
        bridge,
        appsRoot: path.join(tmpDir, "apps"),
        sessionSecret: "legacy-perf-session-secret-32byt",
        claimToken: "claim-legacy",
        trustProxy: true,
      });
      store.updateSetupState({
        claimed: true,
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });
      await store.setAdminPassphrase("super-secure-passphrase");
      store.upsertApp({
        slug: "blog",
        name: "Blog",
        sourceType: "image",
        image: "nginx:alpine",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: path.join(tmpDir, "apps", "blog"),
        internalPort: 80,
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 512,
        companions: [],
      });
      const loginRes = await app.request("https://vps.example.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://vps.example.com",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ passphrase: "super-secure-passphrase" }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

      const res = await app.request("https://vps.example.com/api/performance", {
        headers: {
          cookie,
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        dockerStatsAvailable: boolean;
        containers: unknown[];
        topProcesses: unknown[];
      };
      expect(body.dockerStatsAvailable).toBe(false);
      expect(body.containers).toEqual([]);
      expect(body.topProcesses).toEqual([]);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
