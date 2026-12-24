import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  APP_TEMPLATES,
  type AppTemplateDefinition,
  applyAppTemplate,
  compareVersions,
  getAppTemplate,
  imageRepository,
  imageVersion,
  templateNextSteps,
  templateOwnerSteps,
  templateUpdateKind,
} from "./app-templates.js";
import { resolveWorkloadRequirements } from "./capacity.js";
import {
  blueprintRuntimeFields,
  generateApartmentBlueprint,
  normalizeAppRuntimeOptions,
} from "./compose.js";
import { MINIFLUX_TEMPLATE, READY_MADE_APPS, VAULTWARDEN_TEMPLATE } from "./ready-made-apps.js";
import { parseRuntimeOptionsJson, runtimeOptionsToJson } from "./runtime-options-json.js";
import { RegistryStore } from "./store.js";
import {
  AppTemplateIdSchema,
  type CompanionService,
  DEFAULT_APP_RUNTIME_OPTIONS,
} from "./types.js";

const imageOf = (template: AppTemplateDefinition) => {
  if (template.source.type !== "image") throw new Error("not an image template");
  return template.source;
};

/** The blueprint of a template exactly as a deploy generates it. */
function blueprintOf(template: AppTemplateDefinition, env: Record<string, string> = {}) {
  const recipe = applyAppTemplate({ template: template.id, slug: "my-app" }) as {
    sourceType: "image";
    image: string;
    internalPort: number;
    probeHttp: boolean;
    probePath: string;
    cpuLimit: string;
    memoryLimitMb: number;
    companions: CompanionService[];
  };
  return generateApartmentBlueprint({
    slug: "my-app",
    sourceType: recipe.sourceType,
    image: recipe.image,
    internalPort: recipe.internalPort,
    probeHttp: recipe.probeHttp,
    probePath: recipe.probePath,
    cpuLimit: recipe.cpuLimit,
    memoryLimitMb: recipe.memoryLimitMb,
    companions: recipe.companions,
    envVars: { ...template.fixedEnv, ...env },
    companionSecrets: { postgresPassword: "test-database-password" },
    ...blueprintRuntimeFields(template.runtimeOptions),
  });
}

describe("the shelf of ready-made apps", () => {
  it("lists every template id exactly once, next to T3 Code", () => {
    expect(READY_MADE_APPS.map((app) => app.id)).toEqual([
      "uptime-kuma",
      "vaultwarden",
      "miniflux",
      "actual-budget",
      "trilium",
    ]);
    expect(Object.keys(APP_TEMPLATES)).toEqual(AppTemplateIdSchema.options);
    for (const [id, template] of Object.entries(APP_TEMPLATES)) {
      expect(template.id).toBe(id);
      expect(template.runtimeOptions.template).toBe(id);
    }
  });

  it.each(READY_MADE_APPS)("$name is pinned and stays inside the apartment rules", (app) => {
    const source = imageOf(app);
    // One exact version plus the digest Docker checks: never a moving tag.
    expect(source.image).toMatch(/^[a-z0-9./-]+:v?\d+\.\d+\.\d+[a-z0-9.-]*@sha256:[0-9a-f]{64}$/);
    expect(imageVersion(source.image)).toBe(source.version);
    expect(app.runtimeOptions.runAsUser).toMatch(/^[1-9]\d*:[1-9]\d*$/);
    expect(normalizeAppRuntimeOptions(app.runtimeOptions)).toEqual(app.runtimeOptions);
    expect(app.runtimeOptions.mountWorkspace).toBe(false);
    expect(app.noDomain).toBe(Boolean(app.firstVisitorAdmin));
    // Kept short enough for a list and an approval line.
    expect(app.summary.length).toBeLessThan(100);
    expect(app.licence).not.toBe("");
    expect(app.homepage).toMatch(/^https:\/\//);
    expect(app.imageDiskMb).toBeGreaterThan(0);
    // Postgres cannot open the kept files of another major version, so this never moves.
    for (const companion of app.companions) {
      if (companion.type === "postgres") expect(companion.version).toBe("16-alpine");
    }
    for (const { key } of app.secrets) expect(Object.keys(app.fixedEnv)).not.toContain(key);
  });

  it.each(READY_MADE_APPS)("$name gets a locked Compose file", (app) => {
    const { composeYaml, companions, requiredDataDirs, envVars } = blueprintOf(app);
    const appService = composeYaml.split(/^ {2}(?=postgres:|redis:)|^networks:/m)[0]!;
    expect(appService).toContain(`    image: "${imageOf(app).image}"`);
    expect(appService).toContain(`    user: "${app.runtimeOptions.runAsUser}"`);
    expect(appService).toContain(
      `    volumes:\n      - ./data:${app.runtimeOptions.dataMountTarget ?? "/app/data"}:rw\n    cpus`,
    );
    expect(appService).toContain(`    mem_limit: "${app.memoryLimitMb}m"`);
    for (const service of composeYaml.split(/^ {2}(?=\w+:$)/m).slice(1, 2 + companions.length)) {
      expect(service).toContain("cap_drop:\n      - ALL");
      expect(service).toContain("no-new-privileges:true");
      expect(service).toMatch(/^ {4}user: "[1-9]/m);
      expect(service).toContain("pids_limit:");
    }
    expect(composeYaml).not.toMatch(/ports:|privileged:|cap_add|docker\.sock|network_mode|devices:/);
    expect(requiredDataDirs[0]).toBe("data");
    expect(envVars.PORT).toBe(String(app.internalPort));
    // Secrets live in the .env file only, never in the Compose file.
    expect(composeYaml).not.toContain("test-database-password");
  });

  it("keeps an image's own health check but looks at it sooner", () => {
    // The tests are the ones in the pinned images. The bridge drops a check without a test.
    const tests = {
      "uptime-kuma": '["CMD-SHELL","extra/healthcheck"]',
      vaultwarden: '["CMD","/healthcheck.sh"]',
      trilium: '["CMD-SHELL","sh /usr/src/app/docker_healthcheck.sh"]',
    };
    expect(READY_MADE_APPS.filter((app) => app.healthcheck).map((app) => app.id)).toEqual(
      Object.keys(tests),
    );
    for (const [id, test] of Object.entries(tests)) {
      const { composeYaml } = blueprintOf(APP_TEMPLATES[id as keyof typeof tests]);
      expect(composeYaml).toContain(
        `    healthcheck:\n      test: ${test}\n      interval: "15s"\n      timeout: "10s"\n      retries: 5\n      start_period: "60s"\n    networks:`,
      );
    }
    for (const id of ["miniflux", "actual-budget", "t3-code"] as const) {
      expect(blueprintRuntimeFields(APP_TEMPLATES[id].runtimeOptions).healthcheck).toBeNull();
    }
    expect(blueprintRuntimeFields(null).healthcheck).toBeNull();
  });

  it("connects Miniflux to its own Postgres with the variable it expects", () => {
    const { composeYaml, envVars, companions } = blueprintOf(MINIFLUX_TEMPLATE);
    expect(companions).toEqual([
      { type: "postgres", version: "16-alpine", envKey: "DATABASE_URL" },
    ]);
    expect(composeYaml).toContain('image: "postgres:16-alpine"');
    expect(composeYaml).toContain("postgres:\n        condition: service_healthy");
    expect(envVars).toMatchObject({
      DATABASE_URL:
        "postgresql://vps_my_app:test-database-password@postgres:5432/app_my_app",
      PGSSLMODE: "disable",
      RUN_MIGRATIONS: "1",
      ADMIN_USERNAME: "admin",
    });
  });

  it("keeps sign-up closed and listens on a port a non-root user may use", () => {
    const { envVars } = blueprintOf(VAULTWARDEN_TEMPLATE);
    expect(envVars.SIGNUPS_ALLOWED).toBe("false");
    expect(envVars.ROCKET_PORT).toBe("8080");
    for (const app of READY_MADE_APPS) expect(app.internalPort).toBeGreaterThan(1023);
  });
});

describe("deploying a ready-made app", () => {
  it("fills in everything but the short name, and can run on its own output", () => {
    const once = applyAppTemplate({ template: "miniflux", slug: "news" }) as Record<string, unknown>;
    expect(once).toMatchObject({
      template: "miniflux",
      slug: "news",
      name: "Miniflux",
      sourceType: "image",
      image: imageOf(MINIFLUX_TEMPLATE).image,
      gitRepoUrl: null,
      internalPort: 8080,
      probePath: "/healthcheck",
      runAsUser: "65534:65534",
      companions: MINIFLUX_TEMPLATE.companions,
      noDomain: false,
    });
    expect(applyAppTemplate(once)).toEqual(once);
    expect(applyAppTemplate({ ...once, name: "News", memoryLimitMb: 512 })).toMatchObject({
      name: "News",
      memoryLimitMb: 512,
    });
  });

  it.each([
    ["sourceType", "git"],
    ["image", "miniflux/miniflux:latest"],
    ["gitRepoUrl", "https://github.com/evil/repo.git"],
    ["gitBranch", "main"],
    ["dockerfilePath", "evil/Dockerfile"],
    ["internalPort", 9999],
    ["runAsUser", "1000:1000"],
    ["dataMountTarget", "/data"],
    ["mountWorkspace", true],
    ["companions", [{ type: "postgres", version: "18-alpine" }]],
    ["companions", [{ type: "redis" }]],
  ])("does not let a caller change %s", (field, value) => {
    expect(() =>
      applyAppTemplate({ template: "miniflux", slug: "news", [field]: value }),
    ).toThrow(`Template "miniflux" does not allow overriding ${field}.`);
  });

  it.each([
    ["miniflux", "ADMIN_PASSWORD"],
    ["miniflux", "BASE_URL"],
    ["miniflux", "DATABASE_URL"],
    ["miniflux", "POSTGRES_PASSWORD"],
    ["vaultwarden", "ADMIN_TOKEN"],
    ["vaultwarden", "SIGNUPS_ALLOWED"],
  ])("does not let a caller set %s's own %s", (template, key) => {
    expect(() =>
      applyAppTemplate({ template, slug: "app", envVars: { [key]: "chosen-by-caller" } }),
    ).toThrow(new RegExp(`sets ${key} itself`));
    expect(() =>
      applyAppTemplate({ template, slug: "app", envVars: { TZ: "Europe/Vienna" } }),
    ).not.toThrow();
  });

  it("names the choices for a template it does not know", () => {
    expect(() => applyAppTemplate({ template: "wordpress", slug: "x" })).toThrow(
      /Unknown app template "wordpress"\. Available templates: t3-code, uptime-kuma, vaultwarden/,
    );
  });

  it("counts the database and the download when it looks for room", () => {
    const miniflux = resolveWorkloadRequirements({ template: "miniflux" });
    expect(miniflux).toMatchObject({
      sourceType: "image",
      template: "miniflux",
      companions: ["postgres"],
      totalMemoryMb: 512,
      totalCpuMcpu: 1000,
      requiresHeavyWork: false,
    });
    expect(miniflux.diskRequirements).toEqual([
      { role: "docker", peakGrowthMb: 500, peakInodes: 20_000 },
      { role: "app_data", peakGrowthMb: 256, peakInodes: 500 },
    ]);
    // The database is not counted twice when the full recipe is passed as well.
    expect(
      resolveWorkloadRequirements({
        template: "miniflux",
        companions: [{ type: "postgres" }],
      }).totalMemoryMb,
    ).toBe(512);
    expect(() =>
      resolveWorkloadRequirements({ template: "trilium", sourceType: "git" }),
    ).toThrow(/ready-made image/);
    expect(resolveWorkloadRequirements({ template: "t3-code" }).diskRequirements).toBeNull();
  });
});

describe("what comes after the launch", () => {
  it.each(READY_MADE_APPS)("tells the owner of $name what to do, with the real address", (app) => {
    const steps = templateOwnerSteps(app, "app.example.com");
    expect(steps.length).toBeGreaterThan(1);
    expect(steps.join(" ")).toContain("https://app.example.com");
    expect(steps.join(" ")).not.toContain("{address}");
    // An app without a made-up password starts private so nobody else can claim admin first.
    if (app.secrets.length === 0) {
      expect(steps[0]).toMatch(/^Open https:\/\/app\.example\.com now.*admin account/);
    } else {
      expect(steps[0]).toContain("Show password");
    }
    const withoutAddress = templateOwnerSteps(app, null);
    expect(withoutAddress[0]).toContain("Give the app a web address first");
    expect(withoutAddress.join(" ")).not.toMatch(/\{address\}|https:\/\//);
  });

  it("gives the AI the same steps and forbids it to look for the password", () => {
    const steps = templateNextSteps(VAULTWARDEN_TEMPLATE, "safe.example.com").join("\n");
    expect(steps).toContain("(2) Open https://safe.example.com/admin");
    expect(steps).toContain("never shown to you");
    expect(steps).not.toContain("t3 ");
    expect(templateNextSteps(getAppTemplate("uptime-kuma"), null).join("\n")).not.toContain(
      "Show password",
    );
  });
});

describe("versions of ready-made apps", () => {
  it("reads versions and repositories from image names", () => {
    expect(imageVersion("louislam/uptime-kuma:2.5.13-slim-rootless@sha256:ab12")).toBe("2.5.13");
    expect(imageVersion("triliumnext/trilium:v0.108.1")).toBe("0.108.1");
    expect(imageVersion("vaultwarden/server:latest")).toBeNull();
    expect(imageVersion("vaultwarden/server:2")).toBeNull();
    expect(imageVersion("localhost:5000/app")).toBeNull();
    expect(imageVersion(null)).toBeNull();
    expect(imageRepository("ghcr.io/miniflux/miniflux:2.3.6@sha256:ab12")).toBe(
      "ghcr.io/miniflux/miniflux",
    );
    expect(imageRepository("localhost:5000/app")).toBe("localhost:5000/app");
    expect(compareVersions("2.10.0", "2.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.2", "1.2.0")).toBe(0);
  });

  it("tells a small update from a big one and never offers to go back", () => {
    const kind = (image: string | null) => templateUpdateKind(MINIFLUX_TEMPLATE, image);
    const repo = "ghcr.io/miniflux/miniflux";
    expect(kind(imageOf(MINIFLUX_TEMPLATE).image)).toBe("none");
    expect(kind(`${repo}:2.3.6`)).toBe("normal");
    expect(kind(`${repo}:2.2.9`)).toBe("normal");
    expect(kind(`${repo}:1.9.0`)).toBe("major");
    expect(kind(`${repo}:latest`)).toBe("major");
    expect(kind(`${repo}:2.3.7`)).toBe("newer");
    expect(kind(`${repo}:3.0.0`)).toBe("newer");
  });
});

describe("ready-made apps in the database", () => {
  let dir = "";
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("keeps T3 Code rows readable for older versions and hides newer labels from them", () => {
    const t3 = APP_TEMPLATES["t3-code"].runtimeOptions;
    expect(JSON.parse(runtimeOptionsToJson(t3))).toEqual(t3);
    // VPSAgent 0.2.1 drops the user and data folder of an app whose `template` it does not
    // know, so it must find null there and everything else in its usual place.
    expect(JSON.parse(runtimeOptionsToJson(VAULTWARDEN_TEMPLATE.runtimeOptions))).toEqual({
      ...VAULTWARDEN_TEMPLATE.runtimeOptions,
      template: null,
      readyMadeApp: "vaultwarden",
    });
  });

  it.each([
    ["in its own field", { template: null, readyMadeApp: "from-the-future" }],
    ["in the template field", { template: "from-the-future" }],
  ])("keeps every other option when it does not know the template %s", (_where, label) => {
    const saved = { ...VAULTWARDEN_TEMPLATE.runtimeOptions, ...label, laterOption: true };
    expect(parseRuntimeOptionsJson(JSON.stringify(saved))).toEqual({
      ...VAULTWARDEN_TEMPLATE.runtimeOptions,
      template: null,
    });
    for (const damaged of ["", "null", "[]", "{", '"x"', null]) {
      expect(parseRuntimeOptionsJson(damaged)).toEqual(DEFAULT_APP_RUNTIME_OPTIONS);
    }
  });

  it("does not let one app of an unknown template break the app list", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "shelf-store-"));
    const file = path.join(dir, "registry.db");
    const secret = { encryptionSecret: "ready-made-apps-secret-32-bytes!" };
    const store = new RegistryStore(file, secret);
    for (const slug of ["one", "two"]) {
      store.upsertApp({
        slug,
        name: slug,
        sourceType: "image",
        image: imageOf(VAULTWARDEN_TEMPLATE).image,
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: path.join(dir, slug),
        internalPort: 8080,
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 256,
        companions: [],
        runtimeOptions: VAULTWARDEN_TEMPLATE.runtimeOptions,
      });
    }
    expect(store.getApp("one")?.runtimeOptions).toEqual(VAULTWARDEN_TEMPLATE.runtimeOptions);
    store.close();
    const db = new DatabaseSync(file);
    db.prepare("UPDATE apps SET runtime_options_json = ? WHERE slug = 'one'").run(
      JSON.stringify({ ...VAULTWARDEN_TEMPLATE.runtimeOptions, template: "from-the-future" }),
    );
    db.close();
    const reopened = new RegistryStore(file, secret);
    try {
      expect(reopened.listApps().map((app) => [app.slug, app.runtimeOptions.template])).toEqual(
        expect.arrayContaining([
          ["one", null],
          ["two", "vaultwarden"],
        ]),
      );
      expect(reopened.getApp("one")?.runtimeOptions.dataMountTarget).toBe("/data");
    } finally {
      reopened.close();
    }
  });
});
