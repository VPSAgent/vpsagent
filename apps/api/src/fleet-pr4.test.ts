import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  FLEET_LINK_KEY_FILENAME,
  FleetKeyFileStore,
  type FleetMemberReportPayload,
  RegistryStore,
  type RuntimeBridge,
  type RuntimeHostStatsResult,
  generateFleetKeypair,
  generateRandomNonce,
  generateServerId,
  sha256Base64Url,
  signFleetEnvelope,
  canonicalJson,
  FLEET_PROTOCOL_VERSION,
} from "@vpsagent/shared";
import { describe, expect, it, vi } from "vitest";
import { createVpsAgentApp } from "./app.js";
import { type FleetHttpTransport, FleetService } from "./fleet-service.js";
import { TelemetryCollector } from "./telemetry.js";

function makeStats(collectedAtIso: string): RuntimeHostStatsResult {
  return {
    metrics: {
      hostname: "hub-vps",
      platform: "linux-x86_64",
      uptimeSeconds: 3600,
      cpuCount: 2,
      loadAverage1m: 0.3,
      cpuUsagePercent: 18,
      cpuBreakdown: {
        userPercent: 12,
        systemPercent: 5,
        iowaitPercent: 0.5,
        stealPercent: 0.5,
        idlePercent: 82,
      },
      memoryTotalMb: 2048,
      memoryUsedMb: 848,
      memoryAvailableMb: 1200,
      memoryUsagePercent: 41.4,
      swapTotalMb: 1024,
      swapUsedMb: 0,
      swapUsagePercent: 0,
      collectedAt: collectedAtIso,
    },
    disk: {
      totalGb: 40,
      usedGb: 10,
      freeGb: 30,
      usedPercent: 25,
      mount: "/",
    },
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
  };
}

function makeReport(
  collectedAtMs: number,
  overrides?: Partial<FleetMemberReportPayload>,
): FleetMemberReportPayload {
  return {
    operationalState: "active",
    arch: "amd64",
    collectedAtMs,
    cpuWarmupComplete: true,
    heavyWorkActive: false,
    counts: {
      appsTotal: 1,
      appsRunning: 1,
      appsStopped: 0,
      appsError: 0,
      appsProvisioningOrBuilding: 0,
      previewsActive: 0,
      companionsPostgres: 0,
      companionsRedis: 0,
    },
    cpu: {
      cores: 4,
      committedMcpu: 500,
      pendingMcpu: 0,
      avgUtilization1mPercent: 15,
    },
    memory: {
      totalMb: 4096,
      availableMb: 3000,
      committedMb: 512,
      pendingMb: 0,
    },
    filesystems: [
      {
        deviceId: "dev:2049",
        coveredRoles: ["docker", "app_data", "tmp", "backup_staging"],
        totalMb: 80_000,
        freeMb: 60_000,
        pendingGrowthMb: 0,
        totalInodes: 2_000_000,
        freeInodes: 1_800_000,
        pendingInodes: 0,
      },
    ],
    pressure: {
      swapTotalMb: 1024,
      swapUsedMb: 0,
      swapUsagePercent: 0,
      cpuStealPercent: 0.5,
      cpuIowaitPercent: 0.5,
      memoryPsiSomeAvg60: 0,
      memoryPsiFullAvg60: 0,
      ioPsiSomeAvg60: 0,
    },
    ...overrides,
  };
}

function createCountingBridge(stats: RuntimeHostStatsResult) {
  const getHostStats = vi.fn(async () => stats);
  const getHostPerformance = vi.fn(async () => {
    throw new Error("should not be called");
  });
  const getStatuses = vi.fn(async () => ({}));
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
      throw new Error("not used");
    },
    buildGit: async () => {
      throw new Error("not used");
    },
    getLogs: async () => ({ slug: "", lines: [] }),
    routeCaddy: async () => ({ ok: true, domain: "", routePath: "" }),
    removeApp: async () => ({ ok: true, slug: "" }),
    getStatuses,
    inspectWorkload: async () => {
      throw new Error("not used");
    },
    checkReadiness: async () => {
      throw new Error("not used");
    },
    execInApp: async () => {
      throw new Error("not used");
    },
    createAppBackup: async () => {
      throw new Error("not used");
    },
    createCoreBackup: async () => {
      throw new Error("not used");
    },
  };
  return { bridge, getHostStats, getHostPerformance, getStatuses };
}

function createInProcessTransport(
  hubApp: ReturnType<typeof createVpsAgentApp>["app"],
): FleetHttpTransport {
  return {
    async postJson({ origin, path: reqPath, body }) {
      const res = await hubApp.request(`${origin}${reqPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: new URL(origin).host,
          "x-forwarded-proto": "https",
        },
        body,
      });
      return { status: res.status, bodyText: await res.text() };
    },
  };
}

describe("PR 4: Servers overview, same-slug isolation, reconnect, placement advisor, and 50-reporter scale", () => {
  it("tracks same-slug apps independently across servers, supports owner-local renames, stale/offline reconnect, and placement suggestions", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pr4-servers-"));
    let clockMs = Date.parse("2026-12-14T12:00:00.000Z");
    const nowFn = () => clockMs;
    const secret = "pr4-test-encryption-secret-32-bytes-long";

    const hubStore = new RegistryStore(path.join(tmp, "hub.db"), {
      encryptionSecret: secret,
    });
    const hubKeyStore = new FleetKeyFileStore({
      filePath: path.join(tmp, "hub", FLEET_LINK_KEY_FILENAME),
      encryptionSecret: secret,
    });
    const { bridge, getHostStats, getHostPerformance, getStatuses } =
      createCountingBridge(makeStats(new Date(clockMs).toISOString()));
    const hubTelemetry = new TelemetryCollector({ store: hubStore, bridge });

    // Warm up hub's own local telemetry (60s window)
    for (let i = 0; i < 3; i += 1) {
      const t = clockMs - 60_000 + i * 30_000;
      hubTelemetry.recordFromStats(makeStats(new Date(t).toISOString()), {
        nowMs: t,
      });
    }

    const hubFleet = new FleetService({
      store: hubStore,
      keyStore: hubKeyStore,
      telemetryCollector: hubTelemetry,
      nowFn,
    });

    const { app: hubApp } = createVpsAgentApp({
      store: hubStore,
      bridge,
      appsRoot: path.join(tmp, "hub-apps"),
      sessionSecret: secret,
      trustProxy: true,
      telemetryCollector: hubTelemetry,
      fleetService: hubFleet,
    });

    hubStore.updateSetupState({
      claimed: true,
      domain: "hub.example.com",
      httpsActive: true,
      tlsStatus: "active",
    });
    await hubStore.setAdminPassphrase("HubPassword123!");

    const loginRes = await hubApp.request("https://hub.example.com/api/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://hub.example.com",
        host: "hub.example.com",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ passphrase: "HubPassword123!" }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const authHeaders = {
      cookie,
      "content-type": "application/json",
      origin: "https://hub.example.com",
      host: "hub.example.com",
      "x-forwarded-proto": "https",
    };

    // Two independent member servers BOTH running a `shop` app
    const parisStore = new RegistryStore(path.join(tmp, "paris.db"), {
      encryptionSecret: secret,
    });
    const londonStore = new RegistryStore(path.join(tmp, "london.db"), {
      encryptionSecret: secret,
    });

    try {
      for (const s of [parisStore, londonStore]) {
        s.upsertApp({
          slug: "shop",
          name: "Shop",
          sourceType: "image",
          image: "nginx:alpine",
          gitRepoUrl: null,
          gitBranch: null,
          dockerfilePath: "Dockerfile",
          domain: null,
          folderPath: path.join(tmp, "apps", "shop"),
          internalPort: 8080,
          status: "running",
          cpuLimit: "0.5",
          memoryLimitMb: 512,
          companions: [],
        });
      }

      hubFleet.enableHub("https://hub.example.com");
      const transport = createInProcessTransport(hubApp);

      const parisKeyStore = new FleetKeyFileStore({
        filePath: path.join(tmp, "paris", FLEET_LINK_KEY_FILENAME),
        encryptionSecret: secret,
      });
      const parisFleet = new FleetService({
        store: parisStore,
        keyStore: parisKeyStore,
        transport,
        nowFn,
      });

      const londonKeyStore = new FleetKeyFileStore({
        filePath: path.join(tmp, "london", FLEET_LINK_KEY_FILENAME),
        encryptionSecret: secret,
      });
      const londonFleet = new FleetService({
        store: londonStore,
        keyStore: londonKeyStore,
        transport,
        nowFn,
      });

      // Pair Paris & London
      const invP = hubFleet.createPairingInvite({
        label: "Paris - Production",
        dashboardOrigin: "https://paris.example.com",
      });
      await parisFleet.initiatePairingOnMember({
        hubOrigin: "https://hub.example.com",
        inviteId: invP.invite.id,
        inviteCode: invP.inviteCode,
      });
      hubFleet.confirmPairingOnHub(invP.invite.id);
      await parisFleet.confirmPairingOnMember();

      const invL = hubFleet.createPairingInvite({
        label: "London - Staging",
        dashboardOrigin: "https://london.example.com",
      });
      await londonFleet.initiatePairingOnMember({
        hubOrigin: "https://hub.example.com",
        inviteId: invL.invite.id,
        inviteCode: invL.inviteCode,
      });
      hubFleet.confirmPairingOnHub(invL.invite.id);
      await londonFleet.confirmPairingOnMember();

      // Paris is quiet & roomy (3 apps); London has moderate swap pressure (1 app)
      await parisFleet.sendMemberReportNow(
        makeReport(clockMs, {
          counts: {
            appsTotal: 3,
            appsRunning: 3,
            appsStopped: 0,
            appsError: 0,
            appsProvisioningOrBuilding: 0,
            previewsActive: 0,
            companionsPostgres: 1,
            companionsRedis: 0,
          },
          memory: { totalMb: 8192, availableMb: 6500, committedMb: 512, pendingMb: 0 },
          cpu: { cores: 4, committedMcpu: 500, pendingMcpu: 0, avgUtilization1mPercent: 10 },
        }),
      );
      await londonFleet.sendMemberReportNow(
        makeReport(clockMs, {
          counts: {
            appsTotal: 1,
            appsRunning: 1,
            appsStopped: 0,
            appsError: 0,
            appsProvisioningOrBuilding: 0,
            previewsActive: 0,
            companionsPostgres: 0,
            companionsRedis: 0,
          },
          memory: { totalMb: 8192, availableMb: 6500, committedMb: 512, pendingMb: 0 },
          pressure: {
            swapTotalMb: 2048,
            swapUsedMb: 600,
            swapUsagePercent: 29.3,
            cpuStealPercent: 1,
            cpuIowaitPercent: 1,
            memoryPsiSomeAvg60: 0,
            memoryPsiFullAvg60: 0,
            ioPsiSomeAvg60: 0,
          },
        }),
      );

      // Verify /api/fleet/servers preserves each server's distinct app counts
      const initialServersRes = await hubApp.request(
        "https://hub.example.com/api/fleet/servers",
        { headers: authHeaders },
      );
      const initialServersBody = (await initialServersRes.json()) as {
        servers: Array<{ serverId: string; counts: { appsTotal: number } | null }>;
      };
      expect(
        initialServersBody.servers.find((s) => s.serverId === parisKeyStore.read().member!.serverId)
          ?.counts?.appsTotal,
      ).toBe(3);
      expect(
        initialServersBody.servers.find((s) => s.serverId === londonKeyStore.read().member!.serverId)
          ?.counts?.appsTotal,
      ).toBe(1);

      // Owner-local rename on Paris via PATCH /api/fleet/members/:serverId
      const parisId = parisKeyStore.read().member!.serverId;
      const londonId = londonKeyStore.read().member!.serverId;
      expect(parisId).not.toBe(londonId);

      const patchRes = await hubApp.request(
        `https://hub.example.com/api/fleet/members/${parisId}`,
        {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ label: "Paris - EU West" }),
        },
      );
      expect(patchRes.status).toBe(200);

      // Find room recommends quiet Paris over swap-stressed London
      const recRes = await hubApp.request("https://hub.example.com/api/fleet/recommend", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          cpuLimit: "0.5",
          memoryLimitMb: 512,
          companions: [{ type: "postgres" }],
          diskRequirements: [
            { role: "docker", peakGrowthMb: 512 },
            { role: "app_data", peakGrowthMb: 256 },
          ],
        }),
      });
      expect(recRes.status).toBe(200);
      const rec = (await recRes.json()) as {
        shortlist: { recommended: { serverId: string } | null; fits: Array<{ serverId: string; pressureTier: number }> };
        serverMeta: Record<string, { label: string }>;
      };
      expect(rec.shortlist.recommended?.serverId).toBe(parisId);
      expect(rec.serverMeta[parisId]?.label).toBe("Paris - EU West");
      expect(
        rec.shortlist.fits.find((f) => f.serverId === londonId)?.pressureTier,
      ).toBe(1);

      // Advance clock 100s -> both members become Stale; advance 310s -> Offline; then Paris reconnects!
      clockMs += 100_000;
      const staleRes = await hubApp.request("https://hub.example.com/api/fleet/servers", {
        headers: authHeaders,
      });
      const staleBody = (await staleRes.json()) as {
        servers: Array<{ serverId: string; operationalState: string }>;
      };
      expect(
        staleBody.servers.find((s) => s.serverId === parisId)?.operationalState,
      ).toBe("stale");

      clockMs += 220_000;
      const offlineRes = await hubApp.request("https://hub.example.com/api/fleet/servers", {
        headers: authHeaders,
      });
      const offlineBody = (await offlineRes.json()) as {
        servers: Array<{ serverId: string; operationalState: string }>;
      };
      expect(
        offlineBody.servers.find((s) => s.serverId === londonId)?.operationalState,
      ).toBe("offline");

      // Paris reconnects with a fresh report -> returns cleanly to active!
      await parisFleet.sendMemberReportNow(makeReport(clockMs));
      const reconnRes = await hubApp.request("https://hub.example.com/api/fleet/servers", {
        headers: authHeaders,
      });
      const reconnBody = (await reconnRes.json()) as {
        servers: Array<{ serverId: string; operationalState: string }>;
      };
      expect(
        reconnBody.servers.find((s) => s.serverId === parisId)?.operationalState,
      ).toBe("active");
      // Offline London must sort ahead of healthy Paris (problems first)
      const londonEntry = reconnBody.servers.find((s) => s.serverId === londonId);
      expect(londonEntry?.operationalState).toBe("offline");
      const idxLondon = reconnBody.servers.findIndex((s) => s.serverId === londonId);
      const idxParis = reconnBody.servers.findIndex((s) => s.serverId === parisId);
      expect(idxLondon).toBeGreaterThanOrEqual(0);
      expect(idxParis).toBeGreaterThanOrEqual(0);
      expect(idxLondon).toBeLessThan(idxParis);

      // Zero Docker or bridge calls triggered by any Servers view or recommend request
      expect(getHostStats).not.toHaveBeenCalled();
      expect(getHostPerformance).not.toHaveBeenCalled();
      expect(getStatuses).not.toHaveBeenCalled();
    } finally {
      hubStore.close();
      parisStore.close();
      londonStore.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("handles 50 reporting members smoothly and serves 20 dashboard refreshes with zero member network traffic", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pr4-50-"));
    const clockMs = Date.parse("2026-12-14T12:00:00.000Z");
    const nowFn = () => clockMs;
    const secret = "pr4-scale-encryption-secret-32-bytes-long";

    const hubStore = new RegistryStore(path.join(tmp, "hub.db"), {
      encryptionSecret: secret,
    });
    const hubKeyStore = new FleetKeyFileStore({
      filePath: path.join(tmp, FLEET_LINK_KEY_FILENAME),
      encryptionSecret: secret,
    });
    const outboundSpy = vi.fn(async () => {
      throw new Error("Hub dashboard refresh must NEVER send outbound member traffic!");
    });
    const { bridge, getHostStats, getHostPerformance, getStatuses } =
      createCountingBridge(makeStats(new Date(clockMs).toISOString()));
    const hubTelemetry = new TelemetryCollector({ store: hubStore, bridge });
    for (let i = 0; i < 3; i += 1) {
      const t = clockMs - 60_000 + i * 30_000;
      hubTelemetry.recordFromStats(makeStats(new Date(t).toISOString()), { nowMs: t });
    }

    const hubFleet = new FleetService({
      store: hubStore,
      keyStore: hubKeyStore,
      telemetryCollector: hubTelemetry,
      transport: { postJson: outboundSpy },
      nowFn,
      maxMembers: 50,
    });

    const { app: hubApp } = createVpsAgentApp({
      store: hubStore,
      bridge,
      appsRoot: path.join(tmp, "hub-apps"),
      sessionSecret: secret,
      trustProxy: true,
      telemetryCollector: hubTelemetry,
      fleetService: hubFleet,
    });

    hubStore.updateSetupState({
      claimed: true,
      domain: "hub50.example.com",
      httpsActive: true,
      tlsStatus: "active",
    });
    await hubStore.setAdminPassphrase("Hub50Password123!");

    try {
      const hubInfo = hubFleet.enableHub("https://hub50.example.com");

      // Register and ingest signed closed-enum reports from 50 independent members
      for (let i = 1; i <= 50; i += 1) {
        const pair = generateFleetKeypair();
        const serverId = generateServerId();
        const inv = hubFleet.createPairingInvite({
          label: `VPS ${String(i).padStart(2, "0")}`,
          dashboardOrigin: `https://vps-${i}.example.com`,
        });
        hubStore.fleet.markInvitePendingConfirmation({
          id: inv.invite.id,
          memberServerId: serverId,
          memberPublicKey: pair.publicKeyB64,
          memberNonce: generateRandomNonce(16),
          sasCode: "123-456 (ABCD-EF01)",
        });
        hubFleet.confirmPairingOnHub(inv.invite.id);
        const genesis = hubStore.fleet.claimInviteGenesisToken(inv.invite.id, serverId)!;

        const body = makeReport(clockMs - 5_000, {
          memory: {
            totalMb: 4096,
            availableMb: 1200 + i * 40,
            committedMb: 512,
            pendingMb: 0,
          },
        });
        const env = {
          v: FLEET_PROTOCOL_VERSION,
          hubServerId: hubInfo.serverId,
          memberServerId: serverId,
          pairingGeneration: 1,
          direction: "member_to_hub" as const,
          operation: "report" as const,
          seq: 1,
          instanceBootNonce: `boot_member_${String(i).padStart(4, "0")}_aaaa`,
          prevAckHash: sha256Base64Url(genesis),
          issuedAtMs: clockMs,
          expiresAtMs: clockMs + 30_000,
          bodyDigest: sha256Base64Url(canonicalJson(body)),
        };
        const sig = signFleetEnvelope(env, pair.privateKeyB64);
        const res = hubFleet.handleMemberReportRaw(
          JSON.stringify({ envelope: env, signature: sig, body }),
        );
        expect(res.status).toBe(200);
      }

      const loginRes = await hubApp.request("https://hub50.example.com/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://hub50.example.com",
          host: "hub50.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ passphrase: "Hub50Password123!" }),
      });
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
      const authHeaders = {
        cookie,
        "content-type": "application/json",
        origin: "https://hub50.example.com",
        host: "hub50.example.com",
        "x-forwarded-proto": "https",
      };

      // Open 20 dashboards concurrently (GET /api/fleet/servers + POST /api/fleet/recommend)
      const responses = await Promise.all(
        Array.from({ length: 20 }, (_, idx) =>
          idx % 2 === 0
            ? hubApp.request("https://hub50.example.com/api/fleet/servers", {
                headers: authHeaders,
              })
            : hubApp.request("https://hub50.example.com/api/fleet/recommend", {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({
                  cpuLimit: "0.5",
                  memoryLimitMb: 512,
                  diskRequirements: [
                    { role: "docker", peakGrowthMb: 512 },
                    { role: "app_data", peakGrowthMb: 256 },
                  ],
                }),
              }),
        ),
      );
      for (const r of responses) {
        expect(r.status).toBe(200);
      }

      const firstOverview = (await responses[0]!.json()) as {
        servers: Array<{ serverId: string }>;
      };
      // 50 reporting members + 1 local hub = 51 total servers
      expect(firstOverview.servers).toHaveLength(51);

      // Opening 20 dashboards generated ZERO outbound member traffic and ZERO Docker calls!
      expect(outboundSpy).not.toHaveBeenCalled();
      expect(getHostStats).not.toHaveBeenCalled();
      expect(getHostPerformance).not.toHaveBeenCalled();
      expect(getStatuses).not.toHaveBeenCalled();
    } finally {
      hubStore.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
