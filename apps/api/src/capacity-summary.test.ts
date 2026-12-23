import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RegistryStore,
  type RuntimeBridge,
  type RuntimeHostStatsResult,
  T3_CODE_TEMPLATE,
  generateApartmentBlueprint,
  parseCpuLimitToMcpu,
} from "@vpsagent/shared";
import { describe, expect, it, vi } from "vitest";
import { createVpsAgentApp } from "./app.js";
import {
  FLEET_PLACEMENT_PAUSED_SETTING,
  buildLocalCapacitySummary,
} from "./capacity-summary.js";
import { TelemetryCollector } from "./telemetry.js";

const T3_CODE_SOURCE = T3_CODE_TEMPLATE.source as Extract<
  typeof T3_CODE_TEMPLATE.source,
  { type: "git" }
>;

function makeStats(overrides?: {
  platform?: string;
  cpuCount?: number;
  cpuUsagePercent?: number | undefined;
  includeCpuUsage?: boolean;
  loadAverage1m?: number;
  memoryTotalMb?: number;
  memoryAvailableMb?: number | undefined;
  includeMemoryAvailable?: boolean;
  totalGb?: number;
  usedGb?: number;
  freeGb?: number;
  filesystems?: RuntimeHostStatsResult["filesystems"];
  collectedAt?: string;
}): RuntimeHostStatsResult {
  const includeCpu = overrides?.includeCpuUsage ?? true;
  const includeMemAvail = overrides?.includeMemoryAvailable ?? true;
  const cpuPct = overrides?.cpuUsagePercent ?? 15;
  return {
    metrics: {
      hostname: "secret-internal-host-name",
      platform: overrides?.platform ?? "linux-x86_64",
      uptimeSeconds: 7200,
      cpuCount: overrides?.cpuCount ?? 4,
      loadAverage1m: overrides?.loadAverage1m ?? 0.25,
      ...(includeCpu ? { cpuUsagePercent: cpuPct } : {}),
      cpuBreakdown: {
        userPercent: 10,
        systemPercent: 4,
        iowaitPercent: 0.5,
        stealPercent: 0.5,
        idlePercent: 85,
      },
      memoryTotalMb: overrides?.memoryTotalMb ?? 4096,
      memoryUsedMb: 1200,
      ...(includeMemAvail
        ? { memoryAvailableMb: overrides?.memoryAvailableMb ?? 2896 }
        : {}),
      memoryUsagePercent: 29.3,
      swapTotalMb: 1024,
      swapUsedMb: 0,
      swapUsagePercent: 0,
      pressure: {
        cpu: {
          someAvg10: 0,
          someAvg60: 0,
          someAvg300: 0,
          fullAvg10: null,
          fullAvg60: null,
          fullAvg300: null,
        },
        memory: {
          someAvg10: 0,
          someAvg60: 0,
          someAvg300: 0,
          fullAvg10: 0,
          fullAvg60: 0,
          fullAvg300: 0,
        },
        io: {
          someAvg10: 0,
          someAvg60: 0,
          someAvg300: 0,
          fullAvg10: 0,
          fullAvg60: 0,
          fullAvg300: 0,
        },
      },
      collectedAt: overrides?.collectedAt ?? "2026-12-14T10:00:00.000Z",
    },
    disk: {
      totalGb: overrides?.totalGb ?? 40,
      usedGb: overrides?.usedGb ?? 10,
      freeGb: overrides?.freeGb ?? 30,
      usedPercent: 25,
      mount: "/",
    },
    ...(overrides?.filesystems !== undefined
      ? { filesystems: overrides.filesystems }
      : {
          filesystems: [
            {
              deviceId: "dev:2049",
              coveredRoles: ["docker", "app_data", "tmp", "backup_staging"],
              totalMb: 40_960,
              freeMb: 30_720,
              usedMb: 10_240,
              totalInodes: 2_000_000,
              freeInodes: 1_800_000,
            },
          ],
        }),
  };
}

function createNoopBridge(stats: RuntimeHostStatsResult): {
  bridge: RuntimeBridge;
  getHostStats: ReturnType<typeof vi.fn>;
  getHostPerformance: ReturnType<typeof vi.fn>;
  getStatuses: ReturnType<typeof vi.fn>;
  inspectWorkload: ReturnType<typeof vi.fn>;
} {
  const getHostStats = vi.fn(async () => stats);
  const getHostPerformance = vi.fn(async () => ({
    metrics: stats.metrics,
    disk: stats.disk,
    ...(stats.filesystems ? { filesystems: stats.filesystems } : {}),
    containers: [],
    topProcesses: [],
    dockerStatsAvailable: true,
    collectedAt: stats.metrics.collectedAt,
  }));
  const getStatuses = vi.fn(async () => ({}));
  const inspectWorkload = vi.fn(async () => {
    throw new Error("should not be called");
  });

  const bridge: RuntimeBridge = {
    ping: async () => ({
      ok: true,
      version: "0.1.0",
      hostAppsRoot: "/var/lib/vpsagent/apps",
      hostAdminEnabled: false,
    }),
    getHostStats,
    getHostPerformance,
    lifecycle: async () => {
      throw new Error("not implemented");
    },
    buildGit: async () => {
      throw new Error("not implemented");
    },
    getLogs: async () => ({ slug: "", lines: [] }),
    routeCaddy: async () => ({ ok: true, domain: "", routePath: "" }),
    removeApp: async () => ({ ok: true, slug: "" }),
    getStatuses,
    inspectWorkload,
    checkReadiness: async () => ({
      slug: "",
      ready: true,
      attempts: 1,
      status: "running",
      containerStatus: "running",
      httpOk: true,
      httpStatus: 200,
      detail: "ok",
    }),
    execInApp: async () => ({
      slug: "",
      exitCode: 0,
      output: "",
      durationMs: 1,
    }),
    createAppBackup: async () => ({
      filename: "a.tar.gz",
      contentBase64: "",
      sizeBytes: 0,
    }),
    createCoreBackup: async () => ({
      filename: "c.tar.gz",
      contentBase64: "",
      sizeBytes: 0,
    }),
  };

  return { bridge, getHostStats, getHostPerformance, getStatuses, inspectWorkload };
}

/**
 * Parses actual `cpus:` and `mem_limit:` directives from a generated `docker-compose.yml`
 * to prove our local capacity summary matches the real Docker Compose limits 1:1.
 */
function sumLimitsFromComposeYaml(composeYaml: string): {
  cpuMcpu: number;
  memoryMb: number;
} {
  let cpuMcpu = 0;
  let memoryMb = 0;
  for (const line of composeYaml.split("\n")) {
    const cpuMatch = /^\s+cpus:\s*"([^"]+)"\s*$/.exec(line);
    if (cpuMatch) {
      cpuMcpu += parseCpuLimitToMcpu(cpuMatch[1]!);
    }
    const memMatch = /^\s+mem_limit:\s*"(\d+)m"\s*$/.exec(line);
    if (memMatch) {
      memoryMb += Number.parseInt(memMatch[1]!, 10);
    }
  }
  return { cpuMcpu, memoryMb };
}

function recordWarmedUpTelemetry(
  collector: TelemetryCollector,
  baseTimeMs: number,
  buildStats: (iso: string, index: number) => RuntimeHostStatsResult,
) {
  for (let i = 0; i < 3; i += 1) {
    const t = baseTimeMs + i * 30_000;
    collector.recordFromStats(buildStats(new Date(t).toISOString(), i), {
      nowMs: t,
    });
  }
}

describe("PR 2: local read-only capacity summary", () => {
  it("matches generated Docker Compose limits across apps, companions, templates, stopped, and error apps", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-cap-pr2-"));
    const store = new RegistryStore(
      path.join(tmp, "registry.db"),
      "test-encryption-secret-for-pr2-capacity-tests-32b",
    );

    try {
      // 1. Running app with Postgres + Redis
      store.upsertApp({
        slug: "shop-api",
        name: "Shop API",
        sourceType: "image",
        image: "nginx:alpine",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: path.join(tmp, "shop-api"),
        internalPort: 8080,
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 512,
        companions: [{ type: "postgres" }, { type: "redis" }],
      });
      const bp1 = generateApartmentBlueprint({
        slug: "shop-api",
        sourceType: "image",
        image: "nginx:alpine",
        cpuLimit: "0.5",
        memoryLimitMb: 512,
        companions: [{ type: "postgres" }, { type: "redis" }],
      });

      // 2. Stopped T3 Code template app
      store.upsertApp({
        slug: "dev-t3",
        name: "Dev T3",
        sourceType: "git",
        image: "vpsagent-app-dev-t3:latest",
        gitRepoUrl: T3_CODE_SOURCE.repoUrl,
        gitBranch: T3_CODE_SOURCE.branch,
        dockerfilePath: T3_CODE_SOURCE.dockerfilePath,
        domain: null,
        folderPath: path.join(tmp, "dev-t3"),
        internalPort: T3_CODE_TEMPLATE.internalPort,
        status: "stopped",
        cpuLimit: T3_CODE_TEMPLATE.cpuLimit,
        memoryLimitMb: T3_CODE_TEMPLATE.memoryLimitMb,
        companions: [],
        runtimeOptions: T3_CODE_TEMPLATE.runtimeOptions,
      });
      const bp2 = generateApartmentBlueprint({
        slug: "dev-t3",
        sourceType: "git",
        gitRepoUrl: T3_CODE_SOURCE.repoUrl,
        gitBranch: T3_CODE_SOURCE.branch,
        dockerfilePath: T3_CODE_SOURCE.dockerfilePath,
        cpuLimit: T3_CODE_TEMPLATE.cpuLimit,
        memoryLimitMb: T3_CODE_TEMPLATE.memoryLimitMb,
        shmSizeMb: T3_CODE_TEMPLATE.runtimeOptions.shmSizeMb,
        pidsLimit: T3_CODE_TEMPLATE.runtimeOptions.pidsLimit,
      });

      // 3. Failed (`error`) app still holding containers/data
      store.upsertApp({
        slug: "broken-worker",
        name: "Broken Worker",
        sourceType: "image",
        image: "alpine:3.20",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: path.join(tmp, "broken-worker"),
        internalPort: 8080,
        status: "error",
        cpuLimit: "0.25",
        memoryLimitMb: 128,
        companions: [{ type: "postgres" }],
      });
      const bp3 = generateApartmentBlueprint({
        slug: "broken-worker",
        sourceType: "image",
        image: "alpine:3.20",
        cpuLimit: "0.25",
        memoryLimitMb: 128,
        companions: [{ type: "postgres" }],
      });

      const expectedCpu =
        sumLimitsFromComposeYaml(bp1.composeYaml).cpuMcpu +
        sumLimitsFromComposeYaml(bp2.composeYaml).cpuMcpu +
        sumLimitsFromComposeYaml(bp3.composeYaml).cpuMcpu;
      const expectedMem =
        sumLimitsFromComposeYaml(bp1.composeYaml).memoryMb +
        sumLimitsFromComposeYaml(bp2.composeYaml).memoryMb +
        sumLimitsFromComposeYaml(bp3.composeYaml).memoryMb;

      const baseMs = Date.parse("2026-12-14T10:00:00.000Z");
      const { bridge } = createNoopBridge(makeStats());
      const collector = new TelemetryCollector({ store, bridge });
      recordWarmedUpTelemetry(collector, baseMs, (iso) =>
        makeStats({
          cpuCount: 8,
          memoryTotalMb: 16_384,
          memoryAvailableMb: 12_000,
          collectedAt: iso,
        }),
      );

      const summary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collector,
        nowMs: baseMs + 65_000,
      });

      expect(summary.snapshot.cpu.committedMcpu).toBe(expectedCpu);
      expect(summary.snapshot.memory.committedMb).toBe(expectedMem);
      expect(summary.counts).toEqual({
        appsTotal: 3,
        appsRunning: 1,
        appsStopped: 1,
        appsError: 1,
        appsProvisioningOrBuilding: 0,
        previewsActive: 0,
        companionsPostgres: 2,
        companionsRedis: 1,
      });
      expect(summary.baselineFit.verdict).toBe("fit");
      // Snapshot must never leak hostnames or app slugs
      const rawJson = JSON.stringify(summary.snapshot);
      expect(rawJson).not.toContain("secret-internal-host-name");
      expect(rawJson).not.toContain("shop-api");
      expect(rawJson).not.toContain("broken-worker");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("respects reserved disk blocks, free inodes, legacy mount fallback, and normalized architecture", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-cap-pr2-disk-"));
    const store = new RegistryStore(
      path.join(tmp, "registry.db"),
      "test-encryption-secret-for-pr2-capacity-tests-32b",
    );

    try {
      const baseMs = Date.parse("2026-12-14T10:00:00.000Z");
      const { bridge } = createNoopBridge(makeStats());
      const collector = new TelemetryCollector({ store, bridge });

      // 1. Modern bridge: 10 GiB total, 3 GiB used, but ONLY 2.5 GiB unprivileged free (4.5 GiB reserved!)
      // Floor = max(2048, ceil(15% of 10240=1536)) = 2048 MiB -> room = 2560 - 2048 = 512 MiB
      // Baseline needs 512 + 256 = 768 MiB -> MUST exclude even though total - used = 7 GiB!
      recordWarmedUpTelemetry(collector, baseMs, (iso) =>
        makeStats({
          platform: "linux-aarch64",
          collectedAt: iso,
          filesystems: [
            {
              deviceId: "dev:2049",
              coveredRoles: ["docker", "app_data", "tmp", "backup_staging"],
              totalMb: 10_240,
              usedMb: 3_072,
              freeMb: 2_560, // excludes root-reserved blocks!
              totalInodes: 500_000,
              freeInodes: 400_000,
            },
          ],
        }),
      );

      const reservedSummary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collector,
        nowMs: baseMs + 65_000,
      });
      expect(reservedSummary.snapshot.arch).toBe("arm64");
      expect(reservedSummary.room.minDiskRoomMb).toBe(512);
      expect(reservedSummary.baselineFit.verdict).toBe("excluded");
      expect(reservedSummary.baselineFit.reasons.map((r) => r.code)).toContain(
        "disk_insufficient",
      );

      // 2. Plenty of free GiB, but free inodes below 10% / 25,000 floor -> excluded
      const collectorInodes = new TelemetryCollector({ store, bridge });
      recordWarmedUpTelemetry(collectorInodes, baseMs, (iso) =>
        makeStats({
          platform: "linux-x86_64",
          collectedAt: iso,
          filesystems: [
            {
              deviceId: "dev:2049",
              coveredRoles: ["docker", "app_data", "tmp", "backup_staging"],
              totalMb: 40_960,
              freeMb: 30_720,
              totalInodes: 200_000,
              freeInodes: 18_000, // below 25,000 floor!
            },
          ],
        }),
      );
      const inodeSummary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collectorInodes,
        nowMs: baseMs + 65_000,
      });
      expect(inodeSummary.snapshot.arch).toBe("amd64");
      expect(inodeSummary.baselineFit.verdict).toBe("excluded");
      expect(inodeSummary.baselineFit.reasons.map((r) => r.code)).toContain(
        "inodes_insufficient",
      );

      // 3. Legacy bridge without `filesystems`: uses `disk.freeGb` (NOT totalGb - usedGb)
      // and conservatively marks mount coverage incomplete (`needs_local_review`).
      const collectorLegacy = new TelemetryCollector({ store, bridge });
      recordWarmedUpTelemetry(collectorLegacy, baseMs, (iso) =>
        makeStats({
          collectedAt: iso,
          totalGb: 20,
          usedGb: 5, // total - used = 15 GiB, but freeGb = 10 GiB due to reserved blocks
          freeGb: 10,
          filesystems: [],
        }),
      );
      const legacySummary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collectorLegacy,
        nowMs: baseMs + 65_000,
      });
      expect(legacySummary.snapshot.filesystems[0]?.freeMb).toBe(10 * 1024);
      expect(legacySummary.snapshot.filesystems[0]?.coveredRoles).toEqual(["app_data"]);
      expect(legacySummary.baselineFit.verdict).toBe("needs_local_review");
      expect(legacySummary.baselineFit.reasons.map((r) => r.code)).toContain(
        "mount_coverage_incomplete",
      );
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces missing CPU readings, 1-minute CPU warmup, RestartRecovery busy states, pause, and heavy work", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-cap-pr2-state-"));
    const store = new RegistryStore(
      path.join(tmp, "registry.db"),
      "test-encryption-secret-for-pr2-capacity-tests-32b",
    );

    try {
      const baseMs = Date.parse("2026-12-14T10:00:00.000Z");
      const { bridge } = createNoopBridge(makeStats());

      // 1. Missing measured cpuUsagePercent (only loadAverage1m present) -> NEVER fakes CPU usage
      const collectorNoCpu = new TelemetryCollector({ store, bridge });
      for (let i = 0; i < 3; i += 1) {
        const t = baseMs + i * 30_000;
        collectorNoCpu.recordFromStats(
          makeStats({
            includeCpuUsage: false,
            loadAverage1m: 0.1,
            collectedAt: new Date(t).toISOString(),
          }),
          { nowMs: t },
        );
      }
      const noCpuSummary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collectorNoCpu,
        nowMs: baseMs + 65_000,
      });
      expect(noCpuSummary.snapshot.cpuWarmupComplete).toBe(false);
      expect(noCpuSummary.snapshot.cpu.avgUtilization1mPercent).toBeNull();
      expect(noCpuSummary.baselineFit.verdict).toBe("needs_local_review");
      expect(noCpuSummary.baselineFit.reasons.map((r) => r.code)).toContain(
        "cpu_warmup_incomplete",
      );

      // 2. Partial CPU warmup (only 30s span, < 60s required) -> needs_local_review
      const collectorWarming = new TelemetryCollector({ store, bridge });
      collectorWarming.recordFromStats(
        makeStats({ cpuUsagePercent: 12, collectedAt: new Date(baseMs).toISOString() }),
        { nowMs: baseMs },
      );
      collectorWarming.recordFromStats(
        makeStats({
          cpuUsagePercent: 18,
          collectedAt: new Date(baseMs + 30_000).toISOString(),
        }),
        { nowMs: baseMs + 30_000 },
      );
      const warmingSummary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collectorWarming,
        nowMs: baseMs + 35_000,
      });
      expect(warmingSummary.snapshot.cpuWarmupComplete).toBe(false);
      // Interval-weighted 1m average over the single 30s delta [t0, t0+30s] is 18%
      expect(warmingSummary.snapshot.cpu.avgUtilization1mPercent).toBe(18);
      expect(warmingSummary.baselineFit.verdict).toBe("needs_local_review");

      // Add the 60s sample -> warmup completes -> fits!
      collectorWarming.recordFromStats(
        makeStats({
          cpuUsagePercent: 15,
          collectedAt: new Date(baseMs + 60_000).toISOString(),
        }),
        { nowMs: baseMs + 60_000 },
      );
      const warmedSummary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collectorWarming,
        nowMs: baseMs + 65_000,
      });
      expect(warmedSummary.snapshot.cpuWarmupComplete).toBe(true);
      expect(warmedSummary.baselineFit.verdict).toBe("fit");

      // 3. RestartRecovery busy states: scheduled -> rebooting, checking -> recovering
      const rebootingSummary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collectorWarming,
        restartRecovery: {
          status: () => ({
            id: "r1",
            requestedAt: new Date(baseMs).toISOString(),
            bootConfirmedAt: null,
            finishedAt: null,
            phase: "scheduled",
            apps: [],
          }),
        },
        nowMs: baseMs + 65_000,
      });
      expect(rebootingSummary.snapshot.operationalState).toBe("rebooting");
      expect(rebootingSummary.baselineFit.verdict).toBe("excluded");
      expect(rebootingSummary.baselineFit.reasons.map((r) => r.code)).toContain(
        "server_rebooting",
      );

      const recoveringSummary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collectorWarming,
        restartRecovery: {
          status: () => ({
            id: "r1",
            requestedAt: new Date(baseMs).toISOString(),
            bootConfirmedAt: new Date(baseMs + 30_000).toISOString(),
            finishedAt: null,
            phase: "checking",
            apps: [],
          }),
        },
        nowMs: baseMs + 65_000,
      });
      expect(recoveringSummary.snapshot.operationalState).toBe("recovering");
      expect(recoveringSummary.baselineFit.verdict).toBe("excluded");
      expect(recoveringSummary.baselineFit.reasons.map((r) => r.code)).toContain(
        "server_recovering",
      );

      // 4. Placement pause & heavy work (backup running)
      store.setSetting(FLEET_PLACEMENT_PAUSED_SETTING, true);
      const pausedSummary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collectorWarming,
        isHeavyWorkActive: () => true,
        nowMs: baseMs + 65_000,
      });
      expect(pausedSummary.snapshot.operationalState).toBe("paused");
      expect(pausedSummary.snapshot.heavyWorkActive).toBe(true);
      expect(pausedSummary.baselineFit.verdict).toBe("excluded");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves GET /api/capacity/summary for owner only with zero Docker or bridge calls", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-cap-pr2-api-"));
    const store = new RegistryStore(
      path.join(tmp, "registry.db"),
      "test-encryption-secret-for-pr2-capacity-tests-32b",
    );

    try {
      const baseMs = Date.now() - 65_000;
      const stats = makeStats({ collectedAt: new Date(baseMs + 60_000).toISOString() });
      const { bridge, getHostStats, getHostPerformance, getStatuses, inspectWorkload } =
        createNoopBridge(stats);
      const telemetryCollector = new TelemetryCollector({ store, bridge });

      const { app } = createVpsAgentApp({
        store,
        bridge,
        appsRoot: path.join(tmp, "apps"),
        sessionSecret: "test-session-secret-for-pr2-capacity-tests-32b",
        trustProxy: true,
        telemetryCollector,
      });

      store.updateSetupState({
        claimed: true,
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });
      await store.setAdminPassphrase("VeryStrongTestPassword123!");

      // Unauthenticated request is rejected
      const unauthRes = await app.request("https://vps.example.com/api/capacity/summary", {
        headers: { host: "vps.example.com", "x-forwarded-proto": "https" },
      });
      expect(unauthRes.status).toBe(401);

      // Sign in as owner to obtain session cookie
      const loginRes = await app.request("https://vps.example.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://vps.example.com",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ passphrase: "VeryStrongTestPassword123!" }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect(cookie).toContain("vpsagent_session=");
      const authHeaders = {
        cookie,
        host: "vps.example.com",
        "x-forwarded-proto": "https",
      };

      // Cold server before any sample -> honest metrics_unavailable, ZERO bridge calls
      const coldRes = await app.request("https://vps.example.com/api/capacity/summary", {
        headers: authHeaders,
      });
      expect(coldRes.status).toBe(200);
      const coldBody = (await coldRes.json()) as {
        snapshot: { operationalState: string };
        baselineFit: { verdict: string };
      };
      expect(coldBody.snapshot.operationalState).toBe("metrics_unavailable");
      expect(coldBody.baselineFit.verdict).toBe("needs_local_review");

      // Feed 1 minute of raw sampler readings directly into telemetryCollector
      recordWarmedUpTelemetry(telemetryCollector, baseMs, (iso) =>
        makeStats({ collectedAt: iso }),
      );

      // Repeated refreshes must serve straight from cache with ZERO bridge/Docker calls
      for (let i = 0; i < 3; i += 1) {
        const res = await app.request("https://vps.example.com/api/capacity/summary", {
          headers: authHeaders,
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          snapshot: { operationalState: string; arch: string; cpuWarmupComplete: boolean };
          baselineFit: { verdict: string };
        };
        expect(body.snapshot.operationalState).toBe("active");
        expect(body.snapshot.arch).toBe("amd64");
        expect(body.snapshot.cpuWarmupComplete).toBe(true);
        expect(body.baselineFit.verdict).toBe("fit");
      }

      expect(getHostStats).not.toHaveBeenCalled();
      expect(getHostPerformance).not.toHaveBeenCalled();
      expect(getStatuses).not.toHaveBeenCalled();
      expect(inspectWorkload).not.toHaveBeenCalled();
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses interval-weighted 1m CPU averages, preserves warmup across healthy polls, and rejects older raw stats", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-cap-telemetry-"));
    const store = new RegistryStore(path.join(tmp, "registry.db"), {
      encryptionSecret: "cap-telemetry-secret-32-bytes-long",
    });

    try {
      const { bridge } = createNoopBridge(makeStats());
      const collector = new TelemetryCollector({ store, bridge });
      const t0 = Date.parse("2026-12-14T10:00:00.000Z");

      // Record baseline at t0, then 50s at 100% CPU, then ten 1s bursts at 50% CPU
      // Expected interval-weighted average over [t0, t0+60s]: (50*100 + 10*50) / 60 = 91.67 -> ~91.7%
      collector.recordFromStats(
        makeStats({ cpuUsagePercent: 100, collectedAt: new Date(t0).toISOString() }),
        { nowMs: t0, force: true },
      );
      collector.recordFromStats(
        makeStats({
          cpuUsagePercent: 100,
          collectedAt: new Date(t0 + 50_000).toISOString(),
        }),
        { nowMs: t0 + 50_000, force: true },
      );
      for (let i = 1; i <= 10; i += 1) {
        const ts = t0 + 50_000 + i * 1_000;
        collector.recordFromStats(
          makeStats({ cpuUsagePercent: 50, collectedAt: new Date(ts).toISOString() }),
          { nowMs: ts, force: true },
        );
      }
      const weighted = collector.getRawCapacityTelemetry(t0 + 60_000);
      expect(weighted.cpuWarmupComplete).toBe(true);
      expect(weighted.avgCpu1mPercent).toBeGreaterThan(90);
      expect(weighted.avgCpu1mPercent).toBeLessThan(93);

      // Healthy 30s polling keeps warmupComplete true well past 90s even when only
      // 2 recent points remain inside the 60s window
      collector.recordFromStats(
        makeStats({
          cpuUsagePercent: 25,
          collectedAt: new Date(t0 + 90_000).toISOString(),
        }),
        { nowMs: t0 + 90_000, force: true },
      );
      collector.recordFromStats(
        makeStats({
          cpuUsagePercent: 25,
          collectedAt: new Date(t0 + 120_000).toISOString(),
        }),
        { nowMs: t0 + 120_000, force: true },
      );
      const sustained = collector.getRawCapacityTelemetry(t0 + 125_000);
      expect(sustained.cpuWarmupComplete).toBe(true);

      // Older cached stats must NEVER overwrite newer latestRawStats
      const newerIso = new Date(t0 + 120_000).toISOString();
      const olderIso = new Date(t0 + 10_000).toISOString();
      collector.recordFromStats(
        makeStats({ memoryAvailableMb: 999, collectedAt: olderIso }),
        { nowMs: t0 + 125_000 },
      );
      expect(
        collector.getRawCapacityTelemetry(t0 + 125_000).latestStats?.metrics.collectedAt,
      ).toBe(newerIso);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
