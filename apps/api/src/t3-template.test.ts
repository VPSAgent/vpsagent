import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  RegistryStore,
  type RuntimeBridge,
  type RuntimeBuildGitInput,
  T3_CODE_TEMPLATE,
} from "@vpsagent/shared";
import { AppExecutor, DeployAppInputSchema } from "./executor.js";
import { MCP_SERVER_INSTRUCTIONS } from "./mcp-gateway.js";

function createFakeBridge() {
  const buildCalls: RuntimeBuildGitInput[] = [];
  const bridge = {
    async buildGitImage(input: RuntimeBuildGitInput) {
      buildCalls.push(input);
      return {
        ok: true,
        slug: input.slug,
        image: `vpsagent-app-${input.slug}:latest`,
        commitSha: "abc1234",
        durationMs: 10,
        buildLogTail: ["built"],
        detectedRuntime: "dockerfile",
        usedAutoDockerfile: false,
        suggestedPort: 3773,
        envExampleKeys: [],
        previousImageSaved: false,
      };
    },
    async lifecycle(slug: string, action: string) {
      return { slug, status: action === "stop" ? "stopped" : "running" };
    },
    async waitForReadiness(slug: string) {
      return {
        ready: true,
        slug,
        status: "running",
        attempts: 1,
        elapsedMs: 1,
        httpProbe: null,
        reason: null,
      };
    },
    async inspectWorkload(slug: string) {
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
    async routeCaddy(input: { slug: string; domain: string | null }) {
      return { ok: true, slug: input.slug, domain: input.domain, routed: false };
    },
    async getStatuses(slugs: string[]) {
      return Object.fromEntries(slugs.map((s) => [s, "running" as const]));
    },
  } as unknown as RuntimeBridge;
  return { bridge, buildCalls };
}

describe("built-in t3-code template", () => {
  it("expands a one-line template deploy into the full Git recipe", () => {
    const parsed = DeployAppInputSchema.parse({ template: "t3-code", slug: "t3" });
    expect(parsed).toMatchObject({
      template: "t3-code",
      name: "T3 Code",
      sourceType: "git",
      gitRepoUrl: T3_CODE_TEMPLATE.gitRepoUrl,
      gitBranch: "main",
      dockerfilePath: "templates/t3-code/Dockerfile",
      internalPort: 3773,
      cpuLimit: "2",
      memoryLimitMb: 4096,
      noDomain: true,
      runAsUser: "1000:1000",
      dataMountTarget: "/home/dev",
      mountWorkspace: true,
      pidsLimit: 2048,
      shmSizeMb: 512,
    });
    // Parsing again (approval payloads, REST -> executor) gives the same result.
    expect(DeployAppInputSchema.parse(parsed)).toEqual(parsed);
  });

  it("lets callers tune limits but never swap the repo, user or home folder", () => {
    const tuned = DeployAppInputSchema.parse({
      template: "t3-code",
      slug: "t3",
      name: "My T3",
      cpuLimit: "1",
      memoryLimitMb: 2048,
      pidsLimit: 1024,
      shmSizeMb: 256,
      gitBranch: "feat/t3-code-template",
      domain: "t3.example.com",
    });
    expect(tuned).toMatchObject({
      name: "My T3",
      cpuLimit: "1",
      memoryLimitMb: 2048,
      pidsLimit: 1024,
      shmSizeMb: 256,
      gitBranch: "feat/t3-code-template",
      domain: "t3.example.com",
      noDomain: false,
    });

    for (const bad of [
      { gitRepoUrl: "https://github.com/evil/repo.git" },
      { dockerfilePath: "Dockerfile" },
      { sourceType: "image" },
      { image: "nginx:alpine" },
      { runAsUser: "0:0" },
      { dataMountTarget: "/app/data" },
      { internalPort: 8080 },
    ]) {
      expect(() =>
        DeployAppInputSchema.parse({ template: "t3-code", slug: "t3", ...bad }),
      ).toThrow(/does not allow overriding|builds its own image/);
    }
    expect(() =>
      DeployAppInputSchema.parse({ template: "nope", slug: "t3" }),
    ).toThrow();
  });

  it("deploys through the normal Git build with a kept home folder and keeps options on rebuild", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const { bridge, buildCalls } = createFakeBridge();
    const executor = new AppExecutor({
      store,
      bridge,
      appsRoot: tmp,
      readinessTimeoutSeconds: 5,
      readinessPollIntervalMs: 10,
      lookupFn: async () => [{ address: "140.82.121.4", family: 4 }],
    });
    try {
      const res = await executor.deployApp(
        { template: "t3-code", slug: "t3" },
        "agent",
      );
      expect(res.app.status).toBe("running");
      expect(res.app.domain).toBeNull();
      expect(res.app.runtimeOptions).toEqual({
        template: "t3-code",
        runAsUser: "1000:1000",
        dataMountTarget: "/home/dev",
        mountWorkspace: true,
        pidsLimit: 2048,
        shmSizeMb: 512,
      });

      expect(buildCalls).toHaveLength(1);
      expect(buildCalls[0]).toMatchObject({
        gitRepoUrl: "https://github.com/VPSAgent/vpsagent.git",
        dockerfilePath: "templates/t3-code/Dockerfile",
        timeoutSeconds: 600,
      });

      const compose = fs.readFileSync(
        path.join(tmp, "t3", "docker-compose.yml"),
        "utf8",
      );
      expect(compose).toContain('user: "1000:1000"');
      expect(compose).toContain("- ./data:/home/dev:rw");
      expect(compose).toContain("- ./workspace:/workspace:rw");
      expect(compose).toContain("pids_limit: 2048");
      expect(compose).toContain('shm_size: "512m"');
      expect(compose).toContain('cpus: "2"');
      expect(compose).toContain('mem_limit: "4096m"');
      expect(compose).toContain("- ALL");
      expect(compose).not.toContain("docker.sock");
      expect(fs.existsSync(path.join(tmp, "t3", "workspace"))).toBe(true);

      // Settings changes keep the home folder mapping and can tune limits.
      const updated = await executor.updateAppSettings(
        "t3",
        { pidsLimit: 4096, shmSizeMb: null },
        "user",
      );
      expect(updated.app.runtimeOptions.pidsLimit).toBe(4096);
      expect(updated.app.runtimeOptions.shmSizeMb).toBeNull();
      expect(updated.app.runtimeOptions.dataMountTarget).toBe("/home/dev");
      const compose2 = fs.readFileSync(
        path.join(tmp, "t3", "docker-compose.yml"),
        "utf8",
      );
      expect(compose2).toContain("pids_limit: 4096");
      expect(compose2).not.toContain("shm_size");
      expect(compose2).toContain("- ./data:/home/dev:rw");

      await expect(
        executor.updateAppSettings("t3", { pidsLimit: 999999 }, "user"),
      ).rejects.toThrow(/pidsLimit/);

      // Rebuild regenerates the same blueprint and uses the template build window.
      const rebuilt = await executor.rebuildApp("t3", "agent");
      expect(rebuilt.runtimeOptions.template).toBe("t3-code");
      expect(buildCalls[1]?.timeoutSeconds).toBe(600);
      const compose3 = fs.readFileSync(
        path.join(tmp, "t3", "docker-compose.yml"),
        "utf8",
      );
      expect(compose3).toContain('user: "1000:1000"');
      expect(compose3).toContain("- ./workspace:/workspace:rw");

      // Re-deploying without runtime options keeps them instead of moving the home folder.
      const redeployed = await executor.deployApp(
        { template: "t3-code", slug: "t3", cpuLimit: "1.5" },
        "agent",
      );
      expect(redeployed.app.cpuLimit).toBe("1.5");
      expect(redeployed.app.runtimeOptions.dataMountTarget).toBe("/home/dev");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects unsafe runtime options on a plain deploy", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const { bridge } = createFakeBridge();
    const executor = new AppExecutor({ store, bridge, appsRoot: tmp });
    try {
      for (const bad of [
        { runAsUser: "0" },
        { runAsUser: "root" },
        { runAsUser: "1000", dataMountTarget: "/etc" },
        { dataMountTarget: "/home/dev" },
        { pidsLimit: 10 },
        { pidsLimit: 5000 },
        { shmSizeMb: 4096 },
      ]) {
        await expect(
          executor.deployApp(
            {
              slug: "plain",
              name: "Plain",
              sourceType: "image",
              image: "nginxinc/nginx-unprivileged:alpine",
              ...bad,
            },
            "user",
          ),
        ).rejects.toThrow();
      }
      expect(store.getApp("plain")).toBeNull();
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("tells agents how to pair after deploying", () => {
    expect(MCP_SERVER_INSTRUCTIONS).toContain('template: "t3-code"');
    expect(MCP_SERVER_INSTRUCTIONS).toContain("t3 pair --base-dir /home/dev/.t3");
    expect(T3_CODE_TEMPLATE.nextSteps.join(" ")).toContain("request_app_env");
  });
});
