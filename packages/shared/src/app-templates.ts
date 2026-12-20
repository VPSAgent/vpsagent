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
export const T3_CODE_BASE_DIR = `${T3_CODE_HOME_DIR}/.t3`;
/** Fixed command the owner-only dashboard runs to mint a pairing link (never via MCP). */
export const T3_CODE_PAIR_COMMAND = `t3 pair --base-dir ${T3_CODE_BASE_DIR}`;
/** Asks the owner's already signed-in T3 device to approve this server for T3 Connect. */
export const T3_CODE_CONNECT_REQUEST_COMMAND = `t3 connect --for <owner-t3-account-email> --json --base-dir ${T3_CODE_BASE_DIR}`;
export const T3_CODE_CONNECT_REQUEST_STATUS_COMMAND = `t3 connect request status --base-dir ${T3_CODE_BASE_DIR}`;
export const T3_CODE_CONNECT_STATUS_COMMAND = `t3 connect status --base-dir ${T3_CODE_BASE_DIR}`;
/** File the template image writes at build time with the installed T3 Code CLI version. */
export const T3_CODE_VERSION_FILE = "/etc/vpsagent-t3-version";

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
    "1. Turn on T3 Connect (the server has no public address, so this is how the owner reaches it). Ask the owner for the email of their T3 account (an email is not a secret), then call exec_in_app with " +
      `"${T3_CODE_CONNECT_REQUEST_COMMAND}". ` +
      "Tell the owner to approve the new machine from a T3 Code app where they are already signed in. Check progress with " +
      `"${T3_CODE_CONNECT_REQUEST_STATUS_COMMAND}", then confirm with "${T3_CODE_CONNECT_STATUS_COMMAND}". ` +
      "If status says T3 Connect starts on next start, call restart_app once and check again.",
    "2. Pairing (optional, for devices not signed in to that T3 account): pairing links contain a one-time credential, so never mint them with exec_in_app (VPSAgent redacts them anyway). Send the owner the pairingDashboardUrl from this response; they click \"Create pairing link\" there.",
    "3. For keys such as GH_TOKEN or provider API keys, call request_app_env and share the returned dashboard link. Never ask for secrets in chat.",
    "4. Files in /home/dev (settings, downloaded tools, sign-ins) and /workspace (projects) are kept across restarts and rebuilds. To update T3 Code, the owner clicks Update in their T3 Code app, or you call rebuild_app (which also refreshes the other tools and reports the installed T3 version).",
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
    // pidsLimit / shmSizeMb are left as given: the executor applies the template's
    // defaults only when neither this request nor the app's saved settings set them.
  };
}
