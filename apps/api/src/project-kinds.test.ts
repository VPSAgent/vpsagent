import {
  AppRecordSchema,
  DeploymentRecordSchema,
  type AppRecord,
  type RegistryStore,
} from "@vpsagent/shared";
import { describe, expect, it } from "vitest";
import {
  AUTO_BUILD_KINDS,
  LAUNCHABLE_KINDS,
  previousRuntimeOf,
  startWaitSeconds,
} from "./project-kinds.js";
import { readServerList } from "./server-rows.js";

function makeAppRow(detectedRuntime: string | null): Record<string, unknown> {
  const now = "2026-04-01T00:00:00.000Z";
  return {
    slug: "shop",
    name: "Shop",
    sourceType: "git",
    image: null,
    gitRepoUrl: "https://github.com/acme/shop",
    gitBranch: "main",
    dockerfilePath: "auto",
    domain: "shop.example.com",
    folderPath: "/srv/vpsagent/apps/shop",
    internalPort: 8080,
    probeHttp: true,
    probePath: "/",
    status: "running",
    cpuLimit: "0.5",
    memoryLimitMb: 512,
    companions: [],
    lastCommitSha: "abc1234",
    detectedRuntime,
    envExampleKeys: [],
    gitCredentialId: null,
    webhookEnabled: false,
    webhookLastTriggeredAt: null,
    previousCommitSha: null,
    previousImage: null,
    rollbackAvailable: false,
    previewOfSlug: null,
    previewBranch: null,
    previewExpiresAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe("project kinds", () => {
  it("lists every launchable kind and excludes unknown", () => {
    expect(LAUNCHABLE_KINDS).toEqual([
      "dockerfile",
      "nextjs",
      "vite-static",
      "node",
      "python",
      "go",
      "rust",
      "php",
      "ruby",
      "bun",
      "deno",
      "static",
    ]);
    expect(LAUNCHABLE_KINDS).not.toContain("unknown");
    for (const label of ["Go", "Rust", "PHP", "Ruby", "Bun", "Deno"]) {
      expect(AUTO_BUILD_KINDS).toContain(label);
    }
  });

  it("gives PHP and Ruby apps at least 60 seconds to start", () => {
    expect(startWaitSeconds("php", 30)).toBe(60);
    expect(startWaitSeconds("ruby", 30)).toBe(60);
    expect(startWaitSeconds("php", 90)).toBe(90);
    expect(startWaitSeconds("go", 30)).toBe(30);
    expect(startWaitSeconds("rust", 30)).toBe(30);
    expect(startWaitSeconds("bun", 30)).toBe(30);
    expect(startWaitSeconds("deno", 30)).toBe(30);
    expect(startWaitSeconds(null, 30)).toBe(30);
  });

  it("remembers the current kind only for the same repository (including previews)", () => {
    const parent = {
      slug: "shop",
      gitRepoUrl: "https://github.com/acme/shop",
      detectedRuntime: "static",
      previewOfSlug: null,
    } as AppRecord;
    const preview = {
      slug: "shop-pr-4",
      gitRepoUrl: "https://github.com/acme/shop",
      detectedRuntime: null,
      previewOfSlug: "shop",
    } as AppRecord;
    const store = {
      getApp: (slug: string) => (slug === "shop" ? parent : null),
    } as unknown as RegistryStore;

    expect(previousRuntimeOf(store, parent, "https://github.com/acme/shop")).toEqual({
      previousRuntime: "static",
    });
    expect(previousRuntimeOf(store, preview, "https://github.com/acme/shop")).toEqual({
      previousRuntime: "static",
    });
    expect(previousRuntimeOf(store, parent, "https://github.com/acme/other")).toEqual({});
    expect(previousRuntimeOf(store, null, "https://github.com/acme/shop")).toEqual({});
  });

  it("accepts all new kinds and future unknown kinds from newer managed servers", () => {
    const kinds = ["go", "rust", "php", "ruby", "bun", "deno", "elixir", null];
    const body = JSON.stringify({
      apps: kinds.map((kind, i) => ({ ...makeAppRow(kind), slug: `app-${i}` })),
    });
    const list = readServerList("apps", body);
    expect(list).not.toBeNull();
    expect(list?.rows.map((r) => r.detectedRuntime)).toEqual(kinds);

    for (const kind of kinds) {
      const parsedApp = AppRecordSchema.parse(makeAppRow(kind));
      expect(parsedApp.detectedRuntime).toBe(kind);

      const parsedDep = DeploymentRecordSchema.parse({
        id: "dep-1",
        slug: "shop",
        action: "deploy_app",
        actor: "user",
        sourceType: "git",
        status: "succeeded",
        phase: "done",
        message: "ok",
        detectedRuntime: kind,
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-01T00:00:00.000Z",
        finishedAt: "2026-04-01T00:00:00.000Z",
      });
      expect(parsedDep.detectedRuntime).toBe(kind);
    }

    // Overlong values are still rejected so untrusted rows cannot bloat the list.
    expect(readServerList("apps", JSON.stringify({ apps: [makeAppRow("x".repeat(49))] }))).toBeNull();
  });
});
