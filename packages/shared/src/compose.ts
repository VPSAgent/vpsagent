import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  formatEnvFile,
  isForbiddenAppEnvKey,
  resolveScopedAppDir,
  validateAppSlug,
  validateDockerImageRef,
  validateDockerfilePath,
  validateEnvKey,
  validateGitBranch,
} from "./safety.js";
import { getAppTemplate } from "./app-templates.js";
import {
  type AppRuntimeOptions,
  AppSourceTypeSchema,
  type CompanionService,
  CompanionServiceSchema,
  DEFAULT_APP_RUNTIME_OPTIONS,
} from "./types.js";

const DEFAULT_POSTGRES_VERSION = "16-alpine";
const DEFAULT_REDIS_VERSION = "7-alpine";
const SAFE_TAG_VERSION_PATTERN = /^[a-zA-Z0-9._-]{1,32}$/;
const SAFE_CONTAINER_PATH_PATTERN = /^\/[A-Za-z0-9._/-]+$/;
const SAFE_PROBE_PATH_PATTERN = /^\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]{0,127}$/;

export const ApartmentCompanionSecretsSchema = z.object({
  postgresPassword: z.string().min(8).max(128).optional(),
  redisPassword: z.string().min(8).max(128).optional(),
});
export type ApartmentCompanionSecrets = z.infer<
  typeof ApartmentCompanionSecretsSchema
>;

export const ApartmentBlueprintInputSchema = z.object({
  slug: z.string().min(2).max(48),
  sourceType: AppSourceTypeSchema,
  image: z.string().min(1).max(255).nullable().optional(),
  gitRepoUrl: z.string().min(1).max(500).nullable().optional(),
  gitBranch: z.string().min(1).max(120).nullable().optional(),
  dockerfilePath: z.string().min(1).max(200).optional(),
  internalPort: z.number().int().min(1).max(65535).default(8080),
  probeHttp: z.boolean().default(true),
  probePath: z.string().min(1).max(128).default("/"),
  cpuLimit: z.string().min(1).max(16).default("0.5"),
  memoryLimitMb: z.number().int().min(64).max(131072).default(512),
  envVars: z.record(z.string(), z.string()).default({}),
  companions: z.array(CompanionServiceSchema).default([]),
  companionSecrets: ApartmentCompanionSecretsSchema.optional(),
  workingDir: z.string().min(1).max(200).optional(),
  command: z.array(z.string().min(1).max(500)).min(1).max(64).optional(),
  mountDataDir: z.boolean().default(true),
  dataMountTarget: z
    .string()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .transform((v) => v ?? DEFAULT_DATA_MOUNT_TARGET),
  /** Numeric non-root "uid" or "uid:gid" (e.g. "1000:1000"). */
  runAsUser: z.string().min(1).max(23).nullable().optional(),
  /** Also mount a kept `./workspace` folder at /workspace. */
  mountWorkspace: z.boolean().default(false),
  pidsLimit: z.number().int().nullable().optional(),
  shmSizeMb: z.number().int().nullable().optional(),
  /** Expose the host NVIDIA GPU to the main app container (CUDA, utility, video/NVENC). */
  gpu: z.boolean().default(false),
  /** Only set by built-in templates: the image's own health check, looked at sooner. */
  healthcheck: z
    .object({
      test: z.array(z.string().regex(/^[\w ./-]{1,200}$/)).min(2).max(4).readonly(),
      intervalSeconds: z.number().int().min(5).max(300),
      timeoutSeconds: z.number().int().min(1).max(60),
      retries: z.number().int().min(1).max(20),
      startPeriodSeconds: z.number().int().min(0).max(300),
    })
    .nullable()
    .optional(),
});

export type ApartmentBlueprintInput = z.input<
  typeof ApartmentBlueprintInputSchema
>;

export interface ApartmentBlueprint {
  slug: string;
  projectName: string;
  containerName: string;
  networkName: string;
  imageRef: string;
  internalPort: number;
  probeHttp: boolean;
  probePath: string;
  composeYaml: string;
  envFile: string;
  envVars: Record<string, string>;
  companions: CompanionService[];
  requiredDataDirs: string[];
}

export function getAppProjectName(slug: string): string {
  return `vpsagent-${validateAppSlug(slug)}`;
}

export function getAppContainerName(slug: string): string {
  return `vpsagent-app-${validateAppSlug(slug)}`;
}

export function getAppNetworkName(slug: string): string {
  return `${getAppProjectName(slug)}_app_net`;
}

export function getBuiltGitImageTag(slug: string): string {
  return `vpsagent-app-${validateAppSlug(slug)}:latest`;
}

function validateCpuLimit(raw: string): string {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    throw new Error(
      `Invalid CPU limit "${raw}": expected a positive number such as "0.5" or "1.0".`,
    );
  }
  const value = Number.parseFloat(trimmed);
  if (!Number.isFinite(value) || value < 0.1 || value > 64) {
    throw new Error(`CPU limit "${raw}" must be between 0.1 and 64 cores.`);
  }
  return trimmed;
}

function validateContainerPath(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (
    !SAFE_CONTAINER_PATH_PATTERN.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("docker.sock")
  ) {
    throw new Error(`Unsafe ${label} path "${raw}".`);
  }
  return trimmed;
}

function validateCompanionVersion(version: string): string {
  const trimmed = version.trim();
  if (!SAFE_TAG_VERSION_PATTERN.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid companion image version "${version}".`);
  }
  return trimmed;
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function generateCompanionPassword(): string {
  return crypto.randomBytes(24).toString("hex");
}

function toDbIdentifier(slug: string): string {
  return slug.replace(/-/g, "_").slice(0, 40);
}

/**
 * Generates a strict Locked Apartment Docker Compose blueprint and literally-quoted `.env` file.
 *
 * Security guarantees enforced on every generated service (main app + companions):
 * - `cap_drop: [ALL]` (no root Linux capabilities)
 * - `security_opt: [no-new-privileges:true]`
 * - Strict CPU & memory caps (`cpus`, `mem_limit`)
 * - Process cap (`pids_limit`) so a runaway app cannot fork-bomb the host
 * - Rotated, size-capped container logs so a chatty app cannot fill the disk
 * - Isolated per-app bridge network (`app_net`), zero host port bindings
 * - Zero Docker socket mounts (`/var/run/docker.sock` is never mounted)
 * - All user and companion environment variables serialized with literal quoting
 */
export const APP_PIDS_LIMIT = 512;
export const MIN_APP_PIDS_LIMIT = 64;
export const MAX_APP_PIDS_LIMIT = 4096;
export const MIN_APP_SHM_SIZE_MB = 16;
export const MAX_APP_SHM_SIZE_MB = 1024;
export const DEFAULT_DATA_MOUNT_TARGET = "/app/data";
export const WORKSPACE_MOUNT_TARGET = "/workspace";
export const NVIDIA_GPU_RUNTIME = "nvidia";
export const NVIDIA_VISIBLE_DEVICES_VALUE = "all";
export const NVIDIA_DRIVER_CAPABILITIES_VALUE = "compute,utility,video";
const MAX_RUN_AS_ID = 65534;
const RUN_AS_USER_PATTERN = /^(\d{1,5})(?::(\d{1,5}))?$/;
const HOME_MOUNT_TARGET_PATTERN = /^\/home\/[a-z_][a-z0-9_-]{0,31}$/;
const FIXED_DATA_MOUNT_TARGETS = new Set(["/app/data", "/data"]);

/**
 * Validates the user an app container runs as. Only numeric, non-root ids are allowed
 * ("1000" or "1000:1000") so a recipe can never ask to run as root or a named account.
 */
export function validateRunAsUser(raw: string): string {
  const trimmed = raw.trim();
  const m = RUN_AS_USER_PATTERN.exec(trimmed);
  if (!m) {
    throw new Error(
      `Invalid runAsUser "${raw}": expected a numeric non-root "uid" or "uid:gid" such as "1000:1000".`,
    );
  }
  const ids = [m[1], m[2]].filter((v): v is string => v !== undefined).map(Number);
  if (ids.some((id) => id < 1 || id > MAX_RUN_AS_ID)) {
    throw new Error(
      `runAsUser "${raw}" must use ids between 1 and ${MAX_RUN_AS_ID} (root is never allowed).`,
    );
  }
  return trimmed;
}

/**
 * Validates where the kept `./data` folder is mounted. Limited to a small allowlist so
 * it can only ever be an app data folder or a non-root user's home folder.
 */
export function validateDataMountTarget(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (
    !FIXED_DATA_MOUNT_TARGETS.has(trimmed) &&
    !HOME_MOUNT_TARGET_PATTERN.test(trimmed)
  ) {
    throw new Error(
      `Unsupported dataMountTarget "${raw}": use "/app/data", "/data", or a home folder like "/home/dev".`,
    );
  }
  return trimmed;
}

export function validatePidsLimit(raw: number): number {
  if (
    !Number.isInteger(raw) ||
    raw < MIN_APP_PIDS_LIMIT ||
    raw > MAX_APP_PIDS_LIMIT
  ) {
    throw new Error(
      `pidsLimit must be a whole number between ${MIN_APP_PIDS_LIMIT} and ${MAX_APP_PIDS_LIMIT}.`,
    );
  }
  return raw;
}

export function validateShmSizeMb(raw: number): number {
  if (
    !Number.isInteger(raw) ||
    raw < MIN_APP_SHM_SIZE_MB ||
    raw > MAX_APP_SHM_SIZE_MB
  ) {
    throw new Error(
      `shmSizeMb must be a whole number between ${MIN_APP_SHM_SIZE_MB} and ${MAX_APP_SHM_SIZE_MB}.`,
    );
  }
  return raw;
}

/**
 * Validates and canonicalizes an app's optional runtime options (non-root user, kept
 * home folder, workspace folder, process and shared-memory limits).
 */
export function normalizeAppRuntimeOptions(
  raw: Partial<AppRuntimeOptions> | null | undefined,
): AppRuntimeOptions {
  const out: AppRuntimeOptions = { ...DEFAULT_APP_RUNTIME_OPTIONS };
  if (!raw) return out;
  out.template = raw.template ?? null;
  out.runAsUser = raw.runAsUser ? validateRunAsUser(raw.runAsUser) : null;
  if (raw.dataMountTarget) {
    const target = validateDataMountTarget(raw.dataMountTarget);
    out.dataMountTarget = target === DEFAULT_DATA_MOUNT_TARGET ? null : target;
  }
  out.mountWorkspace = raw.mountWorkspace === true;
  out.pidsLimit =
    raw.pidsLimit === null || raw.pidsLimit === undefined
      ? null
      : validatePidsLimit(raw.pidsLimit);
  out.shmSizeMb =
    raw.shmSizeMb === null || raw.shmSizeMb === undefined
      ? null
      : validateShmSizeMb(raw.shmSizeMb);
  out.gpu = raw.gpu === true;
  if (
    out.dataMountTarget?.startsWith("/home/") &&
    out.runAsUser === null
  ) {
    throw new Error(
      "A home-folder dataMountTarget needs runAsUser (e.g. \"1000:1000\") so the kept folder is writable by that user.",
    );
  }
  return out;
}

/** Maps stored runtime options onto `generateApartmentBlueprint` input fields. */
export function blueprintRuntimeFields(
  options: AppRuntimeOptions | null | undefined,
): Pick<
  ApartmentBlueprintInput,
  | "dataMountTarget"
  | "runAsUser"
  | "mountWorkspace"
  | "pidsLimit"
  | "shmSizeMb"
  | "gpu"
  | "healthcheck"
> {
  const opts = options ?? DEFAULT_APP_RUNTIME_OPTIONS;
  return {
    dataMountTarget: opts.dataMountTarget ?? DEFAULT_DATA_MOUNT_TARGET,
    runAsUser: opts.runAsUser,
    mountWorkspace: opts.mountWorkspace,
    pidsLimit: opts.pidsLimit,
    shmSizeMb: opts.shmSizeMb,
    gpu: opts.gpu === true,
    healthcheck: opts.template ? getAppTemplate(opts.template).healthcheck : null,
  };
}
export const POSTGRES_PIDS_LIMIT = 256;
export const REDIS_PIDS_LIMIT = 64;

function serviceGuardLines(pidsLimit: number): string[] {
  return [
    `    pids_limit: ${pidsLimit}`,
    "    logging:",
    '      driver: "json-file"',
    "      options:",
    '        max-size: "10m"',
    '        max-file: "3"',
  ];
}

export function generateApartmentBlueprint(
  rawInput: ApartmentBlueprintInput,
): ApartmentBlueprint {
  const input = ApartmentBlueprintInputSchema.parse(rawInput);
  const slug = validateAppSlug(input.slug);
  const cpuLimit = validateCpuLimit(input.cpuLimit);
  const dataMountTarget = validateDataMountTarget(
    validateContainerPath(input.dataMountTarget, "dataMountTarget"),
  );
  const runAsUser = input.runAsUser ? validateRunAsUser(input.runAsUser) : null;
  const pidsLimit =
    input.pidsLimit === null || input.pidsLimit === undefined
      ? APP_PIDS_LIMIT
      : validatePidsLimit(input.pidsLimit);
  const shmSizeMb =
    input.shmSizeMb === null || input.shmSizeMb === undefined
      ? null
      : validateShmSizeMb(input.shmSizeMb);
  const workingDir = input.workingDir
    ? validateContainerPath(input.workingDir, "workingDir")
    : undefined;

  if (input.command) {
    for (const arg of input.command) {
      if (arg.includes("\0") || arg.includes("\n") || arg.includes("\r")) {
        throw new Error("Command arguments cannot contain control characters.");
      }
    }
  }

  let imageRef: string;
  if (input.sourceType === "image") {
    if (!input.image) {
      throw new Error(
        'Prebuilt image apps require a Docker image reference (e.g. "nginxinc/nginx-unprivileged:alpine").',
      );
    }
    imageRef = validateDockerImageRef(input.image);
  } else {
    if (!input.gitRepoUrl) {
      throw new Error("Git apps require a gitRepoUrl.");
    }
    if (input.gitBranch) {
      validateGitBranch(input.gitBranch);
    }
    if (input.dockerfilePath) {
      validateDockerfilePath(input.dockerfilePath);
    }
    imageRef = getBuiltGitImageTag(slug);
  }

  // Validate and copy user-supplied environment variables.
  const envVars: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.envVars)) {
    const safeKey = validateEnvKey(key);
    if (isForbiddenAppEnvKey(safeKey)) {
      throw new Error(
        `Environment variable "${safeKey}" is reserved and cannot be set by apps.`,
      );
    }
    if (value.includes("\0")) {
      throw new Error(
        `Environment variable "${safeKey}" cannot contain null bytes.`,
      );
    }
    envVars[safeKey] = value;
  }

  envVars.APP_SLUG = slug;
  envVars.APP_PORT = String(input.internalPort);
  if (envVars.PORT === undefined) {
    envVars.PORT = String(input.internalPort);
  }

  // Deduplicate companions by service type (max 1 postgres, max 1 redis).
  const companionByType = new Map<CompanionService["type"], CompanionService>();
  for (const comp of input.companions) {
    if (companionByType.has(comp.type)) {
      throw new Error(
        `Duplicate companion service "${comp.type}" is not allowed in the same app.`,
      );
    }
    if (comp.envKey) {
      const safeEnvKey = validateEnvKey(comp.envKey);
      if (isForbiddenAppEnvKey(safeEnvKey)) {
        throw new Error(
          `Companion envKey "${safeEnvKey}" is reserved and cannot be used.`,
        );
      }
    }
    companionByType.set(comp.type, {
      type: comp.type,
      ...(comp.version
        ? { version: validateCompanionVersion(comp.version) }
        : {}),
      ...(comp.envKey ? { envKey: comp.envKey } : {}),
    });
  }

  const companions = Array.from(companionByType.values());
  const projectName = getAppProjectName(slug);
  const containerName = getAppContainerName(slug);
  const networkName = getAppNetworkName(slug);
  const requiredDataDirs: string[] = [];
  if (input.mountDataDir) {
    requiredDataDirs.push("data");
  }
  if (input.mountWorkspace) {
    requiredDataDirs.push("workspace");
  }

  const lines: string[] = [
    `# Managed by VPSAgent v2 — Locked Apartment Blueprint (${slug})`,
    "services:",
    "  app:",
    `    image: ${yamlQuote(imageRef)}`,
    `    container_name: ${yamlQuote(containerName)}`,
    "    restart: unless-stopped",
    "    init: true",
  ];

  if (input.gpu) {
    lines.push(`    runtime: ${yamlQuote(NVIDIA_GPU_RUNTIME)}`);
  }

  if (runAsUser) {
    lines.push(`    user: ${yamlQuote(runAsUser)}`);
  }

  if (workingDir) {
    lines.push(`    working_dir: ${yamlQuote(workingDir)}`);
  }

  if (input.command) {
    lines.push(`    command: ${JSON.stringify(input.command)}`);
  }

  lines.push("    env_file:", "      - .env");

  if (input.gpu) {
    lines.push(
      "    environment:",
      `      NVIDIA_VISIBLE_DEVICES: ${yamlQuote(NVIDIA_VISIBLE_DEVICES_VALUE)}`,
      `      NVIDIA_DRIVER_CAPABILITIES: ${yamlQuote(NVIDIA_DRIVER_CAPABILITIES_VALUE)}`,
    );
  }

  if (input.mountDataDir || input.mountWorkspace) {
    lines.push("    volumes:");
    if (input.mountDataDir) {
      lines.push(`      - ./data:${dataMountTarget}:rw`);
    }
    if (input.mountWorkspace) {
      lines.push(`      - ./workspace:${WORKSPACE_MOUNT_TARGET}:rw`);
    }
  }

  lines.push(
    `    cpus: ${yamlQuote(cpuLimit)}`,
    `    mem_limit: ${yamlQuote(`${input.memoryLimitMb}m`)}`,
  );
  if (shmSizeMb !== null) {
    lines.push(`    shm_size: ${yamlQuote(`${shmSizeMb}m`)}`);
  }
  lines.push(
    ...serviceGuardLines(pidsLimit),
    "    cap_drop:",
    "      - ALL",
    "    security_opt:",
    "      - no-new-privileges:true",
  );

  const safeProbePath = input.probePath.trim();
  if (
    !SAFE_PROBE_PATH_PATTERN.test(safeProbePath) ||
    /\s/.test(safeProbePath)
  ) {
    throw new Error(`Invalid probePath "${input.probePath}".`);
  }
  if (input.healthcheck) {
    lines.push(
      "    healthcheck:",
      `      test: ${JSON.stringify(input.healthcheck.test)}`,
      `      interval: "${input.healthcheck.intervalSeconds}s"`,
      `      timeout: "${input.healthcheck.timeoutSeconds}s"`,
      `      retries: ${input.healthcheck.retries}`,
      `      start_period: "${input.healthcheck.startPeriodSeconds}s"`,
    );
  }
  // Recurring HTTP health checks are performed from the host Runtime Bridge directly
  // against the container's private app_net IP (configured via `probe.json`), so minimal
  // or distroless/scratch images with no in-container HTTP client work without failing
  // Docker healthchecks, while special paths like `/health(v2)` never pass through /bin/sh.

  if (companions.length > 0) {
    lines.push("    depends_on:");
    for (const comp of companions) {
      lines.push(`      ${comp.type}:`, "        condition: service_healthy");
    }
  }

  lines.push("    networks:", "      - app_net");

  const pgCompanion = companionByType.get("postgres");
  if (pgCompanion) {
    const pgVersion = pgCompanion.version ?? DEFAULT_POSTGRES_VERSION;
    const pgImage = validateDockerImageRef(`postgres:${pgVersion}`);
    const dbName = `app_${toDbIdentifier(slug)}`;
    const dbUser = `vps_${toDbIdentifier(slug)}`;
    const dbPassword =
      input.companionSecrets?.postgresPassword ??
      envVars.POSTGRES_PASSWORD ??
      generateCompanionPassword();
    const targetEnvKey = pgCompanion.envKey ?? "DATABASE_URL";

    envVars.POSTGRES_DB = dbName;
    envVars.POSTGRES_USER = dbUser;
    envVars.POSTGRES_PASSWORD = dbPassword;
    if (envVars[targetEnvKey] === undefined) {
      envVars[targetEnvKey] =
        `postgresql://${dbUser}:${encodeURIComponent(dbPassword)}@postgres:5432/${dbName}`;
    }
    requiredDataDirs.push("data/postgres");

    lines.push(
      "  postgres:",
      `    image: ${yamlQuote(pgImage)}`,
      `    container_name: ${yamlQuote(`${containerName}-postgres`)}`,
      "    restart: unless-stopped",
      '    user: "70:70"',
      // Compact low-RAM Postgres tuning for small VPS plans.
      '    command: ["postgres", "-c", "shared_buffers=32MB", "-c", "work_mem=2MB", "-c", "maintenance_work_mem=16MB", "-c", "max_connections=30"]',
      "    environment:",
      '      POSTGRES_DB: "${POSTGRES_DB}"',
      '      POSTGRES_USER: "${POSTGRES_USER}"',
      '      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD}"',
      '      PGDATA: "/var/lib/postgresql/data/pgdata"',
      "    volumes:",
      "      - ./data/postgres:/var/lib/postgresql/data:rw",
      '    cpus: "0.5"',
      '    mem_limit: "256m"',
      ...serviceGuardLines(POSTGRES_PIDS_LIMIT),
      "    cap_drop:",
      "      - ALL",
      "    security_opt:",
      "      - no-new-privileges:true",
      "    healthcheck:",
      '      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]',
      '      interval: "15s"',
      '      timeout: "5s"',
      "      retries: 5",
      '      start_period: "5s"',
      "    networks:",
      "      - app_net",
    );
  }

  const redisCompanion = companionByType.get("redis");
  if (redisCompanion) {
    const redisVersion = redisCompanion.version ?? DEFAULT_REDIS_VERSION;
    const redisImage = validateDockerImageRef(`redis:${redisVersion}`);
    const redisPassword =
      input.companionSecrets?.redisPassword ??
      envVars.REDIS_PASSWORD ??
      generateCompanionPassword();
    const targetEnvKey = redisCompanion.envKey ?? "REDIS_URL";

    envVars.REDIS_PASSWORD = redisPassword;
    if (envVars[targetEnvKey] === undefined) {
      envVars[targetEnvKey] =
        `redis://:${encodeURIComponent(redisPassword)}@redis:6379/0`;
    }
    requiredDataDirs.push("data/redis");

    lines.push(
      "  redis:",
      `    image: ${yamlQuote(redisImage)}`,
      `    container_name: ${yamlQuote(`${containerName}-redis`)}`,
      "    restart: unless-stopped",
      '    user: "999:999"',
      '    command: ["redis-server", "--appendonly", "yes", "--requirepass", "${REDIS_PASSWORD}", "--maxmemory", "96mb", "--maxmemory-policy", "noeviction"]',
      "    environment:",
      '      REDISCLI_AUTH: "${REDIS_PASSWORD}"',
      "    volumes:",
      "      - ./data/redis:/data:rw",
      '    cpus: "0.25"',
      '    mem_limit: "128m"',
      ...serviceGuardLines(REDIS_PIDS_LIMIT),
      "    cap_drop:",
      "      - ALL",
      "    security_opt:",
      "      - no-new-privileges:true",
      "    healthcheck:",
      '      test: ["CMD", "redis-cli", "ping"]',
      '      interval: "15s"',
      '      timeout: "3s"',
      "      retries: 5",
      '      start_period: "5s"',
      "    networks:",
      "      - app_net",
    );
  }

  lines.push("networks:", "  app_net:", "    driver: bridge", "");

  return {
    slug,
    projectName,
    containerName,
    networkName,
    imageRef,
    internalPort: input.internalPort,
    probeHttp: input.probeHttp,
    probePath: safeProbePath,
    composeYaml: lines.join("\n"),
    envFile: formatEnvFile(envVars),
    envVars,
    companions,
    requiredDataDirs,
  };
}

function assertNotSymlink(targetPath: string): void {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Security boundary violation: "${targetPath}" cannot be a symbolic link.`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}

/**
 * Safely writes a generated Locked Apartment blueprint (`docker-compose.yml` + `0600` `.env`
 * + `probe.json` host health-check config + required `./data` directories) into the app's
 * scoped workspace directory.
 */
export function writeApartmentBlueprint(
  appsRoot: string,
  blueprint: ApartmentBlueprint,
): { appDir: string; composePath: string; envPath: string; probeConfigPath: string } {
  const appDir = resolveScopedAppDir(appsRoot, blueprint.slug);
  fs.mkdirSync(appDir, { recursive: true, mode: 0o750 });
  assertNotSymlink(appDir);

  for (const relDir of blueprint.requiredDataDirs) {
    const fullDir = path.join(appDir, relDir);
    assertNotSymlink(fullDir);
    // Leave existing companion/data directory ownership and permissions strictly to the
    // host Runtime Bridge (e.g. Postgres 70:70 and Redis 999:999) so re-edits never EPERM.
    if (!fs.existsSync(fullDir)) {
      const isCompanionSubdir =
        relDir === "data/postgres" || relDir === "data/redis";
      const mode =
        relDir === "data" || relDir === "workspace"
          ? 0o755
          : isCompanionSubdir
            ? 0o700
            : 0o750;
      fs.mkdirSync(fullDir, { recursive: true, mode });
      try {
        fs.chmodSync(fullDir, mode);
      } catch {
        // Ignore chmod errors when directory ownership is managed by host Runtime Bridge
      }
    }
  }

  const composePath = path.join(appDir, "docker-compose.yml");
  const envPath = path.join(appDir, ".env");
  const probeConfigPath = path.join(appDir, "probe.json");
  assertNotSymlink(composePath);
  assertNotSymlink(envPath);
  assertNotSymlink(probeConfigPath);

  fs.writeFileSync(composePath, blueprint.composeYaml, {
    encoding: "utf8",
    mode: 0o644,
  });
  fs.chmodSync(composePath, 0o644);

  fs.writeFileSync(envPath, blueprint.envFile, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(envPath, 0o600);

  fs.writeFileSync(
    probeConfigPath,
    `${JSON.stringify(
      {
        probeHttp: blueprint.probeHttp,
        internalPort: blueprint.internalPort,
        probePath: blueprint.probePath,
      },
      null,
      2,
    )}\n`,
    {
      encoding: "utf8",
      mode: 0o644,
    },
  );
  fs.chmodSync(probeConfigPath, 0o644);

  return { appDir, composePath, envPath, probeConfigPath };
}
