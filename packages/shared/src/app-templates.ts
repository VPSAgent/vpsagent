import type { AppRuntimeOptions, AppTemplateId } from "./types.js";
import { AppTemplateIdSchema } from "./types.js";

/**
 * Built-in app presets ("templates"). A template is only a bundle of safe defaults for
 * the normal `deploy_app` Git build pipeline: VPSAgent clones its own public repository
 * and builds the template's Dockerfile with the exact same Locked Apartment rules as any
 * other Git app (non-root, no capabilities, no Docker socket, no host ports).
 */
export interface AppTemplateDefinition {
  id: AppTemplateId;
  name: string;
  description: string;
  gitRepoUrl: string;
  gitBranch: string;
  dockerfilePath: string;
  internalPort: number;
  probeHttp: boolean;
  probePath: string;
  cpuLimit: string;
  memoryLimitMb: number;
  /** Private by default: reached through its own outbound tunnel, not a public domain. */
  noDomain: boolean;
  runtimeOptions: AppRuntimeOptions;
  /** Image builds for big toolchains need longer than the default 5 minutes. */
  buildTimeoutSeconds: number;
  /** Plain-English follow-up steps returned to agents after a deploy. */
  nextSteps: string[];
}

/** Public VPSAgent repository that ships the template Dockerfiles under `templates/`. */
export const VPSAGENT_TEMPLATE_REPO_URL = "https://github.com/VPSAgent/vpsagent.git";
export const VPSAGENT_TEMPLATE_REPO_BRANCH = "main";

export const T3_CODE_HOME_DIR = "/home/dev";
export const T3_CODE_PAIR_COMMAND = `t3 pair --base-dir ${T3_CODE_HOME_DIR}/.t3`;

export const T3_CODE_TEMPLATE: AppTemplateDefinition = {
  id: "t3-code",
  name: "T3 Code",
  description:
    "A full T3 Code server (Ubuntu 24.04, Node 24, pnpm, Python + uv, gh, git, ripgrep, jq, tmux, build tools and headless Chrome libraries) running as non-root user 'dev' with a kept home folder and a /workspace folder.",
  gitRepoUrl: VPSAGENT_TEMPLATE_REPO_URL,
  gitBranch: VPSAGENT_TEMPLATE_REPO_BRANCH,
  dockerfilePath: "templates/t3-code/Dockerfile",
  internalPort: 3773,
  probeHttp: true,
  probePath: "/",
  cpuLimit: "2",
  memoryLimitMb: 4096,
  noDomain: true,
  runtimeOptions: {
    template: "t3-code",
    runAsUser: "1000:1000",
    dataMountTarget: T3_CODE_HOME_DIR,
    mountWorkspace: true,
    pidsLimit: 2048,
    shmSizeMb: 512,
  },
  buildTimeoutSeconds: 600,
  nextSteps: [
    `Pair the owner's T3 Code app: call exec_in_app with command "${T3_CODE_PAIR_COMMAND}" and share the pairing link/code it prints (it expires in 5 minutes; add --ttl 30m for longer).`,
    "Remote access needs no domain: T3 Code opens its own outbound tunnel, and linked environments are switched on at first boot.",
    "For keys such as GH_TOKEN or provider API keys, call request_app_env and share the returned dashboard link. Never ask for secrets in chat.",
    "Files in /home/dev (settings, downloaded tools, sign-ins) and /workspace (your projects) are kept across restarts and rebuilds.",
  ],
};

export const APP_TEMPLATES: Readonly<Record<AppTemplateId, AppTemplateDefinition>> = {
  "t3-code": T3_CODE_TEMPLATE,
};

export function getAppTemplate(id: string): AppTemplateDefinition {
  const parsed = AppTemplateIdSchema.safeParse(id);
  if (!parsed.success) {
    throw new Error(
      `Unknown app template "${id}". Available templates: ${Object.keys(APP_TEMPLATES).join(", ")}.`,
    );
  }
  return APP_TEMPLATES[parsed.data];
}

/** Fields that define what a template *is*; callers may only repeat the template's own value. */
const LOCKED_TEMPLATE_FIELDS = [
  "sourceType",
  "gitRepoUrl",
  "dockerfilePath",
  "internalPort",
  "runAsUser",
  "dataMountTarget",
  "mountWorkspace",
] as const;

function lockedTemplateValue(
  template: AppTemplateDefinition,
  field: (typeof LOCKED_TEMPLATE_FIELDS)[number],
): unknown {
  switch (field) {
    case "sourceType":
      return "git";
    case "gitRepoUrl":
      return template.gitRepoUrl;
    case "dockerfilePath":
      return template.dockerfilePath;
    case "internalPort":
      return template.internalPort;
    case "runAsUser":
      return template.runtimeOptions.runAsUser;
    case "dataMountTarget":
      return template.runtimeOptions.dataMountTarget;
    case "mountWorkspace":
      return template.runtimeOptions.mountWorkspace;
  }
}

/**
 * Expands `{ template: "t3-code", slug, ... }` deploy input into a full Git deploy request.
 * Values the caller sets for tunable fields (name, branch, CPU/RAM, process/shared-memory
 * limits, domain, env vars) win; fields that define the template must match it or be left out.
 * Idempotent: running it on its own output returns an equivalent object.
 */
export function applyAppTemplate(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const input = raw as Record<string, unknown>;
  if (input.template === undefined || input.template === null) return raw;
  if (typeof input.template !== "string") {
    throw new Error("template must be a string such as \"t3-code\".");
  }
  const template = getAppTemplate(input.template);

  if (input.image !== undefined && input.image !== null) {
    throw new Error(
      `Template "${template.id}" builds its own image; do not pass image.`,
    );
  }
  for (const field of LOCKED_TEMPLATE_FIELDS) {
    const value = input[field];
    if (value === undefined || value === null) continue;
    if (value !== lockedTemplateValue(template, field)) {
      throw new Error(
        `Template "${template.id}" does not allow overriding ${field}.`,
      );
    }
  }

  const hasCustomDomain =
    typeof input.domain === "string" && input.domain.trim().length > 0;
  return {
    ...input,
    template: template.id,
    name: input.name ?? template.name,
    sourceType: "git",
    gitRepoUrl: template.gitRepoUrl,
    gitBranch: input.gitBranch ?? template.gitBranch,
    dockerfilePath: template.dockerfilePath,
    internalPort: template.internalPort,
    probeHttp: input.probeHttp ?? template.probeHttp,
    probePath: input.probePath ?? template.probePath,
    cpuLimit: input.cpuLimit ?? template.cpuLimit,
    memoryLimitMb: input.memoryLimitMb ?? template.memoryLimitMb,
    noDomain: input.noDomain ?? (hasCustomDomain ? false : template.noDomain),
    runAsUser: template.runtimeOptions.runAsUser,
    dataMountTarget: template.runtimeOptions.dataMountTarget,
    mountWorkspace: template.runtimeOptions.mountWorkspace,
    pidsLimit: input.pidsLimit ?? template.runtimeOptions.pidsLimit,
    shmSizeMb: input.shmSizeMb ?? template.runtimeOptions.shmSizeMb,
  };
}
