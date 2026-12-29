import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  RegistryStore,
  type RuntimeBridge,
  type RuntimeBuildGitInput,
  type RuntimeCoreUpdateStatus,
  T3_CODE_TEMPLATE,
  templateNextSteps,
  validateT3PairingLink,
} from "@vpsagent/shared";
import { AppExecutor, DeployAppInputSchema } from "./executor.js";
import { MCP_SERVER_INSTRUCTIONS } from "./mcp-clients.js";

const T3_CODE_SOURCE = T3_CODE_TEMPLATE.source as Extract<
  typeof T3_CODE_TEMPLATE.source,
  { type: "git" }
>;
const T3_CODE_STEPS = templateNextSteps(T3_CODE_TEMPLATE, null);

function createFakeBridge(options?: {
  version?: string;
  failBuild?: boolean;
  noPairingOp?: boolean;
  /** Where VPSAgent says it was installed from. Can be changed later; missing: it cannot say. */
  source?: Partial<RuntimeCoreUpdateStatus>;
}) {
  const buildCalls: RuntimeBuildGitInput[] = [];
  const execCommands: string[] = [];
  const readinessTimeouts: Array<number | undefined> = [];
  const pairCalls: Array<{ slug: string; ttlMinutes: number }> = [];
  const pairingOp = {
    // The dedicated, owner-only bridge operation (POST /v1/apps/t3-pair).
    async createT3PairingLink(slug: string, ttlMinutes: number) {
      pairCalls.push({ slug, ttlMinutes });
      return {
        pairingUrl: "https://t3.example.net/pair#token=pairtok_ABC123xyz",
        token: "pairtok_ABC123xyz",
        expiresAt: "2026-12-12T12:30:00Z",
      };
    },
  };
  const bridge = {
    ...(options?.noPairingOp ? {} : pairingOp),
    async getCoreUpdateStatus() {
      if (!options?.source) throw new Error("the bridge does not answer");
      return { releaseRepo: "VPSAgent/vpsagent", currentReleaseTag: null, ...options.source };
    },
    async execInApp(input: { command: string }) {
      execCommands.push(input.command);
      if (input.command === "/usr/local/bin/t3 --version") {
        return {
          exitCode: 0,
          stdout: `t3 v${options?.version ?? "0.1.17-nightly.20261212.6120"}\n`,
          stderr: "",
          durationMs: 1,
          truncated: false,
        };
      }
      if (input.command.startsWith("t3 pair")) {
        // What generic exec really returns: both bridge layers redact tokens.
        return {
          exitCode: 0,
          stdout:
            "Pairing URL: https://t3.example.net/pair#token=[REDACTED]\nToken: [REDACTED]\n",
          stderr: "",
          durationMs: 1,
          truncated: false,
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, truncated: false };
    },
    async buildGitImage(input: RuntimeBuildGitInput) {
      buildCalls.push(input);
      if (options?.failBuild) {
        throw new Error("simulated build failure");
      }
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
    async waitForReadiness(slug: string, options: { timeoutSeconds?: number }) {
      readinessTimeouts.push(options.timeoutSeconds);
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
  return { bridge, buildCalls, execCommands, pairCalls, readinessTimeouts };
}

function makeExecutor(
  tmp: string,
  store: RegistryStore,
  bridge: RuntimeBridge,
): AppExecutor {
  return new AppExecutor({
    store,
    bridge,
    appsRoot: tmp,
    readinessTimeoutSeconds: 5,
    readinessPollIntervalMs: 10,
    lookupFn: async () => [{ address: "140.82.121.4", family: 4 }],
  });
}

describe("built-in t3-code template", () => {
  it("expands a one-line template deploy into the full Git recipe", () => {
    const parsed = DeployAppInputSchema.parse({ template: "t3-code", slug: "t3" });
    expect(parsed).toMatchObject({
      template: "t3-code",
      name: "T3 Code",
      sourceType: "git",
      gitRepoUrl: T3_CODE_SOURCE.repoUrl,
      dockerfilePath: "templates/t3-code/Dockerfile",
      internalPort: 3773,
      cpuLimit: "2",
      memoryLimitMb: 4096,
      noDomain: true,
      runAsUser: "1000:1000",
      dataMountTarget: "/home/dev",
      mountWorkspace: true,
    });
    // The server picks the branch or release at the launch.
    expect(parsed.gitBranch).toBeUndefined();
    // Limits are filled in later, so saved settings can win over template defaults.
    expect(parsed.pidsLimit).toBeUndefined();
    expect(parsed.shmSizeMb).toBeUndefined();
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
    const { bridge, buildCalls, readinessTimeouts } = createFakeBridge();
    const executor = makeExecutor(tmp, store, bridge);
    try {
      const res = await executor.deployApp(
        { template: "t3-code", slug: "t3" },
        "agent",
      );
      expect(res.app.status).toBe("running");
      // T3's first start is slow, so templates wait longer than the executor's normal limit.
      expect(readinessTimeouts).toEqual([60]);
      expect(res.app.domain).toBeNull();
      expect(res.deployment.phaseDetail).toContain(
        "Installed T3 Code CLI version: 0.1.17-nightly.20261212.6120",
      );
      expect(res.app.runtimeOptions).toEqual({
        template: "t3-code",
        runAsUser: "1000:1000",
        dataMountTarget: "/home/dev",
        mountWorkspace: true,
        pidsLimit: 2048,
        shmSizeMb: 512,
        gpu: false,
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
      const lastDeploy = store.listDeployments({ slug: "t3", limit: 1 })[0];
      expect(lastDeploy?.phaseDetail).toContain("Installed T3 Code CLI version:");
      expect(buildCalls[1]?.timeoutSeconds).toBe(600);
      const compose3 = fs.readFileSync(
        path.join(tmp, "t3", "docker-compose.yml"),
        "utf8",
      );
      expect(compose3).toContain('user: "1000:1000"');
      expect(compose3).toContain("- ./workspace:/workspace:rw");

      // Re-deploying the template keeps saved limits (4096 and the null shm reset)
      // instead of putting the template defaults back.
      const redeployed = await executor.deployApp(
        { template: "t3-code", slug: "t3", cpuLimit: "1.5" },
        "agent",
      );
      expect(redeployed.app.cpuLimit).toBe("1.5");
      expect(redeployed.app.runtimeOptions.dataMountTarget).toBe("/home/dev");
      expect(redeployed.app.runtimeOptions.pidsLimit).toBe(4096);
      expect(redeployed.app.runtimeOptions.shmSizeMb).toBeNull();
      // ...but explicit values still win.
      const tuned = await executor.deployApp(
        { template: "t3-code", slug: "t3", shmSizeMb: 256 },
        "agent",
      );
      expect(tuned.app.runtimeOptions.shmSizeMb).toBe(256);
      expect(tuned.app.runtimeOptions.pidsLimit).toBe(4096);

      // The template's port and Dockerfile are fixed in settings too.
      await expect(
        executor.updateAppSettings("t3", { internalPort: 8080 }, "user"),
      ).rejects.toThrow(/port and Dockerfile are fixed/);
      await expect(
        executor.updateAppSettings("t3", { dockerfilePath: "Dockerfile" }, "user"),
      ).rejects.toThrow(/port and Dockerfile are fixed/);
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

  it("tells agents to use T3 Connect and the owner-only pairing page, never exec pairing", () => {
    expect(MCP_SERVER_INSTRUCTIONS).toContain('template: "t3-code"');
    expect(MCP_SERVER_INSTRUCTIONS).toContain(
      "t3 connect --for <owner-t3-account-email> --json --base-dir /home/dev/.t3",
    );
    expect(MCP_SERVER_INSTRUCTIONS).toContain("pairingDashboardUrl");
    expect(MCP_SERVER_INSTRUCTIONS).not.toContain('exec_in_app with "t3 pair');
    const steps = T3_CODE_STEPS.join(" ");
    expect(steps).toContain("t3 connect status --base-dir /home/dev/.t3");
    expect(steps).toContain("t3 connect request status --base-dir /home/dev/.t3");
    expect(steps).toContain("never mint them with exec_in_app");
    expect(steps).toContain("request_app_env");
  });

  it("keeps a private template private instead of leaving an old public route", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const { bridge } = createFakeBridge();
    const executor = makeExecutor(tmp, store, bridge);
    try {
      await executor.deployApp(
        {
          slug: "t3",
          name: "Old site",
          sourceType: "image",
          image: "nginxinc/nginx-unprivileged:alpine",
          domain: "t3.example.com",
        },
        "user",
      );
      expect(store.getApp("t3")?.domain).toBe("t3.example.com");
      await expect(
        executor.deployApp({ template: "t3-code", slug: "t3" }, "agent"),
      ).rejects.toThrow(/still public/);
      // Nothing changed: the old app keeps its settings.
      expect(store.getApp("t3")?.runtimeOptions.template).toBeNull();
      // Keeping the domain on purpose is allowed.
      const kept = await executor.deployApp(
        { template: "t3-code", slug: "t3", domain: "t3.example.com" },
        "agent",
      );
      expect(kept.app.domain).toBe("t3.example.com");
      expect(kept.app.runtimeOptions.template).toBe("t3-code");

      // Redeploying as an ordinary app drops the template label.
      const converted = await executor.deployApp(
        {
          slug: "t3",
          name: "Plain",
          sourceType: "image",
          image: "nginxinc/nginx-unprivileged:alpine",
        },
        "user",
      );
      expect(converted.app.runtimeOptions.template).toBeNull();
      expect(converted.app.runtimeOptions.dataMountTarget).toBe("/home/dev");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("puts the previous user and kept folders back when a changing deploy fails", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const ok = createFakeBridge();
    try {
      await makeExecutor(tmp, store, ok.bridge).deployApp(
        {
          slug: "web",
          name: "Web",
          sourceType: "git",
          gitRepoUrl: "https://github.com/acme/web.git",
          internalPort: 3000,
        },
        "user",
      );
      const failing = createFakeBridge({ failBuild: true });
      await expect(
        makeExecutor(tmp, store, failing.bridge).deployApp(
          {
            slug: "web",
            name: "Web",
            sourceType: "git",
            gitRepoUrl: "https://github.com/acme/web.git",
            internalPort: 3000,
            runAsUser: "1000:1000",
            dataMountTarget: "/home/dev",
          },
          "user",
        ),
      ).rejects.toThrow(/simulated build failure/);
      const after = store.getApp("web");
      expect(after?.status).toBe("error");
      expect(after?.runtimeOptions.runAsUser).toBeNull();
      expect(after?.runtimeOptions.dataMountTarget).toBeNull();
      const compose = fs.readFileSync(
        path.join(tmp, "web", "docker-compose.yml"),
        "utf8",
      );
      expect(compose).not.toContain("user:");
      expect(compose).toContain("- ./data:/app/data:rw");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("creates pairing links only for running T3 apps through the dedicated bridge op", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const { bridge, execCommands, pairCalls } = createFakeBridge();
    const executor = makeExecutor(tmp, store, bridge);
    try {
      await executor.deployApp({ template: "t3-code", slug: "t3" }, "agent");
      const link = await executor.createT3PairingLink("t3", { ttlMinutes: 30 });
      expect(link).toEqual({
        pairingUrl: "https://t3.example.net/pair#token=pairtok_ABC123xyz",
        token: "pairtok_ABC123xyz",
        expiresAt: "2026-12-12T12:30:00Z",
        expiresInMinutes: 30,
      });
      expect(pairCalls).toEqual([{ slug: "t3", ttlMinutes: 30 }]);
      // Generic exec (which redacts tokens) is never used for pairing.
      expect(execCommands.some((c) => c.includes("t3 pair"))).toBe(false);
      expect(JSON.stringify(link)).not.toContain("REDACTED");
      const audit = JSON.stringify(store.listAuditEvents({ limit: 50 }));
      expect(audit).toContain("t3_pairing_link");
      expect(audit).not.toContain("pairtok_ABC123xyz");

      // TTL is clamped to 1..60 minutes.
      expect((await executor.createT3PairingLink("t3", { ttlMinutes: 999 })).expiresInMinutes).toBe(60);
      expect(pairCalls.at(-1)?.ttlMinutes).toBe(60);

      await executor.deployApp(
        {
          slug: "plain",
          name: "Plain",
          sourceType: "image",
          image: "nginxinc/nginx-unprivileged:alpine",
        },
        "user",
      );
      await expect(executor.createT3PairingLink("plain")).rejects.toThrow(
        /not a T3 Code app/,
      );
      store.updateAppStatus("t3", "stopped");
      await expect(executor.createT3PairingLink("t3")).rejects.toThrow(
        /must be running/,
      );
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to pair through an old bridge instead of returning a redacted link", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const { bridge, execCommands } = createFakeBridge({ noPairingOp: true });
    const executor = makeExecutor(tmp, store, bridge);
    try {
      await executor.deployApp({ template: "t3-code", slug: "t3" }, "agent");
      await expect(executor.createT3PairingLink("t3")).rejects.toThrow(
        /Runtime Bridge is too old/,
      );
      expect(execCommands.some((c) => c.includes("t3 pair"))).toBe(false);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects redacted or mismatched pairing links from the bridge", () => {
    const good = {
      pairingUrl: "http://10.0.0.2:3773/pair#token=pairtok_ABC123xyz",
      token: "pairtok_ABC123xyz",
      expiresAt: "2026-12-12T12:30:00Z",
    };
    expect(validateT3PairingLink(good)).toEqual(good);
    for (const bad of [
      { ...good, pairingUrl: "https://x.example/pair#token=[REDACTED]", token: "[REDACTED]" },
      { ...good, pairingUrl: "https://x.example/pair#token=[REDACTED]" },
      { ...good, token: "[REDACTED]" },
      { ...good, token: "othertoken123" },
      { ...good, pairingUrl: "javascript:alert(1)#token=pairtok_ABC123xyz" },
      { ...good, token: "has space token" },
      { pairingUrl: good.pairingUrl },
    ]) {
      expect(() => validateT3PairingLink(bad)).toThrow();
    }
  });

  it("keeps the t3-code label on previews of a T3 app", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const { bridge, buildCalls } = createFakeBridge();
    const executor = makeExecutor(tmp, store, bridge);
    try {
      await executor.deployApp({ template: "t3-code", slug: "t3" }, "agent");
      const preview = await executor.createPreview(
        { parentSlug: "t3", branch: "feat/try-this" },
        "agent",
      );
      expect(preview.app.previewOfSlug).toBe("t3");
      expect(preview.app.runtimeOptions.template).toBe("t3-code");
      expect(preview.app.runtimeOptions.dataMountTarget).toBe("/home/dev");
      expect(buildCalls.at(-1)?.timeoutSeconds).toBe(600);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps a preview on the release it was made for, and records what a promotion builds", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const { bridge, buildCalls } = createFakeBridge({
      source: { installedFrom: "release", currentReleaseTag: "v0.4.0" },
    });
    const executor = makeExecutor(tmp, store, bridge);
    try {
      await executor.deployApp({ template: "t3-code", slug: "t3" }, "agent");
      const { app } = await executor.createPreview({ parentSlug: "t3", branch: "v0.5.0-rc.1" }, "agent");
      await executor.rebuildApp(app.slug, "user");
      expect(buildCalls.at(-1)?.gitBranch).toBe("v0.5.0-rc.1");
      expect(store.getApp(app.slug)?.gitBranch).toBe("v0.5.0-rc.1");

      await executor.promotePreview(app.slug, undefined, "user");
      expect(store.listDeployments({ slug: "t3", limit: 1 })[0]?.gitBranch).toBe("v0.5.0-rc.1");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("waits up to 60 seconds for ordinary apps to become healthy by default", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-ready-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const { bridge, readinessTimeouts } = createFakeBridge();
    const executor = new AppExecutor({
      store,
      bridge,
      appsRoot: tmp,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    try {
      await executor.deployApp(
        {
          slug: "shop",
          name: "Shop",
          sourceType: "git",
          gitRepoUrl: "https://github.com/example/shop.git",
          internalPort: 3000,
          noDomain: true,
        },
        "agent",
      );
      await executor.rebuildApp("shop", "agent");
      expect(readinessTimeouts).toEqual([60, 60]);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("gives ordinary GitHub apps the same 10-minute build window on deploy and rebuild", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-window-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const { bridge, buildCalls } = createFakeBridge();
    const executor = makeExecutor(tmp, store, bridge);
    try {
      const deployed = await executor.deployApp(
        {
          slug: "shop",
          name: "Shop",
          sourceType: "git",
          gitRepoUrl: "https://github.com/example/shop.git",
          internalPort: 3000,
          noDomain: true,
        },
        "agent",
      );
      expect(deployed.app.runtimeOptions.template).toBeFalsy();
      await executor.rebuildApp("shop", "agent");
      expect(buildCalls.map((call) => call.timeoutSeconds)).toEqual([600, 600]);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("builds a new T3 app from the release that VPSAgent runs, and follows it on a rebuild", async () => {
    const cases: Array<[Partial<RuntimeCoreUpdateStatus> | undefined, string]> = [
      [{ installedFrom: "release", branch: null, currentReleaseTag: "v0.4.0" }, "v0.4.0"],
      // The one-line installer uses a Git checkout of the release.
      [{ installedFrom: "git", branch: "v0.4.0" }, "v0.4.0"],
      [{ installedFrom: "git", branch: "main" }, "main"],
      [{ installedFrom: "git", branch: "feat/new-thing", currentReleaseTag: "v0.4.0" }, "main"],
      [{ installedFrom: "unknown", branch: null }, "main"],
      // The releases of a copy of VPSAgent are not in the template's repository.
      [{ installedFrom: "release", currentReleaseTag: "v0.4.0", releaseRepo: "acme/copy" }, "main"],
      [undefined, "main"],
    ];
    for (const [source, expected] of cases) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-"));
      const store = new RegistryStore(":memory:", {
        encryptionSecret: "t3-template-test-secret-32-bytes",
      });
      const fake: { source?: Partial<RuntimeCoreUpdateStatus> } = source ? { source } : {};
      const { bridge, buildCalls } = createFakeBridge(fake);
      const executor = makeExecutor(tmp, store, bridge);
      const built = () => buildCalls.at(-1)?.gitBranch;
      try {
        await executor.deployApp({ template: "t3-code", slug: "t3" }, "agent");
        expect(built()).toBe(expected);
        expect(store.getApp("t3")?.gitBranch).toBe(expected);

        // VPSAgent was updated. An app on main stays there; one on a release moves along.
        fake.source = { installedFrom: "release", currentReleaseTag: "v0.5.0" };
        const next = expected === "main" ? "main" : "v0.5.0";
        await executor.rebuildApp("t3", "user");
        expect(built()).toBe(next);
        expect(store.getApp("t3")?.gitBranch).toBe(next);
        expect(store.listDeployments({ slug: "t3", limit: 1 })[0]?.gitBranch).toBe(next);
        await executor.deployApp({ template: "t3-code", slug: "t3" }, "agent");
        expect(built()).toBe(next);

        // Nobody can say which release runs: keep what worked.
        delete fake.source;
        await executor.rebuildApp("t3", "user");
        expect(built()).toBe(next);

        // A chosen branch wins, and a rebuild stays on it.
        fake.source = { installedFrom: "release", currentReleaseTag: "v0.5.0" };
        await executor.deployApp({ template: "t3-code", slug: "t3", gitBranch: "try-out" }, "user");
        await executor.rebuildApp("t3", "user");
        expect(built()).toBe("try-out");
        await executor.deployApp({ template: "t3-code", slug: "t3" }, "user");
        expect(built()).toBe("try-out");
      } finally {
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("does not put the t3-code label back on a different recipe after a failed redeploy", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-t3-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "t3-template-test-secret-32-bytes",
    });
    const ok = createFakeBridge();
    try {
      await makeExecutor(tmp, store, ok.bridge).deployApp(
        { template: "t3-code", slug: "t3" },
        "agent",
      );
      const failing = createFakeBridge({ failBuild: true });
      await expect(
        makeExecutor(tmp, store, failing.bridge).deployApp(
          {
            slug: "t3",
            name: "Other app",
            sourceType: "git",
            gitRepoUrl: "https://github.com/acme/other.git",
            internalPort: 3000,
            runAsUser: "1000:1000",
            dataMountTarget: "/home/dev",
          },
          "user",
        ),
      ).rejects.toThrow(/simulated build failure/);
      const after = store.getApp("t3");
      expect(after?.gitRepoUrl).toBe("https://github.com/acme/other.git");
      expect(after?.runtimeOptions.template).toBeNull();
      expect(after?.runtimeOptions.runAsUser).toBe("1000:1000");
      expect(after?.runtimeOptions.dataMountTarget).toBe("/home/dev");

      // A failed redeploy of the same template recipe keeps the label.
      await makeExecutor(tmp, store, ok.bridge).deployApp(
        { template: "t3-code", slug: "t3" },
        "agent",
      );
      await expect(
        makeExecutor(tmp, store, failing.bridge).deployApp(
          { template: "t3-code", slug: "t3", pidsLimit: 1024 },
          "agent",
        ),
      ).rejects.toThrow(/simulated build failure/);
      expect(store.getApp("t3")?.runtimeOptions.template).toBe("t3-code");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
