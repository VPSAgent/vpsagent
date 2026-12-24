import { describe, expect, it } from "vitest";
import {
  COMPANION_RESOURCE_LIMITS,
  type ProposedWorkloadInput,
  type ServerCapacitySnapshot,
  computeUpdateDeltaRequirements,
  evaluateServerCapacity,
  normalizeServerArch,
  parseCpuLimitToMcpu,
  rankPlacementCandidates,
  resolveWorkloadRequirements,
  sumCommittedWorkloads,
} from "./capacity.js";

function makeHealthyFilesystem(
  overrides: Partial<NonNullable<ServerCapacitySnapshot["filesystems"]>[number]> = {},
): NonNullable<ServerCapacitySnapshot["filesystems"]>[number] {
  return {
    deviceId: "dev:2049",
    coveredRoles: ["docker", "app_data", "tmp", "backup_staging"],
    totalMb: 40_000, // 15% floor = 6,000 MiB
    freeMb: 26_000, // room = 20,000 MiB
    pendingGrowthMb: 0,
    totalInodes: 2_000_000, // 10% floor = 200,000
    freeInodes: 1_800_000, // room = 1,600,000
    pendingInodes: 0,
    ...overrides,
  };
}

function makeServer(
  overrides: Partial<ServerCapacitySnapshot> = {},
): ServerCapacitySnapshot {
  return {
    serverId: "srv-paris-01",
    operationalState: "active",
    arch: "amd64",
    sampleAgeSeconds: 10,
    receivedAgeSeconds: 10,
    cpuWarmupComplete: true,
    heavyWorkActive: false,
    cpu: {
      cores: 2,
      committedMcpu: 500,
      pendingMcpu: 0,
      avgUtilization1mPercent: 15,
    },
    memory: {
      totalMb: 2048,
      availableMb: 1200,
      committedMb: 512,
      pendingMb: 0,
    },
    filesystems: [makeHealthyFilesystem()],
    pressure: {
      swapTotalMb: 1024,
      swapUsedMb: 0,
      swapUsagePercent: 0,
      cpuStealPercent: 0.5,
      cpuIowaitPercent: 1,
      memoryPsiSomeAvg60: 0,
      memoryPsiFullAvg60: 0,
      ioPsiSomeAvg60: 0.2,
    },
    ...overrides,
  };
}

const DEFAULT_DISK_REQS: NonNullable<ProposedWorkloadInput["diskRequirements"]> = [
  { role: "docker", peakGrowthMb: 512, peakInodes: 2_000 },
  { role: "app_data", peakGrowthMb: 256, peakInodes: 500 },
];

describe("capacity helpers & validation", () => {
  it("parses CPU limits into exact integer millicores without floating-point drift", () => {
    expect(parseCpuLimitToMcpu("0.5")).toBe(500);
    expect(parseCpuLimitToMcpu("0.25")).toBe(250);
    expect(parseCpuLimitToMcpu("2")).toBe(2000);
    expect(parseCpuLimitToMcpu("1.125")).toBe(1125);
    expect(parseCpuLimitToMcpu(0.29)).toBe(290);
    expect(parseCpuLimitToMcpu(0.2501)).toBe(251); // rounds fractional requests UP

    expect(() => parseCpuLimitToMcpu("0.05")).toThrow(/between 0\.1 and 64/);
    expect(() => parseCpuLimitToMcpu("65")).toThrow(/between 0\.1 and 64/);
    expect(() => parseCpuLimitToMcpu("-1")).toThrow(/Invalid CPU limit/);
    expect(() => parseCpuLimitToMcpu("abc")).toThrow(/Invalid CPU limit/);
    expect(() => parseCpuLimitToMcpu(Number.NaN)).toThrow(/Invalid CPU limit/);
  });

  it("normalizes platform strings into closed architecture enums", () => {
    expect(normalizeServerArch("linux-x86_64")).toBe("amd64");
    expect(normalizeServerArch("x86_64")).toBe("amd64");
    expect(normalizeServerArch("linux/amd64")).toBe("amd64");
    expect(normalizeServerArch("linux-aarch64")).toBe("arm64");
    expect(normalizeServerArch("arm64")).toBe("arm64");
    expect(normalizeServerArch("freebsd-riscv64")).toBe("unknown");
    expect(normalizeServerArch(null)).toBe("unknown");
  });

  it("resolves default, template, and companion limits and validates shmSizeMb <= memoryLimitMb", () => {
    const basic = resolveWorkloadRequirements({
      companions: [{ type: "postgres" }, { type: "postgres" }, { type: "redis" }],
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(basic.appCpuMcpu).toBe(500);
    expect(basic.appMemoryMb).toBe(512);
    expect(basic.companionCpuMcpu).toBe(
      COMPANION_RESOURCE_LIMITS.postgres.cpuMcpu +
        COMPANION_RESOURCE_LIMITS.redis.cpuMcpu,
    );
    expect(basic.companionMemoryMb).toBe(
      COMPANION_RESOURCE_LIMITS.postgres.memoryMb +
        COMPANION_RESOURCE_LIMITS.redis.memoryMb,
    );
    expect(basic.totalCpuMcpu).toBe(1250);
    expect(basic.totalMemoryMb).toBe(896);

    // T3 template inherits 2 CPU / 4096 MiB / 512 MiB shm without double-counting shm
    const t3 = resolveWorkloadRequirements({
      template: "t3-code",
      sourceType: "git",
      gitBuildBounded: true,
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(t3.totalCpuMcpu).toBe(2000);
    expect(t3.totalMemoryMb).toBe(4096);
    expect(t3.shmSizeMb).toBe(512);

    // Invalid shmSizeMb > memoryLimitMb or out of allowed bounds
    expect(() =>
      resolveWorkloadRequirements({
        memoryLimitMb: 128,
        shmSizeMb: 256,
        diskRequirements: DEFAULT_DISK_REQS,
      }),
    ).toThrow(/cannot exceed app memoryLimitMb/);

    expect(() =>
      resolveWorkloadRequirements({
        memoryLimitMb: 512,
        shmSizeMb: 8,
        diskRequirements: DEFAULT_DISK_REQS,
      }),
    ).toThrow(/shmSizeMb must be an integer/);
  });

  it("sums committed workloads across running, stopped, failed apps, and companions", () => {
    const totals = sumCommittedWorkloads([
      {
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 512,
        companions: [{ type: "postgres" }],
      },
      {
        status: "stopped",
        cpuLimit: "0.5",
        memoryLimitMb: 256,
      },
      {
        status: "error",
        cpuLimit: "0.25",
        memoryLimitMb: 128,
        companions: [{ type: "redis" }],
      },
    ]);

    expect(totals.appCount).toBe(3);
    expect(totals.cpuMcpu).toBe(500 + 500 + 500 + 250 + 250);
    expect(totals.memoryMb).toBe(512 + 256 + 256 + 128 + 128);
  });

  it("computes update deltas for in-place upgrades and overlapping updates", () => {
    const proposed = resolveWorkloadRequirements({
      cpuLimit: "1",
      memoryLimitMb: 1024,
      companions: [{ type: "postgres" }],
      diskRequirements: DEFAULT_DISK_REQS,
    });

    const inPlace = computeUpdateDeltaRequirements(
      { cpuLimit: "0.5", memoryLimitMb: 512, companions: [{ type: "postgres" }] },
      proposed,
      { overlapDuringUpdate: false, rollbackImageDiskMb: 400 },
    );
    expect(inPlace).toEqual({
      additionalCpuMcpu: 500,
      additionalMemoryMb: 512,
      rollbackImageDiskMb: 400,
    });

    const overlapping = computeUpdateDeltaRequirements(
      { cpuLimit: "0.5", memoryLimitMb: 512, companions: [{ type: "postgres" }] },
      proposed,
      { overlapDuringUpdate: true, rollbackImageDiskMb: 400 },
    );
    expect(overlapping).toEqual({
      additionalCpuMcpu: 1500,
      additionalMemoryMb: 1280,
      rollbackImageDiskMb: 400,
    });
  });
});

describe("worked examples and dual-bound resource math", () => {
  it("matches the documented 2-core / 2048 MiB worked example exactly", () => {
    const server = makeServer();

    // Default app (512 MiB, 500 mCPU) + Postgres (256 MiB, 500 mCPU) = 768 MiB, 1000 mCPU -> fits
    const withPg = evaluateServerCapacity(server, {
      companions: [{ type: "postgres" }],
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(withPg.verdict).toBe("fit");
    expect(withPg.pressureTier).toBe(0);
    expect(withPg.room.ramReserveMb).toBe(410);
    expect(withPg.room.ramRoomMb).toBe(790);
    expect(withPg.room.ramAfterMb).toBe(22);
    expect(withPg.room.cpuReserveMcpu).toBe(200);
    expect(withPg.room.liveFreeCpuMcpu).toBe(1700);
    expect(withPg.room.cpuRoomMcpu).toBe(1300);
    expect(withPg.room.cpuAfterMcpu).toBe(300);
    expect(withPg.limitingResource).toBe("ram");

    // Adding Redis (+128 MiB, +250 mCPU) -> 896 MiB > 790 MiB -> excluded
    const withPgRedis = evaluateServerCapacity(server, {
      companions: [{ type: "postgres" }, { type: "redis" }],
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(withPgRedis.verdict).toBe("excluded");
    expect(withPgRedis.reasons.map((r) => r.code)).toContain("ram_insufficient");
    const ramReason = withPgRedis.reasons.find((r) => r.code === "ram_insufficient");
    expect(ramReason?.shortfall).toEqual({
      unit: "MiB",
      needed: 896,
      available: 790,
      deficit: 106,
    });

    // 1-core idle VPS has max 900 mCPU room -> cannot take 1000 mCPU
    const oneCore = makeServer({
      serverId: "srv-small-01",
      cpu: { cores: 1, committedMcpu: 0, pendingMcpu: 0, avgUtilization1mPercent: 0 },
      memory: { totalMb: 4096, availableMb: 3500, committedMb: 0, pendingMb: 0 },
    });
    const onOneCore = evaluateServerCapacity(oneCore, {
      companions: [{ type: "postgres" }],
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(onOneCore.verdict).toBe("excluded");
    expect(onOneCore.room.cpuRoomMcpu).toBe(900);
    expect(onOneCore.reasons.find((r) => r.code === "cpu_insufficient")?.shortfall).toEqual({
      unit: "mCPU",
      needed: 1000,
      available: 900,
      deficit: 100,
    });

    // At 5% live OS usage on that 1-core VPS, dual-bound CPU room drops to 850 mCPU
    const oneCoreBusy = makeServer({
      serverId: "srv-small-02",
      cpu: { cores: 1, committedMcpu: 0, pendingMcpu: 0, avgUtilization1mPercent: 5 },
      memory: { totalMb: 4096, availableMb: 3500, committedMb: 0, pendingMb: 0 },
    });
    const onOneCoreBusy = evaluateServerCapacity(oneCoreBusy, {
      companions: [{ type: "postgres" }],
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(onOneCoreBusy.room.cpuRoomMcpu).toBe(850);
  });

  it("blocks unmanaged CPU hogs without double-counting managed apps at their cap", () => {
    // Unmanaged process burning 75% of 2 cores with 0 committed VPSAgent apps -> cpuRoom = 300 mCPU
    const unmanagedHog = makeServer({
      cpu: { cores: 2, committedMcpu: 0, pendingMcpu: 0, avgUtilization1mPercent: 75 },
    });
    const evalHog = evaluateServerCapacity(unmanagedHog, {
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(evalHog.verdict).toBe("excluded");
    expect(evalHog.room.liveFreeCpuMcpu).toBe(500);
    expect(evalHog.room.cpuRoomMcpu).toBe(300);
    expect(evalHog.reasons.find((r) => r.code === "cpu_insufficient")?.shortfall?.deficit).toBe(
      200,
    );

    // Managed app using 100% of its 0.5 CPU cap (25% host CPU) -> liveFree=1500, room=min(1300,1300)=1300
    const managedAtCap = makeServer({
      cpu: { cores: 2, committedMcpu: 500, pendingMcpu: 0, avgUtilization1mPercent: 25 },
    });
    const evalCap = evaluateServerCapacity(managedAtCap, {
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(evalCap.verdict).toBe("fit");
    expect(evalCap.room.cpuRoomMcpu).toBe(1300);
  });

  it("enforces exact boundaries, high CPU cliff, staleness, and nonpositive denominators", () => {
    // Exact RAM & CPU boundary fit (0 leftover above reserve)
    const exactServer = makeServer({
      cpu: { cores: 1, committedMcpu: 400, pendingMcpu: 0, avgUtilization1mPercent: 40 },
      memory: { totalMb: 2048, availableMb: 922, committedMb: 1126, pendingMb: 0 },
    });
    // RAM room = min(2048-410-1126, 922-410) = 512; CPU room = min(1000-100-400, 600-100) = 500
    const exactFit = evaluateServerCapacity(exactServer, {
      cpuLimit: "0.5",
      memoryLimitMb: 512,
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(exactFit.verdict).toBe("fit");
    expect(exactFit.room.ramAfterMb).toBe(0);
    expect(exactFit.room.cpuAfterMcpu).toBe(0);
    expect(exactFit.bottleneckFraction).toBe(0);

    // 1 MiB over boundary -> excluded
    const oneMbOver = evaluateServerCapacity(exactServer, {
      cpuLimit: "0.5",
      memoryLimitMb: 513,
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(oneMbOver.verdict).toBe("excluded");
    expect(oneMbOver.reasons.map((r) => r.code)).toContain("ram_insufficient");

    // 90% CPU utilization cliff
    const busyCpu = makeServer({
      cpu: { cores: 8, committedMcpu: 0, pendingMcpu: 0, avgUtilization1mPercent: 90 },
    });
    const evalBusy = evaluateServerCapacity(busyCpu, {
      cpuLimit: "0.1",
      memoryLimitMb: 128,
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(evalBusy.verdict).toBe("excluded");
    expect(evalBusy.reasons.map((r) => r.code)).toContain("cpu_utilization_high");

    // Re-sending an old sample (sampleAgeSeconds = 95, receivedAgeSeconds = 2) stays stale
    const resentOld = makeServer({
      sampleAgeSeconds: 95,
      receivedAgeSeconds: 2,
    });
    expect(
      evaluateServerCapacity(resentOld, { diskRequirements: DEFAULT_DISK_REQS }).reasons.map(
        (r) => r.code,
      ),
    ).toContain("metrics_stale");

    // Nonpositive denominator (256 MiB total RAM -> reserve = 256 MiB -> denominator = 0)
    const tinyRam = makeServer({
      memory: { totalMb: 256, availableMb: 200, committedMb: 0, pendingMb: 0 },
    });
    expect(
      evaluateServerCapacity(tinyRam, {
        memoryLimitMb: 64,
        diskRequirements: DEFAULT_DISK_REQS,
      }).reasons.map((r) => r.code),
    ).toContain("invalid_capacity_denominator");
  });
});

describe("host pressure gates, architecture, operational state, and two-tier ranking", () => {
  it("excludes servers failing hard pressure, architecture, operational, or heavy-work gates", () => {
    const cases: Array<[string, Partial<ServerCapacitySnapshot>, Partial<ProposedWorkloadInput>, string]> = [
      ["paused", { operationalState: "paused" }, {}, "server_paused"],
      ["quarantined", { operationalState: "quarantined" }, {}, "server_quarantined"],
      ["offline by age", { receivedAgeSeconds: 300 }, {}, "server_offline"],
      ["rebooting", { operationalState: "rebooting" }, {}, "server_rebooting"],
      ["recovering", { operationalState: "recovering" }, {}, "server_recovering"],
      ["self_updating", { operationalState: "self_updating" }, {}, "server_self_updating"],
      ["heavy work", { heavyWorkActive: true }, { requiresHeavyWork: true }, "heavy_work_in_progress"],
      ["arch mismatch", { arch: "arm64" }, { requiredArch: "amd64" }, "arch_mismatch"],
      [
        "swap thrashing %",
        { pressure: { swapTotalMb: 1024, swapUsedMb: 512, swapUsagePercent: 50 } },
        {},
        "swap_thrashing",
      ],
      [
        "swap thrashing MiB",
        { pressure: { swapTotalMb: 8192, swapUsedMb: 1024, swapUsagePercent: 12.5 } },
        {},
        "swap_thrashing",
      ],
      [
        "severe CPU steal",
        { pressure: { cpuStealPercent: 25 } },
        {},
        "cpu_steal_high",
      ],
      [
        "severe memory PSI full",
        { pressure: { memoryPsiFullAvg60: 10 } },
        {},
        "memory_pressure_high",
      ],
      [
        "severe memory PSI some",
        { pressure: { memoryPsiSomeAvg60: 20 } },
        {},
        "memory_pressure_high",
      ],
      [
        "severe IO PSI",
        { pressure: { ioPsiSomeAvg60: 30 } },
        {},
        "io_pressure_high",
      ],
    ];

    for (const [, serverPatch, workloadPatch, expectedCode] of cases) {
      const result = evaluateServerCapacity(makeServer(serverPatch), {
        diskRequirements: DEFAULT_DISK_REQS,
        ...workloadPatch,
      });
      expect(result.verdict).toBe("excluded");
      expect(result.reasons.map((r) => r.code)).toContain(expectedCode);
    }
  });

  it("marks missing, warming-up, unknown-arch, or unbounded Git workloads as needs_local_review", () => {
    expect(
      evaluateServerCapacity(
        makeServer({ cpuWarmupComplete: false }),
        { diskRequirements: DEFAULT_DISK_REQS },
      ),
    ).toMatchObject({
      verdict: "needs_local_review",
      reasons: expect.arrayContaining([
        expect.objectContaining({ code: "cpu_warmup_incomplete" }),
      ]),
    });

    expect(
      evaluateServerCapacity(
        makeServer({ arch: "unknown" }),
        { requiredArch: "arm64", diskRequirements: DEFAULT_DISK_REQS },
      ),
    ).toMatchObject({
      verdict: "needs_local_review",
      reasons: expect.arrayContaining([expect.objectContaining({ code: "arch_unknown" })]),
    });

    expect(
      evaluateServerCapacity(makeServer(), {
        sourceType: "git",
        gitBuildBounded: false,
        diskRequirements: DEFAULT_DISK_REQS,
      }),
    ).toMatchObject({
      verdict: "needs_local_review",
      reasons: expect.arrayContaining([
        expect.objectContaining({ code: "git_build_unbounded" }),
      ]),
    });

    expect(
      evaluateServerCapacity(
        makeServer({
          memory: { totalMb: 2048, availableMb: null, committedMb: 0, pendingMb: 0 },
        }),
        { diskRequirements: DEFAULT_DISK_REQS },
      ).verdict,
    ).toBe("needs_local_review");

    expect(
      evaluateServerCapacity(makeServer(), {
        diskRequirements: null,
      }),
    ).toMatchObject({
      verdict: "needs_local_review",
      reasons: expect.arrayContaining([
        expect.objectContaining({ code: "disk_unverified" }),
      ]),
    });
  });

  it("ranks quiet Tier 0 servers ahead of larger Tier 1 servers with moderate pressure warnings", () => {
    const bigButStressed = makeServer({
      serverId: "srv-alpha-big-stressed",
      cpu: { cores: 8, committedMcpu: 0, pendingMcpu: 0, avgUtilization1mPercent: 10 },
      memory: { totalMb: 16384, availableMb: 14000, committedMb: 0, pendingMb: 0 },
      pressure: {
        swapTotalMb: 2048,
        swapUsedMb: 512,
        swapUsagePercent: 25,
        cpuStealPercent: 12,
        cpuIowaitPercent: 16,
      },
    });
    const smallerButQuiet = makeServer({
      serverId: "srv-zeta-quiet",
      cpu: { cores: 2, committedMcpu: 0, pendingMcpu: 0, avgUtilization1mPercent: 10 },
      memory: { totalMb: 2048, availableMb: 1600, committedMb: 0, pendingMb: 0 },
    });

    const shortlist = rankPlacementCandidates(
      [bigButStressed, smallerButQuiet],
      { diskRequirements: DEFAULT_DISK_REQS },
    );

    expect(shortlist.recommended?.serverId).toBe("srv-zeta-quiet");
    expect(shortlist.fits.map((f) => [f.serverId, f.pressureTier])).toEqual([
      ["srv-zeta-quiet", 0],
      ["srv-alpha-big-stressed", 1],
    ]);
    expect(shortlist.fits[1]!.reasons.map((r) => r.code)).toEqual(
      expect.arrayContaining(["swap_warning", "cpu_steal_warning", "disk_iowait_warning"]),
    );
  });
});

describe("filesystem grouping, inodes, conflicting mounts, and ranking determinism", () => {
  it("sums peak growth on a shared disk, isolates separate disks, and enforces inode floors", () => {
    // Shared disk: 3 GiB (3072 MiB) room above floor; 2 GiB image + 2 GiB scratch = 4 GiB -> excluded
    // totalMb = 20_000 -> floor = max(2048, ceil(3000)) = 3000; freeMb = 6072 -> room = 3072
    const sharedDiskServer = makeServer({
      filesystems: [
        makeHealthyFilesystem({
          deviceId: "dev:root",
          coveredRoles: ["docker", "app_data", "tmp"],
          totalMb: 20_000,
          freeMb: 6_072,
        }),
      ],
    });
    const sharedEval = evaluateServerCapacity(sharedDiskServer, {
      diskRequirements: [
        { role: "docker", peakGrowthMb: 2048 },
        { role: "tmp", peakGrowthMb: 2048 },
      ],
    });
    expect(sharedEval.verdict).toBe("excluded");
    expect(sharedEval.reasons.find((r) => r.code === "disk_insufficient")?.shortfall).toEqual({
      unit: "MiB",
      needed: 7096,
      available: 6072,
      deficit: 1024,
    });

    // Separate filesystems: 2 GiB on dev:docker (3 GiB room) + 2 GiB on dev:tmp (3 GiB room) -> fits
    const splitDiskServer = makeServer({
      filesystems: [
        makeHealthyFilesystem({
          deviceId: "dev:docker",
          coveredRoles: ["docker"],
          totalMb: 20_000,
          freeMb: 6_072,
        }),
        makeHealthyFilesystem({
          deviceId: "dev:tmp",
          coveredRoles: ["tmp", "app_data"],
          totalMb: 20_000,
          freeMb: 6_072,
        }),
      ],
    });
    expect(
      evaluateServerCapacity(splitDiskServer, {
        diskRequirements: [
          { role: "docker", peakGrowthMb: 2048 },
          { role: "tmp", peakGrowthMb: 2048 },
        ],
      }).verdict,
    ).toBe("fit");

    // Never offsets a shortage on dev:docker with extra space on dev:tmp
    const unbalancedServer = makeServer({
      filesystems: [
        makeHealthyFilesystem({
          deviceId: "dev:docker",
          coveredRoles: ["docker"],
          totalMb: 20_000,
          freeMb: 4_000, // room = 1000 MiB
        }),
        makeHealthyFilesystem({
          deviceId: "dev:tmp",
          coveredRoles: ["tmp"],
          totalMb: 100_000,
          freeMb: 90_000,
        }),
      ],
    });
    expect(
      evaluateServerCapacity(unbalancedServer, {
        diskRequirements: [
          { role: "docker", peakGrowthMb: 2048 },
          { role: "tmp", peakGrowthMb: 512 },
        ],
      }).verdict,
    ).toBe("excluded");

    // Inode exhaustion excludes server even with plenty of free GiB (and even at 0 requested inodes)
    const lowInodesServer = makeServer({
      filesystems: [
        makeHealthyFilesystem({
          totalInodes: 200_000, // 10% floor = 20_000 -> max(25_000, 20_000) = 25_000
          freeInodes: 20_000, // 5_000 below floor!
        }),
      ],
    });
    const inodeEval = evaluateServerCapacity(lowInodesServer, {
      diskRequirements: [{ role: "docker", peakGrowthMb: 128, peakInodes: 0 }],
    });
    expect(inodeEval.verdict).toBe("excluded");
    expect(inodeEval.reasons.find((r) => r.code === "inodes_insufficient")?.shortfall?.deficit).toBe(
      5_000,
    );
  });

  it("flags conflicting or incomplete mount coverage and missing inode counts as needs_local_review", () => {
    // Same role mapped to two different deviceIds -> conflict
    const conflictingMounts = makeServer({
      filesystems: [
        makeHealthyFilesystem({ deviceId: "dev:1", coveredRoles: ["docker"] }),
        makeHealthyFilesystem({ deviceId: "dev:2", coveredRoles: ["docker", "app_data"] }),
      ],
    });
    expect(
      evaluateServerCapacity(conflictingMounts, {
        diskRequirements: DEFAULT_DISK_REQS,
      }),
    ).toMatchObject({
      verdict: "needs_local_review",
      reasons: expect.arrayContaining([
        expect.objectContaining({ code: "mount_coverage_incomplete" }),
      ]),
    });

    // Duplicate deviceId reporting different freeMb -> conflict
    const disagreeingDevice = makeServer({
      filesystems: [
        makeHealthyFilesystem({ deviceId: "dev:1", coveredRoles: ["docker"], freeMb: 10_000 }),
        makeHealthyFilesystem({ deviceId: "dev:1", coveredRoles: ["app_data"], freeMb: 12_000 }),
      ],
    });
    expect(
      evaluateServerCapacity(disagreeingDevice, {
        diskRequirements: DEFAULT_DISK_REQS,
      }).verdict,
    ).toBe("needs_local_review");

    // Missing coverage for docker role
    const partialCoverage = makeServer({
      filesystems: [makeHealthyFilesystem({ coveredRoles: ["app_data"] })],
    });
    expect(
      evaluateServerCapacity(partialCoverage, {
        diskRequirements: DEFAULT_DISK_REQS,
      }),
    ).toMatchObject({
      verdict: "needs_local_review",
      reasons: expect.arrayContaining([
        expect.objectContaining({ code: "mount_coverage_incomplete" }),
      ]),
    });

    // Missing inode metrics
    const missingInodes = makeServer({
      filesystems: [makeHealthyFilesystem({ totalInodes: null, freeInodes: null })],
    });
    expect(
      evaluateServerCapacity(missingInodes, {
        diskRequirements: DEFAULT_DISK_REQS,
      }),
    ).toMatchObject({
      verdict: "needs_local_review",
      reasons: expect.arrayContaining([
        expect.objectContaining({ code: "inodes_unverified" }),
      ]),
    });
  });

  it("never combines multiple small servers, breaks ties deterministically by serverId, and rejects duplicate IDs", () => {
    // Two servers with 400 MiB room each cannot fit one 512 MiB app
    // total=1024 -> reserve=256; available=656 -> room=400
    const smallA = makeServer({
      serverId: "srv-small-a",
      memory: { totalMb: 1024, availableMb: 656, committedMb: 0, pendingMb: 0 },
    });
    const smallB = makeServer({
      serverId: "srv-small-b",
      memory: { totalMb: 1024, availableMb: 656, committedMb: 0, pendingMb: 0 },
    });
    const noFit = rankPlacementCandidates([smallB, smallA], {
      memoryLimitMb: 512,
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(noFit.recommended).toBeNull();
    expect(noFit.fits).toHaveLength(0);
    expect(noFit.excluded.map((e) => e.serverId)).toEqual(["srv-small-a", "srv-small-b"]);
    expect(noFit.summary).toMatch(/cannot be split across multiple small servers/i);

    // Exact tie breaks deterministically by serverId regardless of input order
    const tieB = makeServer({ serverId: "srv-b" });
    const tieA = makeServer({ serverId: "srv-a" });
    const tieC = makeServer({ serverId: "srv-c" });
    const ranked1 = rankPlacementCandidates([tieC, tieA, tieB], {
      diskRequirements: DEFAULT_DISK_REQS,
    });
    const ranked2 = rankPlacementCandidates([tieB, tieC, tieA], {
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(ranked1.fits.map((f) => f.serverId)).toEqual(["srv-a", "srv-b", "srv-c"]);
    expect(ranked2.fits.map((f) => f.serverId)).toEqual(["srv-a", "srv-b", "srv-c"]);

    // Duplicate serverId rejected
    expect(() =>
      rankPlacementCandidates([makeServer({ serverId: "srv-dup" }), makeServer({ serverId: "srv-dup" })], {
        diskRequirements: DEFAULT_DISK_REQS,
      }),
    ).toThrow(/Duplicate serverId/);
  });

  it("handles decimal CPU precision, t3-code git defaults, git heavy-work forcing, and >256-core servers", () => {
    // Decimal CPU conversion: 0.29 stays exact 290; numeric 0.5000001 rounds UP to 501 (never underestimates)
    expect(parseCpuLimitToMcpu(0.29)).toBe(290);
    expect(parseCpuLimitToMcpu(0.5000001)).toBe(501);
    expect(() => parseCpuLimitToMcpu("0.5000001")).toThrow(/Invalid CPU limit/i);

    // t3-code resolves to sourceType "git" when omitted and forces requiresHeavyWork = true
    const t3Resolved = resolveWorkloadRequirements({ template: "t3-code" });
    expect(t3Resolved.sourceType).toBe("git");
    expect(t3Resolved.requiresHeavyWork).toBe(true);
    expect(t3Resolved.gitBuildBounded).toBe(false);

    // Explicit sourceType: "image" with t3-code is rejected
    expect(() =>
      resolveWorkloadRequirements({ template: "t3-code", sourceType: "image" }),
    ).toThrow(/cannot use sourceType "image"/i);

    // Any git workload forces requiresHeavyWork = true even when omitted
    const gitResolved = resolveWorkloadRequirements({
      sourceType: "git",
      gitBuildBounded: true,
    });
    expect(gitResolved.requiresHeavyWork).toBe(true);

    // High-core servers (>256 cores) validate and evaluate cleanly
    const bigServer = makeServer({
      serverId: "srv-288c",
      cpu: {
        cores: 288,
        committedMcpu: 4_000,
        pendingMcpu: 0,
        avgUtilization1mPercent: 5,
      },
      memory: {
        totalMb: 131_072,
        availableMb: 120_000,
        committedMb: 4_096,
        pendingMb: 0,
      },
    });
    const bigEval = evaluateServerCapacity(bigServer, {
      diskRequirements: DEFAULT_DISK_REQS,
    });
    expect(bigEval.verdict).toBe("fit");
  });
});
