import { z } from "zod";
import {
  isAsleep,
  type Actor,
  type AppRecord,
  type AppRuntimeOptions,
  AppSourceTypeSchema,
  AppTemplateIdSchema,
  type CompanionService,
  CompanionServiceSchema,
  type DeploymentRecord,
  type ExtraDomain,
  ExtraDomainsSchema,
  type GithubRepoSummary,
  type HostLookupFn,
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  type RuntimeInspectGitResult,
  type RuntimeCommandResult,
  type RuntimeDeleteFileResult,
  type RuntimeDockerCleanupResult,
  type RuntimeManageServiceResult,
  RuntimeServiceActionSchema,
  type RuntimeWriteFileResult,
  applyAppTemplate,
  blueprintRuntimeFields,
  buildPreviewSlug,
  clampPreviewTtlHours,
  computePreviewExpiryIso,
  computeUpdateDeltaRequirements,
  extractBuildTimePublicEnvVars,
  formatEnvFile,
  generateApartmentBlueprint,
  getAppTemplate,
  isBuildTimePublicEnvKey,
  isGithubHttpsRepoUrl,
  keepExtraDomains,
  normalizeAppRuntimeOptions,
  parseGithubRepoOwnerAndName,
  T3_CODE_VERSION_COMMAND,
  redactSecrets,
  resolveScopedAppDir,
  parseCpuLimitToMcpu,
  resolveWorkloadRequirements,
  scrubAppCommandResult,
  scrubTokenFromText,
  templateDiskRequirements,
  validateAppSlug,
  validateDockerfilePath,
  validateDomain,
  validateEnvKey,
  validateExtraDomains,
  validateGitBranch,
  validateGitRepoUrl,
  writeApartmentBlueprint,
} from "@vpsagent/shared";
import {
  type AdmissionController,
  CapacityAdmissionError,
} from "./admission-controller.js";
import { routeApp } from "./app-access.js";
import { describeExtraDomains } from "./app-addresses.js";
import { AppChangeLog, type AppChangeKind } from "./app-changes.js";
import {
  AppTasks,
  type SaveTaskPayload,
  type TaskActionPayload,
  type TaskRequester,
} from "./app-tasks.js";
import { snapshotBlueprintFiles } from "./blueprint-files.js";
import { listGithubReposForToken } from "./github.js";
import type { NotificationService } from "./notifications.js";
import { previousRuntimeOf, startWaitSeconds } from "./project-kinds.js";
import { restartUnhealthyApp } from "./self-healing.js";
import { SleepingApps, type WakeCause } from "./sleeping-apps.js";
import { RestartRecovery } from "./restart-recovery.js";
import {
  addTemplateSettings,
  assertAgentLeavesTemplateSecrets,
  assertSafeFirstVisitorLaunch,
  firstPublicationAdminTemplate,
  hasConfirmedHostPassword,
  rebuildBranch,
  runsTemplateImage,
  syncTemplateAddress,
  templateBranch,
  templateSecretKeySet,
  templateSettingsConflict,
} from "./template-apps.js";

const BASE_COMPANION_CREDENTIAL_KEYS = [
  "DATABASE_URL",
  "REDIS_URL",
  "POSTGRES_PASSWORD",
  "REDIS_PASSWORD",
] as const;

function getCompanionCredentialKeys(companions: CompanionService[]): Set<string> {
  const keys = new Set<string>(BASE_COMPANION_CREDENTIAL_KEYS);
  for (const comp of companions) {
    if (comp.envKey) {
      keys.add(comp.envKey);
    }
  }
  return keys;
}

function assertSafeNewCompanionEnvKeys(
  nextCompanions: CompanionService[],
  existingCompanions: CompanionService[],
): void {
  const existingByType = new Map(existingCompanions.map((c) => [c.type, c.envKey]));
  for (const comp of nextCompanions) {
    if (!comp.envKey) continue;
    const prevKey = existingByType.get(comp.type);
    if (prevKey === comp.envKey) {
      // Allow unchanged legacy companion aliases so existing apps can still be maintained.
      continue;
    }
    if (isBuildTimePublicEnvKey(comp.envKey)) {
      throw new RuntimeBridgeError(
        400,
        `Companion envKey "${comp.envKey}" cannot use a public frontend prefix (database credentials must stay server-side).`,
      );
    }
  }
}

function extractBuildArgsOr400(
  envMap: Record<string, string>,
  companions: CompanionService[],
): Record<string, string> {
  const blocked = getCompanionCredentialKeys(companions);
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(envMap)) {
    if (!blocked.has(k)) {
      filtered[k] = v;
    }
  }
  try {
    return extractBuildTimePublicEnvVars(filtered);
  } catch (err) {
    throw new RuntimeBridgeError(
      400,
      err instanceof Error ? err.message : "Invalid build-time public variables.",
    );
  }
}

export const CreatePreviewInputSchema = z.object({
  parentSlug: z.string().trim().min(2).max(48),
  branch: z.string().trim().min(1).max(120),
  ttlHours: z.number().int().min(1).max(168).optional(),
  domain: z.string().trim().min(1).max(253).nullable().optional(),
  copyEnv: z.boolean().optional().default(true),
  env: z
    .array(
      z.object({
        key: z.string().min(1).max(128),
        value: z.string().max(16384),
        isSecret: z.boolean().optional(),
      }),
    )
    .max(50)
    .optional(),
});
export type CreatePreviewInput = z.input<typeof CreatePreviewInputSchema>;

export const ExtendPreviewInputSchema = z.object({
  slug: z.string().trim().min(2).max(48),
  ttlHours: z.number().int().min(1).max(168).default(24),
});
export type ExtendPreviewInput = z.input<typeof ExtendPreviewInputSchema>;

export const PromotePreviewInputSchema = z.object({
  slug: z.string().trim().min(2).max(48),
  deletePreviewAfter: z.boolean().optional().default(false),
});
export type PromotePreviewInput = z.input<typeof PromotePreviewInputSchema>;

const DeployAppBaseSchema = z.object({
  /** Built-in preset (e.g. "t3-code"); fills in a full Git or image deploy recipe. */
  template: AppTemplateIdSchema.optional(),
  /** Ready-made apps only: the owner agreed to a big version step. */
  allowMajorUpdate: z.boolean().optional(),
  slug: z.string().min(2).max(48),
  name: z.string().trim().min(1).max(100),
  sourceType: AppSourceTypeSchema,
  image: z.string().min(1).max(255).nullable().optional(),
  gitRepoUrl: z.string().min(1).max(500).nullable().optional(),
  gitBranch: z.string().min(1).max(120).nullable().optional(),
  gitCredentialId: z.string().trim().min(1).max(64).nullable().optional(),
  dockerfilePath: z.string().min(1).max(200).optional(),
  domain: z.string().min(1).max(253).nullable().optional(),
  noDomain: z.boolean().optional(),
  internalPort: z.number().int().min(1).max(65535).optional(),
  probeHttp: z.boolean().default(true),
  probePath: z.string().min(1).max(128).default("/"),
  cpuLimit: z.string().min(1).max(16).default("0.5"),
  memoryLimitMb: z.number().int().min(64).max(131072).default(512),
  companions: z.array(CompanionServiceSchema).default([]),
  envVars: z.record(z.string(), z.string()).default({}),
  envSecretFlags: z.record(z.string(), z.boolean()).optional(),
  createOnly: z.boolean().optional(),
  /** Numeric non-root "uid" or "uid:gid" the app runs as (e.g. "1000:1000"). */
  runAsUser: z.string().min(1).max(23).nullable().optional(),
  /** Where the kept ./data folder is mounted: /app/data (default), /data or /home/<name>. */
  dataMountTarget: z.string().min(1).max(64).nullable().optional(),
  /** Also keep a ./workspace folder mounted at /workspace. */
  mountWorkspace: z.boolean().optional(),
  /** Max processes in the app container (64-4096, default 512). */
  pidsLimit: z.number().int().nullable().optional(),
  /** Shared memory (/dev/shm) in MB for e.g. headless Chrome (16-1024, default Docker's 64). */
  shmSizeMb: z.number().int().nullable().optional(),
  /** Give the app container access to the server's NVIDIA GPU (CUDA, utility, video/NVENC). */
  gpu: z.boolean().optional(),
});

/** Deploy input; `{ template, slug }` is expanded into a full Git or image recipe first. */
export const DeployAppInputSchema = z.preprocess((raw, ctx) => {
  try {
    return applyAppTemplate(raw);
  } catch (err) {
    ctx.addIssue({
      code: "custom",
      path: ["template"],
      message: err instanceof Error ? err.message : String(err),
    });
    return raw;
  }
}, DeployAppBaseSchema);
export type DeployAppInput = Omit<
  z.input<typeof DeployAppBaseSchema>,
  "sourceType" | "name"
> & {
  sourceType?: z.input<typeof DeployAppBaseSchema>["sourceType"];
  name?: string;
};

/**
 * Combines runtime options passed on a deploy with the ones an existing app already has.
 * Fields left out keep their previous value, so re-deploying never silently moves a kept
 * home folder or drops a non-root user.
 */
/**
 * True when an app's recipe (source, repo, Dockerfile, port) is still exactly the template's,
 * so it may keep carrying that template's label.
 */
export function recipeMatchesTemplate(
  template: AppRuntimeOptions["template"],
  recipe: Pick<
    AppRecord,
    "sourceType" | "image" | "gitRepoUrl" | "dockerfilePath" | "internalPort"
  >,
): boolean {
  if (!template) return false;
  const t = getAppTemplate(template);
  if (t.source.type === "image") return runsTemplateImage(t, recipe);
  return (
    recipe.sourceType === "git" &&
    recipe.gitRepoUrl === t.source.repoUrl &&
    recipe.dockerfilePath === t.source.dockerfilePath &&
    recipe.internalPort === t.internalPort
  );
}

export function resolveDeployRuntimeOptions(
  input: z.output<typeof DeployAppBaseSchema>,
  previous: AppRuntimeOptions | null,
): AppRuntimeOptions {
  const template = input.template ?? null;
  const templateDefaults = template
    ? getAppTemplate(template).runtimeOptions
    : null;
  // Saved values (including explicit null resets) win over template defaults unless the
  // app is being switched onto a different template for the first time.
  const keepSaved =
    previous !== null && (template === null || previous.template === template);
  const pick = <K extends keyof AppRuntimeOptions>(
    key: K,
    value: AppRuntimeOptions[K] | undefined,
  ): AppRuntimeOptions[K] | null => {
    if (value !== undefined) return value;
    if (keepSaved) return previous[key] ?? null;
    if (templateDefaults) return templateDefaults[key] ?? null;
    return previous?.[key] ?? null;
  };
  return normalizeAppRuntimeOptions({
    // Redeploying a template app as an ordinary app drops the template label, because
    // the template's fixed fields are no longer guaranteed.
    template,
    runAsUser: pick("runAsUser", input.runAsUser),
    dataMountTarget: pick("dataMountTarget", input.dataMountTarget),
    mountWorkspace: pick("mountWorkspace", input.mountWorkspace) ?? false,
    pidsLimit: pick("pidsLimit", input.pidsLimit),
    shmSizeMb: pick("shmSizeMb", input.shmSizeMb),
    gpu: pick("gpu", input.gpu) ?? false,
  });
}

export const InspectGitInputSchema = z.object({
  gitRepoUrl: z.string().min(1).max(500),
  gitBranch: z.string().min(1).max(120).nullable().optional(),
  gitCredentialId: z.string().trim().min(1).max(64).nullable().optional(),
  dockerfilePath: z.string().min(1).max(200).optional(),
});
export type InspectGitInput = z.input<typeof InspectGitInputSchema>;

export const UpdateAppEnvInputSchema = z.object({
  vars: z
    .array(
      z.object({
        key: z.string().min(1).max(128),
        value: z.string(),
        isSecret: z.boolean().optional(),
      }),
    )
    .default([]),
  deleteKeys: z.array(z.string().min(1).max(128)).default([]),
});
export type UpdateAppEnvInput = z.input<typeof UpdateAppEnvInputSchema>;

export const UpdateAppSettingsInputSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  cpuLimit: z.string().min(1).max(16).optional(),
  memoryLimitMb: z.number().int().min(64).max(131072).optional(),
  internalPort: z.number().int().min(1).max(65535).optional(),
  probeHttp: z.boolean().optional(),
  probePath: z.string().min(1).max(128).optional(),
  image: z.string().min(1).max(255).optional(),
  gitBranch: z.string().min(1).max(120).nullable().optional(),
  dockerfilePath: z.string().min(1).max(200).optional(),
  gitCredentialId: z.string().trim().min(1).max(64).nullable().optional(),
  companions: z.array(CompanionServiceSchema).optional(),
  /** Max processes (64-4096); null resets to the default 512. */
  pidsLimit: z.number().int().nullable().optional(),
  /** Shared memory in MB (16-1024); null resets to Docker's default. */
  shmSizeMb: z.number().int().nullable().optional(),
  /** Turn NVIDIA GPU access on or off for this app (CUDA, utility, video/NVENC). */
  gpu: z.boolean().optional(),
  /** Hours without visitors before the app falls asleep; null means never. */
  sleepAfterHours: z.number().int().nullable().optional(),
});
export type UpdateAppSettingsInput = z.input<typeof UpdateAppSettingsInputSchema>;

export interface StartDeploymentResult {
  done: boolean;
  deployment: DeploymentRecord;
  app: AppRecord | null;
  readinessAttempts?: number | undefined;
  missingEnvKeys: string[];
}

export const ExecInAppInputSchema = z.object({
  slug: z.string().min(2).max(48),
  command: z.string().trim().min(1).max(8000),
  service: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/)
    .optional(),
  timeoutSeconds: z.number().int().min(1).max(180).optional(),
});
export type ExecInAppInput = z.input<typeof ExecInAppInputSchema>;

export const RunHostCommandInputSchema = z.object({
  command: z.string().trim().min(1).max(8000),
  cwd: z.string().trim().min(1).max(512).optional(),
  timeoutSeconds: z.number().int().min(1).max(180).optional(),
});
export type RunHostCommandInput = z.input<typeof RunHostCommandInputSchema>;

export const WriteHostFileInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
  content: z.string().max(262144),
  append: z.boolean().default(false),
  createDirs: z.boolean().default(false),
});
export type WriteHostFileInput = z.input<typeof WriteHostFileInputSchema>;

export const DeleteHostFileInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
  recursive: z.boolean().default(false),
});
export type DeleteHostFileInput = z.input<typeof DeleteHostFileInputSchema>;

export const ManageHostServiceInputSchema = z.object({
  service: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9@._-]{1,128}$/),
  action: RuntimeServiceActionSchema,
});
export type ManageHostServiceInput = z.input<
  typeof ManageHostServiceInputSchema
>;

export const RestartVpsInputSchema = z.object({ confirm: z.literal(true) }).strict();
export const ShutdownVpsInputSchema = RestartVpsInputSchema;

export const DockerCleanupInputSchema = z.object({
  pruneImages: z.boolean().default(true),
  pruneBuildCache: z.boolean().default(true),
  pruneVolumes: z.boolean().default(false),
});
export type DockerCleanupInput = z.input<typeof DockerCleanupInputSchema>;

export interface AppExecutorOptions {
  store: RegistryStore;
  bridge: RuntimeBridge;
  appsRoot: string;
  lookupFn?: HostLookupFn | undefined;
  /**
   * Longest wait for a started app to become healthy (default 60s, the most the Runtime
   * Bridge accepts). An app that is ready sooner is never held back.
   */
  readinessTimeoutSeconds?: number | undefined;
  readinessPollIntervalMs?: number | undefined;
  /** Image build window for apps, including the Git download (default 600s, the most the Runtime Bridge accepts). */
  buildTimeoutSeconds?: number | undefined;
  /** Build window for built-in templates (default 600s, never below buildTimeoutSeconds). */
  templateBuildTimeoutSeconds?: number | undefined;
  githubApiBaseUrl?: string | undefined;
  githubFetchFn?: typeof fetch | undefined;
  notifier?: NotificationService | undefined;
  admissionController?: AdmissionController | undefined;
  onIntentionalStop?: ((slug: string) => void) | undefined;
  onAppStarted?: ((slug: string) => void) | undefined;
}

interface GitAuthCandidate {
  id: string | null;
  token: string | null;
}

const MAX_SAVED_GIT_AUTH_ATTEMPTS = 5;

const AUTO_MANAGED_ENV_KEYS = new Set(["PORT", "APP_PORT", "APP_SLUG"]);

function raceWithGrace<T>(
  promise: Promise<T>,
  waitMs: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  if (waitMs <= 0) {
    return Promise.resolve({ settled: false });
  }
  return new Promise((resolve, reject) => {
    let finished = false;
    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        resolve({ settled: false });
      }
    }, waitMs);
    timer.unref();
    promise.then(
      (value) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          resolve({ settled: true, value });
        }
      },
      (err) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          reject(err);
        }
      },
    );
  });
}

/** Longest readiness wait the Runtime Bridge accepts; used for built-in templates. */
const TEMPLATE_READINESS_TIMEOUT_SECONDS = 60;

function approvedBy(approval: { tokenId: string | null; requestedBy: string }): TaskRequester {
  return {
    actor: "agent",
    tokenId: approval.tokenId,
    name: approval.requestedBy,
    isApproved: true,
  };
}

export class AppBusyError extends RuntimeBridgeError {
  constructor(slug: string) {
    super(
      409,
      `Another operation is already running for app "${slug}". Please wait a moment and try again.`,
    );
    this.name = "AppBusyError";
  }
}

export class AppExecutor {
  readonly restartRecovery: RestartRecovery;
  readonly tasks: AppTasks;
  readonly sleeping: SleepingApps;
  private readonly appChanges = new AppChangeLog();
  private readonly store: RegistryStore;
  private readonly bridge: RuntimeBridge;
  private readonly appsRoot: string;
  private readonly lookupFn: HostLookupFn | undefined;
  private readonly readinessTimeoutSeconds: number;
  private readonly readinessPollIntervalMs: number;
  private readonly buildTimeoutSeconds: number;
  private readonly templateBuildTimeoutSeconds: number;
  private readonly githubApiBaseUrl: string | undefined;
  private readonly githubFetchFn: typeof fetch | undefined;
  private readonly notifier: NotificationService | undefined;
  private admissionController: AdmissionController | undefined;
  private readonly onIntentionalStop: ((slug: string) => void) | undefined;
  private readonly onAppStarted: ((slug: string) => void) | undefined;
  private readonly activeSlugs = new Set<string>();
  private readonly pendingWebhookRebuilds = new Set<string>();
  private readonly pendingWebhookRetryTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingWebhookRetryAttempts = new Map<string, number>();

  constructor(options: AppExecutorOptions) {
    this.restartRecovery = new RestartRecovery(options.store, options.bridge);
    this.store = options.store;
    this.bridge = options.bridge;
    this.appsRoot = options.appsRoot;
    this.lookupFn = options.lookupFn;
    this.readinessTimeoutSeconds = options.readinessTimeoutSeconds ??
      // Docker repeats a missed health check only every 30s by default, so 15s
      // marked apps as failed that turned healthy moments later.
      60;
    this.readinessPollIntervalMs = options.readinessPollIntervalMs ?? 500;
    this.buildTimeoutSeconds = options.buildTimeoutSeconds ?? 600;
    this.templateBuildTimeoutSeconds = Math.max(
      this.buildTimeoutSeconds,
      options.templateBuildTimeoutSeconds ?? 600,
    );
    this.githubApiBaseUrl = options.githubApiBaseUrl;
    this.githubFetchFn = options.githubFetchFn;
    this.notifier = options.notifier;
    this.sleeping = new SleepingApps({
      store: options.store,
      bridge: options.bridge,
      notifier: options.notifier,
      runExclusive: (slug, work) => this.withSlugLock(slug, work),
      isBusy: (slug) =>
        this.activeSlugs.has(slug) || this.isBackupActiveForApp?.(slug) === true,
      readinessPollIntervalMs: options.readinessPollIntervalMs,
    });
    this.tasks = new AppTasks({
      store: options.store,
      bridge: options.bridge,
      changes: this.appChanges,
      isAppBusy: (slug) => this.activeSlugs.has(slug),
      wakeApp: (slug) => this.wakeForWork(slug, "task"),
      notifier: options.notifier,
    });
    this.admissionController = options.admissionController;
    this.onIntentionalStop = options.onIntentionalStop;
    this.onAppStarted = options.onAppStarted;
  }

  private isBackupActiveForApp?: ((slug: string) => boolean) | undefined;

  setAdmissionController(controller: AdmissionController | undefined): void {
    this.admissionController = controller;
  }

  setBackupActiveCheck(check: ((slug: string) => boolean) | undefined): void {
    this.isBackupActiveForApp = check;
  }

  /**
   * Verifies that this server has a working NVIDIA GPU and Docker's NVIDIA Container Toolkit.
   * Throws a clear 400 error if GPU access is unavailable or the Runtime Bridge is too old.
   */
  async assertHostGpuAvailable(): Promise<void> {
    let stats: Awaited<ReturnType<RuntimeBridge["getHostStats"]>>;
    try {
      stats = await this.bridge.getHostStats();
    } catch (err) {
      throw new RuntimeBridgeError(
        502,
        `Could not check whether this server has a usable NVIDIA GPU: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    if (!stats.gpu) {
      throw new RuntimeBridgeError(
        400,
        "This server's Runtime Bridge does not report GPU support yet. Update VPSAgent first, and make sure an NVIDIA GPU and the NVIDIA Container Toolkit are installed on the host.",
      );
    }
    if (!stats.gpu.available) {
      throw new RuntimeBridgeError(
        400,
        stats.gpu.reason ??
          "NVIDIA GPU access is not available on this server. Make sure an NVIDIA GPU, NVIDIA driver, and the NVIDIA Container Toolkit are installed and configured for Docker.",
      );
    }
  }

  /**
   * Best-effort: restores an app's previous runtime options and rewrites its compose file
   * with them after a failed deploy. Folder ownership already changed on disk is kept
   * (it only affects the app's own kept folders).
   */
  private restoreRuntimeOptionsAfterFailedDeploy(
    slug: string,
    previous: AppRuntimeOptions,
  ): void {
    try {
      const app = this.store.getApp(slug);
      if (!app) return;
      // Only the runtime fields are rolled back; the recipe saved by the failed deploy
      // stays. Keep the template label only if that recipe is still the template's.
      const restoredOptions: AppRuntimeOptions = {
        ...previous,
        template: recipeMatchesTemplate(previous.template, app)
          ? previous.template
          : null,
      };
      const current = this.store.updateAppRuntimeOptions(slug, restoredOptions);
      if (!current) return;
      const env = this.store.getAppEnvMapForRuntime(slug);
      const userEnv = { ...env };
      delete userEnv.APP_SLUG;
      delete userEnv.APP_PORT;
      const restored = generateApartmentBlueprint({
        slug,
        sourceType: current.sourceType,
        image: current.sourceType === "image" ? current.image : null,
        gitRepoUrl: current.gitRepoUrl,
        gitBranch: current.gitBranch,
        dockerfilePath: current.dockerfilePath,
        internalPort: current.internalPort,
        probeHttp: current.probeHttp,
        probePath: current.probePath,
        cpuLimit: current.cpuLimit,
        memoryLimitMb: current.memoryLimitMb,
        companions: current.companions,
        envVars: userEnv,
        ...blueprintRuntimeFields(restoredOptions),
        companionSecrets: {
          ...(env.POSTGRES_PASSWORD
            ? { postgresPassword: env.POSTGRES_PASSWORD }
            : {}),
          ...(env.REDIS_PASSWORD ? { redisPassword: env.REDIS_PASSWORD } : {}),
        },
      });
      writeApartmentBlueprint(this.appsRoot, restored);
    } catch {
      // Best-effort: the deploy error is what the caller needs to see.
    }
  }

  /**
   * For template apps, asks the running container for its T3 Code version so a
   * finished deploy/rebuild says which T3 Code version is actually installed.
   * Returns "" for ordinary apps or when the version cannot be read.
   */
  private async templateVersionNote(
    slug: string,
    options: AppRuntimeOptions | null | undefined,
  ): Promise<string> {
    if (options?.template !== "t3-code") return "";
    try {
      const res = await this.bridge.execInApp({
        slug,
        command: T3_CODE_VERSION_COMMAND,
        timeoutSeconds: 15,
      });
      const version = /\bv?(\d+\.\d+\.\d+[0-9A-Za-z.+-]{0,50})\s*$/.exec(res.stdout)?.[1];
      if (res.exitCode !== 0 || !version) return "";
      return ` Installed T3 Code CLI version: ${version}.`;
    } catch {
      return "";
    }
  }

  /** Built-in templates never get a shorter image build window than other apps. */
  private buildTimeoutFor(options: AppRuntimeOptions | null | undefined): number {
    return options?.template
      ? this.templateBuildTimeoutSeconds
      : this.buildTimeoutSeconds;
  }

  /**
   * Template apps start slowly the first time and after an upgrade (T3 Code prepares its
   * runtime and converts its database), so they get the longest wait the bridge allows.
   */
  private readinessTimeoutFor(
    options: AppRuntimeOptions | null | undefined,
    kind?: string | null,
  ): number {
    return options?.template
      ? Math.max(this.readinessTimeoutSeconds, TEMPLATE_READINESS_TIMEOUT_SECONDS)
      : startWaitSeconds(kind, this.readinessTimeoutSeconds);
  }

  private isTransientWebhookCapacityError(err: unknown): boolean {
    if (
      !(err instanceof CapacityAdmissionError) ||
      (err.statusCode !== 409 && err.statusCode !== 503)
    ) {
      return false;
    }
    const nonTransientCodes = new Set([
      "git_build_unbounded",
      "arch_mismatch",
      "arch_unknown",
      "limits_unknown",
      "mount_coverage_incomplete",
    ]);
    return !err.reasonCodes.some((code) => nonTransientCodes.has(code));
  }

  private clearWebhookRetryState(slug: string): void {
    const existingTimer = this.pendingWebhookRetryTimers.get(slug);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.pendingWebhookRetryTimers.delete(slug);
    }
    this.pendingWebhookRetryAttempts.delete(slug);
  }

  private scheduleWebhookRebuildRetry(slug: string): void {
    const retryDelaysMs = [5_000, 15_000, 30_000, 60_000, 60_000];
    const attempt = this.pendingWebhookRetryAttempts.get(slug) ?? 0;
    if (attempt >= retryDelaysMs.length) {
      this.clearWebhookRetryState(slug);
      return;
    }
    if (this.pendingWebhookRetryTimers.has(slug)) {
      return;
    }
    this.pendingWebhookRetryAttempts.set(slug, attempt + 1);
    const delayMs = retryDelaysMs[attempt] ?? 30_000;
    const timer = setTimeout(() => {
      this.pendingWebhookRetryTimers.delete(slug);
      const latest = this.store.getApp(slug);
      if (!latest || latest.sourceType !== "git") {
        this.clearWebhookRetryState(slug);
        return;
      }
      void this.startRebuildApp(slug, "system", { waitMs: 0 })
        .then(() => {
          this.clearWebhookRetryState(slug);
        })
        .catch((err) => {
          if (err instanceof RuntimeBridgeError && err.statusCode === 409) {
            this.pendingWebhookRebuilds.add(slug);
            this.clearWebhookRetryState(slug);
          } else if (this.isTransientWebhookCapacityError(err)) {
            this.scheduleWebhookRebuildRetry(slug);
          } else {
            this.clearWebhookRetryState(slug);
          }
        });
    }, delayMs);
    timer.unref();
    this.pendingWebhookRetryTimers.set(slug, timer);
  }

  private acquireSlugLock(slug: string, kind: AppChangeKind = "restart"): () => void {
    if (this.activeSlugs.has(slug)) {
      throw new AppBusyError(slug);
    }
    this.activeSlugs.add(slug);
    this.appChanges.begin(slug, kind);
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.activeSlugs.delete(slug);
        if (this.pendingWebhookRebuilds.delete(slug)) {
          queueMicrotask(() => {
            const latest = this.store.getApp(slug);
            if (!latest || latest.sourceType !== "git") {
              this.clearWebhookRetryState(slug);
              return;
            }
            void this.startRebuildApp(slug, "system", { waitMs: 0 })
              .then(() => {
                this.clearWebhookRetryState(slug);
              })
              .catch((err) => {
                if (err instanceof RuntimeBridgeError && err.statusCode === 409) {
                  this.pendingWebhookRebuilds.add(slug);
                } else if (this.isTransientWebhookCapacityError(err)) {
                  this.scheduleWebhookRebuildRetry(slug);
                } else {
                  this.clearWebhookRetryState(slug);
                }
              });
          });
        }
      }
    };
  }

  async queueOrStartWebhookRebuild(slugRaw: string): Promise<{
    triggered: boolean;
    queued: boolean;
    deploymentId?: string;
    reason?: string;
  }> {
    const slug = validateAppSlug(slugRaw);
    try {
      const started = await this.startRebuildApp(slug, "system", {
        waitMs: 0,
      });
      this.clearWebhookRetryState(slug);
      return {
        triggered: true,
        queued: false,
        deploymentId: started.deployment.id,
      };
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 409) {
        this.pendingWebhookRebuilds.add(slug);
        return {
          triggered: false,
          queued: true,
          reason:
            "Rebuild already in progress; queued a follow-up rebuild for the latest push.",
        };
      }
      if (this.isTransientWebhookCapacityError(err)) {
        this.scheduleWebhookRebuildRetry(slug);
        return {
          triggered: false,
          queued: true,
          reason:
            "Server is temporarily busy with another heavy task; queued a retry rebuild for the latest push.",
        };
      }
      throw err;
    }
  }

  private async withSlugLock<T>(
    slug: string,
    fn: () => Promise<T>,
    kind?: AppChangeKind,
  ): Promise<T> {
    const release = this.acquireSlugLock(slug, kind);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Computes which `.env.example` keys detected for an app are not yet configured
   * (excluding keys auto-wired by VPSAgent or attached Postgres/Redis companions).
   */
  getMissingEnvKeys(
    slug: string,
    preloadedApp?: AppRecord | null,
  ): string[] {
    const app =
      preloadedApp !== undefined ? preloadedApp : this.store.getApp(slug);
    if (!app || app.envExampleKeys.length === 0) {
      return [];
    }
    const configured = new Set(this.store.listAppEnvKeys(slug));
    const hasPostgres = app.companions.some((c) => c.type === "postgres");
    const hasRedis = app.companions.some((c) => c.type === "redis");
    return app.envExampleKeys.filter((key) => {
      if (configured.has(key) || AUTO_MANAGED_ENV_KEYS.has(key)) {
        return false;
      }
      if (hasPostgres && (key === "DATABASE_URL" || key.startsWith("POSTGRES_"))) {
        return false;
      }
      if (hasRedis && (key === "REDIS_URL" || key.startsWith("REDIS_"))) {
        return false;
      }
      return true;
    });
  }

  /** Resolves the public domain for a deploy, optionally applying the server's default base domain. */
  resolveDefaultDomain(
    slug: string,
    explicitDomain: string | null | undefined,
    noDomain?: boolean,
  ): string | null {
    if (noDomain || explicitDomain === null) {
      return null;
    }
    if (typeof explicitDomain === "string" && explicitDomain.trim()) {
      return validateDomain(explicitDomain);
    }
    const baseDomain = this.store.getSetupState().appsBaseDomain;
    if (baseDomain) {
      return validateDomain(`${slug}.${baseDomain}`);
    }
    return null;
  }

  private getRankedGithubCandidates(
    repoUrl: string,
    excludeIds = new Set<string>(),
  ): GitAuthCandidate[] {
    const owner = parseGithubRepoOwnerAndName(repoUrl)?.owner.toLowerCase() ?? null;
    const allCreds = this.store
      .listGitCredentials()
      .filter((c) => !excludeIds.has(c.id));

    const tier1 = allCreds.filter(
      (c) => owner && c.accountLogin?.toLowerCase() === owner && c.isDefault,
    );
    const tier2 = allCreds.filter(
      (c) => owner && c.accountLogin?.toLowerCase() === owner && !c.isDefault,
    );
    const tier3 = allCreds.filter(
      (c) =>
        c.isDefault && !(owner && c.accountLogin?.toLowerCase() === owner),
    );
    const tier4 = allCreds.filter(
      (c) =>
        !c.isDefault && !(owner && c.accountLogin?.toLowerCase() === owner),
    );

    const ordered = [...tier1, ...tier2, ...tier3, ...tier4];
    const resolved: GitAuthCandidate[] = [];
    for (const cred of ordered) {
      if (resolved.length >= MAX_SAVED_GIT_AUTH_ATTEMPTS) {
        break;
      }
      const secret = this.store.getGitCredentialSecretForRuntime(cred.id);
      if (secret) {
        resolved.push({ id: secret.record.id, token: secret.token });
      }
    }
    return resolved;
  }

  private buildGitAuthCandidates(
    repoUrl: string,
    opts?: {
      explicitCredentialId?: string | null;
      storedCredentialId?: string | null;
      allowSavedGitCredentials?: boolean;
    },
  ): GitAuthCandidate[] {
    const allowSaved = opts?.allowSavedGitCredentials !== false;
    const explicitId = opts?.explicitCredentialId?.trim() || null;
    if (explicitId) {
      if (!allowSaved) {
        throw new RuntimeBridgeError(
          403,
          "This app-locked visitor pass cannot use the owner's saved GitHub credentials for an unrelated repository.",
        );
      }
      if (!isGithubHttpsRepoUrl(repoUrl)) {
        throw new RuntimeBridgeError(
          400,
          "GitHub access tokens can only be used with https://github.com repositories.",
        );
      }
      const secret = this.store.getGitCredentialSecretForRuntime(explicitId);
      if (!secret) {
        throw new RuntimeBridgeError(
          404,
          `GitHub access token "${explicitId}" was not found.`,
        );
      }
      return [{ id: secret.record.id, token: secret.token }];
    }

    if (!allowSaved || !isGithubHttpsRepoUrl(repoUrl)) {
      return [{ id: null, token: null }];
    }

    const storedId = opts?.storedCredentialId?.trim() || null;
    if (storedId) {
      const candidates: GitAuthCandidate[] = [];
      const seen = new Set<string>();
      const storedSecret = this.store.getGitCredentialSecretForRuntime(storedId);
      if (storedSecret) {
        candidates.push({ id: storedSecret.record.id, token: storedSecret.token });
        seen.add(storedSecret.record.id);
      }
      const remaining = this.getRankedGithubCandidates(repoUrl, seen).slice(
        0,
        Math.max(0, MAX_SAVED_GIT_AUTH_ATTEMPTS - candidates.length),
      );
      candidates.push(...remaining);
      candidates.push({ id: null, token: null });
      return candidates;
    }

    return [
      { id: null, token: null },
      ...this.getRankedGithubCandidates(repoUrl),
    ];
  }

  private async runGitWithCandidates<T>(
    repoUrl: string,
    candidates: GitAuthCandidate[],
    fn: (candidate: GitAuthCandidate) => Promise<T>,
  ): Promise<{ value: T; usedCredentialId: string | null }> {
    let lastAuthError: RuntimeBridgeError | null = null;
    for (const candidate of candidates) {
      try {
        const value = await fn(candidate);
        if (candidate.id) {
          this.store.touchGitCredentialLastUsed(candidate.id);
        }
        return { value, usedCredentialId: candidate.id };
      } catch (err) {
        if (err instanceof RuntimeBridgeError) {
          const scrubbed = new RuntimeBridgeError(
            err.statusCode,
            scrubTokenFromText(err.message, candidate.token),
            err.buildLogTail.map((line) =>
              scrubTokenFromText(line, candidate.token),
            ),
          );
          if (err.statusCode === 401) {
            lastAuthError = scrubbed;
            continue;
          }
          throw scrubbed;
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(scrubTokenFromText(msg, candidate.token));
      }
    }

    if (!isGithubHttpsRepoUrl(repoUrl)) {
      throw (
        lastAuthError ??
        new RuntimeBridgeError(
          401,
          "Authentication required: this repository appears to be private or does not exist.",
        )
      );
    }

    if (!this.store.hasGitCredentials()) {
      throw new RuntimeBridgeError(
        401,
        "This GitHub repository appears to be private (or was not found). Connect a GitHub access token in AI Keys & Settings → Private GitHub Repos, then try again.",
      );
    }
    throw new RuntimeBridgeError(
      401,
      "GitHub rejected access to this repository using your saved GitHub token(s). Verify the repository URL is correct and that your token has not expired and has Read-only Contents permission for this repo.",
    );
  }

  async listGithubRepos(options?: {
    credentialId?: string | undefined;
    query?: string | undefined;
    limit?: number | undefined;
  }): Promise<{
    connected: boolean;
    repos: GithubRepoSummary[];
    hasMore: boolean;
    errors: Array<{ credentialId: string; label: string; error: string }>;
  }> {
    const allCredentials = this.store.listGitCredentials();
    const targetId = options?.credentialId?.trim() || undefined;
    const targets = targetId
      ? allCredentials.filter((c) => c.id === targetId)
      : allCredentials;
    if (targetId && targets.length === 0) {
      throw new RuntimeBridgeError(
        404,
        `GitHub access token "${targetId}" was not found.`,
      );
    }
    if (targets.length === 0) {
      return { connected: false, repos: [], hasMore: false, errors: [] };
    }

    const seenFullNames = new Set<string>();
    const repos: GithubRepoSummary[] = [];
    const errors: Array<{ credentialId: string; label: string; error: string }> =
      [];
    let anyHasMore = false;

    const settled = await Promise.all(
      targets.map(async (cred) => {
        const secret = this.store.getGitCredentialSecretForRuntime(cred.id);
        if (!secret) {
          return null;
        }
        try {
          const fetched = await listGithubReposForToken(
            secret.token,
            { credentialId: cred.id, credentialLabel: cred.label },
            {
              apiBaseUrl: this.githubApiBaseUrl,
              fetchFn: this.githubFetchFn,
              ...(options?.query ? { query: options.query } : {}),
              limit: 100,
            },
          );
          return { ok: true as const, fetched };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false as const,
            error: {
              credentialId: cred.id,
              label: cred.label,
              error: scrubTokenFromText(msg, secret.token),
            },
          };
        }
      }),
    );

    for (const item of settled) {
      if (!item) continue;
      if (!item.ok) {
        errors.push(item.error);
        continue;
      }
      if (item.fetched.hasMore) {
        anyHasMore = true;
      }
      for (const repo of item.fetched.repos) {
        const key = repo.fullName.toLowerCase();
        if (!seenFullNames.has(key)) {
          seenFullNames.add(key);
          repos.push(repo);
        }
      }
    }

    repos.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    return {
      connected: true,
      repos: repos.slice(0, limit),
      hasMore: anyHasMore || repos.length > limit,
      errors,
    };
  }

  async inspectGitRepo(
    rawInput: InspectGitInput,
    options?: { allowSavedGitCredentials?: boolean | undefined },
  ): Promise<
    RuntimeInspectGitResult & {
      suggestedDomain: string | null;
      usedAuth: boolean;
      gitCredentialId: string | null;
    }
  > {
    if (!this.bridge.inspectGitRepo) {
      throw new RuntimeBridgeError(
        501,
        "Host runtime bridge does not support Git repository inspection.",
      );
    }
    const input = InspectGitInputSchema.parse(rawInput);
    const safeRepoUrl = await validateGitRepoUrl(
      input.gitRepoUrl,
      this.lookupFn ? { lookupFn: this.lookupFn } : undefined,
    );
    const safeBranch = input.gitBranch ? validateGitBranch(input.gitBranch) : null;
    const safeDockerfile =
      input.dockerfilePath && input.dockerfilePath !== "auto"
        ? validateDockerfilePath(input.dockerfilePath)
        : "Dockerfile";
    const explicitCredentialId = input.gitCredentialId?.trim() || null;
    const candidates = this.buildGitAuthCandidates(safeRepoUrl, {
      explicitCredentialId,
      allowSavedGitCredentials: options?.allowSavedGitCredentials !== false,
    });

    const { value: result, usedCredentialId } = await this.runGitWithCandidates(
      safeRepoUrl,
      candidates,
      (candidate) =>
        this.bridge.inspectGitRepo!({
          gitRepoUrl: safeRepoUrl,
          gitBranch: safeBranch,
          dockerfilePath: safeDockerfile,
          ...(candidate.token ? { gitToken: candidate.token } : {}),
        }),
    );
    const baseDomain = this.store.getSetupState().appsBaseDomain;
    const suggestedDomain = baseDomain
      ? validateDomain(`${result.suggestedSlug}.${baseDomain}`)
      : null;
    return {
      ...result,
      usedAuth: Boolean(result.usedAuth ?? usedCredentialId),
      gitCredentialId: usedCredentialId,
      suggestedDomain,
    };
  }

  /**
   * Starts a tracked deployment job (with optional grace wait so fast deploys finish inline
   * while slow Git builds continue safely in the background without timing out callers).
   */
  async startDeployApp(
    rawInput: DeployAppInput,
    actor: Actor,
    options?: {
      actorTokenId?: string | null;
      waitMs?: number;
      throwOnImmediateFailure?: boolean;
      allowSavedGitCredentials?: boolean;
      preAcquiredAdmissionHoldId?: string | null;
      deleteAppOnPreDispatchFailure?: boolean;
      buildMemoryLimitMb?: number | null;
      ownerApproved?: boolean;
    },
  ): Promise<StartDeploymentResult> {
    const input = DeployAppInputSchema.parse(rawInput);
    const slug = validateAppSlug(input.slug);
    const safeDomain = this.resolveDefaultDomain(
      slug,
      input.domain,
      input.noDomain,
    );
    const safeDockerfile =
      input.dockerfilePath === "auto"
        ? "auto"
        : input.dockerfilePath
          ? validateDockerfilePath(input.dockerfilePath)
          : input.sourceType === "git"
            ? "auto"
            : "Dockerfile";
    const initialPort = input.internalPort ?? 8080;
    const actorTokenId = options?.actorTokenId ?? null;

    const releaseLock = this.acquireSlugLock(slug);
    let backgroundStarted = false;
    let admissionHoldId: string | null = options?.preAcquiredAdmissionHoldId ?? null;
    try {
      const existing = this.store.getApp(slug);
      const priorCommitSha = existing?.lastCommitSha ?? null;
      const priorImage = existing?.image ?? null;
      const branch =
        input.gitBranch ??
        (input.template
          ? await templateBranch(getAppTemplate(input.template), existing, this.bridge)
          : null);
      const safeBranch = branch ? validateGitBranch(branch) : null;
      if (input.createOnly && existing) {
        throw new RuntimeBridgeError(
          409,
          `An app with short ID "${slug}" already exists. Choose a different short ID or use Rebuild on the existing app.`,
        );
      }
      let validatedGitUrl: string | null = null;
      const explicitCredentialId = input.gitCredentialId?.trim() || null;
      let gitCandidates: GitAuthCandidate[] = [{ id: null, token: null }];

      if (input.sourceType === "git") {
        if (!input.gitRepoUrl) {
          throw new Error("Git apps require a gitRepoUrl.");
        }
        validatedGitUrl = await validateGitRepoUrl(
          input.gitRepoUrl,
          this.lookupFn ? { lookupFn: this.lookupFn } : undefined,
        );
        gitCandidates = this.buildGitAuthCandidates(validatedGitUrl, {
          explicitCredentialId,
          allowSavedGitCredentials: options?.allowSavedGitCredentials !== false,
        });
      }

      if (actor === "agent" && existing) {
        assertAgentLeavesTemplateSecrets(existing, [
          ...Object.keys(input.envVars),
          ...Object.keys(input.envSecretFlags ?? {}),
        ]);
        if (input.envSecretFlags) {
          const existingSecretKeys = new Set(
            this.store
              .listAppEnvVars(slug)
              .filter((entry) => entry.isSecret)
              .map((entry) => entry.key),
          );
          const downgraded = Object.entries(input.envSecretFlags).find(
            ([key, isSecret]) => isSecret === false && existingSecretKeys.has(key),
          );
          if (downgraded) {
            throw new RuntimeBridgeError(
              403,
              `Only the owner can mark existing secret ${downgraded[0]} of "${slug}" as non-secret.`,
            );
          }
        }
      }
      // Preserve existing companion passwords on re-deploy so DB access never breaks.
      const existingEnv = existing
        ? this.store.getAppEnvMapForRuntime(slug)
        : {};
      addTemplateSettings(input, existing, existingEnv, safeDomain);
      const effectiveDomain = safeDomain ?? existing?.domain ?? null;
      if (!options?.ownerApproved) {
        assertSafeFirstVisitorLaunch(input, existing, effectiveDomain, actor);
      }
      if (actor === "agent" && !options?.ownerApproved) {
        const firstPub = firstPublicationAdminTemplate(
          existing,
          input.template,
          effectiveDomain,
          input.sourceType === "image" ? input.image : null,
        );
        if (firstPub && !(await hasConfirmedHostPassword(this.bridge, slug))) {
          throw new RuntimeBridgeError(
            403,
            `${firstPub.name} lets the first visitor create the administrator account. The server owner must approve publishing it or add an app password gate first.`,
          );
        }
      }
      const mergedUserEnv: Record<string, string> = {
        ...existingEnv,
        ...input.envVars,
      };
      delete mergedUserEnv.APP_SLUG;
      delete mergedUserEnv.APP_PORT;

      // Reject any newly configured or changed companion alias with a public frontend prefix
      // while allowing unchanged legacy aliases to keep existing apps maintainable.
      assertSafeNewCompanionEnvKeys(input.companions, existing?.companions ?? []);

      // Optional runtime knobs: values passed now win, otherwise keep what this app had.
      let runtimeOptions: AppRuntimeOptions;
      try {
        runtimeOptions = resolveDeployRuntimeOptions(
          input,
          existing?.runtimeOptions ?? null,
        );
      } catch (err) {
        throw new RuntimeBridgeError(
          400,
          err instanceof Error ? err.message : String(err),
        );
      }
      const runtimeFields = blueprintRuntimeFields(runtimeOptions);
      if (runtimeOptions.gpu) {
        await this.assertHostGpuAvailable();
      }
      const buildTimeoutSeconds = this.buildTimeoutFor(runtimeOptions);
      const runtimeOptionsChanged =
        existing !== null &&
        JSON.stringify(runtimeOptions) !== JSON.stringify(existing.runtimeOptions);

      // A private-by-default template must not silently stay public on an old route.
      if (input.template && existing?.domain && !safeDomain) {
        throw new RuntimeBridgeError(
          409,
          `App "${slug}" is still public at https://${existing.domain}. ${
            getAppTemplate(input.template).noDomain
              ? `The ${input.template} template is private by default`
              : "Deploying it again does not make it private"
          }: remove the address first (set_app_domain with domain null), or pass domain "${existing.domain}" to keep it public on purpose.`,
        );
      }

      // Validate the full blueprint AND the 64 KiB .env size cap BEFORE mutating SQLite or disk!
      const blueprint = generateApartmentBlueprint({
        slug,
        sourceType: input.sourceType,
        image: input.sourceType === "image" ? (input.image ?? null) : null,
        gitRepoUrl: validatedGitUrl,
        gitBranch: safeBranch,
        dockerfilePath: safeDockerfile,
        internalPort: initialPort,
        probeHttp: input.probeHttp,
        probePath: input.probePath,
        cpuLimit: input.cpuLimit,
        memoryLimitMb: input.memoryLimitMb,
        companions: input.companions,
        envVars: mergedUserEnv,
        ...runtimeFields,
        companionSecrets: {
          ...(existingEnv.POSTGRES_PASSWORD
            ? { postgresPassword: existingEnv.POSTGRES_PASSWORD }
            : {}),
          ...(existingEnv.REDIS_PASSWORD
            ? { redisPassword: existingEnv.REDIS_PASSWORD }
            : {}),
        },
      });

      const existingSecretFlags = new Map<string, boolean>(
        existing
          ? this.store.listAppEnvVars(slug).map((e) => [e.key, e.isSecret])
          : [],
      );
      const companionCredKeys = getCompanionCredentialKeys(blueprint.companions);

      // Validate prospective Git build-time public vars BEFORE writing blueprint or creating
      // the app/deployment so invalid multiline or oversized public vars fail synchronously
      // with HTTP 400 and the dashboard Launch form retains the user's draft.
      if (input.sourceType === "git") {
        const prospectivePublicBuildEnv: Record<string, string> = existing
          ? {
              ...this.store.getAppPublicEnvMapForBuild(slug),
              ...input.envVars,
            }
          : { ...input.envVars };
        extractBuildArgsOr400(prospectivePublicBuildEnv, blueprint.companions);
      }

      const previewParent =
        !options?.preAcquiredAdmissionHoldId && existing?.previewOfSlug
          ? this.store.getApp(existing.previewOfSlug)
          : null;
      const effectiveBuildMemoryMb =
        options?.preAcquiredAdmissionHoldId &&
        typeof options?.buildMemoryLimitMb === "number"
          ? Math.max(input.memoryLimitMb, options.buildMemoryLimitMb)
          : Math.max(
              input.memoryLimitMb,
              options?.buildMemoryLimitMb ?? 0,
              previewParent?.memoryLimitMb ?? 0,
            );

      const needsCapacityAdmission = Boolean(
        admissionHoldId || this.admissionController?.isEnforced(),
      );
      let runtimeDelta = {
        additionalCpuMcpu: 0,
        additionalMemoryMb: 0,
      };
      if (needsCapacityAdmission) {
        const deployDiskRequirements = [
          ...(input.template
            ? templateDiskRequirements(getAppTemplate(input.template))
            : [
                { role: "docker" as const, peakGrowthMb: 512, peakInodes: 2_000 },
                { role: "app_data" as const, peakGrowthMb: 256, peakInodes: 500 },
              ]),
          ...(input.sourceType === "git"
            ? [{ role: "tmp" as const, peakGrowthMb: 256, peakInodes: 1_500 }]
            : []),
        ];
        const resolvedRuntime = resolveWorkloadRequirements({
          sourceType: input.sourceType,
          template: runtimeOptions.template,
          cpuLimit: input.cpuLimit,
          memoryLimitMb: input.memoryLimitMb,
          shmSizeMb: runtimeOptions.shmSizeMb,
          companions: blueprint.companions,
          requiresHeavyWork: input.sourceType === "git",
          gitBuildBounded: true,
          diskRequirements: deployDiskRequirements,
        });
        runtimeDelta =
          existing && !options?.preAcquiredAdmissionHoldId
            ? computeUpdateDeltaRequirements(existing, resolvedRuntime, {
                overlapDuringUpdate: false,
                otherApps: this.store.listApps().filter((app) => app.slug !== slug),
              })
            : {
                additionalCpuMcpu: resolvedRuntime.totalCpuMcpu,
                additionalMemoryMb: resolvedRuntime.totalMemoryMb,
              };

        // Target-local capacity admission (PR 5, opt-in): acquire atomic reservation
        // before writing the blueprint, mutating the app registry, or dispatching Docker work.
        if (!admissionHoldId && this.admissionController?.isEnforced()) {
          const buildExtraMemoryMb =
            input.sourceType === "git"
              ? Math.max(0, effectiveBuildMemoryMb - input.memoryLimitMb)
              : 0;
          const acquired = await this.admissionController.acquireAdmission({
            slug,
            action: "deploy",
            sourceType: input.sourceType,
            additionalCpuMcpu: runtimeDelta.additionalCpuMcpu,
            additionalMemoryMb: runtimeDelta.additionalMemoryMb + buildExtraMemoryMb,
            diskRequirements: deployDiskRequirements,
            requiresHeavyWork: input.sourceType === "git",
          });
          admissionHoldId = acquired.hold?.id ?? null;
        }
      }

      // Run live host pressure recheck BEFORE writing any files on disk, mutating the
      // app registry/env vars, or creating a deployment row, so a rejected deploy never
      // leaves modified settings behind or touches preserved files from an earlier app.
      if (admissionHoldId && this.admissionController) {
        await this.admissionController.recheckLivePressureForHold(admissionHoldId);
      }

      const appDir = resolveScopedAppDir(this.appsRoot, slug);
      const prevStoredEnv = existing
        ? this.store.listAppEnvVars(slug).map((entry) => ({
            key: entry.key,
            value: existingEnv[entry.key] ?? "",
            isSecret: entry.isSecret,
          }))
        : [];
      const prevEnvKeys = new Set(prevStoredEnv.map((entry) => entry.key));
      // The old .env is made again from the encrypted store, never copied as plaintext.
      const filesBefore = snapshotBlueprintFiles(appDir, {
        renderEnv: () =>
          prevStoredEnv.length > 0
            ? formatEnvFile(
                Object.fromEntries(prevStoredEnv.map((entry) => [entry.key, entry.value])),
              )
            : null,
      });
      const templateSecrets = templateSecretKeySet(existing, input.template);
      const envToStore = Object.entries(blueprint.envVars).map(
        ([key, value]) => {
          const explicitFlag = input.envSecretFlags?.[key];
          const isExplicitlyUpdated = Object.prototype.hasOwnProperty.call(
            input.envVars,
            key,
          );
          const preservedSecret =
            !isExplicitlyUpdated && existingSecretFlags.has(key)
              ? existingSecretFlags.get(key)
              : undefined;
          const wasSecret = existingSecretFlags.get(key) === true;
          const isSecret =
            companionCredKeys.has(key) ||
            templateSecrets.has(key) ||
            (wasSecret && (!isExplicitlyUpdated || actor === "agent"))
              ? true
              : explicitFlag !== undefined
                ? explicitFlag
                : preservedSecret;
          return {
            key,
            value,
            ...(isSecret !== undefined ? { isSecret } : {}),
          };
        },
      );

      let deployment: DeploymentRecord | null = null;
      let mutatedAppRow = false;
      let mutatedEnvVars = false;
      try {
        writeApartmentBlueprint(this.appsRoot, blueprint);

        this.store.upsertApp({
          slug,
          name: input.name,
          sourceType: input.sourceType,
          image: blueprint.imageRef,
          gitRepoUrl: validatedGitUrl,
          gitBranch: safeBranch,
          dockerfilePath: safeDockerfile,
          domain: existing?.domain ?? null,
          folderPath: appDir,
          internalPort: initialPort,
          probeHttp: input.probeHttp,
          probePath: input.probePath,
          status: input.sourceType === "git" ? "building" : "provisioning",
          cpuLimit: input.cpuLimit,
          memoryLimitMb: input.memoryLimitMb,
          companions: blueprint.companions,
          gitCredentialId:
            input.sourceType === "git"
              ? (explicitCredentialId ?? existing?.gitCredentialId ?? null)
              : null,
          runtimeOptions,
        });
        mutatedAppRow = true;

        if (envToStore.length > 0) {
          this.store.setAppEnvVars(slug, envToStore);
          mutatedEnvVars = true;
        }

        deployment = this.store.createDeployment({
          slug,
          action: "deploy_app",
          actor,
          actorTokenId,
          sourceType: input.sourceType,
          gitRepoUrl: validatedGitUrl,
          gitBranch: safeBranch,
          domain: safeDomain,
          phaseDetail:
            input.sourceType === "git"
              ? "Queued GitHub clone and container build..."
              : "Queued Locked Apartment container launch...",
        });

        if (admissionHoldId && this.admissionController) {
          this.admissionController.dispatchHold(admissionHoldId, deployment.id, {
            committedInRegistry: true,
            committedCpuMcpu: runtimeDelta.additionalCpuMcpu,
            committedMemoryMb: runtimeDelta.additionalMemoryMb,
          });
        }
      } catch (setupErr) {
        if (deployment) {
          const dispatchMessage =
            setupErr instanceof Error
              ? redactSecrets(setupErr.message)
              : "Deployment blocked before launch.";
          this.store.updateDeployment(deployment.id, {
            status: "failed",
            phaseDetail: "Deployment blocked before launch.",
            error: dispatchMessage,
            finishedAt: new Date().toISOString(),
          });
        }
        // NEVER deletes preserved files from a folder that was already there.
        try {
          filesBefore.restoreAndRemoveNew();
        } catch {
          // Best-effort file rollback
        }
        if (mutatedAppRow) {
          if (!existing || options?.deleteAppOnPreDispatchFailure) {
            this.store.deleteApp(slug);
          } else {
            this.store.upsertApp({
              slug: existing.slug,
              name: existing.name,
              sourceType: existing.sourceType,
              image: existing.image,
              gitRepoUrl: existing.gitRepoUrl,
              gitBranch: existing.gitBranch,
              dockerfilePath: existing.dockerfilePath,
              domain: existing.domain,
              folderPath: existing.folderPath,
              internalPort: existing.internalPort,
              probeHttp: existing.probeHttp,
              probePath: existing.probePath,
              status: existing.status,
              cpuLimit: existing.cpuLimit,
              memoryLimitMb: existing.memoryLimitMb,
              companions: existing.companions,
              gitCredentialId: existing.gitCredentialId,
              runtimeOptions: existing.runtimeOptions,
            });
            if (mutatedEnvVars) {
              for (const item of envToStore) {
                if (!prevEnvKeys.has(item.key)) {
                  this.store.deleteAppEnvVar(slug, item.key);
                }
              }
              if (prevStoredEnv.length > 0) {
                this.store.setAppEnvVars(slug, prevStoredEnv);
              }
            }
          }
        }
        throw setupErr;
      }

      const previousMode: "clear" | "preserve" | "save" = !existing
        ? "clear"
        : existing.status === "error" && existing.rollbackAvailable
          ? "preserve"
          : "save";

      const runPipeline = async (): Promise<{
        app: AppRecord;
        deployment: DeploymentRecord;
        readinessAttempts: number;
      }> => {
        let resolvedPort = initialPort;
        let buildLogs: string[] = [];
        try {
          if (input.sourceType === "git" && validatedGitUrl) {
            this.store.updateDeployment(deployment.id, {
              status: "building",
              phaseDetail: explicitCredentialId
                ? "Cloning private GitHub repository and building image..."
                : "Cloning GitHub repository and building image...",
            });
            const buildArgs = extractBuildArgsOr400(
              this.store.getAppPublicEnvMapForBuild(slug),
              blueprint.companions,
            );
            const { value: buildRes, usedCredentialId } =
              await this.runGitWithCandidates(
                validatedGitUrl,
                gitCandidates,
                (candidate) =>
                  this.bridge.buildGitImage({
                    slug,
                    gitRepoUrl: validatedGitUrl,
                    gitBranch: safeBranch,
                    dockerfilePath: safeDockerfile,
                    ...(candidate.token ? { gitToken: candidate.token } : {}),
                    allowAutoDetect:
                      safeDockerfile === "Dockerfile" ||
                      safeDockerfile === "auto",
                    timeoutSeconds: buildTimeoutSeconds,
                    previousMode,
                    ...previousRuntimeOf(this.store, existing, validatedGitUrl),
                    ...(admissionHoldId
                      ? {
                          memoryLimitMb: effectiveBuildMemoryMb,
                          cpuLimit: input.cpuLimit,
                        }
                      : {}),
                    ...(Object.keys(buildArgs).length > 0 ? { buildArgs } : {}),
                  }),
              );
            buildLogs = buildRes.buildLogTail;
            if (
              input.internalPort === undefined &&
              typeof buildRes.suggestedPort === "number"
            ) {
              resolvedPort = buildRes.suggestedPort;
            }

            // If auto-detection chose a different port than provisional 8080, rewrite blueprint before launch!
            if (resolvedPort !== initialPort) {
              const updatedBlueprint = generateApartmentBlueprint({
                slug,
                sourceType: input.sourceType,
                image: null,
                gitRepoUrl: validatedGitUrl,
                gitBranch: safeBranch,
                dockerfilePath: safeDockerfile,
                internalPort: resolvedPort,
                probeHttp: input.probeHttp,
                probePath: input.probePath,
                cpuLimit: input.cpuLimit,
                memoryLimitMb: input.memoryLimitMb,
                companions: input.companions,
                envVars: mergedUserEnv,
                ...runtimeFields,
                companionSecrets: {
                  ...(blueprint.envVars.POSTGRES_PASSWORD
                    ? { postgresPassword: blueprint.envVars.POSTGRES_PASSWORD }
                    : {}),
                  ...(blueprint.envVars.REDIS_PASSWORD
                    ? { redisPassword: blueprint.envVars.REDIS_PASSWORD }
                    : {}),
                },
              });
              writeApartmentBlueprint(this.appsRoot, updatedBlueprint);
              this.store.setAppEnvVars(
                slug,
                Object.entries(updatedBlueprint.envVars).map(([key, value]) => ({
                  key,
                  value,
                })),
              );
            }

            this.store.updateAppBuildMetadata(slug, {
              lastCommitSha: buildRes.commitSha ?? null,
              detectedRuntime: buildRes.detectedRuntime ?? null,
              envExampleKeys: buildRes.envExampleKeys ?? [],
              internalPort: resolvedPort,
              gitCredentialId: usedCredentialId,
            });
            if (
              existing &&
              previousMode === "save" &&
              buildRes.previousImageSaved
            ) {
              this.store.updateAppRollbackState(slug, {
                previousCommitSha: priorCommitSha,
                previousImage: priorImage,
                rollbackAvailable: true,
              });
            }
            this.store.updateDeployment(deployment.id, {
              status: "starting",
              commitSha: buildRes.commitSha ?? null,
              detectedRuntime: buildRes.detectedRuntime ?? null,
              usedAutoDockerfile: Boolean(buildRes.usedAutoDockerfile),
              buildLogs,
              phaseDetail: buildRes.usedAutoDockerfile
                ? `Built with auto-detected ${buildRes.detectedRuntime ?? "runtime"} (port ${resolvedPort}). Starting container...`
                : `Built image (port ${resolvedPort}). Starting container...`,
            });
          } else {
            if (
              existing &&
              priorImage &&
              priorImage !== blueprint.imageRef &&
              previousMode === "save"
            ) {
              this.store.updateAppRollbackState(slug, {
                previousCommitSha: null,
                previousImage: priorImage,
                rollbackAvailable: true,
              });
            }
            this.store.updateDeployment(deployment.id, {
              status: "starting",
              phaseDetail: "Starting Locked Apartment container...",
            });
          }

          await this.bridge.lifecycle(slug, "start");

          this.store.updateDeployment(deployment.id, {
            status: "verifying",
            phaseDetail: `Checking app health on internal port ${resolvedPort}...`,
          });

          const readiness = await this.bridge.waitForReadiness(slug, {
            internalPort: resolvedPort,
            probeHttp: input.probeHttp,
            probePath: input.probePath,
            timeoutSeconds: this.readinessTimeoutFor(
              runtimeOptions,
              this.store.getApp(slug)?.detectedRuntime,
            ),
            pollIntervalMs: this.readinessPollIntervalMs,
          });

          if (!readiness.ready) {
            throw new RuntimeBridgeError(
              502,
              readiness.reason ??
                `App "${slug}" failed startup readiness checks.`,
            );
          }

          if (safeDomain) {
            const extraDomains = keepExtraDomains(
              this.store.getApp(slug)?.extraDomains ?? [],
              safeDomain,
            );
            await routeApp(this.store, this.bridge, {
              slug,
              domain: safeDomain,
              extraDomains,
              internalPort: resolvedPort,
            });
            this.store.updateAppDomain(slug, safeDomain, extraDomains);
          }

          this.onAppStarted?.(slug);
          const running = this.store.updateAppStatus(slug, "running")!;
          const versionNote = await this.templateVersionNote(slug, runtimeOptions);
          const succeededDeployment = this.store.updateDeployment(deployment.id, {
            status: "succeeded",
            domain: running.domain,
            phaseDetail: `${
              running.domain
                ? `App is live at https://${running.domain}`
                : "App is running safely inside its Locked Apartment."
            }${versionNote}`,
            buildLogs,
            error: null,
          })!;

          this.store.recordAudit({
            actor,
            actorTokenId,
            action: "deploy_app",
            targetSlug: slug,
            summary: `Deployed ${input.sourceType} app "${input.name}" (${slug})${safeDomain ? ` on ${safeDomain}` : ""}`,
            riskLevel: "medium",
          });

          this.admissionController?.settleAfterSuccess(
            admissionHoldId,
            `Settled deploy for "${slug}".`,
          );

          return {
            app: running,
            deployment: succeededDeployment,
            readinessAttempts: readiness.attempts,
          };
        } catch (err) {
          const errLogs =
            err instanceof RuntimeBridgeError && err.buildLogTail.length > 0
              ? err.buildLogTail
              : buildLogs;
          const errMessage = redactSecrets(
            err instanceof Error ? err.message : String(err),
          );
          const failedDeployment = this.store.updateDeployment(deployment.id, {
            status: "failed",
            phaseDetail: "Deployment failed.",
            buildLogs: errLogs,
            error: errMessage,
          });
          this.notifier?.notifyDeployFailed(
            slug,
            failedDeployment ?? deployment,
            errMessage,
            { appExists: Boolean(existing) },
          );

          if (!existing) {
            try {
              // A password under this name can only be from an app that was deleted before.
              await this.bridge.removeWorkload(slug, { removeFiles: true, keepPassword: true });
            } catch {
              // Best-effort cleanup on failed initial deploy
            }
            this.store.deleteApp(slug);
          } else {
            if (runtimeOptionsChanged) {
              // Do not leave an untested user / kept-folder layout as the app's current
              // settings: put back the previous ones and the matching compose file.
              this.restoreRuntimeOptionsAfterFailedDeploy(
                slug,
                existing.runtimeOptions,
              );
            }
            this.store.updateAppStatus(slug, "error");
          }
          this.store.recordAudit({
            actor,
            actorTokenId,
            action: "deploy_app_failed",
            targetSlug: slug,
            summary: `Deploy failed for "${slug}": ${errMessage}`,
            riskLevel: "high",
          });
          await this.admissionController?.releaseAfterFailure(admissionHoldId, {
            slug,
            existedBefore: existing !== null,
            detail: `Deploy failed for "${slug}".`,
          });
          throw err;
        } finally {
          releaseLock();
        }
      };

      backgroundStarted = true;
      const pipelinePromise = runPipeline();
      // Attach a catch handler so background failures never trigger unhandledRejection
      pipelinePromise.catch(() => {});

      const waitMs = options?.waitMs ?? 0;
      const raced = await raceWithGrace(pipelinePromise, waitMs).catch((err) => {
        if (options?.throwOnImmediateFailure) {
          throw err;
        }
        return {
          settled: true as const,
          failedDeployment: this.store.getDeployment(deployment.id)!,
        };
      });

      if (raced.settled) {
        if ("failedDeployment" in raced) {
          return {
            done: true,
            deployment: raced.failedDeployment,
            app: this.store.getApp(slug),
            missingEnvKeys: this.getMissingEnvKeys(slug),
          };
        }
        return {
          done: true,
          deployment: raced.value.deployment,
          app: raced.value.app,
          readinessAttempts: raced.value.readinessAttempts,
          missingEnvKeys: this.getMissingEnvKeys(slug),
        };
      }

      return {
        done: false,
        deployment: this.store.getDeployment(deployment.id) ?? deployment,
        app: this.store.getApp(slug),
        missingEnvKeys: [],
      };
    } finally {
      if (!backgroundStarted) {
        try {
          if (options?.deleteAppOnPreDispatchFailure) {
            this.store.deleteApp(slug);
          }
          if (admissionHoldId && this.admissionController) {
            await this.admissionController.releaseAfterFailure(admissionHoldId, {
              slug,
              existedBefore: !options?.deleteAppOnPreDispatchFailure,
              detail: "Released unstarted deploy hold before pipeline dispatch.",
            });
          }
        } catch {
          // Preserve original setup error and guarantee slug lock release below.
        } finally {
          releaseLock();
        }
      }
    }
  }

  async deployApp(
    rawInput: DeployAppInput,
    actor: Actor,
    actorTokenId?: string | null,
    options?: {
      preAcquiredAdmissionHoldId?: string | null;
      deleteAppOnPreDispatchFailure?: boolean;
      buildMemoryLimitMb?: number | null;
      ownerApproved?: boolean;
    },
  ): Promise<{
    app: AppRecord;
    deployment: DeploymentRecord;
    readinessAttempts: number;
    missingEnvKeys: string[];
  }> {
    const res = await this.startDeployApp(rawInput, actor, {
      actorTokenId: actorTokenId ?? null,
      waitMs:
        (Math.max(this.buildTimeoutSeconds, this.templateBuildTimeoutSeconds) +
          Math.max(this.readinessTimeoutSeconds, TEMPLATE_READINESS_TIMEOUT_SECONDS) +
          60) *
        1000,
      throwOnImmediateFailure: true,
      ...(options?.preAcquiredAdmissionHoldId
        ? { preAcquiredAdmissionHoldId: options.preAcquiredAdmissionHoldId }
        : {}),
      ...(options?.deleteAppOnPreDispatchFailure
        ? { deleteAppOnPreDispatchFailure: true }
        : {}),
      ...(options?.ownerApproved ? { ownerApproved: true } : {}),
      ...(typeof options?.buildMemoryLimitMb === "number"
        ? { buildMemoryLimitMb: options.buildMemoryLimitMb }
        : {}),
    });
    if (!res.app) {
      throw new RuntimeBridgeError(
        500,
        res.deployment.error ?? "Deployment did not produce an app record.",
      );
    }
    return {
      app: res.app,
      deployment: res.deployment,
      readinessAttempts: res.readinessAttempts ?? 1,
      missingEnvKeys: res.missingEnvKeys,
    };
  }

  async startRebuildApp(
    slugRaw: string,
    actor: Actor,
    options?: {
      actorTokenId?: string | null;
      waitMs?: number;
      throwOnImmediateFailure?: boolean;
      branchOverride?: string;
      restoreOnFailure?: boolean;
    },
  ): Promise<StartDeploymentResult> {
    const slug = validateAppSlug(slugRaw);
    const existing = this.store.getApp(slug);
    if (!existing) {
      throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    }
    const actorTokenId = options?.actorTokenId ?? null;

    const releaseLock = this.acquireSlugLock(slug);
    let backgroundStarted = false;
    let admissionHoldId: string | null = null;
    try {
      let safeRepo: string | null = null;
      let gitCandidates: GitAuthCandidate[] = [{ id: null, token: null }];
      if (existing.sourceType === "git") {
        if (!existing.gitRepoUrl) {
          throw new RuntimeBridgeError(
            400,
            `Git app "${slug}" is missing gitRepoUrl.`,
          );
        }
        safeRepo = await validateGitRepoUrl(
          existing.gitRepoUrl,
          this.lookupFn ? { lookupFn: this.lookupFn } : undefined,
        );
        gitCandidates = this.buildGitAuthCandidates(safeRepo, {
          storedCredentialId: existing.gitCredentialId,
        });
      }

      const targetBranch = options?.branchOverride ?? (await rebuildBranch(existing, this.bridge));

      const rebuildPreviewParent = existing.previewOfSlug
        ? this.store.getApp(existing.previewOfSlug)
        : null;
      const effectiveRebuildMemoryMb = Math.max(
        existing.memoryLimitMb,
        rebuildPreviewParent?.memoryLimitMb ?? 0,
      );

      if (this.admissionController?.isEnforced()) {
        const acquired = await this.admissionController.acquireAdmission({
          slug,
          action: "rebuild",
          sourceType: existing.sourceType,
          // During a Git rebuild the existing container stays running while the builder runs,
          // so the builder's full CPU and RAM budgets are additive on top of committed runtime limits.
          additionalCpuMcpu:
            existing.sourceType === "git"
              ? parseCpuLimitToMcpu(existing.cpuLimit)
              : 0,
          additionalMemoryMb:
            existing.sourceType === "git" ? effectiveRebuildMemoryMb : 0,
          diskRequirements: [
            { role: "docker", peakGrowthMb: 512, peakInodes: 2_000 },
            ...(existing.sourceType === "git"
              ? [{ role: "tmp" as const, peakGrowthMb: 256, peakInodes: 1_500 }]
              : []),
          ],
          requiresHeavyWork: existing.sourceType === "git",
        });
        admissionHoldId = acquired.hold?.id ?? null;
      }

      // A manual rebuild supersedes any stale delayed webhook capacity retry for this app.
      if (actor !== "system") {
        this.clearWebhookRetryState(slug);
      }

      const deployment = this.store.createDeployment({
        slug,
        action: "rebuild_app",
        actor,
        actorTokenId,
        sourceType: existing.sourceType,
        gitRepoUrl: safeRepo ?? existing.gitRepoUrl,
        gitBranch: targetBranch,
        domain: existing.domain,
        phaseDetail:
          existing.sourceType === "git"
            ? "Queued GitHub rebuild..."
            : "Queued container rebuild...",
      });

      if (admissionHoldId && this.admissionController) {
        try {
          await this.admissionController.dispatchHoldWithPressureRecheck(
            admissionHoldId,
            deployment.id,
            {
              committedInRegistry: false,
            },
          );
        } catch (dispatchErr) {
          const dispatchMessage =
            dispatchErr instanceof Error
              ? redactSecrets(dispatchErr.message)
              : "Capacity admission recheck blocked rebuild dispatch.";
          this.store.updateDeployment(deployment.id, {
            status: "failed",
            phaseDetail: "Rebuild blocked before launch.",
            error: dispatchMessage,
            finishedAt: new Date().toISOString(),
          });
          throw dispatchErr;
        }
      }

      const priorCommitSha = existing.lastCommitSha ?? null;
      const priorImage = existing.image ?? null;
      const previousMode: "preserve" | "save" =
        existing.status === "error" && existing.rollbackAvailable
          ? "preserve"
          : "save";
      const runPipeline = async (): Promise<{
        app: AppRecord;
        deployment: DeploymentRecord;
      }> => {
        let buildLogs: string[] = [];
        let buildSavedPreviousImage = false;
        let rewroteBlueprint = false;
        try {
          const currentEnv = this.store.getAppEnvMapForRuntime(slug);
          const userEnv = { ...currentEnv };
          delete userEnv.APP_SLUG;
          delete userEnv.APP_PORT;

          if (existing.sourceType === "git" && safeRepo) {
            this.store.updateAppStatus(slug, "building");
            this.store.updateDeployment(deployment.id, {
              status: "building",
              phaseDetail: existing.gitCredentialId
                ? "Re-cloning private GitHub repository and rebuilding image..."
                : "Re-cloning GitHub repository and rebuilding image...",
            });
            const buildArgs = extractBuildArgsOr400(
              this.store.getAppPublicEnvMapForBuild(slug),
              existing.companions,
            );
            const { value: buildRes, usedCredentialId } =
              await this.runGitWithCandidates(
                safeRepo,
                gitCandidates,
                (candidate) =>
                  this.bridge.buildGitImage({
                    slug,
                    gitRepoUrl: safeRepo,
                    gitBranch: targetBranch,
                    dockerfilePath: existing.dockerfilePath,
                    ...(candidate.token ? { gitToken: candidate.token } : {}),
                    allowAutoDetect:
                      existing.dockerfilePath === "Dockerfile" ||
                      existing.dockerfilePath === "auto",
                    timeoutSeconds: this.buildTimeoutFor(
                      existing.runtimeOptions,
                    ),
                    previousMode,
                    ...previousRuntimeOf(this.store, existing, safeRepo),
                    ...(admissionHoldId
                      ? {
                          memoryLimitMb: effectiveRebuildMemoryMb,
                          cpuLimit: existing.cpuLimit,
                        }
                      : {}),
                    ...(Object.keys(buildArgs).length > 0 ? { buildArgs } : {}),
                  }),
              );
            buildLogs = buildRes.buildLogTail;
            buildSavedPreviousImage = Boolean(buildRes.previousImageSaved);
            this.store.updateAppBuildMetadata(slug, {
              lastCommitSha: buildRes.commitSha ?? null,
              detectedRuntime:
                buildRes.detectedRuntime ?? existing.detectedRuntime,
              ...(buildRes.envExampleKeys
                ? { envExampleKeys: buildRes.envExampleKeys }
                : {}),
              gitCredentialId: usedCredentialId,
            });
            if (previousMode === "save" && buildRes.previousImageSaved) {
              this.store.updateAppRollbackState(slug, {
                previousCommitSha: priorCommitSha,
                previousImage: priorImage,
                rollbackAvailable: true,
              });
            }
            this.store.updateDeployment(deployment.id, {
              status: "starting",
              commitSha: buildRes.commitSha ?? null,
              detectedRuntime: buildRes.detectedRuntime ?? existing.detectedRuntime,
              usedAutoDockerfile: Boolean(buildRes.usedAutoDockerfile),
              buildLogs,
              phaseDetail: "Rebuild succeeded. Restarting Locked Apartment container...",
            });
          } else {
            this.store.updateDeployment(deployment.id, {
              status: "starting",
              phaseDetail: "Restarting Locked Apartment container...",
            });
          }

          const blueprint = generateApartmentBlueprint({
            slug,
            sourceType: existing.sourceType,
            image: existing.sourceType === "image" ? existing.image : null,
            gitRepoUrl: existing.gitRepoUrl,
            gitBranch: targetBranch,
            dockerfilePath: existing.dockerfilePath,
            internalPort: existing.internalPort,
            probeHttp: existing.probeHttp,
            probePath: existing.probePath,
            cpuLimit: existing.cpuLimit,
            memoryLimitMb: existing.memoryLimitMb,
            companions: existing.companions,
            envVars: userEnv,
            ...blueprintRuntimeFields(existing.runtimeOptions),
            companionSecrets: {
              ...(currentEnv.POSTGRES_PASSWORD
                ? { postgresPassword: currentEnv.POSTGRES_PASSWORD }
                : {}),
              ...(currentEnv.REDIS_PASSWORD
                ? { redisPassword: currentEnv.REDIS_PASSWORD }
                : {}),
            },
          });
          writeApartmentBlueprint(this.appsRoot, blueprint);
          rewroteBlueprint = true;

          await this.bridge.lifecycle(slug, "start");

          this.store.updateDeployment(deployment.id, {
            status: "verifying",
            phaseDetail: `Checking app health on internal port ${existing.internalPort}...`,
          });

          const readiness = await this.bridge.waitForReadiness(slug, {
            internalPort: existing.internalPort,
            probeHttp: existing.probeHttp,
            probePath: existing.probePath,
            timeoutSeconds: this.readinessTimeoutFor(
              existing.runtimeOptions,
              this.store.getApp(slug)?.detectedRuntime,
            ),
            pollIntervalMs: this.readinessPollIntervalMs,
          });
          if (!readiness.ready) {
            throw new RuntimeBridgeError(
              502,
              readiness.reason ??
                `App "${slug}" failed readiness after rebuild.`,
            );
          }

          if (targetBranch && targetBranch !== existing.gitBranch) {
            this.store.updateAppGitBranch(slug, targetBranch);
          }
          this.onAppStarted?.(slug);
          const updated = this.store.updateAppStatus(slug, "running")!;
          const versionNote = await this.templateVersionNote(
            slug,
            existing.runtimeOptions,
          );
          const succeededDeployment = this.store.updateDeployment(deployment.id, {
            status: "succeeded",
            phaseDetail: `${
              updated.domain
                ? `Rebuild live at https://${updated.domain}`
                : "Rebuild finished and app is healthy."
            }${versionNote}`,
            buildLogs,
            error: null,
          })!;
          this.store.recordAudit({
            actor,
            actorTokenId,
            action: "rebuild_app",
            targetSlug: slug,
            summary: `Rebuilt and restarted app "${slug}"`,
            riskLevel: "medium",
          });
          this.admissionController?.settleAfterSuccess(
            admissionHoldId,
            `Settled rebuild for "${slug}".`,
          );
          return { app: updated, deployment: succeededDeployment };
        } catch (err) {
          const errLogs =
            err instanceof RuntimeBridgeError && err.buildLogTail.length > 0
              ? err.buildLogTail
              : buildLogs;
          const errMessage = redactSecrets(
            err instanceof Error ? err.message : String(err),
          );
          let restoredPriorWorkload = false;
          if (options?.restoreOnFailure) {
            try {
              if (rewroteBlueprint) {
                const priorEnv = this.store.getAppEnvMapForRuntime(slug);
                const priorUserEnv = { ...priorEnv };
                delete priorUserEnv.APP_SLUG;
                delete priorUserEnv.APP_PORT;
                const priorBlueprint = generateApartmentBlueprint({
                  slug,
                  sourceType: existing.sourceType,
                  image:
                    existing.sourceType === "image" ? existing.image : null,
                  gitRepoUrl: existing.gitRepoUrl,
                  gitBranch: existing.gitBranch,
                  dockerfilePath: existing.dockerfilePath,
                  internalPort: existing.internalPort,
                  probeHttp: existing.probeHttp,
                  probePath: existing.probePath,
                  cpuLimit: existing.cpuLimit,
                  memoryLimitMb: existing.memoryLimitMb,
                  companions: existing.companions,
                  envVars: priorUserEnv,
                  ...blueprintRuntimeFields(existing.runtimeOptions),
                  companionSecrets: {
                    ...(priorEnv.POSTGRES_PASSWORD
                      ? { postgresPassword: priorEnv.POSTGRES_PASSWORD }
                      : {}),
                    ...(priorEnv.REDIS_PASSWORD
                      ? { redisPassword: priorEnv.REDIS_PASSWORD }
                      : {}),
                  },
                });
                writeApartmentBlueprint(this.appsRoot, priorBlueprint);
              }
              if (buildSavedPreviousImage && this.bridge.rollbackApp) {
                await this.bridge.rollbackApp(slug);
                if (existing.status === "running") {
                  await this.bridge.lifecycle(slug, "start");
                }
                restoredPriorWorkload = true;
              } else if (!rewroteBlueprint && existing.status === "running") {
                restoredPriorWorkload = true;
              }
              this.store.updateAppBuildMetadata(slug, {
                lastCommitSha: priorCommitSha,
                detectedRuntime: existing.detectedRuntime,
                gitCredentialId: existing.gitCredentialId,
              });
            } catch {
              restoredPriorWorkload = false;
            }
          }
          this.store.updateAppStatus(
            slug,
            restoredPriorWorkload ? existing.status : "error",
          );
          const failedDeployment = this.store.updateDeployment(deployment.id, {
            status: "failed",
            phaseDetail: "Rebuild failed.",
            buildLogs: errLogs,
            error: errMessage,
          });
          this.notifier?.notifyDeployFailed(
            slug,
            failedDeployment ?? deployment,
            errMessage,
          );
          this.store.recordAudit({
            actor,
            actorTokenId,
            action: "rebuild_app_failed",
            targetSlug: slug,
            summary: `Rebuild failed for "${slug}": ${errMessage}`,
            riskLevel: "high",
          });
          await this.admissionController?.releaseAfterFailure(admissionHoldId, {
            slug,
            existedBefore: true,
            detail: `Rebuild failed for "${slug}".`,
          });
          throw err;
        } finally {
          releaseLock();
        }
      };

      backgroundStarted = true;
      const pipelinePromise = runPipeline();
      pipelinePromise.catch(() => {});

      const waitMs = options?.waitMs ?? 0;
      const raced = await raceWithGrace(pipelinePromise, waitMs).catch((err) => {
        if (options?.throwOnImmediateFailure) {
          throw err;
        }
        return {
          settled: true as const,
          failedDeployment: this.store.getDeployment(deployment.id)!,
        };
      });

      if (raced.settled) {
        if ("failedDeployment" in raced) {
          return {
            done: true,
            deployment: raced.failedDeployment,
            app: this.store.getApp(slug),
            missingEnvKeys: this.getMissingEnvKeys(slug),
          };
        }
        return {
          done: true,
          deployment: raced.value.deployment,
          app: raced.value.app,
          missingEnvKeys: this.getMissingEnvKeys(slug),
        };
      }

      return {
        done: false,
        deployment: this.store.getDeployment(deployment.id) ?? deployment,
        app: this.store.getApp(slug),
        missingEnvKeys: [],
      };
    } finally {
      if (!backgroundStarted) {
        try {
          if (admissionHoldId && this.admissionController) {
            await this.admissionController.releaseAfterFailure(admissionHoldId, {
              slug,
              existedBefore: true,
              detail: "Released unstarted rebuild hold before pipeline dispatch.",
            });
          }
        } catch {
          // Preserve original setup error and guarantee slug lock release below.
        } finally {
          releaseLock();
        }
      }
    }
  }

  async rebuildApp(
    slugRaw: string,
    actor: Actor,
    actorTokenId?: string | null,
    options?: {
      branchOverride?: string;
      restoreOnFailure?: boolean;
    },
  ): Promise<AppRecord> {
    const res = await this.startRebuildApp(slugRaw, actor, {
      actorTokenId: actorTokenId ?? null,
      waitMs:
        (Math.max(this.buildTimeoutSeconds, this.templateBuildTimeoutSeconds) +
          Math.max(this.readinessTimeoutSeconds, TEMPLATE_READINESS_TIMEOUT_SECONDS) +
          60) *
        1000,
      throwOnImmediateFailure: true,
      ...(options?.branchOverride !== undefined
        ? { branchOverride: options.branchOverride }
        : {}),
      ...(options?.restoreOnFailure !== undefined
        ? { restoreOnFailure: options.restoreOnFailure }
        : {}),
    });
    if (!res.app) {
      throw new RuntimeBridgeError(
        500,
        res.deployment.error ?? `Rebuild failed for "${slugRaw}".`,
      );
    }
    return res.app;
  }

  async updateAppEnv(
    slugRaw: string,
    rawInput: UpdateAppEnvInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<AppRecord> {
    const slug = validateAppSlug(slugRaw);
    const input = UpdateAppEnvInputSchema.parse(rawInput);
    const existing = this.store.getApp(slug);
    if (!existing) {
      throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    }
    if (actor === "agent") {
      assertAgentLeavesTemplateSecrets(existing, [
        ...input.vars.map((v) => v.key),
        ...input.deleteKeys,
      ]);
    }

    return this.withSlugLock(slug, async () => {
      // Compute the candidate merged env map and validate the full 64 KiB .env
      // size & key rules BEFORE mutating SQLite or writing any file on disk!
      const currentEnv = this.store.getAppEnvMapForRuntime(slug);
      const candidateEnv: Record<string, string> = { ...currentEnv };
      const validatedDeleteKeys = input.deleteKeys.map((k) => validateEnvKey(k));
      for (const delKey of validatedDeleteKeys) {
        delete candidateEnv[delKey];
      }
      const validatedVars = input.vars.map((v) => ({
        key: validateEnvKey(v.key),
        value: v.value,
        ...(v.isSecret !== undefined ? { isSecret: v.isSecret } : {}),
      }));
      for (const item of validatedVars) {
        candidateEnv[item.key] = item.value;
      }

      const userEnv = { ...candidateEnv };
      delete userEnv.APP_SLUG;
      delete userEnv.APP_PORT;

      const touchesPublicBuildVars = validatedVars.some(
        (v) => isBuildTimePublicEnvKey(v.key) && v.isSecret !== true,
      );
      if (existing.sourceType === "git" && touchesPublicBuildVars) {
        // Validate non-secret public build-time env vars when this edit modifies them so
        // multiline/oversized public values fail clearly on save without blocking unrelated
        // runtime-only edits on upgraded apps.
        const candidatePublicBuildEnv: Record<string, string> = {
          ...this.store.getAppPublicEnvMapForBuild(slug),
        };
        for (const delKey of validatedDeleteKeys) {
          delete candidatePublicBuildEnv[delKey];
        }
        for (const item of validatedVars) {
          if (item.isSecret === true) {
            delete candidatePublicBuildEnv[item.key];
          } else {
            candidatePublicBuildEnv[item.key] = item.value;
          }
        }
        extractBuildArgsOr400(candidatePublicBuildEnv, existing.companions);
      }

      const blueprint = generateApartmentBlueprint({
        slug,
        sourceType: existing.sourceType,
        image: existing.sourceType === "image" ? existing.image : null,
        gitRepoUrl: existing.gitRepoUrl,
        gitBranch: existing.gitBranch,
        dockerfilePath: existing.dockerfilePath,
        internalPort: existing.internalPort,
        probeHttp: existing.probeHttp,
        probePath: existing.probePath,
        cpuLimit: existing.cpuLimit,
        memoryLimitMb: existing.memoryLimitMb,
        companions: existing.companions,
        envVars: userEnv,
        ...blueprintRuntimeFields(existing.runtimeOptions),
        companionSecrets: {
          ...(candidateEnv.POSTGRES_PASSWORD
            ? { postgresPassword: candidateEnv.POSTGRES_PASSWORD }
            : {}),
          ...(candidateEnv.REDIS_PASSWORD
            ? { redisPassword: candidateEnv.REDIS_PASSWORD }
            : {}),
        },
      });

      // Snapshot existing blueprint files so a failed write/apply rolls back cleanly
      // and NEVER commits broken changes to SQLite.
      const appDir = resolveScopedAppDir(this.appsRoot, slug);
      const filesBefore = snapshotBlueprintFiles(appDir, {
        files: ["docker-compose.yml", ".env"],
      });

      try {
        writeApartmentBlueprint(this.appsRoot, blueprint);
        if (existing.status === "running") {
          await this.bridge.lifecycle(slug, "start");
        }
      } catch (err) {
        try {
          filesBefore.restore();
        } catch {
          // Best-effort restore on failure
        }
        throw err;
      }

      // Apply succeeded — now commit env updates to SQLite.
      for (const delKey of validatedDeleteKeys) {
        this.store.deleteAppEnvVar(slug, delKey);
      }
      if (validatedVars.length > 0) {
        this.store.setAppEnvVars(slug, validatedVars);
        this.store.pruneFulfilledEnvRequestKeys(
          slug,
          validatedVars.map((v) => v.key),
        );
      }

      const changedKeys = [
        ...validatedVars.map((v) => v.key),
        ...validatedDeleteKeys.map((k) => `-${k}`),
      ];
      this.store.recordAudit({
        actor,
        actorTokenId: actorTokenId ?? null,
        action: "update_env",
        targetSlug: slug,
        summary: `Updated environment settings for "${slug}" (${changedKeys.join(", ") || "no changes"})`,
        riskLevel: "medium",
      });

      return this.store.getApp(slug)!;
    });
  }

  async setAppEnvVisibility(
    slugRaw: string,
    keyRaw: string,
    isSecret: boolean,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<{
    app: AppRecord;
    needsRebuild: boolean;
    changedBuildTimeKeys: string[];
  }> {
    const slug = validateAppSlug(slugRaw);
    const key = validateEnvKey(keyRaw);
    const existing = this.store.getApp(slug);
    if (!existing) {
      throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    }

    return this.withSlugLock(slug, async () => {
      const current = this.store.getApp(slug);
      if (!current) {
        throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
      }
      const runtimeEnv = this.store.getAppEnvMapForRuntime(slug);
      if (!Object.prototype.hasOwnProperty.call(runtimeEnv, key)) {
        throw new RuntimeBridgeError(404, `Setting "${key}" not found.`);
      }

      const isBuildTime = isBuildTimePublicEnvKey(key);
      if (!isSecret && isBuildTime && current.sourceType === "git") {
        const companionCredKeys = getCompanionCredentialKeys(current.companions);
        if (companionCredKeys.has(key)) {
          throw new RuntimeBridgeError(
            400,
            `Setting "${key}" holds companion database credentials and cannot be included in frontend builds.`,
          );
        }
        const prospectivePublicBuildEnv: Record<string, string> = {
          ...this.store.getAppPublicEnvMapForBuild(slug),
          [key]: runtimeEnv[key]!,
        };
        extractBuildArgsOr400(prospectivePublicBuildEnv, current.companions);
      }

      const updated = this.store.setAppEnvVarSecretFlag(slug, key, isSecret);
      if (!updated) {
        throw new RuntimeBridgeError(404, `Setting "${key}" not found.`);
      }
      this.store.recordAudit({
        actor,
        actorTokenId: actorTokenId ?? null,
        action: "update_env_visibility",
        targetSlug: slug,
        summary: `Marked environment setting "${key}" as ${isSecret ? "secret" : "public"} for "${slug}"`,
        riskLevel: "low",
      });
      const changedBuildTimeKeys = isBuildTime ? [key] : [];
      const needsRebuild = current.sourceType === "git" && isBuildTime;
      return { app: current, needsRebuild, changedBuildTimeKeys };
    });
  }

  async updateAppSettings(
    slugRaw: string,
    rawInput: UpdateAppSettingsInput,
    actor: Actor,
    actorTokenId?: string | null,
    options?: { ownerApproved?: boolean },
  ): Promise<{ app: AppRecord; needsRebuild: boolean; needsStart: boolean }> {
    const slug = validateAppSlug(slugRaw);
    const { sleepAfterHours, ...input } = UpdateAppSettingsInputSchema.parse(rawInput);
    const existing = this.store.getApp(slug);
    if (!existing) {
      throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    }

    if (sleepAfterHours !== undefined) {
      this.sleeping.assertAllowed(existing, sleepAfterHours);
      // The other fields first: when they are refused, sleeping must not have changed either.
      const hasMore = Object.values(input).some((value) => value !== undefined);
      const rest = hasMore
        ? await this.updateAppSettings(slug, input, actor, actorTokenId, options)
        : { needsRebuild: false, needsStart: false };
      const app = await this.sleeping.setAfterHours(slug, sleepAfterHours);
      if (sleepAfterHours !== (existing.sleep?.afterHours ?? null)) {
        this.store.recordAudit({
          actor,
          actorTokenId: actorTokenId ?? null,
          action: "update_app_settings",
          targetSlug: slug,
          summary: sleepAfterHours
            ? `"${slug}" now falls asleep after ${sleepAfterHours} hour(s) without visitors`
            : `"${slug}" no longer falls asleep`,
          riskLevel: "low",
        });
      }
      return { ...rest, app };
    }

    return this.withSlugLock(slug, async () => {
      const current = this.store.getApp(slug);
      if (!current) {
        throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
      }

      if (current.sourceType === "git" && input.image !== undefined) {
        throw new RuntimeBridgeError(
          400,
          "Cannot set a Docker image on a GitHub-built app.",
        );
      }
      if (
        current.sourceType === "image" &&
        (input.gitBranch !== undefined ||
          input.dockerfilePath !== undefined ||
          input.gitCredentialId !== undefined)
      ) {
        throw new RuntimeBridgeError(
          400,
          "Git branch, Dockerfile path, and GitHub credentials only apply to GitHub apps.",
        );
      }

      const templateConflict = templateSettingsConflict(current, input);
      if (templateConflict) {
        throw new RuntimeBridgeError(400, templateConflict);
      }

      const nextName = input.name ?? current.name;
      const nextCpuLimit = input.cpuLimit ?? current.cpuLimit;
      const nextMemoryLimitMb = input.memoryLimitMb ?? current.memoryLimitMb;
      const nextInternalPort = input.internalPort ?? current.internalPort;
      const nextProbeHttp = input.probeHttp ?? current.probeHttp;
      const nextProbePath = input.probePath ?? current.probePath;
      const nextImage =
        current.sourceType === "image"
          ? (input.image?.trim() || current.image)
          : current.image;
      if (current.sourceType === "image" && nextImage && nextImage !== current.image) {
        if (!options?.ownerApproved) {
          assertSafeFirstVisitorLaunch({ image: nextImage }, current, current.domain, actor);
        }
        if (actor === "agent" && !options?.ownerApproved) {
          const firstPub = firstPublicationAdminTemplate(
            current,
            null,
            current.domain,
            nextImage,
          );
          if (firstPub && !(await hasConfirmedHostPassword(this.bridge, slug))) {
            throw new RuntimeBridgeError(
              403,
              `${firstPub.name} lets the first visitor create the administrator account. The server owner must approve publishing it or add an app password gate first.`,
            );
          }
        }
      }
      const nextGitBranch =
        current.sourceType === "git"
          ? input.gitBranch === undefined
            ? current.gitBranch
            : input.gitBranch
              ? validateGitBranch(input.gitBranch)
              : null
          : null;
      const nextDockerfilePath =
        current.sourceType === "git"
          ? input.dockerfilePath === undefined
            ? current.dockerfilePath
            : input.dockerfilePath === "auto"
              ? "auto"
              : validateDockerfilePath(input.dockerfilePath)
          : current.dockerfilePath;

      let nextGitCredentialId = current.gitCredentialId;
      if (current.sourceType === "git" && input.gitCredentialId !== undefined) {
        const cleaned = input.gitCredentialId?.trim() || null;
        if (cleaned && !this.store.getGitCredential(cleaned)) {
          throw new RuntimeBridgeError(
            404,
            `GitHub access token "${cleaned}" was not found.`,
          );
        }
        nextGitCredentialId = cleaned;
      }

      const nextCompanions = input.companions ?? current.companions;
      assertSafeNewCompanionEnvKeys(nextCompanions, current.companions);
      let nextRuntimeOptions: AppRuntimeOptions;
      try {
        nextRuntimeOptions = normalizeAppRuntimeOptions({
          ...current.runtimeOptions,
          ...(input.pidsLimit !== undefined ? { pidsLimit: input.pidsLimit } : {}),
          ...(input.shmSizeMb !== undefined ? { shmSizeMb: input.shmSizeMb } : {}),
          ...(input.gpu !== undefined ? { gpu: input.gpu } : {}),
        });
      } catch (err) {
        throw new RuntimeBridgeError(
          400,
          err instanceof Error ? err.message : String(err),
        );
      }
      if (nextRuntimeOptions.gpu && !current.runtimeOptions.gpu) {
        await this.assertHostGpuAvailable();
      }
      const currentEnv = this.store.getAppEnvMapForRuntime(slug);
      const userEnv = { ...currentEnv };
      delete userEnv.APP_SLUG;
      delete userEnv.APP_PORT;
      if (
        nextInternalPort !== current.internalPort &&
        userEnv.PORT === String(current.internalPort)
      ) {
        userEnv.PORT = String(nextInternalPort);
      }

      const blueprint = generateApartmentBlueprint({
        slug,
        sourceType: current.sourceType,
        image: current.sourceType === "image" ? nextImage : null,
        gitRepoUrl: current.gitRepoUrl,
        gitBranch: nextGitBranch,
        dockerfilePath: nextDockerfilePath,
        internalPort: nextInternalPort,
        probeHttp: nextProbeHttp,
        probePath: nextProbePath,
        cpuLimit: nextCpuLimit,
        memoryLimitMb: nextMemoryLimitMb,
        companions: nextCompanions,
        envVars: userEnv,
        ...blueprintRuntimeFields(nextRuntimeOptions),
        companionSecrets: {
          ...(currentEnv.POSTGRES_PASSWORD
            ? { postgresPassword: currentEnv.POSTGRES_PASSWORD }
            : {}),
          ...(currentEnv.REDIS_PASSWORD
            ? { redisPassword: currentEnv.REDIS_PASSWORD }
            : {}),
        },
      });

      const appDir = resolveScopedAppDir(this.appsRoot, slug);
      const filesBefore = snapshotBlueprintFiles(appDir);

      // Compute the change flags before any Docker calls so metadata-only
      // updates (rename, branch change, etc.) can skip them entirely.
      const runtimeSpecChanged =
        nextImage !== current.image ||
        nextInternalPort !== current.internalPort ||
        nextCpuLimit !== current.cpuLimit ||
        nextMemoryLimitMb !== current.memoryLimitMb ||
        JSON.stringify(nextCompanions) !== JSON.stringify(current.companions) ||
        JSON.stringify(nextRuntimeOptions) !==
          JSON.stringify(current.runtimeOptions);
      const probeChanged =
        nextProbeHttp !== current.probeHttp ||
        nextProbePath !== current.probePath;
      const metadataOnlyUpdate =
        !runtimeSpecChanged && !probeChanged && nextInternalPort === current.internalPort;

      let hasRunningContainer = false;
      if (
        !metadataOnlyUpdate &&
        (current.status === "running" || current.status === "error")
      ) {
        try {
          const live = await this.bridge.inspectWorkload(slug, {
            probeHttp: false,
          });
          const expectedAppContainerName = `vpsagent-app-${slug}`;
          const appContainer = live.containers.find(
            (ct) => ct.name === expectedAppContainerName,
          );
          hasRunningContainer = appContainer
            ? appContainer.running ||
              appContainer.state.trim().toLowerCase() === "running"
            : live.containers.some(
                (ct) =>
                  ct.running || ct.state.trim().toLowerCase() === "running",
              );
        } catch {
          hasRunningContainer = current.status === "running";
        }
      }

      let settingsHoldId: string | null = null;
      if (this.admissionController?.isEnforced() && runtimeSpecChanged) {
        const nextResolved = resolveWorkloadRequirements({
          sourceType: current.sourceType,
          template: nextRuntimeOptions.template,
          cpuLimit: nextCpuLimit,
          memoryLimitMb: nextMemoryLimitMb,
          shmSizeMb: nextRuntimeOptions.shmSizeMb,
          companions: nextCompanions,
          gitBuildBounded: true,
          diskRequirements: [],
        });
        const delta = computeUpdateDeltaRequirements(current, nextResolved, {
          overlapDuringUpdate: false,
        });
        if (delta.additionalCpuMcpu > 0 || delta.additionalMemoryMb > 0) {
          const acquired = await this.admissionController.acquireAdmission({
            slug,
            action: "settings_increase",
            additionalCpuMcpu: delta.additionalCpuMcpu,
            additionalMemoryMb: delta.additionalMemoryMb,
            diskRequirements: [],
            requiresHeavyWork: false,
          });
          settingsHoldId = acquired.hold?.id ?? null;
          if (settingsHoldId) {
            await this.admissionController.dispatchHoldWithPressureRecheck(
              settingsHoldId,
              null,
            );
          }
        }
      }

      let lifecycleApplied = false;
      let nextStatus = current.status;
      try {
        writeApartmentBlueprint(this.appsRoot, blueprint);
        if (hasRunningContainer) {
          if (runtimeSpecChanged || (nextProbeHttp && probeChanged)) {
            const lifeRes = await this.bridge.lifecycle(slug, "start");
            lifecycleApplied = true;
            nextStatus = lifeRes.status;
          } else if (!metadataOnlyUpdate) {
            const statusRes = await this.bridge.lifecycle(slug, "status");
            nextStatus = statusRes.status;
          }
        }
        if (current.domain && nextInternalPort !== current.internalPort) {
          await routeApp(this.store, this.bridge, {
            slug,
            domain: current.domain,
            extraDomains: current.extraDomains,
            internalPort: nextInternalPort,
          });
        }

        const envToStore: Array<{ key: string; value: string }> = [];
        for (const [k, v] of Object.entries(blueprint.envVars)) {
          if (currentEnv[k] !== v) {
            envToStore.push({ key: k, value: v });
          }
        }
        if (envToStore.length > 0) {
          this.store.setAppEnvVars(slug, envToStore);
        }

        this.store.upsertApp({
          slug,
          name: nextName,
          sourceType: current.sourceType,
          image: blueprint.imageRef,
          gitRepoUrl: current.gitRepoUrl,
          gitBranch: nextGitBranch,
          dockerfilePath: nextDockerfilePath,
          domain: current.domain,
          folderPath: current.folderPath,
          internalPort: nextInternalPort,
          probeHttp: nextProbeHttp,
          probePath: nextProbePath,
          status: nextStatus,
          cpuLimit: nextCpuLimit,
          memoryLimitMb: nextMemoryLimitMb,
          companions: blueprint.companions,
          gitCredentialId: nextGitCredentialId,
          runtimeOptions: nextRuntimeOptions,
        });
      } catch (err) {
        let rollbackSucceeded = true;
        try {
          filesBefore.restore();
          if (lifecycleApplied) {
            await this.bridge.lifecycle(slug, "start");
          }
        } catch {
          rollbackSucceeded = false;
        }
        try {
          if (rollbackSucceeded) {
            await this.admissionController?.releaseAfterFailure(settingsHoldId, {
              slug,
              existedBefore: true,
              detail: `Released settings update hold for "${slug}" after failure and rollback.`,
            });
          } else {
            this.admissionController?.markHoldUncertain(
              settingsHoldId,
              `Settings rollback failed for "${slug}"; retaining hold conservatively.`,
            );
          }
        } catch {
          // Preserve original update error.
        }
        throw err;
      }
      this.admissionController?.settleAfterSuccess(
        settingsHoldId,
        `Settled settings update for "${slug}".`,
      );
      if (nextStatus === "running") {
        this.onAppStarted?.(slug);
      }

      if (
        current.sourceType === "image" &&
        current.image &&
        current.image !== blueprint.imageRef
      ) {
        this.store.updateAppRollbackState(slug, {
          previousImage: current.image,
          rollbackAvailable: true,
        });
      }

      const needsRebuild =
        current.sourceType === "git" &&
        (nextGitBranch !== current.gitBranch ||
          nextDockerfilePath !== current.dockerfilePath ||
          nextGitCredentialId !== current.gitCredentialId);
      const needsStart =
        !hasRunningContainer &&
        // Waking uses the new settings.
        !isAsleep(current) &&
        (runtimeSpecChanged || probeChanged);

      this.store.recordAudit({
        actor,
        actorTokenId: actorTokenId ?? null,
        action: "update_app_settings",
        targetSlug: slug,
        summary: `Updated app settings for "${slug}" (${nextCpuLimit} CPU, ${nextMemoryLimitMb} MB, port ${nextInternalPort}${
          nextRuntimeOptions.gpu !== current.runtimeOptions.gpu
            ? `, GPU ${nextRuntimeOptions.gpu ? "enabled" : "disabled"}`
            : ""
        })`,
        riskLevel: "medium",
      });

      return { app: this.store.getApp(slug)!, needsRebuild, needsStart };
    });
  }

  async rollbackApp(
    slugRaw: string,
    actor: Actor,
    actorTokenId?: string | null,
    options?: { ownerApproved?: boolean },
  ): Promise<{ app: AppRecord; deployment: DeploymentRecord }> {
    const slug = validateAppSlug(slugRaw);
    const existing = this.store.getApp(slug);
    if (!existing) {
      throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    }

    return this.withSlugLock(slug, async () => {
      const current = this.store.getApp(slug);
      if (!current) {
        throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
      }
      if (!current.rollbackAvailable) {
        throw new RuntimeBridgeError(
          400,
          `No previous working version is available to roll back "${slug}".`,
        );
      }
      if (current.sourceType !== "git") {
        if (!current.previousImage) {
          throw new RuntimeBridgeError(
            400,
            `No previous Docker image is recorded for "${slug}".`,
          );
        }
        const targetImage = current.previousImage;
        if (!options?.ownerApproved) {
          assertSafeFirstVisitorLaunch({ image: targetImage }, current, current.domain, actor);
        }
        if (actor === "agent" && !options?.ownerApproved) {
          const firstPub = firstPublicationAdminTemplate(
            current,
            null,
            current.domain,
            targetImage,
          );
          if (firstPub && !(await hasConfirmedHostPassword(this.bridge, slug))) {
            throw new RuntimeBridgeError(
              403,
              `${firstPub.name} lets the first visitor create the administrator account. The server owner must approve publishing it or add an app password gate first.`,
            );
          }
        }
      }

      const deployment = this.store.createDeployment({
        slug,
        action: "rollback_app",
        actor,
        actorTokenId: actorTokenId ?? null,
        sourceType: current.sourceType,
        gitRepoUrl: current.gitRepoUrl,
        gitBranch: current.gitBranch,
        domain: current.domain,
        phaseDetail: "Rolling back to previous working version...",
      });

      const preRollbackStatus = current.status;
      let restoredPreRollback = false;

      try {
        if (current.sourceType === "git") {
          if (!this.bridge.rollbackApp) {
            throw new RuntimeBridgeError(
              501,
              "The host Runtime Bridge needs a one-time update before rollback can run.",
            );
          }
          this.store.updateDeployment(deployment.id, {
            status: "starting",
            phaseDetail: "Restoring previous built container image...",
          });
          const rbRes = await this.bridge.rollbackApp(slug);
          this.store.updateDeployment(deployment.id, {
            status: "verifying",
            phaseDetail: `Checking app health on internal port ${current.internalPort}...`,
          });
          try {
            const readiness = await this.bridge.waitForReadiness(slug, {
              internalPort: current.internalPort,
              probeHttp: current.probeHttp,
              probePath: current.probePath,
              timeoutSeconds: this.readinessTimeoutFor(
                current.runtimeOptions,
                current.detectedRuntime,
              ),
              pollIntervalMs: this.readinessPollIntervalMs,
            });
            if (!readiness.ready) {
              throw new RuntimeBridgeError(
                502,
                readiness.reason ??
                  `App "${slug}" failed readiness after rollback.`,
              );
            }
          } catch (readinessErr) {
            if (rbRes.swapped) {
              try {
                const restoreRes = await this.bridge.rollbackApp(slug);
                if (preRollbackStatus === "stopped") {
                  await this.bridge.lifecycle(slug, "stop");
                  restoredPreRollback = true;
                } else {
                  restoredPreRollback = restoreRes.status === "running";
                }
              } catch {
                // Best-effort restore of pre-rollback image/tags
              }
            }
            throw readinessErr;
          }
          const nextSha = current.previousCommitSha;
          const nextPrevSha = current.lastCommitSha;
          this.store.updateAppBuildMetadata(slug, { lastCommitSha: nextSha });
          this.store.updateAppRollbackState(slug, {
            previousCommitSha: nextPrevSha,
            rollbackAvailable: rbRes.swapped || Boolean(nextPrevSha),
          });
        } else {
          const targetImage = current.previousImage!;
          const currentEnv = this.store.getAppEnvMapForRuntime(slug);
          const userEnv = { ...currentEnv };
          delete userEnv.APP_SLUG;
          delete userEnv.APP_PORT;

          const blueprint = generateApartmentBlueprint({
            slug,
            sourceType: "image",
            image: targetImage,
            gitRepoUrl: null,
            gitBranch: null,
            dockerfilePath: current.dockerfilePath,
            internalPort: current.internalPort,
            probeHttp: current.probeHttp,
            probePath: current.probePath,
            cpuLimit: current.cpuLimit,
            memoryLimitMb: current.memoryLimitMb,
            companions: current.companions,
            envVars: userEnv,
            ...blueprintRuntimeFields(current.runtimeOptions),
            companionSecrets: {
              ...(currentEnv.POSTGRES_PASSWORD
                ? { postgresPassword: currentEnv.POSTGRES_PASSWORD }
                : {}),
              ...(currentEnv.REDIS_PASSWORD
                ? { redisPassword: currentEnv.REDIS_PASSWORD }
                : {}),
            },
          });

          const appDir = resolveScopedAppDir(this.appsRoot, slug);
          const filesBefore = snapshotBlueprintFiles(appDir);

          this.store.updateDeployment(deployment.id, {
            status: "starting",
            phaseDetail: `Restoring previous Docker image (${targetImage})...`,
          });

          let lifecycleStarted = false;
          try {
            writeApartmentBlueprint(this.appsRoot, blueprint);
            await this.bridge.lifecycle(slug, "start");
            lifecycleStarted = true;

            this.store.updateDeployment(deployment.id, {
              status: "verifying",
              phaseDetail: `Checking app health on internal port ${current.internalPort}...`,
            });
            const readiness = await this.bridge.waitForReadiness(slug, {
              internalPort: current.internalPort,
              probeHttp: current.probeHttp,
              probePath: current.probePath,
              timeoutSeconds: this.readinessTimeoutFor(
                current.runtimeOptions,
                current.detectedRuntime,
              ),
              pollIntervalMs: this.readinessPollIntervalMs,
            });
            if (!readiness.ready) {
              throw new RuntimeBridgeError(
                502,
                readiness.reason ??
                  `App "${slug}" failed readiness after rollback.`,
              );
            }
          } catch (err) {
            try {
              filesBefore.restore();
              if (lifecycleStarted) {
                const restoreRes = await this.bridge.lifecycle(
                  slug,
                  preRollbackStatus === "stopped" ? "stop" : "start",
                );
                restoredPreRollback =
                  preRollbackStatus === "running"
                    ? restoreRes.status === "running"
                    : true;
              }
            } catch {
              // Best-effort restore on failure
            }
            throw err;
          }

          this.store.upsertApp({
            slug,
            name: current.name,
            sourceType: "image",
            image: targetImage,
            gitRepoUrl: null,
            gitBranch: null,
            dockerfilePath: current.dockerfilePath,
            domain: current.domain,
            folderPath: current.folderPath,
            internalPort: current.internalPort,
            probeHttp: current.probeHttp,
            probePath: current.probePath,
            status: "running",
            cpuLimit: current.cpuLimit,
            memoryLimitMb: current.memoryLimitMb,
            companions: current.companions,
            previousImage: current.image,
            rollbackAvailable: Boolean(current.image),
          });
        }

        this.onAppStarted?.(slug);
        const running = this.store.updateAppStatus(slug, "running")!;
        const finishedDep = this.store.updateDeployment(deployment.id, {
          status: "succeeded",
          commitSha: running.lastCommitSha,
          phaseDetail: running.domain
            ? `Rollback live at https://${running.domain}`
            : "Rolled back and running safely.",
          error: null,
        })!;
        this.store.recordAudit({
          actor,
          actorTokenId: actorTokenId ?? null,
          action: "rollback_app",
          targetSlug: slug,
          summary: `Rolled back app "${slug}" to previous version`,
          riskLevel: "medium",
        });
        return { app: running, deployment: finishedDep };
      } catch (err) {
        const errMessage = redactSecrets(
          err instanceof Error ? err.message : String(err),
        );
        this.store.updateAppStatus(
          slug,
          restoredPreRollback ? preRollbackStatus : "error",
        );
        const failedDeployment = this.store.updateDeployment(deployment.id, {
          status: "failed",
          phaseDetail: "Rollback failed.",
          error: errMessage,
        });
        this.store.recordAudit({
          actor,
          actorTokenId: actorTokenId ?? null,
          action: "rollback_app_failed",
          targetSlug: slug,
          summary: `Rollback failed for "${slug}": ${errMessage}`,
          riskLevel: "high",
        });
        this.notifier?.notifyDeployFailed(
          slug,
          failedDeployment ?? deployment,
          errMessage,
        );
        throw err;
      }
    });
  }

  /**
   * Sets the web addresses of an app. Extra addresses that are left out stay as they are;
   * without a main address there are none.
   */
  async setAppDomain(
    slugRaw: string,
    addresses: { domain: string | null; extraDomains?: readonly ExtraDomain[] | undefined },
    actor: Actor,
    actorTokenId?: string | null,
    options?: { ownerApproved?: boolean },
  ): Promise<AppRecord> {
    const slug = validateAppSlug(slugRaw);
    const safeDomain = addresses.domain ? validateDomain(addresses.domain) : null;
    const newExtras =
      addresses.extraDomains && validateExtraDomains(safeDomain, addresses.extraDomains);

    const moved = await this.withSlugLock(slug, async () => {
      const current = this.store.getApp(slug);
      if (!current) {
        throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
      }
      if (actor === "agent" && !options?.ownerApproved) {
        const firstPub = firstPublicationAdminTemplate(current, null, safeDomain);
        if (firstPub && !(await hasConfirmedHostPassword(this.bridge, slug))) {
          throw new RuntimeBridgeError(
            403,
            `${firstPub.name} lets the first visitor create the administrator account. The server owner must approve publishing it or add an app password gate first.`,
          );
        }
      }
      const { internalPort } = current;
      const extraDomains = newExtras ?? keepExtraDomains(current.extraDomains, safeDomain);
      try {
        await routeApp(this.store, this.bridge, {
          slug,
          domain: safeDomain,
          extraDomains,
          internalPort,
        });
      } catch (err) {
        // An outdated Runtime Bridge has already switched the main address by now. For an app
        // with a password it refused before that, and must not be asked to route without it.
        const isPublicApp = this.store.appPasswords.getUser(slug) === null;
        if (isPublicApp && err instanceof RuntimeBridgeError && err.statusCode === 501) {
          await this.bridge
            .routeCaddy({ slug, domain: current.domain, internalPort })
            .catch(() => undefined);
        }
        throw err;
      }
      const updated = this.store.updateAppDomain(slug, safeDomain, extraDomains)!;
      // Nobody could visit it before, so its time without visitors begins now.
      if (safeDomain && !current.domain) this.store.sleeping.noteActive(slug);
      this.store.recordAudit({
        actor,
        actorTokenId: actorTokenId ?? null,
        action: "set_domain",
        targetSlug: slug,
        summary: safeDomain
          ? `Connected domain ${safeDomain} to "${slug}"${
              extraDomains.length > 0 ? `, plus ${describeExtraDomains(extraDomains)}` : ""
            }`
          : `Removed public domain from "${slug}"`,
        riskLevel: "medium",
      });
      return updated;
    });
    return syncTemplateAddress(this, this.store, moved, actor, actorTokenId);
  }

  async healApp(slug: string): Promise<void> {
    if (this.activeSlugs.has(slug)) return;
    await this.withSlugLock(slug, () =>
      restartUnhealthyApp(slug, this.store, this.bridge, this.notifier),
    );
  }

  /** Wakes the app if it sleeps or is falling asleep. Resolves with why that did not work, or null. */
  async wakeForWork(slug: string, cause: WakeCause): Promise<string | null> {
    const result = await this.sleeping.wake(slug, cause);
    return result.state === "failed" || result.state === "no_memory" ? result.reason : null;
  }

  /**
   * Whether a downloaded backup must start the app's database for a moment. Also after a failed
   * wake-up, but never for an app that somebody stopped.
   */
  needsDatabaseForBackup(app: AppRecord): boolean {
    return (
      app.sleep?.afterHours != null &&
      (app.status !== "stopped" || isAsleep(app)) &&
      app.companions.some((companion) => companion.type === "postgres")
    );
  }

  /** Only a running Postgres can be copied. Files of a sleeping app are copied as they are. */
  async wakeForBackup(slug: string): Promise<void> {
    const app = this.store.getApp(slug);
    if (!app?.companions.some((companion) => companion.type === "postgres")) return;
    const problem = await this.wakeForWork(slug, "backup");
    if (problem) throw new RuntimeBridgeError(409, `The backup needs the app's database. ${problem}`);
  }

  async runExclusiveForApp<T>(slug: string, fn: () => Promise<T>): Promise<T> {
    return this.withSlugLock(slug, fn, "backup");
  }

  async lifecycleApp(
    slugRaw: string,
    action: "start" | "stop" | "restart",
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<AppRecord> {
    const slug = validateAppSlug(slugRaw);
    const existing = this.store.getApp(slug);
    if (!existing) {
      throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    }

    if (action !== "stop" && isAsleep(existing)) {
      // The same way a visit wakes it, with the check for enough free memory.
      const problem = await this.wakeForWork(slug, "owner");
      if (problem) throw new RuntimeBridgeError(409, problem);
      this.store.recordAudit({
        actor,
        actorTokenId: actorTokenId ?? null,
        action: `${action}_app`,
        targetSlug: slug,
        summary: `Woke "${slug}" up`,
        riskLevel: "low",
      });
      return this.store.getApp(slug)!;
    }

    return this.withSlugLock(slug, async () => {
      if (action === "stop") {
        this.onIntentionalStop?.(slug);
      } else {
        this.onAppStarted?.(slug);
      }
      const res = await this.bridge.lifecycle(slug, action);
      // Stopped by a person from now on, so that no visit wakes it.
      if (action === "stop") this.store.sleeping.clearAsleep(slug);
      const updated = this.store.updateAppStatus(slug, res.status)!;
      this.store.recordAudit({
        actor,
        actorTokenId: actorTokenId ?? null,
        action: `${action}_app`,
        targetSlug: slug,
        summary: `Performed ${action} on "${slug}" (now ${res.status})`,
        riskLevel: action === "stop" ? "medium" : "low",
      });
      return updated;
    });
  }

  async deleteApp(
    slugRaw: string,
    removeFiles: boolean,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<{ ok: true; slug: string }> {
    const slug = validateAppSlug(slugRaw);
    const existing = this.store.getApp(slug);
    if (!existing) {
      throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    }

    if (this.isBackupActiveForApp?.(slug)) {
      throw new RuntimeBridgeError(
        409,
        `App "${slug}" has a backup, check, or restore running right now. Cancel or wait for it before deleting the app.`,
      );
    }

    return this.withSlugLock(slug, async () => {
      if (this.isBackupActiveForApp?.(slug)) {
        throw new RuntimeBridgeError(
          409,
          `App "${slug}" has a backup, check, or restore running right now. Cancel or wait for it before deleting the app.`,
        );
      }
      this.onIntentionalStop?.(slug);
      // An AI must not make an app public by deleting it and creating it again.
      const forgetPassword = removeFiles && actor !== "agent";
      await this.bridge.removeWorkload(slug, {
        removeFiles,
        ...(forgetPassword ? {} : { keepPassword: true }),
      });
      this.store.deleteApp(slug);
      if (forgetPassword) this.store.appPasswords.setUser(slug, null);
      this.pendingWebhookRebuilds.delete(slug);
      this.clearWebhookRetryState(slug);
      this.store.recordAudit({
        actor,
        actorTokenId: actorTokenId ?? null,
        action: "delete_app",
        targetSlug: slug,
        summary: `Deleted app "${slug}" (removeFiles=${String(removeFiles)})`,
        riskLevel: "high",
      });
      return { ok: true, slug };
    });
  }

  /**
   * Creates or refreshes an isolated temporary preview app for a GitHub-backed parent app.
   * Preview apps get their own isolated network, fresh companion database credentials,
   * and an automatic expiration timestamp so forgotten previews are cleaned up.
   */
  async createPreview(
    rawInput: CreatePreviewInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<{ app: AppRecord; deployment: DeploymentRecord }> {
    const input = CreatePreviewInputSchema.parse(rawInput);
    const parentSlug = validateAppSlug(input.parentSlug);
    const parent = this.store.getApp(parentSlug);
    if (!parent) {
      throw new RuntimeBridgeError(404, `App "${parentSlug}" not found.`);
    }
    if (parent.previewOfSlug) {
      throw new RuntimeBridgeError(
        400,
        `App "${parentSlug}" is already a preview. Create previews from the main app "${parent.previewOfSlug}" instead.`,
      );
    }
    if (parent.sourceType !== "git" || !parent.gitRepoUrl) {
      throw new RuntimeBridgeError(
        400,
        `App "${parentSlug}" is not a Git repository app, so branch previews are not supported.`,
      );
    }

    const safeBranch = validateGitBranch(input.branch);
    const previewSlug = buildPreviewSlug(parent.slug, safeBranch);
    const ttlHours = clampPreviewTtlHours(input.ttlHours);
    const expiresAt = computePreviewExpiryIso(ttlHours);

    const existingPreview = this.store.getApp(previewSlug);
    if (existingPreview) {
      if (!existingPreview.previewOfSlug) {
        throw new RuntimeBridgeError(
          409,
          `A regular app named "${previewSlug}" already exists. Cannot overwrite a live app with a preview.`,
        );
      }
      if (existingPreview.previewOfSlug !== parent.slug) {
        throw new RuntimeBridgeError(
          409,
          `Preview slug "${previewSlug}" belongs to another app ("${existingPreview.previewOfSlug}").`,
        );
      }
    }
    if (this.activeSlugs.has(previewSlug)) {
      throw new RuntimeBridgeError(
        409,
        `Another operation is already running for app "${previewSlug}". Please wait a moment and try again.`,
      );
    }

    const setup = this.store.getSetupState();
    let domain: string | null;
    if (input.domain !== undefined) {
      domain = input.domain ? validateDomain(input.domain) : null;
    } else if (existingPreview?.domain) {
      domain = existingPreview.domain;
    } else if (setup.appsBaseDomain) {
      domain = validateDomain(`${previewSlug}.${setup.appsBaseDomain}`);
    } else {
      domain = null;
    }

    const previewName = `${parent.name} (${safeBranch} preview)`.slice(0, 100);
    const previewMemoryMb = Math.min(parent.memoryLimitMb, 512);
    const previewBuildMemoryMb = Math.max(parent.memoryLimitMb, previewMemoryMb);
    const previewFolder = resolveScopedAppDir(this.appsRoot, previewSlug);
    const previewTemplate =
      parent.runtimeOptions.template &&
      recipeMatchesTemplate(parent.runtimeOptions.template, parent)
        ? parent.runtimeOptions.template
        : undefined;

    // For a brand-new preview, enforce full-workload capacity admission BEFORE
    // inserting the provisioning preview row or copying env vars, so a rejected
    // preview leaves no orphan row and is charged its full CPU/RAM/disk footprint.
    let preAcquiredPreviewHoldId: string | null = null;
    if (!existingPreview && this.admissionController?.isEnforced()) {
      const previewDiskRequirements = [
        { role: "docker" as const, peakGrowthMb: 512, peakInodes: 2_000 },
        { role: "app_data" as const, peakGrowthMb: 256, peakInodes: 500 },
        { role: "tmp" as const, peakGrowthMb: 256, peakInodes: 1_500 },
      ];
      const resolvedPreview = resolveWorkloadRequirements({
        sourceType: "git",
        template: previewTemplate ?? null,
        cpuLimit: parent.cpuLimit,
        memoryLimitMb: previewMemoryMb,
        shmSizeMb: parent.runtimeOptions.shmSizeMb,
        companions: parent.companions,
        requiresHeavyWork: true,
        gitBuildBounded: true,
        diskRequirements: previewDiskRequirements,
      });
      const acquired = await this.admissionController.acquireAdmission({
        slug: previewSlug,
        action: "deploy",
        sourceType: "git",
        additionalCpuMcpu: resolvedPreview.totalCpuMcpu,
        additionalMemoryMb: Math.max(
          resolvedPreview.totalMemoryMb,
          previewBuildMemoryMb + resolvedPreview.companionMemoryMb,
        ),
        diskRequirements: previewDiskRequirements,
        requiresHeavyWork: true,
      });
      preAcquiredPreviewHoldId = acquired.hold?.id ?? null;
    }

    let handedOffToDeploy = false;
    let insertedNewPreview = false;
    let deployed: Awaited<ReturnType<AppExecutor["deployApp"]>>;
    try {
      // Ensure the preview row exists with preview metadata before copying encrypted env vars
      if (!existingPreview) {
        this.store.upsertApp({
          slug: previewSlug,
          name: previewName,
          sourceType: "git",
          image: null,
          gitRepoUrl: parent.gitRepoUrl,
          gitBranch: safeBranch,
          dockerfilePath: parent.dockerfilePath,
          domain,
          folderPath: previewFolder,
          internalPort: parent.internalPort,
          probeHttp: parent.probeHttp,
          probePath: parent.probePath,
          status: "provisioning",
          cpuLimit: parent.cpuLimit,
          memoryLimitMb: previewMemoryMb,
          companions: parent.companions,
          gitCredentialId: parent.gitCredentialId,
          previewOfSlug: parent.slug,
          previewBranch: safeBranch,
          previewExpiresAt: expiresAt,
          // Previews run with the same user, kept folders and limits as their parent app.
          runtimeOptions: parent.runtimeOptions,
        });
        insertedNewPreview = true;
      } else {
        this.store.updatePreviewMetadata(previewSlug, {
          previewOfSlug: parent.slug,
          previewBranch: safeBranch,
          previewExpiresAt: expiresAt,
        });
      }

      if (input.copyEnv !== false) {
        const companionKeys = getCompanionCredentialKeys(parent.companions);
        this.store.copyAppEnvVars(parent.slug, previewSlug, companionKeys);
      }

      const envVars: Record<string, string> = {};
      const envSecretFlags: Record<string, boolean> = {};
      if (input.env && input.env.length > 0) {
        for (const item of input.env) {
          const key = validateEnvKey(item.key);
          envVars[key] = item.value;
          if (typeof item.isSecret === "boolean") {
            envSecretFlags[key] = item.isSecret;
          }
        }
      }

      handedOffToDeploy = true;
      deployed = await this.deployApp(
        {
          // Previews of a template app stay template apps (label, build window, pairing).
          ...(previewTemplate ? { template: previewTemplate } : {}),
          slug: previewSlug,
          name: previewName,
          sourceType: "git",
          gitRepoUrl: parent.gitRepoUrl,
          gitBranch: safeBranch,
          dockerfilePath: parent.dockerfilePath,
          domain,
          internalPort: parent.internalPort,
          probeHttp: parent.probeHttp,
          probePath: parent.probePath,
          cpuLimit: parent.cpuLimit,
          memoryLimitMb: previewMemoryMb,
          companions: parent.companions,
          gitCredentialId: parent.gitCredentialId,
          envVars,
          ...(Object.keys(envSecretFlags).length > 0 ? { envSecretFlags } : {}),
        },
        actor,
        actorTokenId,
        {
          ...(preAcquiredPreviewHoldId
            ? { preAcquiredAdmissionHoldId: preAcquiredPreviewHoldId }
            : {}),
          ...(insertedNewPreview
            ? { deleteAppOnPreDispatchFailure: true }
            : {}),
          buildMemoryLimitMb: previewBuildMemoryMb,
        },
      );
    } catch (err) {
      if (!handedOffToDeploy) {
        if (insertedNewPreview) {
          this.store.deleteApp(previewSlug);
        }
        if (preAcquiredPreviewHoldId && this.admissionController) {
          await this.admissionController
            .releaseAfterFailure(preAcquiredPreviewHoldId, {
              slug: previewSlug,
              existedBefore: false,
              detail: "Released unstarted preview hold before deploy dispatch.",
            })
            .catch(() => {});
        }
      }
      throw err;
    }

    const updatedApp =
      this.store.updatePreviewMetadata(previewSlug, {
        previewOfSlug: parent.slug,
        previewBranch: safeBranch,
        previewExpiresAt: expiresAt,
      }) ?? deployed.app;

    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "create_preview",
      targetSlug: previewSlug,
      summary: `Created preview "${previewSlug}" for "${parent.slug}" (branch: ${safeBranch}, expires: ${expiresAt})`,
      riskLevel: "low",
    });

    return { app: updatedApp, deployment: deployed.deployment };
  }

  extendPreview(
    slugRaw: string,
    ttlHoursRaw: number,
    actor: Actor,
    actorTokenId?: string | null,
  ): AppRecord {
    const slug = validateAppSlug(slugRaw);
    const existing = this.store.getApp(slug);
    if (!existing) {
      throw new RuntimeBridgeError(404, `Preview "${slug}" not found.`);
    }
    if (!existing.previewOfSlug) {
      throw new RuntimeBridgeError(
        400,
        `App "${slug}" is a regular app, not a temporary preview.`,
      );
    }
    const ttlHours = clampPreviewTtlHours(ttlHoursRaw);
    const nowMs = Date.now();
    const currentExpMs = existing.previewExpiresAt
      ? Date.parse(existing.previewExpiresAt)
      : NaN;
    const baseMs =
      Number.isFinite(currentExpMs) && currentExpMs > nowMs
        ? currentExpMs
        : nowMs;
    const maxAllowedMs = nowMs + 168 * 60 * 60 * 1000;
    const nextExpMs = Math.min(
      maxAllowedMs,
      baseMs + ttlHours * 60 * 60 * 1000,
    );
    const nextExpiresAt = new Date(nextExpMs).toISOString();

    const updated = this.store.updatePreviewMetadata(slug, {
      previewExpiresAt: nextExpiresAt,
    });
    if (!updated) {
      throw new RuntimeBridgeError(404, `Preview "${slug}" not found.`);
    }
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "extend_preview",
      targetSlug: slug,
      summary: `Extended preview "${slug}" by ${ttlHours}h (expires ${nextExpiresAt})`,
      riskLevel: "low",
    });
    return updated;
  }

  async deletePreview(
    slugRaw: string,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<{ ok: true; slug: string; parentSlug: string }> {
    const slug = validateAppSlug(slugRaw);
    const existing = this.store.getApp(slug);
    if (!existing) {
      throw new RuntimeBridgeError(404, `Preview "${slug}" not found.`);
    }
    if (!existing.previewOfSlug) {
      throw new RuntimeBridgeError(
        400,
        `App "${slug}" is not a preview app. Use delete_app to remove a live app.`,
      );
    }
    const parentSlug = existing.previewOfSlug;
    await this.deleteApp(slug, true, actor, actorTokenId);
    return { ok: true, slug, parentSlug };
  }

  async promotePreview(
    slugRaw: string,
    options: { deletePreviewAfter?: boolean } | undefined,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<{
    ok: true;
    parentApp: AppRecord;
    branch: string;
    deletedPreview: boolean;
  }> {
    const slug = validateAppSlug(slugRaw);
    const preview = this.store.getApp(slug);
    if (!preview) {
      throw new RuntimeBridgeError(404, `Preview "${slug}" not found.`);
    }
    if (!preview.previewOfSlug || !preview.previewBranch) {
      throw new RuntimeBridgeError(
        400,
        `App "${slug}" is not a branch preview.`,
      );
    }
    const parent = this.store.getApp(preview.previewOfSlug);
    if (!parent) {
      throw new RuntimeBridgeError(
        404,
        `Parent app "${preview.previewOfSlug}" no longer exists.`,
      );
    }
    if (
      parent.sourceType !== "git" ||
      !parent.gitRepoUrl ||
      parent.gitRepoUrl !== preview.gitRepoUrl ||
      Date.parse(preview.createdAt) < Date.parse(parent.createdAt)
    ) {
      throw new RuntimeBridgeError(
        409,
        `Preview "${slug}" does not belong to the current "${parent.slug}" app.`,
      );
    }

    const branch = preview.gitBranch || preview.previewBranch;
    const rebuiltParent = await this.rebuildApp(
      parent.slug,
      actor,
      actorTokenId,
      { branchOverride: branch, restoreOnFailure: true },
    );

    let deletedPreview = false;
    if (options?.deletePreviewAfter) {
      await this.deleteApp(slug, true, actor, actorTokenId);
      deletedPreview = true;
    }

    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "promote_preview",
      targetSlug: parent.slug,
      summary: `Promoted preview "${slug}" (branch ${branch}) to live app "${parent.slug}"${deletedPreview ? " and removed preview" : ""}`,
      riskLevel: "medium",
    });

    return {
      ok: true,
      parentApp: rebuiltParent,
      branch,
      deletedPreview,
    };
  }

  async cleanupExpiredPreviews(nowIso = new Date().toISOString()): Promise<{
    deletedSlugs: string[];
    failedSlugs: string[];
  }> {
    const parsedCutoff = Date.parse(nowIso);
    const cutoffMs = Number.isFinite(parsedCutoff) ? parsedCutoff : Date.now();
    const expired = this.store.listExpiredPreviews(nowIso);
    const deletedSlugs: string[] = [];
    const failedSlugs: string[] = [];
    for (const preview of expired) {
      try {
        const latest = this.store.getApp(preview.slug);
        if (
          !latest ||
          !latest.previewOfSlug ||
          !latest.previewExpiresAt ||
          Date.parse(latest.previewExpiresAt) > Math.max(cutoffMs, Date.now())
        ) {
          continue;
        }
        await this.deleteApp(preview.slug, true, "system", null);
        this.store.recordAudit({
          actor: "system",
          action: "preview.expired_deleted",
          targetSlug: preview.slug,
          summary: `Automatically deleted expired preview "${preview.slug}" of "${preview.previewOfSlug}"`,
          riskLevel: "low",
        });
        deletedSlugs.push(preview.slug);
      } catch {
        failedSlugs.push(preview.slug);
      }
    }
    return { deletedSlugs, failedSlugs };
  }

  async execInApp(
    rawInput: ExecInAppInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeCommandResult> {
    const input = ExecInAppInputSchema.parse(rawInput);
    const slug = validateAppSlug(input.slug);
    const existing = this.store.getApp(slug);
    if (!existing) {
      throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    }

    const problem = await this.wakeForWork(slug, "command");
    if (problem) throw new RuntimeBridgeError(409, problem);
    this.store.sleeping.noteActive(slug);
    const rawResult = await this.bridge.execInApp({
      slug,
      command: input.command,
      service: input.service,
      timeoutSeconds: input.timeoutSeconds,
    });
    const appSecrets = this.store.getAppSecretValuesForScrubbing(slug);
    const result = scrubAppCommandResult(rawResult, appSecrets);
    const cmdPreview = redactSecrets(input.command).slice(0, 120);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "exec_in_app",
      targetSlug: slug,
      summary: `Ran command in "${slug}" (${input.service ?? "app"}, exit ${result.exitCode}): ${cmdPreview}`,
      riskLevel: "medium",
    });
    return result;
  }

  /**
   * Owner-only (dashboard session): mints a short-lived T3 Code pairing link inside a
   * t3-code app. The link contains a one-time credential, so it is returned only to the
   * owner's dashboard and is never written to the audit log or sent over MCP.
   */
  async createT3PairingLink(
    slugRaw: string,
    options?: { ttlMinutes?: number },
  ): Promise<{
    pairingUrl: string;
    token: string;
    expiresAt: string;
    expiresInMinutes: number;
  }> {
    const slug = validateAppSlug(slugRaw);
    const app = this.store.getApp(slug);
    if (!app) {
      throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    }
    if (app.runtimeOptions.template !== "t3-code") {
      throw new RuntimeBridgeError(
        400,
        `App "${slug}" is not a T3 Code app, so it has no pairing links.`,
      );
    }
    if (app.status !== "running") {
      throw new RuntimeBridgeError(
        409,
        `App "${slug}" must be running to create a pairing link (it is ${app.status}).`,
      );
    }
    if (!this.bridge.createT3PairingLink) {
      throw new RuntimeBridgeError(
        501,
        "The host Runtime Bridge is too old to create T3 pairing links. Update VPSAgent and restart vpsagent-runtime.",
      );
    }
    const ttlMinutes = Math.min(
      Math.max(Math.trunc(options?.ttlMinutes ?? 15), 1),
      60,
    );
    // Dedicated fixed-argv bridge operation: generic exec output stays redacted.
    const link = await this.bridge.createT3PairingLink(slug, ttlMinutes);
    this.store.recordAudit({
      actor: "user",
      actorTokenId: null,
      action: "t3_pairing_link",
      targetSlug: slug,
      summary: `Created a ${ttlMinutes}-minute T3 Code pairing link for "${slug}" (shown once in the dashboard)`,
      riskLevel: "medium",
    });
    return { ...link, expiresInMinutes: ttlMinutes };
  }

  async runHostCommand(
    rawInput: RunHostCommandInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeCommandResult> {
    const input = RunHostCommandInputSchema.parse(rawInput);
    const result = await this.bridge.runHostCommand({
      command: input.command,
      cwd: input.cwd,
      timeoutSeconds: input.timeoutSeconds,
    });
    const cmdPreview = redactSecrets(input.command).slice(0, 140);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "run_host_command",
      targetSlug: null,
      summary: `Ran host command (exit ${result.exitCode}): ${cmdPreview}`,
      riskLevel: "high",
    });
    return result;
  }

  async writeHostFile(
    rawInput: WriteHostFileInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeWriteFileResult> {
    const input = WriteHostFileInputSchema.parse(rawInput);
    const result = await this.bridge.writeHostFile(input);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "write_file",
      targetSlug: null,
      summary: `${result.appended ? "Appended to" : "Wrote"} ${result.path} (${result.bytesWritten} bytes)`,
      riskLevel: "high",
    });
    return result;
  }

  async deleteHostFile(
    rawInput: DeleteHostFileInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeDeleteFileResult> {
    const input = DeleteHostFileInputSchema.parse(rawInput);
    const result = await this.bridge.deleteHostFile(input);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "delete_file",
      targetSlug: null,
      summary: `Deleted ${result.deletedType} ${result.path}`,
      riskLevel: "high",
    });
    return result;
  }

  async manageHostService(
    rawInput: ManageHostServiceInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeManageServiceResult> {
    const input = ManageHostServiceInputSchema.parse(rawInput);
    const result = await this.bridge.manageHostService(input);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "manage_service",
      targetSlug: null,
      summary: `Ran systemctl ${input.action} on ${input.service} (state: ${result.activeState})`,
      riskLevel: input.action === "status" ? "low" : "high",
    });
    return result;
  }

  async restartVps(rawInput: unknown, actor: Actor, actorTokenId?: string | null) {
    RestartVpsInputSchema.parse(rawInput);
    const result = await this.restartRecovery.schedule();
    const summary = `VPS restart scheduled in ${result.delaySeconds} seconds. All apps, the dashboard and MCP will go offline temporarily.`;
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "restart_vps",
      targetSlug: null,
      summary,
      riskLevel: "high",
    });
    return { ...result, summary };
  }

  async shutdownVps(rawInput: unknown, actor: Actor, actorTokenId?: string | null) {
    ShutdownVpsInputSchema.parse(rawInput);
    const result = await this.restartRecovery.schedule("shutdown");
    const summary = `VPS shutdown scheduled in ${result.delaySeconds} seconds. All apps, the dashboard and MCP stay offline until someone turns the server on again from outside, such as in the hosting provider's control panel.`;
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "shutdown_vps",
      targetSlug: null,
      summary,
      riskLevel: "high",
    });
    return { ...result, summary };
  }

  async dockerCleanup(
    rawInput: DockerCleanupInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeDockerCleanupResult> {
    const input = DockerCleanupInputSchema.parse(rawInput);
    const result = await this.bridge.dockerCleanup(input);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "docker_cleanup",
      targetSlug: null,
      summary: `Docker cleanup: ${result.reclaimedSummary.slice(0, 200)}`,
      riskLevel: "medium",
    });
    return result;
  }

  /**
   * Atomically claims an approved request and runs its underlying action strictly
   * from its sealed encrypted execution payload (never falling back to the redacted preview).
   */
  async executeApprovedRequest(
    approvalId: string,
    options?: { asyncDeploy?: boolean; expectedPayloadSha256?: string },
  ): Promise<{
    ok: boolean;
    summary: string;
    data?: unknown;
    deployment?: DeploymentRecord;
  }> {
    const claimed = this.store.claimApprovalForExecution(
      approvalId,
      `executor-${Date.now()}`,
    );
    if (!claimed) {
      throw new RuntimeBridgeError(
        409,
        `Approval "${approvalId}" could not be claimed for execution.`,
      );
    }

    let execPayload: Record<string, unknown> | null = null;
    try {
      execPayload = this.store.consumeApprovalExecutionPayload(approvalId, {
        expectedSha256: options?.expectedPayloadSha256 ?? null,
      });
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error && err.name === "ApprovalPayloadMismatchError"
          ? err.message
          : `Sealed execution payload could not be decrypted; refusing to execute from redacted preview (${err instanceof Error ? err.message : String(err)}).`,
      );
      this.store.completeApprovalExecution(approvalId, "failed", msg);
      return { ok: false, summary: msg };
    }

    if (!execPayload) {
      const msg =
        "Sealed execution payload is missing; refusing to execute from redacted preview.";
      this.store.completeApprovalExecution(approvalId, "failed", msg);
      return { ok: false, summary: msg };
    }

    const tokenId = claimed.tokenId;

    try {
      let data: unknown;
      let summary: string;
      let deployment: DeploymentRecord | undefined;

      switch (claimed.action) {
        case "deploy_app": {
          if (options?.asyncDeploy) {
            const started = await this.startDeployApp(
              execPayload as DeployAppInput,
              "agent",
              { actorTokenId: tokenId, waitMs: 0, ownerApproved: true },
            );
            deployment = started.deployment;
            data = started;
            summary = `Started deployment ${started.deployment.id} for "${started.deployment.slug}"`;
          } else {
            const res = await this.deployApp(
              execPayload as DeployAppInput,
              "agent",
              tokenId,
              { ownerApproved: true },
            );
            deployment = res.deployment;
            data = res.app;
            summary = `Deployed "${res.app.slug}" (${res.app.status})`;
          }
          break;
        }
        case "rebuild_app": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          if (options?.asyncDeploy) {
            const started = await this.startRebuildApp(slug, "agent", {
              actorTokenId: tokenId,
              waitMs: 0,
            });
            deployment = started.deployment;
            data = started;
            summary = `Started rebuild ${started.deployment.id} for "${slug}"`;
          } else {
            const app = await this.rebuildApp(slug, "agent", tokenId);
            data = app;
            summary = `Rebuilt "${app.slug}" (${app.status})`;
          }
          break;
        }
        case "update_env": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const app = await this.updateAppEnv(
            slug,
            {
              vars: (execPayload.vars as UpdateAppEnvInput["vars"]) ?? [],
              deleteKeys: (execPayload.deleteKeys as string[]) ?? [],
            },
            "agent",
            tokenId,
          );
          data = app;
          summary = `Updated environment settings for "${app.slug}"`;
          break;
        }
        case "update_app_settings": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const { slug: _ignored, ...settingsPatch } = execPayload;
          const res = await this.updateAppSettings(
            slug,
            settingsPatch as UpdateAppSettingsInput,
            "agent",
            tokenId,
            { ownerApproved: true },
          );
          data = res;
          summary = `Updated app settings for "${res.app.slug}"${res.needsRebuild ? " (rebuild needed)" : ""}`;
          break;
        }
        case "rollback_app": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const res = await this.rollbackApp(slug, "agent", tokenId, {
            ownerApproved: true,
          });
          deployment = res.deployment;
          data = res;
          summary = `Rolled back "${res.app.slug}" (${res.app.status})`;
          break;
        }
        case "set_domain": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const domain =
            execPayload.domain === null || execPayload.domain === undefined
              ? null
              : String(execPayload.domain);
          const extraDomains = ExtraDomainsSchema.optional().parse(execPayload.extraDomains);
          const app = await this.setAppDomain(
            slug,
            { domain, extraDomains },
            "agent",
            tokenId,
            { ownerApproved: true },
          );
          data = app;
          summary = domain
            ? `Bound domain ${domain} to "${app.slug}"`
            : `Removed domain from "${app.slug}"`;
          break;
        }
        case "start_app": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const app = await this.lifecycleApp(slug, "start", "agent", tokenId);
          data = app;
          summary = `Started "${app.slug}" (${app.status})`;
          break;
        }
        case "restart_app": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const app = await this.lifecycleApp(slug, "restart", "agent", tokenId);
          data = app;
          summary = `Restarted "${app.slug}" (${app.status})`;
          break;
        }
        case "stop_app": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const app = await this.lifecycleApp(slug, "stop", "agent", tokenId);
          data = app;
          summary = `Stopped "${app.slug}" (${app.status})`;
          break;
        }
        case "delete_app": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const removeFiles = execPayload.removeFiles !== false;
          const res = await this.deleteApp(slug, removeFiles, "agent", tokenId);
          data = res;
          summary = `Deleted "${slug}"`;
          break;
        }
        case "create_preview": {
          const res = await this.createPreview(
            execPayload as CreatePreviewInput,
            "agent",
            tokenId,
          );
          deployment = res.deployment;
          data = res.app;
          summary = `Created preview "${res.app.slug}" for "${res.app.previewOfSlug}" (${res.app.previewBranch})${res.app.domain ? ` at https://${res.app.domain}` : ""}`;
          break;
        }
        case "extend_preview": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const ttlHours =
            typeof execPayload.ttlHours === "number" ? execPayload.ttlHours : 24;
          const app = this.extendPreview(slug, ttlHours, "agent", tokenId);
          data = app;
          summary = `Extended preview "${app.slug}" expiry to ${app.previewExpiresAt}`;
          break;
        }
        case "delete_preview": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const res = await this.deletePreview(slug, "agent", tokenId);
          data = res;
          summary = `Deleted preview "${slug}"`;
          break;
        }
        case "promote_preview": {
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          const deletePreviewAfter = execPayload.deletePreviewAfter === true;
          const res = await this.promotePreview(
            slug,
            { deletePreviewAfter },
            "agent",
            tokenId,
          );
          data = res;
          summary = `Promoted preview "${slug}" (${res.branch}) to "${res.parentApp.slug}"`;
          break;
        }
        case "exec_in_app": {
          const res = await this.execInApp(
            execPayload as ExecInAppInput,
            "agent",
            tokenId,
          );
          data = res;
          const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
          if (res.exitCode !== 0) {
            const detail = redactSecrets(
              (res.stderr || res.stdout || "").trim(),
            ).slice(0, 300);
            throw new Error(
              `Command in "${slug}" failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`,
            );
          }
          const outSnippet = redactSecrets(res.stdout.trim()).slice(0, 200);
          summary = `Ran command in "${slug}" (exit 0)${outSnippet ? `: ${outSnippet}` : ""}`;
          break;
        }
        case "save_task": {
          const task = this.tasks.save(execPayload as SaveTaskPayload, approvedBy(claimed));
          data = task;
          summary = `Saved the scheduled task "${task.name}" of "${task.slug}": ${task.scheduleText}`;
          break;
        }
        case "delete_task": {
          const payload = execPayload as TaskActionPayload;
          this.tasks.delete(payload, approvedBy(claimed));
          summary = `Deleted the scheduled task "${payload.name}" of "${payload.slug}"`;
          break;
        }
        case "run_task": {
          const payload = execPayload as TaskActionPayload;
          const res = await this.tasks.runForAgent(payload, approvedBy(claimed), 10_000);
          data = res;
          if (!res.ok) {
            throw new Error(`The task "${res.name}" did not succeed. ${res.run.detail ?? ""}`);
          }
          summary =
            res.run.status === "succeeded"
              ? `Ran the task "${payload.name}" of "${payload.slug}"`
              : `Started the task "${payload.name}" of "${payload.slug}"; its result will be in the task's history`;
          break;
        }
        case "run_host_command": {
          const res = await this.runHostCommand(
            execPayload as RunHostCommandInput,
            "agent",
            tokenId,
          );
          data = res;
          if (res.exitCode !== 0) {
            const detail = redactSecrets(
              (res.stderr || res.stdout || "").trim(),
            ).slice(0, 300);
            throw new Error(
              `Host command failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`,
            );
          }
          const outSnippet = redactSecrets(res.stdout.trim()).slice(0, 200);
          summary = `Ran host command (exit 0)${outSnippet ? `: ${outSnippet}` : ""}`;
          break;
        }
        case "write_file": {
          const res = await this.writeHostFile(
            execPayload as WriteHostFileInput,
            "agent",
            tokenId,
          );
          data = res;
          summary = `${res.appended ? "Appended to" : "Wrote"} ${res.path} (${res.bytesWritten} bytes)`;
          break;
        }
        case "delete_file": {
          const res = await this.deleteHostFile(
            execPayload as DeleteHostFileInput,
            "agent",
            tokenId,
          );
          data = res;
          summary = `Deleted ${res.deletedType} ${res.path}`;
          break;
        }
        case "manage_service": {
          const res = await this.manageHostService(
            execPayload as ManageHostServiceInput,
            "agent",
            tokenId,
          );
          data = res;
          if (!res.ok) {
            const detail = redactSecrets(res.output.trim()).slice(0, 300);
            throw new Error(
              `Service action ${res.action} on ${res.service} failed (state: ${res.activeState})${detail ? `: ${detail}` : ""}`,
            );
          }
          summary = `Ran ${res.action} on ${res.service} (state: ${res.activeState})`;
          break;
        }
        case "restart_vps": {
          const result = await this.restartVps(execPayload, "agent", tokenId);
          data = result;
          summary = result.summary;
          break;
        }
        case "shutdown_vps": {
          const result = await this.shutdownVps(execPayload, "agent", tokenId);
          data = result;
          summary = result.summary;
          break;
        }
        case "docker_cleanup": {
          const res = await this.dockerCleanup(
            execPayload as DockerCleanupInput,
            "agent",
            tokenId,
          );
          data = res;
          if (!res.ok) {
            throw new Error(res.reclaimedSummary || "Docker cleanup failed.");
          }
          summary = res.reclaimedSummary;
          break;
        }
        default: {
          throw new Error(
            `Unsupported approval action "${String(claimed.action)}".`,
          );
        }
      }

      this.store.completeApprovalExecution(approvalId, "executed", summary);
      return {
        ok: true,
        summary,
        data,
        ...(deployment ? { deployment } : {}),
      };
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
      );
      this.store.completeApprovalExecution(approvalId, "failed", msg);
      return { ok: false, summary: msg };
    }
  }
}

export class PreviewExpirySweeper {
  private readonly executor: AppExecutor;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(executor: AppExecutor, intervalMs = 5 * 60 * 1000) {
    this.executor = executor;
    this.intervalMs = Math.max(intervalMs, 5_000);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async sweepOnce(): Promise<{
    deletedSlugs: string[];
    failedSlugs: string[];
  }> {
    if (this.running) {
      return { deletedSlugs: [], failedSlugs: [] };
    }
    this.running = true;
    try {
      return await this.executor.cleanupExpiredPreviews();
    } finally {
      this.running = false;
    }
  }
}
