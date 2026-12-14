import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RegistryStore,
  type RuntimeBridge,
  type RuntimeHostStatsResult,
} from "@vpsagent/shared";
import { describe, expect, it, vi } from "vitest";
import {
  AdmissionController,
  CapacityAdmissionError,
} from "./admission-controller.js";
import { createVpsAgentApp } from "./app.js";
import { buildLocalCapacitySummary } from "./capacity-summary.js";
import { AppExecutor } from "./executor.js";
import { TelemetryCollector } from "./telemetry.js";

function makeStats(overrides?: {
  memoryTotalMb?: number;
  memoryAvailableMb?: number;
  diskTotalMb?: number;
  diskFreeMb?: number;
  cpuCount?: number;
  cpuUsagePercent?: number;
  psiMemFullAvg10?: number;
  collectedAt?: string;
}): RuntimeHostStatsResult {
  const totalMb = overrides?.diskTotalMb ?? 20_000; // 15% floor = 3000 MiB
  const freeMb = overrides?.diskFreeMb ?? 12_000; // room = 9000 MiB
  return {
    metrics: {
      hostname: "target-vps",
      platform: "linux-x86_64",
      uptimeSeconds: 3600,
      cpuCount: overrides?.cpuCount ?? 2,
      loadAverage1m: 0.2,
      cpuUsagePercent: overrides?.cpuUsagePercent ?? 15,
      cpuBreakdown: {
        userPercent: 10,
        systemPercent: 4,
        iowaitPercent: 0.5,
        stealPercent: 0.5,
        idlePercent: 85,
      },
      memoryTotalMb: overrides?.memoryTotalMb ?? 2048, // reserve = 410 MiB
      memoryUsedMb: 848,
      memoryAvailableMb: overrides?.memoryAvailableMb ?? 1200, // room = 790 MiB
      memoryUsagePercent: 41.4,
      swapTotalMb: 1024,
      swapUsedMb: 0,
      swapUsagePercent: 0,
      ...(overrides?.psiMemFullAvg10 !== undefined
        ? {
            pressure: {
              cpu: null,
              memory: {
                someAvg10: overrides.psiMemFullAvg10,
                someAvg60: overrides.psiMemFullAvg10,
                someAvg300: overrides.psiMemFullAvg10,
                fullAvg10: overrides.psiMemFullAvg10,
                fullAvg60: overrides.psiMemFullAvg10,
                fullAvg300: overrides.psiMemFullAvg10,
              },
              io: null,
            },
          }
        : {}),
      collectedAt: overrides?.collectedAt ?? new Date().toISOString(),
    },
    disk: {
      totalGb: Math.round(totalMb / 1024),
      usedGb: Math.round((totalMb - freeMb) / 1024),
      freeGb: Math.round(freeMb / 1024),
      usedPercent: 40,
      mount: "/",
    },
    filesystems: [
      {
        deviceId: "dev:2049",
        coveredRoles: ["docker", "app_data", "tmp", "backup_staging"],
        totalMb,
        freeMb,
        usedMb: totalMb - freeMb,
        totalInodes: 2_000_000,
        freeInodes: 1_800_000,
      },
    ],
  };
}

function createMockBridge(options: {
  getStats: () => Promise<RuntimeHostStatsResult> | RuntimeHostStatsResult;
  onStart?: (slug: string) => Promise<void> | void;
  getStatuses?: (slugs: string[]) => Promise<Record<string, "running" | "stopped" | "error">>;
}) {
  const startedSlugs: string[] = [];
  const bridge: RuntimeBridge = {
    ping: async () => ({
      ok: true,
      version: "0.1.0",
      hostAppsRoot: "/var/lib/vpsagent/apps",
      hostAdminEnabled: false,
    }),
    getHostStats: async () => options.getStats(),
    lifecycle: async (slug, action) => {
      if (action === "start") {
        await options.onStart?.(slug);
        startedSlugs.push(slug);
        return { ok: true, slug, action, status: "running" };
      }
      return { ok: true, slug, action, status: "stopped" };
    },
    buildGit: async () => {
      throw new Error("not used");
    },
    getLogs: async () => ({ slug: "", lines: [] }),
    routeCaddy: async () => ({ ok: true, domain: "", routePath: "" }),
    removeApp: async () => ({ ok: true, slug: "" }),
    getStatuses: async (slugs) =>
      options.getStatuses
        ? options.getStatuses(slugs)
        : Object.fromEntries(slugs.map((s) => [s, "stopped" as const])),
    inspectWorkload: async () => {
      throw new Error("not used");
    },
    waitForReadiness: async (slug) => ({
      ready: true,
      attempts: 1,
      status: "running",
      httpOk: true,
      httpStatus: 200,
      reason: `App "${slug}" is ready`,
    }),
    execInApp: async () => ({ slug: "", exitCode: 0, output: "", durationMs: 1 }),
    createAppBackup: async () => ({ filename: "a.tar.gz", contentBase64: "", sizeBytes: 0 }),
    createCoreBackup: async () => ({ filename: "c.tar.gz", contentBase64: "", sizeBytes: 0 }),
  };
  return { bridge, startedSlugs };
}

describe("PR 5: Target-local admission, disk revision retry, heavy-work coordination, and crash reconciliation", () => {
  it("races two different slugs for one last RAM slot — only one acquires and starts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pr5-race-"));
    const store = new RegistryStore(path.join(tmp, "registry.db"), {
      encryptionSecret: "pr5-test-encryption-secret-32-bytes-long",
    });

    try {
      // Server has 2048 MiB total, 1200 MiB available -> reserve 410 MiB -> 790 MiB room.
      // Only ONE 512 MiB app fits (two need 1024 MiB > 790 MiB).
      const { bridge, startedSlugs } = createMockBridge({
        getStats: async () => {
          // Small async jitter so both callers sample stats concurrently!
          await new Promise((r) => setTimeout(r, 10));
          return makeStats({ memoryTotalMb: 2048, memoryAvailableMb: 1200 });
        },
        onStart: async () => {
          await new Promise((r) => setTimeout(r, 30));
        },
      });

      const admission = new AdmissionController({ store, bridge });
      // Opt-in OFF by default
      expect(admission.isEnforced()).toBe(false);
      admission.setEnforced(true);

      const executor = new AppExecutor({
        store,
        bridge,
        appsRoot: path.join(tmp, "apps"),
        admissionController: admission,
      });

      const [resA, resB] = await Promise.allSettled([
        executor.deployApp(
          {
            slug: "app-alpha",
            name: "Alpha",
            sourceType: "image",
            image: "nginx:alpine",
            cpuLimit: "0.5",
            memoryLimitMb: 512,
          },
          "user",
        ),
        executor.deployApp(
          {
            slug: "app-beta",
            name: "Beta",
            sourceType: "image",
            image: "nginx:alpine",
            cpuLimit: "0.5",
            memoryLimitMb: 512,
          },
          "user",
        ),
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
      const rejected = [resA, resB].filter((r) => r.status === "rejected");

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(startedSlugs).toHaveLength(1);

      const err = (rejected[0] as PromiseRejectedResult).reason;
      expect(err).toBeInstanceOf(CapacityAdmissionError);
      expect((err as CapacityAdmissionError).statusCode).toBe(409);

      // Winning hold settled cleanly; no active holds left behind
      expect(store.admission.listActiveHolds()).toHaveLength(0);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("retries with a fresh sample when a disk hold settles during sampling and prevents double-counting freed/written space", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pr5-disk-"));
    const store = new RegistryStore(path.join(tmp, "registry.db"), {
      encryptionSecret: "pr5-test-encryption-secret-32-bytes-long",
    });

    try {
      // Total disk = 20,000 MiB (floor = 3,000 MiB).
      // Initially freeMb = 6,072 MiB (room = 3,072 MiB).
      let currentFreeMb = 6_072;
      const getStatsSpy = vi.fn(() =>
        makeStats({ diskTotalMb: 20_000, diskFreeMb: currentFreeMb }),
      );
      const { bridge } = createMockBridge({ getStats: getStatsSpy });

      const admission = new AdmissionController({ store, bridge });
      admission.setEnforced(true);

      // Job A acquires a 2,048 MiB disk hold (room left: 1,024 MiB)
      const jobA = await admission.acquireAdmission({
        slug: "job-a",
        action: "deploy",
        additionalCpuMcpu: 100,
        additionalMemoryMb: 64,
        diskRequirements: [{ role: "docker", peakGrowthMb: 2048 }],
        requiresHeavyWork: false,
      });
      expect(jobA.hold).not.toBeNull();
      admission.dispatchHold(jobA.hold!.id, null);

      // Job B starts sampling BEFORE Job A finishes writing 2,048 MiB to disk.
      // Mid-sample (attempt 1), Job A finishes writing (currentFreeMb drops to 4,024 MiB)
      // and settles its hold (bumping capacityRevision).
      // Job B MUST retry from step 1, re-read fresh stats (4,024 MiB -> 1,024 MiB room),
      // and REJECT its 2,048 MiB disk request!
      await expect(
        admission.acquireAdmission({
          slug: "job-b",
          action: "deploy",
          additionalCpuMcpu: 100,
          additionalMemoryMb: 64,
          diskRequirements: [{ role: "docker", peakGrowthMb: 2048 }],
          requiresHeavyWork: false,
          onAfterSampleForTest: (attempt) => {
            if (attempt === 1) {
              currentFreeMb = 4_024; // Job A wrote 2,048 MiB to disk!
              admission.settleAfterSuccess(jobA.hold!.id);
            }
          },
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "capacity_rejected",
        limitingResource: "disk",
      });
      // 1 sample for Job A + 2 samples for Job B (initial + fresh retry after revision change)
      expect(getStatsSpy).toHaveBeenCalledTimes(3);

      // Converse: Job C holds 2,048 MiB on a fresh disk (room = 3,072 MiB), then releases on failure
      // during Job D's attempt 1 -> Job D retries fresh on attempt 2 and SUCCEEDS!
      currentFreeMb = 6_072;
      const jobC = await admission.acquireAdmission({
        slug: "job-c",
        action: "deploy",
        additionalCpuMcpu: 100,
        additionalMemoryMb: 64,
        diskRequirements: [{ role: "docker", peakGrowthMb: 2048 }],
        requiresHeavyWork: false,
      });
      const jobD = await admission.acquireAdmission({
        slug: "job-d",
        action: "deploy",
        additionalCpuMcpu: 100,
        additionalMemoryMb: 64,
        diskRequirements: [{ role: "docker", peakGrowthMb: 2048 }],
        requiresHeavyWork: false,
        onAfterSampleForTest: async (attempt) => {
          if (attempt === 1) {
            await admission.releaseAfterFailure(jobC.hold!.id);
          }
        },
      });
      expect(jobD.attempts).toBe(2);
      expect(jobD.hold?.status).toBe("held");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces 60-second unstarted hold expiry, heavy-work exclusivity, and reflects pending holds in capacity summary", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pr5-ttl-"));
    const store = new RegistryStore(path.join(tmp, "registry.db"), {
      encryptionSecret: "pr5-test-encryption-secret-32-bytes-long",
    });

    try {
      let nowMs = Date.parse("2026-12-14T15:00:00.000Z");
      const { bridge } = createMockBridge({
        getStats: () => makeStats({ collectedAt: new Date(nowMs).toISOString() }),
      });
      const collector = new TelemetryCollector({ store, bridge });
      for (let i = 0; i < 3; i += 1) {
        const t = nowMs - 60_000 + i * 30_000;
        collector.recordFromStats(makeStats({ collectedAt: new Date(t).toISOString() }), {
          nowMs: t,
        });
      }

      const admission = new AdmissionController({
        store,
        bridge,
        telemetryCollector: collector,
        nowFn: () => nowMs,
      });
      admission.setEnforced(true);

      // 1. Acquire heavy-work hold -> capacity summary reflects pending RAM/CPU/disk & heavyWorkActive
      const held = await admission.acquireAdmission({
        slug: "git-app",
        action: "deploy",
        additionalCpuMcpu: 500,
        additionalMemoryMb: 256,
        diskRequirements: [{ role: "docker", peakGrowthMb: 512 }],
        requiresHeavyWork: true,
      });
      const summary = buildLocalCapacitySummary({
        store,
        telemetryCollector: collector,
        nowMs,
      });
      expect(summary.snapshot.cpu.pendingMcpu).toBe(500);
      expect(summary.snapshot.memory.pendingMb).toBe(256);
      expect(summary.snapshot.heavyWorkActive).toBe(true);
      expect(
        summary.snapshot.filesystems?.find((fs) => fs.deviceId === "dev:2049")
          ?.pendingGrowthMb,
      ).toBe(512);

      // Concurrent backup (heavy work) is rejected while git-app heavy-work hold is active
      await expect(
        admission.acquireAdmission({
          slug: "other-app",
          action: "backup",
          additionalCpuMcpu: 0,
          additionalMemoryMb: 0,
          diskRequirements: [{ role: "backup_staging", peakGrowthMb: 256 }],
          requiresHeavyWork: true,
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        reasonCodes: expect.arrayContaining(["heavy_work_in_progress"]),
      });

      // 2. Advance past 60s start deadline -> conditional dispatchHold MUST reject!
      nowMs += 61_000;
      expect(() => admission.dispatchHold(held.hold!.id, "dep-1")).toThrowError(
        /expired or was lost before start/i,
      );
      expect(store.admission.getHold(held.hold!.id)?.status).toBe("expired");
      const summaryAfterExpiry = buildLocalCapacitySummary({
        store,
        telemetryCollector: collector,
        nowMs,
      });
      expect(
        summaryAfterExpiry.snapshot.filesystems?.find(
          (fs) => fs.deviceId === "dev:2049",
        )?.pendingGrowthMb,
      ).toBe(0);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reconciles crashes before and after dispatch cleanly without duplicate starts, and blocks conflicting work on uncertain holds", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pr5-crash-"));
    const store = new RegistryStore(path.join(tmp, "registry.db"), {
      encryptionSecret: "pr5-test-encryption-secret-32-bytes-long",
    });

    try {
      let bridgeStatuses: Record<string, "running" | "stopped" | "error"> = {
        "crashed-running": "running",
        "crashed-absent": "stopped",
      };
      let failStatuses = false;

      const { bridge } = createMockBridge({
        getStats: () => makeStats(),
        getStatuses: async (slugs) => {
          if (failStatuses) throw new Error("bridge offline");
          return Object.fromEntries(
            slugs.map((s) => [s, bridgeStatuses[s] ?? "stopped"]),
          );
        },
      });

      // Dead process #1 acquires 3 holds and crashes at different points:
      const deadProc = new AdmissionController({
        store,
        bridge,
        processId: "proc_dead_001",
      });
      deadProc.setEnforced(true);

      // Case A: Crash BEFORE dispatch (unstarted hold)
      const beforeDispatch = await deadProc.acquireAdmission({
        slug: "never-started",
        action: "deploy",
        additionalCpuMcpu: 250,
        additionalMemoryMb: 128,
        diskRequirements: [{ role: "docker", peakGrowthMb: 128 }],
        requiresHeavyWork: false,
      });

      // Case B: Crash AFTER dispatch — container actually started and is running
      store.upsertApp({
        slug: "crashed-running",
        name: "Crashed Running",
        sourceType: "image",
        image: "nginx:alpine",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: path.join(tmp, "apps", "crashed-running"),
        internalPort: 8080,
        status: "provisioning",
        cpuLimit: "0.25",
        memoryLimitMb: 128,
        companions: [],
      });
      const depRunning = store.createDeployment({
        slug: "crashed-running",
        action: "deploy_app",
        actor: "user",
        sourceType: "image",
        phaseDetail: "Starting...",
      });
      const afterDispatchRunning = await deadProc.acquireAdmission({
        slug: "crashed-running",
        action: "deploy",
        additionalCpuMcpu: 250,
        additionalMemoryMb: 128,
        diskRequirements: [{ role: "docker", peakGrowthMb: 128 }],
        requiresHeavyWork: false,
      });
      deadProc.dispatchHold(afterDispatchRunning.hold!.id, depRunning.id);

      // Case C: Crash AFTER dispatch — container never started (absent/stopped)
      store.upsertApp({
        slug: "crashed-absent",
        name: "Crashed Absent",
        sourceType: "image",
        image: "nginx:alpine",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: path.join(tmp, "apps", "crashed-absent"),
        internalPort: 8080,
        status: "provisioning",
        cpuLimit: "0.25",
        memoryLimitMb: 128,
        companions: [],
      });
      const depAbsent = store.createDeployment({
        slug: "crashed-absent",
        action: "deploy_app",
        actor: "user",
        sourceType: "image",
        phaseDetail: "Starting...",
      });
      const afterDispatchAbsent = await deadProc.acquireAdmission({
        slug: "crashed-absent",
        action: "deploy",
        additionalCpuMcpu: 250,
        additionalMemoryMb: 128,
        diskRequirements: [{ role: "docker", peakGrowthMb: 128 }],
        requiresHeavyWork: false,
      });
      deadProc.dispatchHold(afterDispatchAbsent.hold!.id, depAbsent.id);

      // New process #2 boots and runs startup reconciliation!
      const liveProc = new AdmissionController({
        store,
        bridge,
        processId: "proc_live_002",
      });
      const rec = await liveProc.reconcileOnStartup();

      expect(rec).toEqual({
        expiredUnstarted: 1,
        settledDispatched: 1,
        releasedDispatched: 1,
        markedUncertain: 0,
      });
      expect(store.admission.getHold(beforeDispatch.hold!.id)?.status).toBe("expired");
      expect(store.admission.getHold(afterDispatchRunning.hold!.id)?.status).toBe(
        "settled",
      );
      expect(store.getApp("crashed-running")?.status).toBe("running");
      expect(store.getDeployment(depRunning.id)?.status).toBe("succeeded");

      expect(store.admission.getHold(afterDispatchAbsent.hold!.id)?.status).toBe(
        "released",
      );
      expect(store.getApp("crashed-absent")?.status).toBe("error");
      expect(store.getDeployment(depAbsent.id)?.status).toBe("failed");

      // Case D: Bridge unreachable during startup reconciliation -> hold retained as `uncertain`,
      // blocking conflicting work AND blocking disabling admission until reconciled!
      const uncertainHold = await deadProc.acquireAdmission({
        slug: "stuck-app",
        action: "deploy",
        additionalCpuMcpu: 250,
        additionalMemoryMb: 128,
        diskRequirements: [{ role: "docker", peakGrowthMb: 128 }],
        requiresHeavyWork: false,
      });
      deadProc.dispatchHold(uncertainHold.hold!.id, null);
      failStatuses = true;
      const recUncertain = await liveProc.reconcileOnStartup();
      expect(recUncertain.markedUncertain).toBe(1);
      expect(store.admission.getHold(uncertainHold.hold!.id)?.status).toBe("uncertain");

      // Conflicting work for stuck-app is blocked
      await expect(
        liveProc.acquireAdmission({
          slug: "stuck-app",
          action: "deploy",
          additionalCpuMcpu: 250,
          additionalMemoryMb: 128,
          diskRequirements: [{ role: "docker", peakGrowthMb: 128 }],
          requiresHeavyWork: false,
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: "uncertain_hold_blocking" });

      // Cannot disable admission while uncertain hold remains unresolved (release gate)
      expect(() => liveProc.setEnforced(false)).toThrowError(
        /active or uncertain capacity hold/i,
      );

      // Once bridge recovers, reconcile settles/releases it and disabling admission succeeds!
      failStatuses = false;
      await liveProc.reconcileOnStartup();
      expect(liveProc.setEnforced(false)).toEqual({ enforced: false });
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exposes owner-only /api/capacity/admission controls", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pr5-api-"));
    const store = new RegistryStore(path.join(tmp, "registry.db"), {
      encryptionSecret: "pr5-api-encryption-secret-32-bytes-long",
    });

    try {
      const { bridge } = createMockBridge({ getStats: () => makeStats() });
      const { app } = createVpsAgentApp({
        store,
        bridge,
        appsRoot: path.join(tmp, "apps"),
        sessionSecret: "pr5-api-session-secret-32-bytes-long",
        trustProxy: true,
      });
      store.updateSetupState({
        claimed: true,
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });
      await store.setAdminPassphrase("AdminPassword123!");

      // Unauthenticated rejected
      expect(
        (
          await app.request("https://vps.example.com/api/capacity/admission", {
            headers: { host: "vps.example.com", "x-forwarded-proto": "https" },
          })
        ).status,
      ).toBe(401);

      const loginRes = await app.request("https://vps.example.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://vps.example.com",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ passphrase: "AdminPassword123!" }),
      });
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
      const headers = {
        cookie,
        "content-type": "application/json",
        origin: "https://vps.example.com",
        host: "vps.example.com",
        "x-forwarded-proto": "https",
      };

      // Missing owner password is rejected
      const toggleNoPass = await app.request("https://vps.example.com/api/capacity/admission", {
        method: "POST",
        headers,
        body: JSON.stringify({ enforced: true }),
      });
      expect(toggleNoPass.status).toBe(400);

      // Wrong owner password is rejected with 401
      const toggleBadPass = await app.request("https://vps.example.com/api/capacity/admission", {
        method: "POST",
        headers,
        body: JSON.stringify({ enforced: true, passphrase: "WrongPassword!" }),
      });
      expect(toggleBadPass.status).toBe(401);

      // Correct owner password enables admission enforcement
      const toggleOn = await app.request("https://vps.example.com/api/capacity/admission", {
        method: "POST",
        headers,
        body: JSON.stringify({ enforced: true, passphrase: "AdminPassword123!" }),
      });
      expect(toggleOn.status).toBe(200);
      expect(await toggleOn.json()).toEqual({ enforced: true });

      const statusRes = await app.request("https://vps.example.com/api/capacity/admission", {
        headers,
      });
      expect(statusRes.status).toBe(200);
      const body = (await statusRes.json()) as { enforced: boolean; capacityRevision: number };
      expect(body.enforced).toBe(true);
      expect(body.capacityRevision).toBeGreaterThanOrEqual(1);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("evaluates exact small deltas without artificial floors and keeps indeterminate/rebuild holds uncertain", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pr5-edge-"));
    const store = new RegistryStore(path.join(tmp, "registry.db"), {
      encryptionSecret: "pr5-edge-encryption-secret-32-bytes-long",
    });

    try {
      const statuses: Record<string, "running" | "stopped" | "error"> = {
        "errored-app": "error",
        "rebuilding-app": "running",
      };
      const { bridge } = createMockBridge({
        getStats: () =>
          makeStats({
            // 2048 MiB total, reserve = 410 MiB, available = 450 MiB -> room = 40 MiB (<64 MiB!)
            memoryTotalMb: 2048,
            memoryAvailableMb: 450,
            cpuCount: 2,
            cpuUsagePercent: 10,
          }),
        getStatuses: () => statuses,
      });

      const crashedProc = new AdmissionController({
        store,
        bridge,
        processId: "proc-old",
      });
      crashedProc.setEnforced(true);

      // 1. Small delta (+10 mCPU / +16 MiB) fits in 40 MiB room (never inflated to 64 MiB floor!)
      const small = await crashedProc.acquireAdmission({
        slug: "tiny-bump",
        action: "settings_increase",
        additionalCpuMcpu: 10,
        additionalMemoryMb: 16,
        diskRequirements: [],
        requiresHeavyWork: false,
      });
      expect(small.hold).not.toBeNull();
      crashedProc.settleAfterSuccess(small.hold!.id);

      // 2. Indeterminate Docker "error" status must retain hold as uncertain (not falsely release)
      const errHold = await crashedProc.acquireAdmission({
        slug: "errored-app",
        action: "deploy",
        additionalCpuMcpu: 10,
        additionalMemoryMb: 16,
        diskRequirements: [],
        requiresHeavyWork: false,
      });
      crashedProc.dispatchHold(errHold.hold!.id, null);
      await crashedProc.releaseAfterFailure(errHold.hold!.id, {
        slug: "errored-app",
        existedBefore: false,
      });
      expect(store.admission.getHold(errHold.hold!.id)?.status).toBe("uncertain");

      // 3. Interrupted dispatched rebuild on a still-running app must stay uncertain on startup
      const rebuildHold = await crashedProc.acquireAdmission({
        slug: "rebuilding-app",
        action: "rebuild",
        additionalCpuMcpu: 0,
        additionalMemoryMb: 0,
        diskRequirements: [{ role: "docker", peakGrowthMb: 128 }],
        requiresHeavyWork: true,
      });
      crashedProc.dispatchHold(rebuildHold.hold!.id, null);

      const restartedProc = new AdmissionController({
        store,
        bridge,
        processId: "proc-new",
      });
      await restartedProc.reconcileOnStartup();
      expect(store.admission.getHold(rebuildHold.hold!.id)?.status).toBe(
        "uncertain",
      );

      // 4. When a TelemetryCollector is attached, admission requires a real warmed-up
      // 1-minute CPU average (never trusts a single instant CPU reading).
      let tNow = Date.parse("2026-12-14T16:00:00.000Z");
      const warmBridge = createMockBridge({
        getStats: () =>
          makeStats({
            collectedAt: new Date(tNow).toISOString(),
            memoryTotalMb: 4096,
            memoryAvailableMb: 3000,
            cpuCount: 4,
            cpuUsagePercent: 10,
          }),
      }).bridge;
      const coldCollector = new TelemetryCollector({ store, bridge: warmBridge });
      const gatedAdmission = new AdmissionController({
        store,
        bridge: warmBridge,
        telemetryCollector: coldCollector,
        nowFn: () => tNow,
        processId: "proc-warm",
      });
      gatedAdmission.setEnforced(true);

      await expect(
        gatedAdmission.acquireAdmission({
          slug: "cold-app",
          action: "deploy",
          additionalCpuMcpu: 500,
          additionalMemoryMb: 256,
          diskRequirements: [{ role: "docker", peakGrowthMb: 128 }],
          requiresHeavyWork: false,
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        reasonCodes: expect.arrayContaining(["cpu_warmup_incomplete"]),
      });

      // Feed 60s of samples -> warmup completes -> admission succeeds!
      coldCollector.recordFromStats(
        makeStats({ collectedAt: new Date(tNow).toISOString(), cpuUsagePercent: 10 }),
        { nowMs: tNow, force: true },
      );
      tNow += 30_000;
      coldCollector.recordFromStats(
        makeStats({ collectedAt: new Date(tNow).toISOString(), cpuUsagePercent: 10 }),
        { nowMs: tNow, force: true },
      );
      tNow += 30_000;
      const warmed = await gatedAdmission.acquireAdmission({
        slug: "warm-app",
        action: "deploy",
        additionalCpuMcpu: 500,
        additionalMemoryMb: 256,
        diskRequirements: [{ role: "docker", peakGrowthMb: 128 }],
        requiresHeavyWork: false,
      });
      expect(warmed.hold).not.toBeNull();
      gatedAdmission.settleAfterSuccess(warmed.hold!.id);

      // 5. Final live-pressure rejection on a redeploy or reused app directory preserves
      // existing files, registry metadata, and env vars untouched.
      let pressureSpike = false;
      const spikeBridge = createMockBridge({
        getStats: () =>
          makeStats({
            memoryTotalMb: 4096,
            memoryAvailableMb: 2048,
            cpuCount: 4,
            cpuUsagePercent: 10,
            psiMemFullAvg10: pressureSpike ? 25 : 0,
          }),
      }).bridge;
      const appsRoot = path.join(tmp, "apps");
      const spikeAdmission = new AdmissionController({
        store,
        bridge: spikeBridge,
        processId: "proc-spike",
      });
      spikeAdmission.setEnforced(true);
      const spikeExec = new AppExecutor({
        store,
        bridge: spikeBridge,
        appsRoot,
        admissionController: spikeAdmission,
      });

      // Scenario A: Reused slug with preserved data files (from prior delete with removeFiles=false)
      const preservedDir = path.join(appsRoot, "reused-app");
      fs.mkdirSync(path.join(preservedDir, "data"), { recursive: true });
      fs.writeFileSync(path.join(preservedDir, "data", "important.db"), "keep-me");
      const holdReuse = await spikeAdmission.acquireAdmission({
        slug: "reused-app",
        action: "deploy",
        additionalCpuMcpu: 500,
        additionalMemoryMb: 256,
        diskRequirements: [{ role: "docker", peakGrowthMb: 128 }],
        requiresHeavyWork: false,
      });
      pressureSpike = true;
      await expect(
        spikeExec.startDeployApp(
          {
            name: "Reused App",
            slug: "reused-app",
            sourceType: "image",
            image: "nginx:alpine",
            port: 80,
            cpuLimit: "0.5",
            memoryLimitMb: 256,
          },
          "user",
          { preAcquiredAdmissionHoldId: holdReuse.hold!.id },
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(
        fs.readFileSync(path.join(preservedDir, "data", "important.db"), "utf8"),
      ).toBe("keep-me");

      // Scenario B: Redeploy of existing app rejected at live pressure recheck keeps old settings & env
      pressureSpike = false;
      const existingDir = path.join(appsRoot, "live-app");
      fs.mkdirSync(existingDir, { recursive: true });
      fs.writeFileSync(path.join(existingDir, "docker-compose.yml"), "original-compose");
      store.upsertApp({
        slug: "live-app",
        name: "Live App",
        sourceType: "image",
        image: "nginx:1.25",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        folderPath: existingDir,
        internalPort: 8080,
        domain: null,
        cpuLimit: "0.5",
        memoryLimitMb: 256,
        status: "running",
      });
      store.setAppEnvVars("live-app", [
        { key: "API_MODE", value: "original", isSecret: false },
      ]);
      const holdRedeploy = await spikeAdmission.acquireAdmission({
        slug: "live-app",
        action: "deploy",
        additionalCpuMcpu: 500,
        additionalMemoryMb: 256,
        diskRequirements: [{ role: "docker", peakGrowthMb: 128 }],
        requiresHeavyWork: false,
      });
      pressureSpike = true;
      await expect(
        spikeExec.startDeployApp(
          {
            name: "Live App",
            slug: "live-app",
            sourceType: "image",
            image: "nginx:1.27",
            internalPort: 9090,
            cpuLimit: "1",
            memoryLimitMb: 512,
            envVars: { API_MODE: "new-unapplied" },
          },
          "user",
          { preAcquiredAdmissionHoldId: holdRedeploy.hold!.id },
        ),
      ).rejects.toMatchObject({ statusCode: 409, code: "host_pressure_high" });
      expect(store.getApp("live-app")?.image).toBe("nginx:1.25");
      expect(store.getApp("live-app")?.internalPort).toBe(8080);
      expect(store.getApp("live-app")?.status).toBe("running");
      expect(store.getAppEnvMapForRuntime("live-app")).toEqual({ API_MODE: "original" });
      expect(
        fs.readFileSync(path.join(existingDir, "docker-compose.yml"), "utf8"),
      ).toBe("original-compose");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("releases interrupted app backups, keeps stopped restores uncertain, enforces git builder limits, and starts telemetry on enforcement", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pr5-review2-"));
    const store = new RegistryStore(path.join(tmp, "registry.db"), {
      encryptionSecret: "pr5-review2-secret-32-bytes-minimum",
    });
    const tNow = Date.parse("2026-12-14T19:00:00.000Z");
    try {
      store.upsertApp({
        slug: "live-app",
        name: "Live App",
        sourceType: "image",
        image: "nginx:1.25",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: path.join(tmp, "apps", "live-app"),
        internalPort: 8080,
        probeHttp: true,
        probePath: "/",
        cpuLimit: "0.5",
        memoryLimitMb: 256,
        companions: [],
        status: "running",
      });
      store.createDeployment({
        slug: "live-app",
        action: "deploy_app",
        actor: "user",
        sourceType: "image",
      });

      // 1. Backup & restore crash reconciliation tracks live host activeHeavyJobs:
      //    - Active host backup stays uncertain (preserves exclusive slot) until host finishes, then releases cleanly.
      //    - Active host restore stays uncertain even while container is stopped, then releases once host finishes.
      let hostActiveHeavyJobs: Array<{ action: "backup" | "restore"; slug: string | null }> = [
        { action: "backup", slug: "live-app" },
      ];
      const backupRestoreBridge = createMockBridge({
        getStats: () => ({
          ...makeStats({
            collectedAt: new Date(tNow).toISOString(),
            memoryTotalMb: 4096,
            memoryAvailableMb: 2400,
          }),
          activeHeavyJobs: hostActiveHeavyJobs,
        }),
        getStatuses: async () => ({ "live-app": "running", "restoring-app": "stopped" }),
      });
      const deadProcController = new AdmissionController({
        store,
        bridge: backupRestoreBridge.bridge,
        processId: "proc_dead_backup_restore",
        nowFn: () => tNow,
      });
      deadProcController.setEnforced(true);
      const backupHold = await deadProcController.acquireAdmission({
        slug: "live-app",
        action: "backup",
        additionalCpuMcpu: 0,
        additionalMemoryMb: 0,
        diskRequirements: [{ role: "backup_staging", peakGrowthMb: 128, peakInodes: 50 }],
        requiresHeavyWork: true,
      });
      await deadProcController.dispatchHoldWithPressureRecheck(backupHold.hold!.id, null);

      const liveProcController = new AdmissionController({
        store,
        bridge: backupRestoreBridge.bridge,
        processId: "proc_live_reconciler",
        nowFn: () => tNow,
      });
      // While host is still creating archive -> hold stays uncertain!
      const backupStillActive = await liveProcController.reconcileOnStartup();
      expect(backupStillActive.markedUncertain).toBeGreaterThanOrEqual(1);
      expect(store.admission.getHold(backupHold.hold!.id)?.status).toBe("uncertain");
      // Once host finishes -> reconciliation releases it cleanly!
      hostActiveHeavyJobs = [];
      const backupReconcile = await liveProcController.reconcileOnStartup();
      expect(backupReconcile.releasedDispatched).toBeGreaterThanOrEqual(1);
      expect(store.admission.getHold(backupHold.hold!.id)?.status).toBe("released");

      // Now test restore hold when container is stopped:
      // stays uncertain while host reports restore active, releases once host reports idle!
      hostActiveHeavyJobs = [{ action: "restore", slug: "restoring-app" }];
      const restoreHold = await deadProcController.acquireAdmission({
        slug: "restoring-app",
        action: "restore",
        additionalCpuMcpu: 0,
        additionalMemoryMb: 0,
        diskRequirements: [{ role: "app_data", peakGrowthMb: 128, peakInodes: 50 }],
        requiresHeavyWork: true,
      });
      await deadProcController.dispatchHoldWithPressureRecheck(restoreHold.hold!.id, null);
      const restoreReconcileActive = await liveProcController.reconcileOnStartup();
      expect(restoreReconcileActive.markedUncertain).toBeGreaterThanOrEqual(1);
      expect(store.admission.getHold(restoreHold.hold!.id)?.status).toBe("uncertain");
      hostActiveHeavyJobs = [];
      const restoreReconcileDone = await liveProcController.reconcileOnStartup();
      expect(restoreReconcileDone.releasedDispatched).toBeGreaterThanOrEqual(1);
      expect(store.admission.getHold(restoreHold.hold!.id)?.status).toBe("released");

      // 1b. Dispatched preview hold with extra build memory only subtracts the runtime
      //     portion committed to the registry, preserving temporary build RAM in pending.
      const previewHold = await liveProcController.acquireAdmission({
        slug: "preview-build-mem",
        action: "deploy",
        additionalCpuMcpu: 500,
        additionalMemoryMb: 1024,
        diskRequirements: [{ role: "docker", peakGrowthMb: 128, peakInodes: 100 }],
        requiresHeavyWork: true,
      });
      liveProcController.dispatchHold(previewHold.hold!.id, null, {
        committedInRegistry: true,
        committedCpuMcpu: 500,
        committedMemoryMb: 512,
      });
      const pendingDuringBuild = store.admission.summarizeActivePending(
        new Date(tNow).toISOString(),
      );
      expect(pendingDuringBuild.pendingMemoryMb).toBe(1024);
      expect(pendingDuringBuild.alreadyCommittedMemoryMb).toBe(512);
      store.admission.releaseHold(
        previewHold.hold!.id,
        "Cleanup after build-memory accounting test",
        new Date(tNow).toISOString(),
      );

      // 2. Git build admission respects bridge buildResourceLimitsSupported capability:
      //    blocks with git_build_unbounded when false/absent, allows when true.
      let buildLimitsSupported = false;
      const gitCapBridge = createMockBridge({
        getStats: () => ({
          ...makeStats({ collectedAt: new Date(tNow).toISOString() }),
          buildResourceLimitsSupported: buildLimitsSupported,
        }),
      });
      const gitCapController = new AdmissionController({
        store,
        bridge: gitCapBridge.bridge,
        processId: "proc_git_cap",
        nowFn: () => tNow,
      });
      await expect(
        gitCapController.acquireAdmission({
          slug: "git-app",
          action: "deploy",
          sourceType: "git",
          additionalCpuMcpu: 500,
          additionalMemoryMb: 256,
          diskRequirements: [{ role: "docker", peakGrowthMb: 256, peakInodes: 500 }],
          requiresHeavyWork: true,
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        reasonCodes: expect.arrayContaining(["git_build_unbounded"]),
      });
      buildLimitsSupported = true;
      const boundedGitHold = await gitCapController.acquireAdmission({
        slug: "git-app",
        action: "deploy",
        sourceType: "git",
        additionalCpuMcpu: 500,
        additionalMemoryMb: 256,
        diskRequirements: [{ role: "docker", peakGrowthMb: 256, peakInodes: 500 }],
        requiresHeavyWork: true,
      });
      expect(boundedGitHold.hold?.status).toBe("held");
      store.admission.releaseHold(
        boundedGitHold.hold!.id,
        "Cleanup after git cap test",
        new Date(tNow).toISOString(),
      );

      // 3. Enabling admission starts an attached TelemetryCollector even if it was not started yet.
      const telemetryBridge = createMockBridge({
        getStats: () => makeStats({ collectedAt: new Date(tNow).toISOString() }),
      });
      const idleTelemetry = new TelemetryCollector({
        store,
        bridge: telemetryBridge.bridge,
        pollIntervalMs: 60_000,
      });
      expect(idleTelemetry.isRunning()).toBe(false);
      const telemetryAdmission = new AdmissionController({
        store,
        bridge: telemetryBridge.bridge,
        telemetryCollector: idleTelemetry,
        processId: "proc_telemetry_start",
        nowFn: () => tNow,
      });
      telemetryAdmission.setEnforced(true);
      expect(idleTelemetry.isRunning()).toBe(true);
      idleTelemetry.stop();
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
