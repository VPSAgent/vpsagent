import { randomUUID } from "node:crypto";
import { RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createVpsAgentApp } from "./app.js";
import { MCP_TOOLS } from "./mcp-gateway.js";

function harness(allowedSlugs: string[] = []) {
  const store = new RegistryStore(":memory:");
  onTestFinished(() => store.close());
  const stats = {
    metrics: { cpuCount: 2, cpuUsagePercent: 12, loadAverage1m: 0.1, memoryUsagePercent: 95 },
    disk: { usedPercent: 90, freeGb: 4 },
  };
  const container = {
    appSlug: "blog", role: "app", name: "private-marker", cpuPercent: 5,
    memoryLimitMb: 512, memoryPercent: 15,
  };
  const inspection = {
    slug: "blog", status: "running",
    containers: [{ healthStatus: "healthy", restartCount: 0, lastHealthOutput: "private-marker" }],
    httpProbe: { attempted: true, ok: true, statusCode: 200, error: "private-marker" },
  };
  const bridge = {
    getHostStats: vi.fn(async () => stats),
    getStatuses: vi.fn(async () => ({ blog: "error" })),
    inspectWorkload: vi.fn(async () => inspection),
    getHostPerformance: vi.fn(async () => ({
      ...stats,
      dockerStatsAvailable: true,
      containers: [
        container,
        { ...container, appSlug: "unrelated", memoryPercent: 99 },
        { ...container, role: "core", memoryPercent: 99 },
      ],
      topProcesses: [{ name: "private-marker" }],
    })),
  };
  const { app } = createVpsAgentApp({
    store,
    bridge: bridge as unknown as RuntimeBridge,
    appsRoot: "/apps",
    sessionSecret: randomUUID(),
    trustProxy: true,
    defaultPeerIp: "172.18.0.2",
  });
  store.updateSetupState({ domain: "vps.example.com", httpsActive: true, tlsStatus: "active" });
  store.upsertApp({
    slug: "blog", name: "private-marker", sourceType: "image", image: "example:latest",
    gitRepoUrl: null, gitBranch: null, dockerfilePath: "Dockerfile", domain: null,
    folderPath: "/apps/blog", internalPort: 3000, probeHttp: true, probePath: "/health",
    status: "running", cpuLimit: "0.5", memoryLimitMb: 512, companions: [],
  });
  const { rawToken } = store.createMcpToken({ name: "Diagnostics", scope: "read-only", allowedSlugs });
  async function call(args?: unknown) {
    const response = await app.request("https://vps.example.com/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawToken}`,
        "content-type": "application/json",
        host: "vps.example.com",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "diagnose", arguments: args },
      }),
    });
    expect(response.status).toBe(200);
    const { result } = await response.json() as {
      result: { isError: boolean; content: [{ text: string }] };
    };
    const text = result.content[0].text;
    expect(text).not.toContain("private-marker");
    return result.isError ? { error: text } : JSON.parse(text);
  }
  function failDeployment(slug: string) {
    const deployment = store.createDeployment({
      slug, action: "deploy_app", actor: "user", sourceType: "image",
    });
    store.updateDeployment(deployment.id, {
      status: "failed", error: "private-marker", buildLogs: ["private-marker"], phaseDetail: "private-marker",
    });
  }
  return { store, bridge, inspection, container, call, failDeployment };
}

describe("diagnose", () => {
  it("advertises read-only checks and reports live server issues without updating saved status", async () => {
    expect(MCP_TOOLS.find((tool) => tool.name === "diagnose")?.annotations).toMatchObject({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true,
    });
    const { call, store, failDeployment } = harness();
    failDeployment("blog");
    const result = await call();
    expect(result).toMatchObject({ target: "server", slug: null, severity: "high" });
    expect(result.findings).toEqual(expect.arrayContaining(
      ["memory-high", "disk-full", "app-error", "deployment-failed"].map((code) =>
        expect.objectContaining({ code, reason: expect.any(String), suggestion: expect.any(String) }),
      ),
    ));
    expect(store.getApp("blog")?.status).toBe("running");
    expect(store.listApprovals()).toHaveLength(0);
  });

  it("rejects missing scope and malformed input before any app or bridge lookup", async () => {
    const { call, store, bridge } = harness(["blog"]);
    const getApp = vi.spyOn(store, "getApp");
    const deployments = vi.spyOn(store, "listDeployments");
    for (const args of [{}, { slug: "unrelated" }]) {
      expect((await call(args)).error).toMatch(/Permission denied/);
    }
    for (const args of [null, [], "blog", { slug: 1 }, { slug: "../private-marker" }, { slug: "blog", probePath: "/" }]) {
      expect((await call(args)).error).toBeTruthy();
    }
    expect(getApp).not.toHaveBeenCalled();
    expect(deployments).not.toHaveBeenCalled();
    for (const method of Object.values(bridge)) expect(method).not.toHaveBeenCalled();
  });

  it("excludes host pressure, other apps, core containers and raw diagnostic text", async () => {
    const { call, failDeployment, bridge } = harness(["blog"]);
    failDeployment("unrelated");
    expect(await call({ slug: "blog" })).toEqual({
      target: "app", slug: "blog", severity: "ok", findings: [],
    });
    expect(bridge.inspectWorkload).toHaveBeenCalledWith("blog", {
      probeHttp: true, probePath: "/health", internalPort: 3000,
    });
    expect(bridge.getStatuses).not.toHaveBeenCalled();
  });

  it("combines failed HTTP checks, restarts, actual resource limits and a failed release", async () => {
    const { call, inspection, container, failDeployment } = harness(["blog"]);
    inspection.httpProbe.ok = false;
    inspection.httpProbe.statusCode = 503;
    inspection.containers[0]!.restartCount = 5;
    container.cpuPercent = 45;
    container.memoryPercent = 96;
    failDeployment("blog");
    const result = await call({ slug: "blog" });
    expect(result.severity).toBe("high");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "http-unhealthy", reason: expect.stringContaining("503") }),
      expect.objectContaining({ code: "container-restarts" }),
      expect.objectContaining({ code: "app-cpu-high", reason: expect.stringContaining("90%") }),
      expect.objectContaining({ code: "app-memory-high", reason: expect.stringContaining("96%") }),
      expect.objectContaining({ code: "deployment-failed" }),
    ]));
  });

  it("reports missing live checks without echoing errors or claiming good health", async () => {
    const { call, bridge } = harness();
    bridge.inspectWorkload.mockRejectedValue(new Error("private-marker"));
    bridge.getHostPerformance.mockRejectedValue(new Error("private-marker"));
    const result = await call({ slug: "blog" });
    expect(result).toMatchObject({ severity: "warn", findings: [{ code: "inspection-unavailable" }] });
  });

  it("never probes an unknown app, even when a failed first deployment left history", async () => {
    const { call, bridge, failDeployment } = harness(["missing"]);
    expect((await call({ slug: "missing" })).error).toMatch(/not found/i);
    failDeployment("missing");
    expect((await call({ slug: "missing" })).findings).toMatchObject([{ code: "deployment-failed" }]);
    expect(bridge.inspectWorkload).not.toHaveBeenCalled();
    expect(bridge.getHostPerformance).not.toHaveBeenCalled();
  });

  it("measures CPU against the running container's live nanoCpus quota instead of a failed redeploy's saved cpuLimit", async () => {
    const { call, inspection, container, failDeployment } = harness(["blog"]);
    // Saved app.cpuLimit is 0.5, simulating a failed redeploy that lowered the saved limit,
    // while the running container's actual live Docker quota is 1.0 CPU (1e9 nanoCpus).
    (inspection.containers[0] as Record<string, unknown>).id = "cid-blog";
    (inspection.containers[0] as Record<string, unknown>).name = "vpsagent-app-blog";
    (inspection.containers[0] as Record<string, unknown>).security = { nanoCpus: 1_000_000_000 };
    (container as Record<string, unknown>).id = "cid-blog";
    container.cpuPercent = 50; // 50% of 1 CPU (not saturated), even though it would be 100% of saved 0.5
    failDeployment("blog");

    const okResult = await call({ slug: "blog" });
    expect(okResult.findings.map((f: { code: string }) => f.code)).toEqual(["deployment-failed"]);

    // Saturation against the actual live 1-CPU quota IS reported
    container.cpuPercent = 92;
    const highResult = await call({ slug: "blog" });
    expect(highResult.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "app-cpu-high",
          reason: expect.stringContaining("92%"),
        }),
      ]),
    );
  });
});
