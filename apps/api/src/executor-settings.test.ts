import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { AppExecutor } from "./executor.js";

describe("AppExecutor.updateAppSettings no-op Docker call skip", () => {
  it("skips inspectWorkload and lifecycle for metadata-only updates but runs them on spec changes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-executor-"));
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "executor-test-secret-32-bytes",
    });
    const bridgeCalls: string[] = [];
    const bridge = {
      async inspectWorkload() {
        bridgeCalls.push("inspect");
        return {
          containers: [],
          httpProbe: null,
          hostHttpHealth: undefined,
        };
      },
      async lifecycle() {
        bridgeCalls.push("lifecycle");
        return {
          ok: true,
          slug: "demo",
          status: "running",
          swapped: false,
        };
      },
      async routeCaddy() {
        bridgeCalls.push("caddy");
        return { ok: true };
      },
    } as unknown as RuntimeBridge;
    const executor = new AppExecutor({ store, bridge, appsRoot: tmp });

    try {
      store.upsertApp({
        slug: "demo",
        name: "Demo",
        sourceType: "git",
        image: null,
        gitRepoUrl: "https://github.com/acme/demo.git",
        gitBranch: "main",
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: path.join(tmp, "demo"),
        internalPort: 3000,
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 256,
        companions: [],
      });

      // Metadata-only rename: no Docker calls at all.
      const renamed = await executor.updateAppSettings(
        "demo",
        { name: "Renamed Demo" },
        "user",
      );
      expect(renamed.app.name).toBe("Renamed Demo");
      expect(renamed.needsRebuild).toBe(false);
      expect(renamed.needsStart).toBe(false);
      expect(bridgeCalls).toEqual([]);

      // Branch change is metadata-only too (rebuild needed, no Docker calls).
      const rebranched = await executor.updateAppSettings(
        "demo",
        { gitBranch: "develop" },
        "user",
      );
      expect(rebranched.needsRebuild).toBe(true);
      expect(bridgeCalls).toEqual([]);

      // CPU limit change alters the runtime spec: inspect runs again.
      const resized = await executor.updateAppSettings(
        "demo",
        { cpuLimit: "1.0" },
        "user",
      );
      expect(resized.app.cpuLimit).toBe("1.0");
      expect(bridgeCalls).toContain("inspect");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
