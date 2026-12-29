import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  NVIDIA_DRIVER_CAPABILITIES_VALUE,
  NVIDIA_GPU_RUNTIME,
  NVIDIA_VISIBLE_DEVICES_VALUE,
  blueprintRuntimeFields,
  generateApartmentBlueprint,
  getAppContainerName,
  getAppNetworkName,
  getBuiltGitImageTag,
  normalizeAppRuntimeOptions,
  writeApartmentBlueprint,
} from "./compose.js";
import { parseRuntimeOptionsJson, runtimeOptionsToJson } from "./runtime-options-json.js";
import { isForbiddenAppEnvKey } from "./safety.js";

describe("Locked Apartment Blueprint generator", () => {
  it("generates a hardened Compose blueprint for prebuilt images with literal-quoted .env", () => {
    const bp = generateApartmentBlueprint({
      slug: "hello-web",
      sourceType: "image",
      image: "nginxinc/nginx-unprivileged:alpine",
      internalPort: 8080,
      cpuLimit: "0.75",
      memoryLimitMb: 256,
      envVars: {
        API_SECRET: "p@ss$word#123 with spaces",
        MULTILINE_NOTE: "it's\nmultiline",
      },
    });

    expect(bp.projectName).toBe("vpsagent-hello-web");
    expect(bp.containerName).toBe(getAppContainerName("hello-web"));
    expect(bp.networkName).toBe(getAppNetworkName("hello-web"));
    expect(bp.imageRef).toBe("nginxinc/nginx-unprivileged:alpine");

    // Locked Apartment invariants
    expect(bp.composeYaml).toContain("cap_drop:\n      - ALL");
    expect(bp.composeYaml).toContain("security_opt:\n      - no-new-privileges:true");
    expect(bp.composeYaml).toContain('cpus: "0.75"');
    expect(bp.composeYaml).toContain('mem_limit: "256m"');
    expect(bp.composeYaml).toContain("pids_limit: 512");
    expect(bp.composeYaml).toContain(
      'logging:\n      driver: "json-file"\n      options:\n        max-size: "10m"\n        max-file: "3"',
    );
    expect(bp.composeYaml).toContain("networks:\n      - app_net");
    expect(bp.composeYaml).toContain("networks:\n  app_net:\n    driver: bridge");
    expect(bp.composeYaml).not.toContain("docker.sock");
    expect(bp.composeYaml).not.toMatch(/^\s*ports:/m);
    expect(bp.composeYaml).not.toMatch(/^\s*privileged:/m);

    // Literal-quoted .env injection
    expect(bp.envFile).toContain("API_SECRET='p@ss$word#123 with spaces'");
    expect(bp.envFile).toContain('MULTILINE_NOTE="it\'s\\nmultiline"');
    expect(bp.envFile).toContain("APP_SLUG='hello-web'");
    expect(bp.envFile).toContain("APP_PORT='8080'");
    expect(bp.envFile).toContain("PORT='8080'");

    // Recurring HTTP health checks are performed from the host Runtime Bridge via probe.json
    // so minimal/distroless/scratch images with no curl/wget/sh work without failing Docker
    // healthchecks, and special paths like `/health(v2)` never touch a shell.
    const specialProbeBp = generateApartmentBlueprint({
      slug: "probe-app",
      sourceType: "image",
      image: "hashicorp/http-echo:latest",
      internalPort: 8080,
      probeHttp: true,
      probePath: "/health(v2)",
    });
    expect(specialProbeBp.probeHttp).toBe(true);
    expect(specialProbeBp.probePath).toBe("/health(v2)");
    expect(specialProbeBp.composeYaml).not.toMatch(/^\s*healthcheck:/m);
    expect(specialProbeBp.composeYaml).not.toContain("nc -z");
    expect(specialProbeBp.composeYaml).not.toContain("No HTTP healthcheck client");
  });

  it("generates a Git Dockerfile blueprint with isolated Postgres and Redis companions", () => {
    const bp = generateApartmentBlueprint({
      slug: "shop-api",
      sourceType: "git",
      gitRepoUrl: "https://github.com/acme/shop-api.git",
      gitBranch: "main",
      dockerfilePath: "docker/Dockerfile.prod",
      internalPort: 3000,
      cpuLimit: "1.0",
      memoryLimitMb: 512,
      companions: [
        { type: "postgres", version: "16-alpine", envKey: "DATABASE_URL" },
        { type: "redis", version: "7-alpine", envKey: "CACHE_REDIS_URL" },
      ],
      companionSecrets: {
        postgresPassword: "pg_test_password_1234",
        redisPassword: "redis_test_password_5678",
      },
    });

    expect(bp.imageRef).toBe(getBuiltGitImageTag("shop-api"));
    expect(bp.composeYaml).toContain(`image: "${getBuiltGitImageTag("shop-api")}"`);
    expect(bp.composeYaml).toContain('image: "postgres:16-alpine"');
    expect(bp.composeYaml).toContain('container_name: "vpsagent-app-shop-api-postgres"');
    expect(bp.composeYaml).toContain('image: "redis:7-alpine"');
    expect(bp.composeYaml).toContain('container_name: "vpsagent-app-shop-api-redis"');
    expect(bp.composeYaml).toContain("pids_limit: 256");
    expect(bp.composeYaml).toContain("pids_limit: 64");
    expect(bp.composeYaml.match(/max-size: "10m"/g)).toHaveLength(3);
    expect(bp.composeYaml).toContain("depends_on:");
    expect(bp.composeYaml).toContain("condition: service_healthy");
    expect(bp.composeYaml).not.toContain("pg_test_password_1234");
    expect(bp.composeYaml).not.toContain("redis_test_password_5678");

    expect(bp.envVars.DATABASE_URL).toBe(
      "postgresql://vps_shop_api:pg_test_password_1234@postgres:5432/app_shop_api",
    );
    expect(bp.envVars.CACHE_REDIS_URL).toBe(
      "redis://:redis_test_password_5678@redis:6379/0",
    );
    expect(bp.requiredDataDirs).toEqual(["data", "data/postgres", "data/redis"]);
  });

  it("tunes companion Postgres/Redis for low-RAM VPS plans with relaxed healthchecks", () => {
    const bp = generateApartmentBlueprint({
      slug: "tiny-api",
      sourceType: "git",
      gitRepoUrl: "https://github.com/acme/tiny-api.git",
      gitBranch: "main",
      dockerfilePath: "Dockerfile",
      internalPort: 3000,
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      companions: [
        { type: "postgres", version: "16-alpine", envKey: "DATABASE_URL" },
        { type: "redis", version: "7-alpine", envKey: "REDIS_URL" },
      ],
      companionSecrets: {
        postgresPassword: "pg_test_password_1234",
        redisPassword: "redis_test_password_5678",
      },
    });

    // Postgres: compact memory flags, user/env preserved.
    expect(bp.composeYaml).toContain(
      'command: ["postgres", "-c", "shared_buffers=32MB", "-c", "work_mem=2MB", "-c", "maintenance_work_mem=16MB", "-c", "max_connections=30"]',
    );
    expect(bp.composeYaml).toContain('user: "70:70"');
    expect(bp.composeYaml).toContain('PGDATA: "/var/lib/postgresql/data/pgdata"');

    // Redis: bounded memory with no-eviction (fail loudly instead of dropping data).
    expect(bp.composeYaml).toContain(
      'command: ["redis-server", "--appendonly", "yes", "--requirepass", "${REDIS_PASSWORD}", "--maxmemory", "96mb", "--maxmemory-policy", "noeviction"]',
    );

    // Both healthchecks relaxed to 15s intervals (5 retries, 5s start period).
    expect(bp.composeYaml.match(/interval: "15s"/g)).toHaveLength(2);
    expect(bp.composeYaml.match(/retries: 5/g)).toHaveLength(2);
    expect(bp.composeYaml.match(/start_period: "5s"/g)).toHaveLength(2);
    expect(bp.composeYaml).not.toContain('interval: "5s"');
  });

  it("rejects forbidden env keys, duplicate companions, unsafe Dockerfile paths, and bad limits", () => {
    expect(() =>
      generateApartmentBlueprint({
        slug: "demo-app",
        sourceType: "image",
        image: "nginx:alpine",
        envVars: { DOCKER_HOST: "tcp://evil:2375" },
      }),
    ).toThrow(/reserved and cannot be set/);

    expect(() =>
      generateApartmentBlueprint({
        slug: "demo-app",
        sourceType: "image",
        image: "nginx:alpine",
        envVars: { VPSAGENT_RUNTIME_TOKEN: "leak" },
      }),
    ).toThrow(/reserved and cannot be set/);

    expect(() =>
      generateApartmentBlueprint({
        slug: "demo-app",
        sourceType: "git",
        gitRepoUrl: "https://github.com/acme/demo.git",
        dockerfilePath: "../../etc/passwd",
      }),
    ).toThrow(/Invalid Dockerfile path/);

    expect(() =>
      generateApartmentBlueprint({
        slug: "demo-app",
        sourceType: "git",
        gitRepoUrl: "https://github.com/acme/demo.git",
        gitBranch: "--upload-pack=evil",
      }),
    ).toThrow(/Invalid Git branch/);

    expect(() =>
      generateApartmentBlueprint({
        slug: "demo-app",
        sourceType: "image",
        image: "nginx:alpine",
        companions: [{ type: "postgres" }, { type: "postgres" }],
      }),
    ).toThrow(/Duplicate companion/);

    expect(() =>
      generateApartmentBlueprint({
        slug: "demo-app",
        sourceType: "image",
        image: "nginx:alpine",
        dataMountTarget: "/var/run/docker.sock",
      }),
    ).toThrow(/Unsafe dataMountTarget/);
  });

  it("writes docker-compose.yml, 0600 .env, and data dirs safely while blocking symlinks", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-bp-"));
    const appsRoot = path.join(tmpDir, "apps");
    fs.mkdirSync(appsRoot, { recursive: true });

    try {
      const bp = generateApartmentBlueprint({
        slug: "notes-app",
        sourceType: "image",
        image: "nginxinc/nginx-unprivileged:alpine",
        internalPort: 8080,
        probeHttp: true,
        probePath: "/health(v2)",
        companions: [{ type: "postgres" }],
      });

      const written = writeApartmentBlueprint(appsRoot, bp);
      expect(fs.existsSync(written.composePath)).toBe(true);
      expect(fs.existsSync(written.envPath)).toBe(true);
      expect(fs.existsSync(written.probeConfigPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(written.probeConfigPath, "utf8"))).toEqual({
        probeHttp: true,
        internalPort: 8080,
        probePath: "/health(v2)",
      });
      expect(fs.existsSync(path.join(written.appDir, "data", "postgres"))).toBe(true);

      const envMode = fs.statSync(written.envPath).mode & 0o777;
      expect(envMode).toBe(0o600);

      // Symlink escape on app directory must be rejected
      const outside = path.join(tmpDir, "outside");
      fs.mkdirSync(outside, { recursive: true });
      fs.symlinkSync(outside, path.join(appsRoot, "sym-app"));

      const symBp = generateApartmentBlueprint({
        slug: "sym-app",
        sourceType: "image",
        image: "nginxinc/nginx-unprivileged:alpine",
      });
      expect(() => writeApartmentBlueprint(appsRoot, symBp)).toThrow(/symbolic link/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("adds NVIDIA GPU runtime and CUDA/utility/NVENC capabilities only to the app service when enabled", () => {
    const bpOff = generateApartmentBlueprint({
      slug: "cpu-only",
      sourceType: "image",
      image: "nginxinc/nginx-unprivileged:alpine",
      internalPort: 8080,
      companions: [{ type: "postgres" }],
    });
    expect(bpOff.composeYaml).not.toContain('runtime: "nvidia"');
    expect(bpOff.composeYaml).not.toContain("NVIDIA_VISIBLE_DEVICES");
    expect(bpOff.composeYaml).not.toContain("NVIDIA_DRIVER_CAPABILITIES");

    const bpOn = generateApartmentBlueprint({
      slug: "gpu-app",
      sourceType: "image",
      image: "nginxinc/nginx-unprivileged:alpine",
      internalPort: 8080,
      runAsUser: "1000:1000",
      gpu: true,
      companions: [{ type: "postgres" }, { type: "redis" }],
    });

    // Main app gets nvidia runtime and explicit CUDA + utility + video (NVENC) capabilities.
    expect(bpOn.composeYaml).toContain(`    runtime: "${NVIDIA_GPU_RUNTIME}"`);
    expect(bpOn.composeYaml).toContain(
      `      NVIDIA_VISIBLE_DEVICES: "${NVIDIA_VISIBLE_DEVICES_VALUE}"`,
    );
    expect(bpOn.composeYaml).toContain(
      `      NVIDIA_DRIVER_CAPABILITIES: "${NVIDIA_DRIVER_CAPABILITIES_VALUE}"`,
    );
    // Locked Apartment invariants remain strictly intact.
    expect(bpOn.composeYaml).toContain('    user: "1000:1000"');
    expect(bpOn.composeYaml).toContain("    cap_drop:\n      - ALL");
    expect(bpOn.composeYaml).toContain("    security_opt:\n      - no-new-privileges:true");
    expect(bpOn.composeYaml).not.toContain("docker.sock");
    expect(bpOn.composeYaml).not.toMatch(/^\s*privileged:/m);
    expect(bpOn.composeYaml).not.toMatch(/^\s*devices:/m);
    // GPU env vars are managed in compose.yml, never saved into user .env.
    expect(bpOn.envFile).not.toContain("NVIDIA_VISIBLE_DEVICES");
    expect(bpOn.envFile).not.toContain("NVIDIA_DRIVER_CAPABILITIES");
    // Only the app service (not postgres or redis) gets runtime: "nvidia".
    expect(bpOn.composeYaml.match(/runtime: "nvidia"/g)).toHaveLength(1);
    const postgresIdx = bpOn.composeYaml.indexOf("\n  postgres:\n");
    const redisIdx = bpOn.composeYaml.indexOf("\n  redis:\n");
    const networksIdx = bpOn.composeYaml.indexOf("\nnetworks:\n");
    expect(postgresIdx).toBeGreaterThan(0);
    expect(redisIdx).toBeGreaterThan(postgresIdx);
    expect(networksIdx).toBeGreaterThan(redisIdx);
    const postgresService = bpOn.composeYaml.slice(postgresIdx, redisIdx);
    const redisService = bpOn.composeYaml.slice(redisIdx, networksIdx);
    expect(postgresService).toContain('image: "postgres:');
    expect(postgresService).not.toContain("runtime:");
    expect(postgresService).not.toContain("NVIDIA_");
    expect(redisService).toContain('image: "redis:');
    expect(redisService).not.toContain("runtime:");
    expect(redisService).not.toContain("NVIDIA_");
  });

  it("blocks user-supplied NVIDIA toolkit control env vars while allowing unrelated NVIDIA_API_KEY", () => {
    for (const forbidden of [
      "NVIDIA_VISIBLE_DEVICES",
      "NVIDIA_DRIVER_CAPABILITIES",
      "NVIDIA_DISABLE_REQUIRE",
      "NVIDIA_REQUIRE_CUDA",
    ]) {
      expect(isForbiddenAppEnvKey(forbidden)).toBe(true);
      expect(() =>
        generateApartmentBlueprint({
          slug: "sneaky-gpu",
          sourceType: "image",
          image: "nginxinc/nginx-unprivileged:alpine",
          envVars: { [forbidden]: "all" },
        }),
      ).toThrow(/reserved/i);
    }

    expect(isForbiddenAppEnvKey("NVIDIA_API_KEY")).toBe(false);
    const bp = generateApartmentBlueprint({
      slug: "nim-client",
      sourceType: "image",
      image: "nginxinc/nginx-unprivileged:alpine",
      envVars: { NVIDIA_API_KEY: "nvapi-example" },
    });
    expect(bp.envFile).toContain("NVIDIA_API_KEY='nvapi-example'");
  });

  it("preserves gpu in runtimeOptions normalization, blueprintRuntimeFields, and JSON storage", () => {
    const enabled = normalizeAppRuntimeOptions({
      template: "t3-code",
      runAsUser: "1000:1000",
      dataMountTarget: "/home/dev",
      mountWorkspace: true,
      pidsLimit: 2048,
      shmSizeMb: 512,
      gpu: true,
    });
    expect(enabled.gpu).toBe(true);
    expect(blueprintRuntimeFields(enabled).gpu).toBe(true);
    expect(blueprintRuntimeFields(null).gpu).toBe(false);

    const encoded = runtimeOptionsToJson(enabled);
    expect(parseRuntimeOptionsJson(encoded)).toEqual(enabled);

    // Older rows saved before gpu existed default cleanly to false.
    const legacyJson = JSON.stringify({
      template: "t3-code",
      runAsUser: "1000:1000",
      dataMountTarget: "/home/dev",
      mountWorkspace: true,
      pidsLimit: 2048,
      shmSizeMb: 512,
    });
    expect(parseRuntimeOptionsJson(legacyJson).gpu).toBe(false);
  });
});
