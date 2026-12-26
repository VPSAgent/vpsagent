import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  APP_TEMPLATES,
  T3_CODE_PAIR_COMMAND,
  T3_CODE_TEMPLATE,
  applyAppTemplate,
  getAppTemplate,
  templateNextSteps,
} from "./app-templates.js";
import {
  MAX_APP_PIDS_LIMIT,
  MAX_APP_SHM_SIZE_MB,
  blueprintRuntimeFields,
  generateApartmentBlueprint,
  normalizeAppRuntimeOptions,
  validateDataMountTarget,
  validateRunAsUser,
} from "./compose.js";
import { RegistryStore } from "./store.js";
import { DEFAULT_APP_RUNTIME_OPTIONS } from "./types.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const TEMPLATE_DIR = path.join(REPO_ROOT, "templates", "t3-code");
const T3_CODE_SOURCE = T3_CODE_TEMPLATE.source as Extract<
  typeof T3_CODE_TEMPLATE.source,
  { type: "git" }
>;
const T3_CODE_STEPS = templateNextSteps(T3_CODE_TEMPLATE, null);

describe("app runtime options in the Locked Apartment blueprint", () => {
  const base = {
    slug: "demo-app",
    sourceType: "image" as const,
    image: "nginxinc/nginx-unprivileged:alpine",
  };

  it("keeps the old output when no options are given", () => {
    const bp = generateApartmentBlueprint(base);
    expect(bp.composeYaml).toContain("pids_limit: 512");
    expect(bp.composeYaml).toContain("- ./data:/app/data:rw");
    expect(bp.composeYaml).not.toMatch(/^\s*user:/m);
    expect(bp.composeYaml).not.toContain("shm_size");
    expect(bp.composeYaml).not.toContain("./workspace");
    expect(bp.requiredDataDirs).toEqual(["data"]);
  });

  it("renders non-root user, home folder, workspace, process and shared-memory limits", () => {
    const bp = generateApartmentBlueprint({
      ...base,
      runAsUser: "1000:1000",
      dataMountTarget: "/home/dev",
      mountWorkspace: true,
      pidsLimit: 2048,
      shmSizeMb: 512,
    });
    expect(bp.composeYaml).toContain('    user: "1000:1000"');
    expect(bp.composeYaml).toContain(
      "    volumes:\n      - ./data:/home/dev:rw\n      - ./workspace:/workspace:rw",
    );
    expect(bp.composeYaml).toContain('    shm_size: "512m"');
    expect(bp.composeYaml).toContain("    pids_limit: 2048");
    expect(bp.composeYaml).toContain("cap_drop:\n      - ALL");
    expect(bp.composeYaml).not.toContain("docker.sock");
    expect(bp.requiredDataDirs).toEqual(["data", "workspace"]);
  });

  it("rejects root users, odd mount targets and out-of-range limits", () => {
    for (const bad of ["0", "0:0", "1000:0", "root", "1000:1000:1", "-1", "70000"]) {
      expect(() => validateRunAsUser(bad)).toThrow();
    }
    expect(validateRunAsUser(" 1000 ")).toBe("1000");

    for (const bad of ["/etc", "/root", "/home", "/home/../etc", "/home/Dev", "/var/run", "/"]) {
      expect(() => validateDataMountTarget(bad)).toThrow();
    }
    expect(validateDataMountTarget("/home/dev/")).toBe("/home/dev");
    expect(validateDataMountTarget("/data")).toBe("/data");

    for (const bad of [
      { pidsLimit: 10 },
      { pidsLimit: MAX_APP_PIDS_LIMIT + 1 },
      { pidsLimit: 1.5 },
      { shmSizeMb: 8 },
      { shmSizeMb: MAX_APP_SHM_SIZE_MB + 1 },
      { runAsUser: "0" },
      { dataMountTarget: "/var/lib" },
    ]) {
      expect(() => generateApartmentBlueprint({ ...base, ...bad })).toThrow();
    }
  });

  it("normalizes stored options and requires a user for home-folder mounts", () => {
    expect(normalizeAppRuntimeOptions(null)).toEqual(DEFAULT_APP_RUNTIME_OPTIONS);
    expect(
      normalizeAppRuntimeOptions({ dataMountTarget: "/app/data" }).dataMountTarget,
    ).toBeNull();
    expect(() =>
      normalizeAppRuntimeOptions({ dataMountTarget: "/home/dev" }),
    ).toThrow(/runAsUser/);
    expect(blueprintRuntimeFields(null)).toMatchObject({
      dataMountTarget: "/app/data",
      mountWorkspace: false,
    });
    // The T3 template's own options are valid as-is.
    expect(normalizeAppRuntimeOptions(T3_CODE_TEMPLATE.runtimeOptions)).toEqual(
      T3_CODE_TEMPLATE.runtimeOptions,
    );
  });

  it("persists runtime options in the registry and keeps them on later upserts", () => {
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "runtime-options-secret-32-bytes!",
    });
    try {
      const baseApp = {
        slug: "t3",
        name: "T3",
        sourceType: "git" as const,
        image: null,
        gitRepoUrl: T3_CODE_SOURCE.repoUrl,
        gitBranch: "main",
        dockerfilePath: T3_CODE_SOURCE.dockerfilePath,
        domain: null,
        folderPath: "/tmp/t3",
        internalPort: 3773,
        status: "running" as const,
        cpuLimit: "2",
        memoryLimitMb: 4096,
        companions: [],
      };
      expect(store.upsertApp(baseApp).runtimeOptions).toEqual(
        DEFAULT_APP_RUNTIME_OPTIONS,
      );
      store.upsertApp({ ...baseApp, runtimeOptions: T3_CODE_TEMPLATE.runtimeOptions });
      expect(store.getApp("t3")?.runtimeOptions).toEqual(
        T3_CODE_TEMPLATE.runtimeOptions,
      );
      // An upsert that does not mention runtimeOptions keeps them.
      store.upsertApp({ ...baseApp, name: "Renamed" });
      expect(store.getApp("t3")?.runtimeOptions).toEqual(
        T3_CODE_TEMPLATE.runtimeOptions,
      );
    } finally {
      store.close();
    }
  });
});

describe("t3-code template definition", () => {
  it("is registered with the agreed defaults", () => {
    expect(getAppTemplate("t3-code")).toBe(T3_CODE_TEMPLATE);
    expect(Object.keys(APP_TEMPLATES)[0]).toBe("t3-code");
    expect(() => getAppTemplate("wordpress")).toThrow(/Unknown app template/);
    expect(T3_CODE_TEMPLATE).toMatchObject({
      internalPort: 3773,
      cpuLimit: "2",
      memoryLimitMb: 4096,
      noDomain: true,
      runtimeOptions: {
        runAsUser: "1000:1000",
        dataMountTarget: "/home/dev",
        mountWorkspace: true,
        pidsLimit: 2048,
        shmSizeMb: 512,
      },
    });
    expect(T3_CODE_PAIR_COMMAND).toBe("t3 pair --base-dir /home/dev/.t3");
    const steps = T3_CODE_STEPS.join("\n");
    // T3 Connect sign-in comes before pairing, and pairing never goes through exec_in_app.
    expect(steps.indexOf("t3 connect --for")).toBeGreaterThan(-1);
    expect(steps.indexOf("t3 connect --for")).toBeLessThan(steps.indexOf("Pairing"));
    expect(steps).toContain("pairingDashboardUrl");
    expect(steps).not.toContain(`exec_in_app with command "${T3_CODE_PAIR_COMMAND}"`);
  });

  it("leaves non-template input untouched", () => {
    const raw = { slug: "x", sourceType: "image" };
    expect(applyAppTemplate(raw)).toBe(raw);
    expect(applyAppTemplate(null)).toBeNull();
  });

  it("ships a Dockerfile with the full toolchain, Chrome libraries and a non-root user", () => {
    const dockerfile = fs.readFileSync(path.join(TEMPLATE_DIR, "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/^FROM ubuntu:24\.04$/m);
    for (const pkg of [
      "git",
      "python3",
      "ripgrep",
      "jq",
      "tmux",
      "build-essential",
      "libglib2.0-0t64",
      "libnss3",
      "libnspr4",
      "libatk1.0-0t64",
      "libatk-bridge2.0-0t64",
      "libdbus-1-3",
      "libx11-6",
      "libxcomposite1",
      "libxdamage1",
      "libxext6",
      "libxfixes3",
      "libxrandr2",
      "libgbm1",
      "libxcb1",
      "libxkbcommon0",
      "libasound2t64",
      "libatspi2.0-0t64",
      "fonts-liberation",
      "nodejs",
      "gh",
    ]) {
      expect(dockerfile).toContain(pkg);
    }
    expect(dockerfile).toContain("node_${NODE_MAJOR}.x");
    expect(dockerfile).toMatch(/ARG NODE_MAJOR=24/);
    expect(dockerfile).toContain("astral-sh/uv");
    // Rebuilds must not reuse a stale T3 install: the channel's release record is fetched
    // with ADD (content-checked by Docker), the exact version installed and recorded.
    expect(dockerfile).toContain("npm install -g pnpm");
    expect(dockerfile).toContain(
      "ADD https://registry.npmjs.org/t3/${T3_VERSION} /tmp/t3-release.json",
    );
    expect(dockerfile).toContain('npm install -g "t3@${T3_RESOLVED}"');
    expect(dockerfile).toContain("> /etc/vpsagent-t3-version");
    expect(dockerfile.indexOf("npm install -g pnpm")).toBeLessThan(
      dockerfile.indexOf("ADD https://registry.npmjs.org"),
    );
    expect(dockerfile.indexOf("ADD https://registry.npmjs.org")).toBeLessThan(
      dockerfile.indexOf('npm install -g "t3@${T3_RESOLVED}"'),
    );
    expect(dockerfile).toContain("T3CODE_SERVER_BROWSER_SANDBOX=0");
    expect(dockerfile).toContain("--uid 1000 --gid 1000");
    expect(dockerfile).toMatch(/^USER 1000:1000$/m);
    expect(dockerfile).toContain('CMD ["t3-code-server"]');
    expect(dockerfile).not.toMatch(/^USER root/m);
    expect(dockerfile).not.toContain("docker.sock");
    // Must not rely on BuildKit-only flags so hosts without buildx still build it.
    expect(dockerfile).not.toContain("--chmod");
    expect(dockerfile).toContain("COPY templates/t3-code/entrypoint.sh");
  });

  it("starts T3 under its own updater so the T3 app can update it", () => {
    // T3 reports "needs a manual update" for any server its launcher did not start.
    const server = fs.readFileSync(path.join(TEMPLATE_DIR, "server.sh"), "utf8");
    expect(server.startsWith("#!/bin/sh")).toBe(true);
    expect(server).toMatch(/^exec .*__service-launcher$/m);
    expect(server).not.toMatch(/^exec .*\bserve\b/m);

    const dockerfile = fs.readFileSync(path.join(TEMPLATE_DIR, "Dockerfile"), "utf8");
    const ignore = fs.readFileSync(
      path.join(TEMPLATE_DIR, "Dockerfile.dockerignore"),
      "utf8",
    );
    // The first start must not depend on a download, or it misses the readiness check.
    expect(dockerfile).toContain("T3CODE_HOME=/opt/t3-code t3 --version");
    expect(server).toContain("IMAGE_VERSIONS_DIR=/opt/t3-code/runtime/versions");
    for (const script of [
      "entrypoint.sh",
      "server.sh",
      "t3.sh",
      "screens.py",
      "chromium.sh",
      "agent-notes.md",
    ]) {
      expect(dockerfile).toContain(`COPY templates/t3-code/${script} `);
      expect(ignore).toContain(`!templates/t3-code/${script}`);
      expect(fs.readFileSync(path.join(TEMPLATE_DIR, script), "utf8")).not.toContain("\r\n");
    }
  });

  it("seeds linked environments only on first boot", () => {
    const entry = fs.readFileSync(path.join(TEMPLATE_DIR, "entrypoint.sh"), "utf8");
    expect(entry.startsWith("#!/bin/sh")).toBe(true);
    expect(entry).toContain('if [ ! -e "$SETTINGS_FILE" ]; then');
    expect(entry).toContain('"linkedEnvironmentsEnabled": true');
    expect(entry).toContain('exec "$@"');
    expect(entry).not.toContain("\r\n");
  });
});
