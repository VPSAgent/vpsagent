import { READY_MADE_APPS } from "./ready-made-apps.js";
import type { AppRuntimeOptions, AppTemplateId, CompanionService } from "./types.js";
import { AppTemplateIdSchema } from "./types.js";

/**
 * Where a template's container comes from: VPSAgent builds it from a Git repository, or
 * downloads the maker's own image, pinned to one exact version and digest.
 */
export type AppTemplateSource =
  | {
      type: "git";
      repoUrl: string;
      /** Used when VPSAgent itself does not run from a release (see `templateBranch` in the API). */
      branch: string;
      dockerfilePath: string;
      /** Image build window; big toolchains need the full 10 minutes. */
      buildTimeoutSeconds: number;
    }
  | {
      type: "image";
      /** `repository:tag@sha256:digest`; the digest is what Docker really downloads. */
      image: string;
      /** The maker's version number, e.g. "2.5.13". */
      version: string;
    };

/** A password or key the server makes up once, at the first install, and never again. */
export interface AppTemplateSecret {
  key: string;
  /** What the owner sees above it on the dashboard. */
  label: string;
}

/** The health check that is built into a template's image, with other times. */
export interface AppTemplateHealthcheck {
  /** Copied from the image: the Runtime Bridge ignores a health check without a test. */
  test: readonly string[];
  intervalSeconds: number;
  timeoutSeconds: number;
  retries: number;
  startPeriodSeconds: number;
}

/**
 * Built-in app presets ("templates"). A template is only a bundle of safe defaults for the
 * normal `deploy_app` pipeline, with the exact same Locked Apartment rules as any other app
 * (non-root, no capabilities, no Docker socket, no host ports). T3 Code is built from
 * VPSAgent's own public repository; the ready-made apps run from their maker's image.
 */
export interface AppTemplateDefinition {
  id: AppTemplateId;
  name: string;
  /** One plain-English line for the owner. */
  summary: string;
  description: string;
  homepage: string;
  licence: string;
  source: AppTemplateSource;
  internalPort: number;
  probeHttp: boolean;
  probePath: string;
  cpuLimit: string;
  memoryLimitMb: number;
  /** Private by default: reached through its own outbound tunnel, or kept private until setup. */
  noDomain: boolean;
  /** True when the first visitor creates the admin account, so initial launch must stay private. */
  firstVisitorAdmin?: boolean | undefined;
  runtimeOptions: AppRuntimeOptions;
  /** Databases that come with the app, with the setting names it expects. */
  companions: readonly CompanionService[];
  /** Settings filled in at the install, and again later when one is missing. */
  fixedEnv: Readonly<Record<string, string>>;
  secrets: readonly AppTemplateSecret[];
  /** Setting that has to hold the app's own web address, e.g. "BASE_URL". */
  addressEnv: string | null;
  /** Null when the image has no health check of its own, or its own times are fine. */
  healthcheck: AppTemplateHealthcheck | null;
  /** Free disk its download needs, unpacked, including companion databases. */
  imageDiskMb: number | null;
  /**
   * What the owner does after the launch; `{address}` stands for the app's web address.
   * Empty for templates whose steps are for the AI (see `agentSteps`).
   */
  ownerSteps: readonly string[];
  /** Follow-up steps only an AI agent takes, returned to it after a deploy. */
  agentSteps?: readonly string[];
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
/** Prints the version the server runs. The full path skips a `t3` the user keeps in their home. */
export const T3_CODE_VERSION_COMMAND = "/usr/local/bin/t3 --version";

export const T3_CODE_TEMPLATE: AppTemplateDefinition = {
  id: "t3-code",
  name: "T3 Code",
  summary: "A workplace for AI coding agents.",
  description:
    "A full T3 Code server (Ubuntu 24.04, Node 24, pnpm, Python + uv, gh, git, ripgrep, jq, tmux, ffmpeg, ImageMagick, SQLite, build tools and Chromium) running as non-root user 'dev' with a kept home folder and a /workspace folder. With 6 GB of memory or more, agents can also open private screens to use apps with a window.",
  homepage: "https://t3.codes",
  licence: "MIT",
  source: {
    type: "git",
    repoUrl: VPSAGENT_TEMPLATE_REPO_URL,
    branch: VPSAGENT_TEMPLATE_REPO_BRANCH,
    dockerfilePath: "templates/t3-code/Dockerfile",
    buildTimeoutSeconds: 600,
  },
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
    gpu: false,
  },
  companions: [],
  fixedEnv: {},
  secrets: [],
  addressEnv: null,
  healthcheck: null,
  imageDiskMb: null,
  ownerSteps: [],
  agentSteps: [
    "1. Turn on T3 Connect (the server has no public address, so this is how the owner reaches it). Ask the owner for the email of their T3 account (an email is not a secret), then call exec_in_app with " +
      `"${T3_CODE_CONNECT_REQUEST_COMMAND}". ` +
      "Tell the owner to approve the new machine from a T3 Code app where they are already signed in. Check progress with " +
      `"${T3_CODE_CONNECT_REQUEST_STATUS_COMMAND}", then confirm with "${T3_CODE_CONNECT_STATUS_COMMAND}". ` +
      "If status says T3 Connect starts on next start, call restart_app once and check again.",
    "2. Pairing (optional, for devices not signed in to that T3 account): pairing links contain a one-time credential, so never mint them with exec_in_app (VPSAgent redacts them anyway). Send the owner the pairingDashboardUrl from this response; they click \"Create pairing link\" there.",
    "3. For keys such as GH_TOKEN or provider API keys, call request_app_env and share the returned dashboard link. Never ask for secrets in chat.",
    "4. Files in /home/dev (settings, downloaded tools, sign-ins) and /workspace (projects) are kept across restarts and rebuilds. To update T3 Code, the owner clicks Update in their T3 Code app, or you call rebuild_app (which reports the installed T3 version).",
    "5. Private agent screens (optional): the default 4 GB is too little, so they start switched off. With memoryLimitMb 6144 or more they switch on by themselves (1 screen at 6 GB, 2 at 8 GB, up to 4). The owner can set the variable T3_SCREENS to a number from 0 (off) to 8 instead.",
    "6. NVIDIA GPU (optional, off by default): on a server with an NVIDIA GPU and the NVIDIA Container Toolkit, passing gpu: true (or turning it on in the app's Settings) gives T3 Code the GPU with CUDA, nvidia-smi, and NVENC video encoding while keeping all container locks.",
  ],
};

export const APP_TEMPLATES = Object.fromEntries(
  [T3_CODE_TEMPLATE, ...READY_MADE_APPS].map((template) => [template.id, template]),
) as Readonly<Record<AppTemplateId, AppTemplateDefinition>>;

export function getAppTemplate(id: string): AppTemplateDefinition {
  const parsed = AppTemplateIdSchema.safeParse(id);
  if (!parsed.success) {
    throw new Error(
      `Unknown app template "${id}". Available templates: ${Object.keys(APP_TEMPLATES).join(", ")}.`,
    );
  }
  return APP_TEMPLATES[parsed.data];
}

/** The version in an image reference's tag, e.g. "2.5.13" for `app:v2.5.13-slim@sha256:…`. */
export function imageVersion(image: string | null | undefined): string | null {
  const tag = /:([\w][\w.-]*)(?:@sha256:[0-9a-f]+)?$/.exec(image ?? "")?.[1];
  return /^v?(\d+(?:\.\d+){1,3})(?![\d.])/.exec(tag ?? "")?.[1] ?? null;
}

/** The normalized image repository without registry defaults, tag, or digest. */
export function imageRepository(image: string | null | undefined): string {
  const bare = (image ?? "")
    .trim()
    .replace(/@sha256:[0-9a-f]+$/i, "")
    .replace(/:[\w][\w.-]*$/, "")
    .toLowerCase();
  const withoutHub = bare.replace(/^(?:(?:index\.|registry-1\.)?docker\.io)\//, "");
  return withoutHub.replace(/^library\/([^/]+)$/, "$1");
}

/** Below zero when `a` is older than `b`, above zero when it is newer. */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export type TemplateUpdateKind =
  /** The app runs exactly what this VPSAgent offers. */
  | "none"
  /** Same first version number: small and expected to be safe. */
  | "normal"
  /** Another first version number, or the installed version is unknown: ask first. */
  | "major"
  /** The app already runs something newer than this VPSAgent knows. Never go back. */
  | "newer";

/** Compares an installed app's image with the one its template offers now. */
export function templateUpdateKind(
  template: AppTemplateDefinition,
  installedImage: string | null,
): TemplateUpdateKind {
  if (template.source.type !== "image" || installedImage === template.source.image) {
    return "none";
  }
  const installed = imageVersion(installedImage);
  if (!installed) return "major";
  const order = compareVersions(installed, template.source.version);
  if (order > 0) return "newer";
  return installed.split(".")[0] === template.source.version.split(".")[0] ? "normal" : "major";
}

/** The owner's to-do list after a launch, with the app's real address filled in. */
export function templateOwnerSteps(
  template: AppTemplateDefinition,
  domain: string | null,
): string[] {
  if (template.ownerSteps.length === 0) return [];
  if (domain) {
    return template.ownerSteps.map((step) => step.replaceAll("{address}", `https://${domain}`));
  }
  return [
    "Give the app a web address first, under “Address” on this page. It cannot be opened without one.",
    ...template.ownerSteps.map((step) => step.replaceAll("{address}", "its address")),
  ];
}

/** Follow-up steps for an AI agent. Never contains a secret, only where the owner finds it. */
export function templateNextSteps(
  template: AppTemplateDefinition,
  domain: string | null,
): string[] {
  if (template.agentSteps) return [...template.agentSteps];
  return [
    `Tell the owner now, in this order, what to do next (they do these steps themselves on the app's dashboard page, firstStepsUrl): ${templateOwnerSteps(
      template,
      domain,
    )
      .map((step, index) => `(${index + 1}) ${step}`)
      .join(" ")}`,
    ...(template.secrets.length > 0
      ? [
          "The server made up the password itself. It is never shown to you: do not look for it in the app's settings, files or logs, and do not set your own. The owner clicks “Show password” on the dashboard.",
        ]
      : []),
    "The version is pinned. rebuild_app starts the installed version again; only a new deploy_app with the same template and slug moves the app to the version this VPSAgent offers. Data, settings and passwords are kept.",
  ];
}

/** What a template sets and callers may only repeat, never change. Undefined means free. */
function lockedTemplateValues(template: AppTemplateDefinition): Record<string, unknown> {
  const { source, runtimeOptions } = template;
  return {
    sourceType: source.type,
    ...(source.type === "git"
      ? {
          image: null,
          gitRepoUrl: source.repoUrl,
          dockerfilePath: source.dockerfilePath,
        }
      : {
          image: source.image,
          gitRepoUrl: null,
          gitBranch: null,
          gitCredentialId: null,
          dockerfilePath: "Dockerfile",
          companions: template.companions,
        }),
    internalPort: template.internalPort,
    runAsUser: runtimeOptions.runAsUser,
    dataMountTarget: runtimeOptions.dataMountTarget ?? "/app/data",
    mountWorkspace: runtimeOptions.mountWorkspace,
  };
}

function assertTemplateEnvUntouched(
  template: AppTemplateDefinition,
  envVars: unknown,
): void {
  if (!envVars || typeof envVars !== "object") return;
  const managed = [
    ...Object.keys(template.fixedEnv),
    ...template.secrets.map((secret) => secret.key),
    ...(template.addressEnv ? [template.addressEnv] : []),
    ...template.companions.flatMap(({ type, envKey }) => [
      ...(envKey ? [envKey] : []),
      type === "postgres" ? "POSTGRES_PASSWORD" : "REDIS_PASSWORD",
    ]),
  ];
  const touched = managed.filter((key) => Object.hasOwn(envVars, key));
  if (touched.length > 0) {
    throw new Error(
      `Template "${template.id}" sets ${touched.join(", ")} itself. Leave it out of envVars; the owner can change settings on the app's Variables page after the launch.`,
    );
  }
}

/**
 * Expands `{ template, slug, ... }` deploy input into a full Git or image deploy request.
 * Values the caller sets for tunable fields (name, CPU/RAM, process/shared-memory limits,
 * domain, other env vars, and the branch of a Git template) win; fields that define the
 * template must match it or be left out. A Git branch that is left out stays left out: only the
 * server knows which VPSAgent release it runs, and picks the branch or tag at the launch.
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
  const { source } = template;

  if (source.type === "git" && input.image !== undefined && input.image !== null) {
    throw new Error(
      `Template "${template.id}" builds its own image; do not pass image.`,
    );
  }
  const locked = lockedTemplateValues(template);
  for (const [field, lockedValue] of Object.entries(locked)) {
    const value = input[field];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (!sameValue(value, lockedValue)) {
      throw new Error(
        `Template "${template.id}" does not allow overriding ${field}.`,
      );
    }
  }
  assertTemplateEnvUntouched(template, input.envVars);

  const hasCustomDomain =
    typeof input.domain === "string" && input.domain.trim().length > 0;
  return {
    ...input,
    ...locked,
    template: template.id,
    name: input.name ?? template.name,
    probeHttp: input.probeHttp ?? template.probeHttp,
    probePath: input.probePath ?? template.probePath,
    cpuLimit: input.cpuLimit ?? template.cpuLimit,
    memoryLimitMb: input.memoryLimitMb ?? template.memoryLimitMb,
    noDomain: input.noDomain ?? (hasCustomDomain ? false : template.noDomain),
    // pidsLimit / shmSizeMb are left as given: the executor applies the template's
    // defaults only when neither this request nor the app's saved settings set them.
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
  const canonical = (list: unknown[]) =>
    JSON.stringify(
      list.map((item) =>
        Object.entries(item as Record<string, unknown>)
          .filter(([, value]) => value !== undefined)
          .sort(([x], [y]) => x.localeCompare(y)),
      ),
    );
  return canonical(a) === canonical(b);
}
