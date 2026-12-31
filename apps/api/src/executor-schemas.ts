import { z } from "zod";
import {
  type AppRecord,
  type AppRuntimeOptions,
  AppSourceTypeSchema,
  AppTemplateIdSchema,
  CompanionServiceSchema,
  type DeploymentRecord,
  RuntimeServiceActionSchema,
  applyAppTemplate,
  getAppTemplate,
  normalizeAppRuntimeOptions,
} from "@vpsagent/shared";
import { runsTemplateImage } from "./template-apps.js";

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

/**
 * Combines runtime options passed on a deploy with the ones an existing app already has.
 * Fields left out keep their previous value, so re-deploying never silently moves a kept
 * home folder or drops a non-root user.
 */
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
