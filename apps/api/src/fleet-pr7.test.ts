import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  FLEET_LINK_KEY_FILENAME,
  FleetKeyFileStore,
  FleetWireProposalSchema,
  RegistryStore,
  type RuntimeBridge,
  type RuntimeHostStatsResult,
} from "@vpsagent/shared";
import { describe, expect, it, vi } from "vitest";
import { createVpsAgentApp } from "./app.js";
import { type FleetHttpTransport, FleetService } from "./fleet-service.js";
import { TelemetryCollector } from "./telemetry.js";

function makeStats(collectedAtIso: string): RuntimeHostStatsResult {
  return {
    metrics: {
      hostname: "vps-host",
      platform: "linux-x86_64",
      uptimeSeconds: 3600,
      cpuCount: 2,
      loadAverage1m: 0.2,
      cpuUsagePercent: 12,
      cpuBreakdown: {
        userPercent: 8,
        systemPercent: 3,
        iowaitPercent: 0.5,
        stealPercent: 0.5,
        idlePercent: 88,
      },
      memoryTotalMb: 2048,
      memoryUsedMb: 700,
      memoryAvailableMb: 1348,
      memoryUsagePercent: 34.2,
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

function createMockBridge(stats: RuntimeHostStatsResult) {
  const lifecycleCalls: Array<{ slug: string; action: string }> = [];
  const bridge = {
    ping: async () => ({
      ok: true,
      version: "0.1.0",
      hostAppsRoot: "/var/lib/vpsagent/apps",
      hostAdminEnabled: false,
    }),
    getHostStats: vi.fn(async () => stats),
    lifecycle: vi.fn(async (slug: string, action: string) => {
      lifecycleCalls.push({ slug, action });
      return { ok: true, slug, status: "running" };
    }),
    getStatuses: vi.fn(async () => ({})),
    getLogs: async () => ({ slug: "", lines: [] }),
    routeCaddy: async () => ({ ok: true, domain: "", routePath: "" }),
    removeApp: async () => ({ ok: true, slug: "" }),
    removeWorkload: async () => ({ ok: true, slug: "" }),
  } as unknown as RuntimeBridge;
  return { bridge, lifecycleCalls };
}

function seedLocalApp(
  store: RegistryStore,
  slug: string,
  overrides?: { memoryLimitMb?: number; image?: string },
) {
  store.upsertApp({
    slug,
    name: slug,
    sourceType: "image",
    image: overrides?.image ?? "nginx:alpine",
    gitRepoUrl: null,
    gitBranch: null,
    dockerfilePath: "Dockerfile",
    domain: null,
    folderPath: `/tmp/apps/${slug}`,
    internalPort: 8080,
    probeHttp: false,
    probePath: "/",
    status: "running",
    cpuLimit: "0.5",
    memoryLimitMb: overrides?.memoryLimitMb ?? 512,
    companions: [],
  });
}

function extractCookies(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  return raw.map((c) => c.split(";")[0]).join("; ");
}

function getCookieValue(cookieHeader: string, name: string): string {
  for (const part of cookieHeader.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

async function createPairedHubAndMemberFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pr7-"));
  let nowMs = Date.parse("2026-12-14T16:30:00.000Z");
  const nowFn = () => nowMs;
  const setNowMs = (next: number) => {
    nowMs = next;
  };
  const advanceMs = (delta: number) => {
    nowMs += delta;
  };

  const stats = makeStats(new Date(nowMs).toISOString());

  // Hub setup
  const hubDir = path.join(dir, "hub");
  fs.mkdirSync(hubDir, { recursive: true });
  const hubStore = new RegistryStore(path.join(hubDir, "registry.db"), {
    encryptionSecret: "pr7-hub-secret-0123456789abcdef",
  });
  const hubPassword = "Hub-Pr7-Password-99!";
  hubStore.updateSetupState({
    claimed: true,
    domain: "hub.example.test",
    httpsActive: true,
    tlsStatus: "active",
  });
  await hubStore.setAdminPassphrase(hubPassword);
  const { bridge: hubBridge } = createMockBridge(stats);
  const hubTelemetry = new TelemetryCollector({
    store: hubStore,
    bridge: hubBridge,
  });
  hubTelemetry.recordFromStats(stats, { force: true });
  const hubKeyStore = new FleetKeyFileStore({
    filePath: path.join(hubDir, FLEET_LINK_KEY_FILENAME),
    encryptionSecret: "pr7-hub-secret-0123456789abcdef",
  });
  const hubFleet = new FleetService({
    store: hubStore,
    keyStore: hubKeyStore,
    telemetryCollector: hubTelemetry,
    nowFn,
  });
  const hubEnabled = hubFleet.enableHub("https://hub.example.test", {
    allowApprovedPrivateEndpoint: true,
  });
  const { app: hubApp } = createVpsAgentApp({
    store: hubStore,
    bridge: hubBridge,
    sessionSecret: "pr7-hub-session-secret-0123456789",
    telemetryCollector: hubTelemetry,
    fleetService: hubFleet,
    appsRoot: path.join(hubDir, "apps"),
    transport: { allowInsecureLocalhost: true, trustProxy: true },
  });

  // Fault-injectable in-memory transport from member -> hub HTTP routes
  let hubOffline = false;
  let dropNextProposalStatusAck = false;
  let dropNextConfirmProposalAck = false;
  let dropNextPollProposalsAck = false;
  let onBeforeConfirmProposalReturn: (() => void) | null = null;
  const memberTransport: FleetHttpTransport = {
    postJson: async (params) => {
      if (hubOffline) {
        throw new Error("Simulated hub network outage");
      }
      const res = await hubApp.request(`https://hub.example.test${params.path}`, {
        method: "POST",
        headers: {
          host: "hub.example.test",
          origin: "https://hub.example.test",
          "x-forwarded-proto": "https",
          "content-type": "application/json",
        },
        body: params.body,
      });
      const bodyText = await res.text();
      if (params.path === "/api/fleet/ingress/poll-proposals" && dropNextPollProposalsAck) {
        dropNextPollProposalsAck = false;
        // Hub ALREADY marked the proposal delivered & cached the reply, but response was lost!
        throw new Error("Simulated lost poll-proposals response after hub delivery");
      }
      if (params.path === "/api/fleet/ingress/confirm-proposal") {
        if (onBeforeConfirmProposalReturn) {
          const hook = onBeforeConfirmProposalReturn;
          onBeforeConfirmProposalReturn = null;
          hook();
        }
        if (dropNextConfirmProposalAck) {
          dropNextConfirmProposalAck = false;
          throw new Error("Simulated lost confirmation response after hub commit");
        }
      }
      if (
        dropNextProposalStatusAck &&
        params.path === "/api/fleet/ingress/proposal-status"
      ) {
        dropNextProposalStatusAck = false;
        // Hub ALREADY committed the status & ack cache, but the response was lost in transit!
        throw new Error("Simulated lost acknowledgement after hub commit");
      }
      return { status: res.status, bodyText };
    },
  };

  // Member setup
  const memberDir = path.join(dir, "member");
  fs.mkdirSync(memberDir, { recursive: true });
  const memberStore = new RegistryStore(path.join(memberDir, "registry.db"), {
    encryptionSecret: "pr7-member-secret-0123456789abcdef",
  });
  const memberPassword = "Member-Pr7-Password-99!";
  memberStore.updateSetupState({
    claimed: true,
    domain: "paris.example.test",
    httpsActive: true,
    tlsStatus: "active",
  });
  await memberStore.setAdminPassphrase(memberPassword);
  seedLocalApp(memberStore, "shop");
  seedLocalApp(memberStore, "billing");

  const { bridge: memberBridge, lifecycleCalls: memberLifecycleCalls } =
    createMockBridge(stats);
  const memberTelemetry = new TelemetryCollector({
    store: memberStore,
    bridge: memberBridge,
  });
  memberTelemetry.recordFromStats(stats, { force: true });
  const memberKeyStore = new FleetKeyFileStore({
    filePath: path.join(memberDir, FLEET_LINK_KEY_FILENAME),
    encryptionSecret: "pr7-member-secret-0123456789abcdef",
  });
  const memberFleet = new FleetService({
    store: memberStore,
    keyStore: memberKeyStore,
    telemetryCollector: memberTelemetry,
    transport: memberTransport,
    nowFn,
  });
  const { app: memberApp, executor: memberExecutor } = createVpsAgentApp({
    store: memberStore,
    bridge: memberBridge,
    sessionSecret: "pr7-member-session-secret-0123456789",
    telemetryCollector: memberTelemetry,
    fleetService: memberFleet,
    appsRoot: path.join(memberDir, "apps"),
    transport: { allowInsecureLocalhost: true, trustProxy: true },
  });

  // Complete full cryptographic pairing between hub and member
  const createdInvite = hubFleet.createPairingInvite({
    label: "Paris - Production",
    dashboardOrigin: "https://paris.example.test",
  });
  const hello = await memberFleet.initiatePairingOnMember({
    hubOrigin: "https://hub.example.test",
    inviteId: createdInvite.invite.id,
    inviteCode: createdInvite.inviteCode,
    allowApprovedPrivateEndpoint: true,
  });
  const confirmedMember = hubFleet.confirmPairingOnHub(createdInvite.invite.id);
  expect(hello.sasCode).toBeTruthy();
  await memberFleet.confirmPairingOnMember();
  await memberFleet.sendMemberReportNow();

  // Member owner session helper
  const memberLoginRes = await memberApp.request(
    "https://paris.example.test/api/auth/login",
    {
      method: "POST",
      headers: {
        host: "paris.example.test",
        origin: "https://paris.example.test",
        "x-forwarded-proto": "https",
        "content-type": "application/json",
      },
      body: JSON.stringify({ passphrase: memberPassword }),
    },
  );
  expect(memberLoginRes.status).toBe(200);
  const memberCookies = extractCookies(memberLoginRes);
  const memberCsrf = getCookieValue(memberCookies, "vpsagent_csrf");

  const memberOwnerFetch = (
    urlPath: string,
    init?: { method?: string; body?: unknown },
  ) =>
    memberApp.request(`https://paris.example.test${urlPath}`, {
      method: init?.method ?? "GET",
      headers: {
        host: "paris.example.test",
        origin: "https://paris.example.test",
        "x-forwarded-proto": "https",
        cookie: memberCookies,
        "x-vpsagent-csrf": memberCsrf,
        ...(init?.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });

  const hubMcpCall = async (
    rawToken: string,
    method: string,
    params?: Record<string, unknown>,
  ) => {
    const res = await hubApp.request("https://hub.example.test/mcp", {
      method: "POST",
      headers: {
        host: "hub.example.test",
        origin: "https://hub.example.test",
        "x-forwarded-proto": "https",
        "content-type": "application/json",
        authorization: `Bearer ${rawToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        ...(params ? { params } : {}),
      }),
    });
    return (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
      error?: { code: number; message: string };
    };
  };

  return {
    hubStore,
    hubFleet,
    hubApp,
    hubServerId: hubEnabled.serverId,
    hubMcpCall,
    memberStore,
    memberFleet,
    memberApp,
    memberExecutor,
    memberServerId: confirmedMember.serverId,
    memberPassword,
    memberOwnerFetch,
    memberLifecycleCalls,
    nowFn,
    setNowMs,
    advanceMs,
    setHubOffline: (offline: boolean) => {
      hubOffline = offline;
    },
    dropNextStatusAck: () => {
      dropNextProposalStatusAck = true;
    },
    dropNextConfirmAck: () => {
      dropNextConfirmProposalAck = true;
    },
    dropNextPollAck: () => {
      dropNextPollProposalsAck = true;
    },
    onBeforeNextConfirmReturn: (fn: () => void) => {
      onBeforeConfirmProposalReturn = fn;
    },
    cleanup: () => {
      hubStore.close();
      memberStore.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("PR 7: Member-opt-in, locally approved restart proposals and correlated status", () => {
  it("enforces default-off kill switch, per-app allowlist, protected targets, unverified-initiator banner, and restart-only scope", async () => {
    const fx = await createPairedHubAndMemberFixture();
    try {
      // 1. Default-off kill switch: policy starts OFF independently of read-only reporting
      expect(fx.memberFleet.getMemberProposalPolicy().allowRemoteProposals).toBe(
        false,
      );

      // Protected system services can NEVER be targeted or allowlisted
      expect(() =>
        fx.hubFleet.createRestartProposal({
          serverId: fx.memberServerId,
          slug: "vpsagent-core",
          initiatorKind: "owner",
          initiatorLabel: "Hub owner",
        }),
      ).toThrow(/protected/i);
      expect(() =>
        fx.memberFleet.updateMemberProposalPolicy({
          allowRemoteProposals: true,
          allowedSlugs: ["caddy"],
        }),
      ).toThrow(/reserved|can never be allowlisted/i);
      expect(() =>
        fx.memberFleet.updateMemberProposalPolicy({
          allowRemoteProposals: true,
          allowedSlugs: ["vpsagent-core"],
        }),
      ).toThrow(/can never be allowlisted/i);

      // No other action besides "restart_app" can ever pass schema validation
      const badActionCheck = FleetWireProposalSchema.safeParse({
        operationId: "fop_0123456789abcdef0123456789abcdef",
        pairingGeneration: 1,
        action: "delete_app",
        slug: "shop",
        requestDigest: "a".repeat(40),
        createdAtMs: fx.nowFn(),
        expiresAtMs: fx.nowFn() + 60_000,
        unverifiedInitiatorLabel: "Hub owner",
      });
      expect(badActionCheck.success).toBe(false);

      // Proposal sent while member kill switch is OFF is rejected cleanly & never restarts
      const pDisabled = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      const pollOff = await fx.memberFleet.pollNextProposalFromHub();
      expect(pollOff.received).toBeNull();
      expect(pollOff.rejectedReason).toBe("member_disabled");
      expect(
        fx.hubFleet.getHubProposalForOwner(pDisabled.operationId)?.status,
      ).toBe("rejected");
      expect(
        fx.hubFleet.getHubProposalForOwner(pDisabled.operationId)?.reasonCode,
      ).toBe("member_disabled");
      expect(fx.memberLifecycleCalls).toHaveLength(0);

      // 2. Enable remote proposals with explicit per-app allowlist ["shop"] via step-up owner route
      const enableNoPass = await fx.memberOwnerFetch(
        "/api/fleet/member/proposal-policy",
        {
          method: "POST",
          body: { allowRemoteProposals: true, allowedSlugs: ["shop"] },
        },
      );
      expect(enableNoPass.status).toBe(403);

      const enableOk = await fx.memberOwnerFetch(
        "/api/fleet/member/proposal-policy",
        {
          method: "POST",
          body: {
            allowRemoteProposals: true,
            allowedSlugs: ["shop"],
            passphrase: fx.memberPassword,
          },
        },
      );
      expect(enableOk.status).toBe(200);

      // App NOT in allowlist ("billing") is rejected cleanly
      const pBilling = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "billing",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      const pollBilling = await fx.memberFleet.pollNextProposalFromHub();
      expect(pollBilling.received).toBeNull();
      expect(pollBilling.rejectedReason).toBe("app_not_allowlisted");
      expect(
        fx.hubFleet.getHubProposalForOwner(pBilling.operationId)?.reasonCode,
      ).toBe("app_not_allowlisted");

      // 3. Allowlisted app ("shop") queues for local approval with unverified-initiator marker
      const pShop = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Claimed Admin Label",
      });
      const pollShop = await fx.memberFleet.pollNextProposalFromHub();
      expect(pollShop.received?.status).toBe("awaiting_approval");

      // Member Approvals API marks initiator as unverified by this server
      const listRes = await fx.memberOwnerFetch("/api/fleet/member/proposals");
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        proposals: Array<{
          operationId: string;
          initiatorVerifiedByThisServer: boolean;
          unverifiedInitiatorLabel: string;
          appRevisionMatches: boolean;
        }>;
      };
      expect(listBody.proposals).toHaveLength(1);
      expect(listBody.proposals[0]!.initiatorVerifiedByThisServer).toBe(false);
      expect(listBody.proposals[0]!.unverifiedInitiatorLabel).toBe(
        "Claimed Admin Label",
      );
      expect(listBody.proposals[0]!.appRevisionMatches).toBe(true);
      expect(fx.memberLifecycleCalls).toHaveLength(0); // Never runs unattended!

      // 4. Local owner approves -> fresh hub confirmation -> restarts "shop" strictly via restart
      const approveRes = await fx.memberOwnerFetch(
        `/api/fleet/member/proposals/${encodeURIComponent(pShop.operationId)}/approve`,
        { method: "POST" },
      );
      expect(approveRes.status).toBe(200);
      expect(fx.memberLifecycleCalls).toEqual([
        { slug: "shop", action: "restart" },
      ]);
      expect(
        fx.hubFleet.getHubProposalForOwner(pShop.operationId)?.status,
      ).toBe("succeeded");

      // 5. One-click pause kill switch (no password needed to pause!) stops unstarted proposals
      const pShop2 = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      await fx.memberFleet.pollNextProposalFromHub();

      const pauseRes = await fx.memberOwnerFetch(
        "/api/fleet/member/proposal-policy",
        {
          method: "POST",
          body: { allowRemoteProposals: false },
        },
      );
      expect(pauseRes.status).toBe(200);
      const blockedApprove = await fx.memberOwnerFetch(
        `/api/fleet/member/proposals/${encodeURIComponent(pShop2.operationId)}/approve`,
        { method: "POST" },
      );
      expect(blockedApprove.status).toBe(403);
      expect(fx.memberLifecycleCalls).toHaveLength(1);
    } finally {
      fx.cleanup();
    }
  });

  it("enforces per-hub hourly rate limit, exponential rejection cooldown, and non-evicting queue bounds", async () => {
    const fx = await createPairedHubAndMemberFixture();
    try {
      fx.memberFleet.updateMemberProposalPolicy({
        allowRemoteProposals: true,
        allowedSlugs: ["shop"],
      });

      // 1. Exponential rejection cooldown: 1st rejection -> 60s, 2nd -> 120s
      const p1 = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      await fx.memberFleet.pollNextProposalFromHub();
      const rej1 = await fx.memberFleet.rejectMemberProposal(p1.operationId);
      expect(rej1.consecutiveRejections).toBe(1);
      expect(rej1.cooldownUntilMs - fx.nowFn()).toBe(60_000);
      expect(fx.hubFleet.getHubProposalForOwner(p1.operationId)?.status).toBe(
        "rejected",
      );

      // During 60s cooldown, next proposal is rejected with rejection_cooldown
      fx.advanceMs(30_000);
      const pDuringCooldown = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      const pollCool = await fx.memberFleet.pollNextProposalFromHub();
      expect(pollCool.received).toBeNull();
      expect(pollCool.rejectedReason).toBe("rejection_cooldown");
      expect(
        fx.hubFleet.getHubProposalForOwner(pDuringCooldown.operationId)
          ?.reasonCode,
      ).toBe("rejection_cooldown");

      // After 60s cooldown expires, 2nd rejection doubles cooldown to 120s!
      fx.advanceMs(31_000);
      const p2 = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      await fx.memberFleet.pollNextProposalFromHub();
      const rej2 = await fx.memberFleet.rejectMemberProposal(p2.operationId);
      expect(rej2.consecutiveRejections).toBe(2);
      expect(rej2.cooldownUntilMs - fx.nowFn()).toBe(120_000);

      // Advance past 120s cooldown; approve 3 proposals (total 5 accepted in 1hr: p1, p2, p3, p4, p5)
      fx.advanceMs(121_000);
      for (let i = 0; i < 3; i += 1) {
        const p = fx.hubFleet.createRestartProposal({
          serverId: fx.memberServerId,
          slug: "shop",
          initiatorKind: "owner",
          initiatorLabel: "Hub owner",
        });
        const polled = await fx.memberFleet.pollNextProposalFromHub();
        expect(polled.received?.operationId).toBe(p.operationId);
        await fx.memberFleet.approveMemberProposal(
          p.operationId,
          fx.memberExecutor,
        );
      }

      // 6th proposal inside the same 1-hour window hits hourly rate limit (5/hr)
      const p6 = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      const poll6 = await fx.memberFleet.pollNextProposalFromHub();
      expect(poll6.received).toBeNull();
      expect(poll6.rejectedReason).toBe("rate_limited");
      expect(fx.hubFleet.getHubProposalForOwner(p6.operationId)?.reasonCode).toBe(
        "rate_limited",
      );

      // 2. Hub queue bounds: max 1 open/app, max 10 open/server (rejects new, never evicts old)
      const open1 = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "app-01",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      expect(() =>
        fx.hubFleet.createRestartProposal({
          serverId: fx.memberServerId,
          slug: "app-01",
          initiatorKind: "owner",
          initiatorLabel: "Hub owner",
        }),
      ).toThrow(/already exists/i);

      for (let i = 2; i <= 10; i += 1) {
        fx.hubFleet.createRestartProposal({
          serverId: fx.memberServerId,
          slug: `app-${String(i).padStart(2, "0")}`,
          initiatorKind: "owner",
          initiatorLabel: "Hub owner",
        });
      }
      expect(() =>
        fx.hubFleet.createRestartProposal({
          serverId: fx.memberServerId,
          slug: "app-11",
          initiatorKind: "owner",
          initiatorLabel: "Hub owner",
        }),
      ).toThrow(/10 open proposals/i);
      // Oldest open proposal was NEVER evicted
      expect(fx.hubFleet.getHubProposalForOwner(open1.operationId)?.status).toBe(
        "requested",
      );
    } finally {
      fx.cleanup();
    }
  });

  it("stops execution when an AI grant expires before approval and enforces MCP grant scoping on proposals", async () => {
    const fx = await createPairedHubAndMemberFixture();
    try {
      fx.memberFleet.updateMemberProposalPolicy({
        allowRemoteProposals: true,
        allowedSlugs: ["shop"],
      });

      const aiPass = fx.hubStore.createMcpToken({
        name: "Shop Restart AI",
        scope: "read-only",
      });
      const grant = fx.hubFleet.createFleetGrant({
        tokenId: aiPass.record.id,
        label: "1-hour shop restart",
        serverReadIds: [],
        appTargets: [{ serverId: fx.memberServerId, slug: "shop" }],
        expiresInHours: 1,
      });

      // AI pass can propose restart ONLY for granted (memberServerId, "shop")
      const deniedOtherApp = await fx.hubMcpCall(aiPass.rawToken, "tools/call", {
        name: "fleet_propose_restart_app",
        arguments: { serverId: fx.memberServerId, slug: "billing" },
      });
      expect(deniedOtherApp.result?.isError).toBe(true);

      const okPropose = await fx.hubMcpCall(aiPass.rawToken, "tools/call", {
        name: "fleet_propose_restart_app",
        arguments: { serverId: fx.memberServerId, slug: "shop" },
      });
      expect(okPropose.result?.isError).toBeFalsy();
      const created = JSON.parse(okPropose.result!.content![0]!.text) as {
        operationId: string;
        status: string;
      };
      expect(created.status).toBe("requested");

      // Member collects it (still within 10-min proposal TTL)
      const polled = await fx.memberFleet.pollNextProposalFromHub();
      expect(polled.received?.operationId).toBe(created.operationId);

      // AI can read redacted status while grant is active
      const statusBefore = await fx.hubMcpCall(aiPass.rawToken, "tools/call", {
        name: "fleet_get_proposal_status",
        arguments: { operationId: created.operationId },
      });
      expect(statusBefore.result?.isError).toBeFalsy();
      expect(
        JSON.parse(statusBefore.result!.content![0]!.text).status,
      ).toBe("awaiting_approval");

      // Revoke (or expire) the AI grant BEFORE the member owner clicks Approve!
      fx.hubFleet.revokeFleetGrant(grant.id);

      // AI can no longer even read status once grant is revoked
      const statusAfterRevoke = await fx.hubMcpCall(
        aiPass.rawToken,
        "tools/call",
        {
          name: "fleet_get_proposal_status",
          arguments: { operationId: created.operationId },
        },
      );
      expect(statusAfterRevoke.result?.isError).toBe(true);

      // Member owner clicks Approve -> hub rechecks grant on fresh confirmation -> DENIED!
      await expect(
        fx.memberFleet.approveMemberProposal(
          created.operationId,
          fx.memberExecutor,
        ),
      ).rejects.toThrow(/grant_revoked_or_expired/i);

      expect(fx.memberLifecycleCalls).toHaveLength(0);
      expect(
        fx.hubFleet.getHubProposalForOwner(created.operationId)?.status,
      ).toBe("cancelled");
      expect(
        fx.hubFleet.getHubProposalForOwner(created.operationId)?.reasonCode,
      ).toBe("grant_revoked_or_expired");
    } finally {
      fx.cleanup();
    }
  });

  it("handles duplicate delivery idempotently, rejects conflicting digests, and blocks execution if app revision changed", async () => {
    const fx = await createPairedHubAndMemberFixture();
    try {
      fx.memberFleet.updateMemberProposalPolicy({
        allowRemoteProposals: true,
        allowedSlugs: ["shop"],
      });

      const p1 = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      const polled = await fx.memberFleet.pollNextProposalFromHub();
      expect(polled.received?.operationId).toBe(p1.operationId);

      // 1. Duplicate delivery of the EXACT same proposal -> idempotent, zero extra entries
      const dupRes = await fx.memberFleet.ingestProposalOnMember({
        operationId: p1.operationId,
        pairingGeneration: p1.pairingGeneration,
        action: "restart_app",
        slug: "shop",
        requestDigest: p1.requestDigest,
        createdAtMs: Date.parse(p1.createdAt),
        expiresAtMs: Date.parse(p1.expiresAt),
        unverifiedInitiatorLabel: "Hub owner",
      });
      expect(dupRes.received?.operationId).toBe(p1.operationId);
      expect(fx.memberStore.fleet.listMemberProposals()).toHaveLength(1);

      // 2. Same operationId with TAMPERED / conflicting digest -> rejected!
      const badDigestRes = await fx.memberFleet.ingestProposalOnMember({
        operationId: p1.operationId,
        pairingGeneration: p1.pairingGeneration,
        action: "restart_app",
        slug: "shop",
        requestDigest: "tampered_digest_0000000000000000000000000000",
        createdAtMs: Date.parse(p1.createdAt),
        expiresAtMs: Date.parse(p1.expiresAt),
        unverifiedInitiatorLabel: "Hub owner",
      });
      expect(badDigestRes.received).toBeNull();
      expect(badDigestRes.rejectedReason).toBe("digest_mismatch");

      // 3. Local app changes BEFORE approval -> capturedAppRevision no longer matches -> blocked!
      seedLocalApp(fx.memberStore, "shop", {
        memoryLimitMb: 1024,
        image: "nginx:1.27-alpine",
      });
      const ownerList = fx.memberFleet.listMemberProposalsForOwner();
      expect(ownerList.proposals[0]!.appRevisionMatches).toBe(false);

      await expect(
        fx.memberFleet.approveMemberProposal(p1.operationId, fx.memberExecutor),
      ).rejects.toThrow(/changed since this restart was requested/i);

      expect(fx.memberLifecycleCalls).toHaveLength(0);
      expect(fx.hubFleet.getHubProposalForOwner(p1.operationId)?.status).toBe(
        "cancelled",
      );
      expect(
        fx.hubFleet.getHubProposalForOwner(p1.operationId)?.reasonCode,
      ).toBe("app_revision_changed");
    } finally {
      fx.cleanup();
    }
  });

  it("handles hub loss before confirmation, lost acknowledgement after execution, and reconnect reconciliation without duplicate starts", async () => {
    const fx = await createPairedHubAndMemberFixture();
    try {
      fx.memberFleet.updateMemberProposalPolicy({
        allowRemoteProposals: true,
        allowedSlugs: ["shop"],
      });

      const p1 = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      await fx.memberFleet.pollNextProposalFromHub();

      // 1. Hub goes offline BEFORE fresh confirmation -> member refuses to start!
      fx.setHubOffline(true);
      await expect(
        fx.memberFleet.approveMemberProposal(p1.operationId, fx.memberExecutor),
      ).rejects.toThrow(/confirmation|unreachable/i);
      expect(fx.memberLifecycleCalls).toHaveLength(0);

      // 2. Hub comes back online, but acknowledgement of terminal status is LOST in transit!
      fx.setHubOffline(false);
      fx.dropNextStatusAck();

      const approved = await fx.memberFleet.approveMemberProposal(
        p1.operationId,
        fx.memberExecutor,
      );
      expect(approved.status).toBe("succeeded");
      expect(approved.claimedForExecution).toBe(true);
      // Local status persisted BEFORE ack, and unsynced flag retained because ack was lost!
      expect(approved.statusSyncedToHub).toBe(false);
      expect(fx.memberLifecycleCalls).toHaveLength(1);

      // Re-approving the already-claimed proposal is strictly idempotent (never restarts twice!)
      const secondApprove = await fx.memberFleet.approveMemberProposal(
        p1.operationId,
        fx.memberExecutor,
      );
      expect(secondApprove.status).toBe("succeeded");
      expect(fx.memberLifecycleCalls).toHaveLength(1);

      // 3. On reconnect, member reconciles unsynced status via hub's 1-step idempotent ack cache
      // (zero false clone quarantine, zero duplicate restart!)
      const reconciled = await fx.memberFleet.reconcileMemberProposalStatuses();
      expect(reconciled.attempted).toBe(1);
      expect(reconciled.synced).toBe(1);
      expect(fx.memberLifecycleCalls).toHaveLength(1);
      expect(
        fx.memberStore.fleet.getMemberProposalByOperationId(p1.operationId)
          ?.statusSyncedToHub,
      ).toBe(true);
      expect(fx.hubStore.fleet.getMember(fx.memberServerId)?.status).toBe(
        "active",
      );
      expect(fx.hubFleet.getHubProposalForOwner(p1.operationId)?.status).toBe(
        "succeeded",
      );

      // 4. Hub contact lost while a proposal is running -> hub marks it `unknown` until member reconciles
      const p2 = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      await fx.memberFleet.pollNextProposalFromHub();
      // Simulate hub marking running after confirmation, then member goes silent past offline threshold
      fx.hubStore.fleet.markHubProposalConfirmed(
        p2.operationId,
        new Date(fx.nowFn()).toISOString(),
      );
      fx.advanceMs(6 * 60_000); // > 5m offline threshold
      expect(fx.hubFleet.getHubProposalForOwner(p2.operationId)?.status).toBe(
        "unknown",
      );
      expect(
        fx.hubFleet.getHubProposalForOwner(p2.operationId)?.reasonCode,
      ).toBe("hub_contact_lost");
    } finally {
      fx.cleanup();
    }
  });

  it("handles grant expiry, lost confirmation recovery, mid-wait allowlist narrowing, and startup claim reconciliation", async () => {
    const fx = await createPairedHubAndMemberFixture();
    try {
      fx.memberFleet.updateMemberProposalPolicy({
        allowRemoteProposals: true,
        allowedSlugs: ["shop", "billing"],
      });

      // 1. Dedicated grant EXPIRY test (separate from manual revocation)
      const aiPass = fx.hubStore.createMcpToken({
        name: "Expiring Restart AI",
        scope: "approval-required",
      });
      // Create a grant expiring in 2 minutes (before the 5m proposal TTL)
      const createdGrant = fx.hubStore.fleet.createGrant({
        tokenId: aiPass.record.id,
        label: "2m shop restart",
        serverReadIds: [],
        appTargets: [{ serverId: fx.memberServerId, slug: "shop" }],
        createdAt: new Date(fx.nowFn()).toISOString(),
        expiresAt: new Date(fx.nowFn() + 2 * 60_000).toISOString(),
      });
      const pExpiry = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "ai_pass",
        initiatorTokenId: aiPass.record.id,
        initiatorLabel: "Expiring Restart AI",
        grants: [createdGrant],
      });
      await fx.memberFleet.pollNextProposalFromHub();
      // Advance 2m10s -> grant expired, proposal itself still valid (<5m)
      fx.advanceMs(130_000);
      await expect(
        fx.memberFleet.approveMemberProposal(pExpiry.operationId, fx.memberExecutor),
      ).rejects.toThrow(/grant_revoked_or_expired/i);
      expect(fx.memberLifecycleCalls).toHaveLength(0);
      expect(fx.hubFleet.getHubProposalForOwner(pExpiry.operationId)?.status).toBe(
        "cancelled",
      );

      // 2. Lost confirmation response -> retrying Approve recovers cleanly without quarantining
      const pLostConfirm = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      await fx.memberFleet.pollNextProposalFromHub();
      fx.dropNextConfirmAck();
      await expect(
        fx.memberFleet.approveMemberProposal(
          pLostConfirm.operationId,
          fx.memberExecutor,
        ),
      ).rejects.toThrow(/unreachable|lost confirmation/i);
      expect(fx.memberLifecycleCalls).toHaveLength(0);

      // Immediate retry (<15s) replays exact pending confirm_proposal from hub 1-step cache
      const recovered = await fx.memberFleet.approveMemberProposal(
        pLostConfirm.operationId,
        fx.memberExecutor,
      );
      expect(recovered.status).toBe("succeeded");
      expect(fx.memberLifecycleCalls).toHaveLength(1);
      expect(fx.hubStore.fleet.getMember(fx.memberServerId)?.status).toBe("active");

      // 3. Allowlist narrowed DURING hub confirmation wait -> blocked right before atomic claim!
      const pAllowlistRace = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "billing",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      await fx.memberFleet.pollNextProposalFromHub();
      fx.onBeforeNextConfirmReturn(() => {
        fx.memberFleet.updateMemberProposalPolicy({
          allowRemoteProposals: true,
          allowedSlugs: ["shop"], // removed "billing" mid-confirmation!
        });
      });
      await expect(
        fx.memberFleet.approveMemberProposal(
          pAllowlistRace.operationId,
          fx.memberExecutor,
        ),
      ).rejects.toThrow(/app_not_allowlisted/i);
      expect(fx.memberLifecycleCalls).toHaveLength(1); // still 1 — billing never restarted!

      // 4. Startup reconciliation of an interrupted `running` member claim -> `unknown` without replay
      const pCrash = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      await fx.memberFleet.pollNextProposalFromHub();
      const claimed = fx.memberStore.fleet.claimMemberProposalForExecutionAtomic({
        pairingGeneration: pCrash.pairingGeneration,
        operationId: pCrash.operationId,
        expectedDigest: pCrash.requestDigest,
        nowMs: fx.nowFn(),
      });
      expect(claimed.ok).toBe(true);
      expect(
        fx.memberStore.fleet.getMemberProposalByOperationId(pCrash.operationId)?.status,
      ).toBe("running");

      const reconciledCount = fx.memberFleet.reconcileMemberProposalsOnStartup();
      expect(reconciledCount).toBe(1);
      const afterCrash = fx.memberStore.fleet.getMemberProposalByOperationId(
        pCrash.operationId,
      );
      expect(afterCrash?.status).toBe("unknown");
      expect(afterCrash?.claimedForExecution).toBe(true);
      expect(afterCrash?.statusSyncedToHub).toBe(false);
      // Sync reconciled `unknown` status back to hub, freeing the per-app queue slot
      await fx.memberFleet.reconcileMemberProposalStatuses();
      expect(fx.hubFleet.getHubProposalForOwner(pCrash.operationId)?.status).toBe(
        "unknown",
      );

      // 5. Concurrent check-in report + owner approval serialize cleanly with zero quarantine
      const pConcurrent = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      await fx.memberFleet.pollNextProposalFromHub();
      const [reportRes, approveRes] = await Promise.all([
        fx.memberFleet.sendMemberReportNow(),
        fx.memberFleet.approveMemberProposal(
          pConcurrent.operationId,
          fx.memberExecutor,
        ),
      ]);
      expect(reportRes.status).toBe("active");
      expect(approveRes.status).toBe("succeeded");
      expect(fx.hubStore.fleet.getMember(fx.memberServerId)?.status).toBe("active");

      // 6. Dropped poll-proposals reply recovered by an unrelated check-in STILL ingests the proposal
      // Advance past the 5/hr per-hub rate-limit window used by checks 1-5 above
      fx.advanceMs(61 * 60_000);
      await fx.memberFleet.sendMemberReportNow();
      const pLostPoll = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      fx.dropNextPollAck();
      await expect(fx.memberFleet.pollNextProposalFromHub()).rejects.toThrow(
        /lost poll-proposals/i,
      );
      // Hub already marked it delivered, member hasn't saved it yet:
      expect(
        fx.memberStore.fleet.getMemberProposalByOperationId(pLostPoll.operationId),
      ).toBeNull();
      // Next unrelated check-in recovers the pending poll exchange AND ingests the returned proposal!
      const reportAfterLostPoll = await fx.memberFleet.sendMemberReportNow();
      expect(reportAfterLostPoll.status).toBe("active");
      const recoveredProp = fx.memberStore.fleet.getMemberProposalByOperationId(
        pLostPoll.operationId,
      );
      expect(recoveredProp).not.toBeNull();
      expect(recoveredProp?.status).toBe("awaiting_approval");
      const approvedAfterRecovery = await fx.memberFleet.approveMemberProposal(
        pLostPoll.operationId,
        fx.memberExecutor,
      );
      expect(approvedAfterRecovery.status).toBe("succeeded");

      // 7. Executor returning status: "error" without throwing must be recorded & reported as execution_failed!
      const pErrorStatus = fx.hubFleet.createRestartProposal({
        serverId: fx.memberServerId,
        slug: "shop",
        initiatorKind: "owner",
        initiatorLabel: "Hub owner",
      });
      await fx.memberFleet.pollNextProposalFromHub();
      const errorRes = await fx.memberFleet.approveMemberProposal(
        pErrorStatus.operationId,
        {
          lifecycleApp: async () => ({ slug: "shop", status: "error" }),
        },
      );
      expect(errorRes.status).toBe("failed");
      expect(errorRes.reasonCode).toBe("execution_failed");
      expect(
        fx.hubFleet.getHubProposalForOwner(pErrorStatus.operationId)?.status,
      ).toBe("failed");
      expect(
        fx.hubFleet.getHubProposalForOwner(pErrorStatus.operationId)?.reasonCode,
      ).toBe("execution_failed");
    } finally {
      fx.cleanup();
    }
  }, 15_000);
});
