import crypto from "node:crypto";
import {
  type Actor,
  type AppRecord,
  type AppTemplateDefinition,
  READY_MADE_APPS,
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  getAppTemplate,
  imageRepository,
  imageVersion,
  resolveWorkloadRequirements,
  templateNextSteps,
  templateOwnerSteps,
  templateUpdateKind,
  type TemplateUpdateKind,
} from "@vpsagent/shared";
import type { DashboardLinks } from "./dashboard-links.js";
import type { AppExecutor, UpdateAppSettingsInput } from "./executor.js";

/** What the owner sees on an app's "First steps" page. Never contains a secret. */
export interface FirstSteps {
  name: string;
  summary: string;
  homepage: string;
  licence: string;
  steps: string[];
  /** Label of the password the server made up, or null when there is none (any more). */
  passwordLabel: string | null;
  installedVersion: string | null;
  offeredVersion: string;
  update: TemplateUpdateKind;
}

/** One entry of the shelf in the "New app" form. */
export interface ShelfEntry {
  id: string;
  name: string;
  summary: string;
  homepage: string;
  licence: string;
  version: string;
  /** The app together with the databases that come with it. */
  memoryMb: number;
  databases: string[];
  imageDiskMb: number;
  startsPrivate?: boolean | undefined;
}

const RELEASE_TAG = /^v\d+\.\d+\.\d+(?:[-.][\w.-]+)?$/;

/** The release tag this VPSAgent was installed from, or null when it follows a branch. */
async function installedReleaseTag(
  bridge: RuntimeBridge,
  templateRepoUrl: string,
): Promise<string | null> {
  const status = await bridge.getCoreUpdateStatus?.().catch(() => null);
  if (!status) return null;
  // A copy of VPSAgent has its own releases, which the template's repository does not know.
  const repo = `https://github.com/${status.releaseRepo ?? ""}.git`;
  if (repo.toLowerCase() !== templateRepoUrl.toLowerCase()) return null;
  const tag = status.installedFrom === "git" ? status.branch : status.currentReleaseTag;
  return tag && RELEASE_TAG.test(tag) ? tag : null;
}

/**
 * What a Git template is built from when nobody chose a branch: the release that this VPSAgent
 * runs, so that the recipe fits it, or else the template's own branch. An app that already
 * follows a branch stays on it.
 */
export async function templateBranch(
  template: AppTemplateDefinition,
  existing: AppRecord | null,
  bridge: RuntimeBridge,
): Promise<string | null> {
  const { source } = template;
  if (source.type !== "git") return null;
  const isInstalled =
    existing?.runtimeOptions.template === template.id && existing.gitRepoUrl === source.repoUrl;
  const pinned = isInstalled && RELEASE_TAG.test(existing.gitBranch ?? "") ? existing.gitBranch : null;
  if (isInstalled && !pinned) return existing.gitBranch ?? source.branch;
  return (await installedReleaseTag(bridge, source.repoUrl)) ?? pinned ?? source.branch;
}

/**
 * A rebuild moves an app from the recipe of an older release to the one VPSAgent runs now.
 * A preview shows the branch or tag it was made for, so it stays there.
 */
export async function rebuildBranch(app: AppRecord, bridge: RuntimeBridge): Promise<string | null> {
  const template = templateOf(app);
  const isPinned =
    !app.previewOfSlug &&
    template?.source.type === "git" &&
    app.gitRepoUrl === template.source.repoUrl &&
    RELEASE_TAG.test(app.gitBranch ?? "");
  return isPinned ? templateBranch(template, app, bridge) : app.gitBranch;
}

type DeployInput = {
  template?: string | undefined;
  allowMajorUpdate?: boolean | undefined;
  envVars: Record<string, string>;
  envSecretFlags?: Record<string, boolean> | undefined;
};

const templateOf = (app: AppRecord | null): AppTemplateDefinition | null =>
  app?.runtimeOptions.template ? getAppTemplate(app.runtimeOptions.template) : null;

/** Matches a ready-made template by Docker image repository. */
export const templateMatchingImage = (
  image: string | null | undefined,
): AppTemplateDefinition | null => {
  if (!image) return null;
  const repo = imageRepository(image);
  if (!repo) return null;
  return (
    READY_MADE_APPS.find(
      (candidate) =>
        candidate.source.type === "image" &&
        imageRepository(candidate.source.image) === repo,
    ) ?? null
  );
};

/** Matches an app's recorded template, or its ready-made image even if the template label was cleared. */
const templateMatchingApp = (app: AppRecord | null): AppTemplateDefinition | null => {
  const direct = templateOf(app);
  if (direct) return direct;
  if (!app || app.sourceType !== "image" || !app.image) return null;
  return templateMatchingImage(app.image);
};

/** The ready-made app this app was created from, or null for T3 Code and ordinary apps. */
const readyMadeOf = (app: AppRecord | null) => {
  const template = templateOf(app);
  return template?.source.type === "image" ? { ...template, source: template.source } : null;
};

/** True when an app runs the image its template offers, in any version. */
export function runsTemplateImage(
  template: AppTemplateDefinition,
  app: Pick<AppRecord, "sourceType" | "image" | "internalPort">,
): boolean {
  return (
    template.source.type === "image" &&
    app.sourceType === "image" &&
    imageRepository(app.image) === imageRepository(template.source.image) &&
    app.internalPort === template.internalPort
  );
}

/**
 * Deploying a ready-made app again is how it is updated. Whatever that request leaves out
 * stays as the owner has it now, instead of going back to the template's first defaults.
 */
export function keepInstalledTemplateValues(
  store: RegistryStore,
  raw: unknown,
  lookup: (slug: string) => AppRecord | null = (slug) => store.getApp(slug),
): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const input = raw as Record<string, unknown>;
  const app = typeof input.slug === "string" ? lookup(input.slug) : null;
  const template = readyMadeOf(app);
  if (!app || !template || template.id !== input.template) return raw;
  const saysAddress =
    (input.domain !== undefined && input.domain !== "") || input.noDomain !== undefined;
  return {
    ...input,
    name: input.name ?? app.name,
    cpuLimit: input.cpuLimit ?? app.cpuLimit,
    memoryLimitMb: input.memoryLimitMb ?? app.memoryLimitMb,
    ...(saysAddress ? {} : { domain: app.domain, noDomain: app.domain === null }),
  };
}

function assertTemplateFitsInstalledApp(
  template: AppTemplateDefinition,
  existing: AppRecord,
  allowMajorUpdate: boolean,
): void {
  if (template.source.type !== "image") return;
  const { slug } = existing;
  const installedTemplate = existing.runtimeOptions.template;
  const sameKeptFolder =
    (existing.runtimeOptions.dataMountTarget ?? null) ===
    template.runtimeOptions.dataMountTarget;
  if (
    !runsTemplateImage(template, existing) ||
    !sameKeptFolder ||
    (installedTemplate !== null && installedTemplate !== template.id)
  ) {
    throw new RuntimeBridgeError(
      409,
      `"${slug}" is already the short name of another app (${existing.name}). Choose a different short name for ${template.name}. Nothing was changed.`,
    );
  }
  const offered = template.source.version;
  const installed = imageVersion(existing.image);
  const kind = templateUpdateKind(template, existing.image);
  if (kind === "newer") {
    throw new RuntimeBridgeError(
      409,
      `"${slug}" already runs ${template.name} ${installed}, which is newer than the ${offered} this VPSAgent offers. Nothing was changed, because going back to an older version can damage the app's data. Update VPSAgent first.`,
    );
  }
  if (kind === "major" && !allowMajorUpdate) {
    throw new RuntimeBridgeError(
      409,
      `This would move "${slug}" from ${template.name} ${installed ?? "(unknown version)"} to ${offered}, a big step that can change the app or its data for good. Nothing was changed. Ask the owner first, and suggest that they save a recovery point on the app's “Settings” page. Then deploy again with allowMajorUpdate: true.`,
    );
  }
}

/**
 * One line for the owner's approval: which app, which version, and whether it is an update.
 * Refuses a deploy that cannot work before the owner is asked. Null for other deploys.
 */
export function describeTemplateDeploy(
  input: Pick<DeployInput, "template" | "allowMajorUpdate"> & { name: string; slug: string },
  existing: AppRecord | null,
): string | null {
  if (!input.template) return null;
  const template = getAppTemplate(input.template);
  if (template.source.type !== "image") return null;
  const { version } = template.source;
  if (!existing) {
    return `Install the ready-made app ${template.name} ${version} as "${input.name}" (${input.slug})`;
  }
  assertTemplateFitsInstalledApp(template, existing, input.allowMajorUpdate === true);
  const kind = templateUpdateKind(template, existing.image);
  const from = imageVersion(existing.image) ?? "an unknown version";
  return kind === "none"
    ? `Deploy the ready-made app ${template.name} ${version} again as "${input.name}" (${input.slug})`
    : `Update ${template.name} "${input.name}" (${input.slug}) from ${from} to ${version}${
        kind === "major" ? ". This is a big step: save a recovery point first" : ""
      }`;
}

/**
 * Adds a template's own settings to a deploy: safe defaults that are still missing, the
 * app's address, and, only when the app is brand new, freshly made-up secrets. An app that
 * exists keeps its secrets whatever happens: replacing them would lock the owner out.
 */
export function addTemplateSettings(
  input: DeployInput,
  existing: AppRecord | null,
  existingEnv: Readonly<Record<string, string>>,
  newDomain: string | null,
): void {
  if (!input.template) return;
  const template = getAppTemplate(input.template);
  if (existing) {
    assertTemplateFitsInstalledApp(template, existing, input.allowMajorUpdate === true);
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(template.fixedEnv)) {
    if (existingEnv[key] === undefined) env[key] = value;
  }
  const domain = newDomain ?? existing?.domain ?? null;
  if (template.addressEnv && domain) {
    env[template.addressEnv] = `https://${domain}`;
  }
  const secretFlags: Record<string, boolean> = {};
  if (!existing) {
    for (const { key } of template.secrets) {
      env[key] = crypto.randomBytes(24).toString("base64url");
      secretFlags[key] = true;
    }
  } else {
    for (const { key } of template.secrets) {
      secretFlags[key] = true;
    }
  }
  input.envVars = { ...input.envVars, ...env };
  input.envSecretFlags = { ...input.envSecretFlags, ...secretFlags };
}

/** Secret variable names managed by an app's template (always kept private/scrubbed). */
export function templateSecretKeySet(
  existing: AppRecord | null,
  templateId?: string | undefined,
): Set<string> {
  const keys = new Set<string>();
  for (const secret of templateMatchingApp(existing)?.secrets ?? []) {
    keys.add(secret.key);
  }
  if (templateId) {
    try {
      for (const secret of getAppTemplate(templateId).secrets) {
        keys.add(secret.key);
      }
    } catch {
      // Unknown template IDs are rejected elsewhere.
    }
  }
  return keys;
}

/**
 * Returns the first-visitor-admin template when an operation would publish a first-visitor-admin
 * app to a public domain without it already having been published as that same app.
 */
export function firstPublicationAdminTemplate(
  existing: AppRecord | null,
  templateId: string | null | undefined,
  newDomain: string | null,
  incomingImage?: string | null,
): AppTemplateDefinition | null {
  if (!newDomain) return null;
  const existingTemplate = templateMatchingApp(existing);
  let incomingTemplate: AppTemplateDefinition | null = null;
  if (templateId) {
    try {
      incomingTemplate = getAppTemplate(templateId);
    } catch {
      incomingTemplate = null;
    }
  } else if (incomingImage) {
    incomingTemplate = templateMatchingImage(incomingImage);
  } else {
    incomingTemplate = existingTemplate;
  }
  if (!incomingTemplate?.firstVisitorAdmin) return null;
  // Already installed AND already published as this exact first-visitor-admin app.
  if (existing && existing.domain !== null && existingTemplate?.id === incomingTemplate.id) {
    return null;
  }
  return incomingTemplate;
}

/** True only when the Runtime Bridge confirms a live password gate on this app. */
export async function hasConfirmedHostPassword(
  bridge: RuntimeBridge,
  slug: string,
): Promise<boolean> {
  if (!bridge.appPassword) return false;
  try {
    const status = await bridge.appPassword({ action: "status", slug });
    return status.passwordProtected === true;
  } catch {
    return false;
  }
}

/**
 * Apps whose first visitor becomes administrator must start private on initial launch (or when
 * replacing a different app) so nobody can claim the admin account before the owner is ready.
 * Once installed as that app, updates keep whatever address the owner connected.
 */
export function assertSafeFirstVisitorLaunch(
  input: Pick<DeployInput, "template"> & { image?: string | null | undefined },
  existing: AppRecord | null,
  safeDomain: string | null,
  actor: Actor,
): void {
  if (!safeDomain) return;
  let template: AppTemplateDefinition | null = null;
  if (input.template) {
    template = getAppTemplate(input.template);
  } else if (input.image) {
    template = templateMatchingImage(input.image);
  }
  if (!template?.firstVisitorAdmin) return;
  if (existing && templateMatchingApp(existing)?.id === template.id) return;
  throw new RuntimeBridgeError(
    400,
    `${template.name} lets the first visitor create the administrator account, so it must start private (no web address yet). ${
      actor === "agent"
        ? "Launch it without a domain, then send the owner to First steps so they can connect an address when they are ready to open it right away."
        : "Launch it private first, then connect its web address on First steps when you are ready to open it and create your account right away."
    }`,
  );
}

/** After an address change: tells the app its new address, which restarts it once. */
export async function syncTemplateAddress(
  executor: Pick<AppExecutor, "updateAppEnv">,
  store: RegistryStore,
  app: AppRecord,
  actor: Actor,
  actorTokenId?: string | null,
): Promise<AppRecord> {
  const key = templateOf(app)?.addressEnv;
  if (!key || !app.domain) return app;
  const value = `https://${app.domain}`;
  if (store.getAppEnvMapForRuntime(app.slug)[key] === value) return app;
  try {
    return await executor.updateAppEnv(
      app.slug,
      { vars: [{ key, value, isSecret: false }] },
      actor,
      actorTokenId,
    );
  } catch (err) {
    throw new RuntimeBridgeError(
      502,
      `The address is now ${app.domain}, but ${app.name} could not be restarted to learn about it. Save the address once more to try again, or set ${key} to ${value} under “Variables”. (${
        err instanceof Error ? err.message : String(err)
      })`,
    );
  }
}

/** The secrets of a ready-made app are the owner's business: an AI may not replace them. */
export function assertAgentLeavesTemplateSecrets(
  app: AppRecord | null,
  keys: readonly string[],
): void {
  const secrets = templateMatchingApp(app)?.secrets.map((secret) => secret.key) ?? [];
  const touched = keys.find((key) => secrets.includes(key.trim()));
  if (app && touched) {
    throw new RuntimeBridgeError(
      403,
      `Only the owner can change or remove ${touched} of "${app.slug}", in the dashboard under “Variables”. Nothing was changed.`,
    );
  }
}

/** Plain reason why a settings change would break a template app, or null when it is fine. */
export function templateSettingsConflict(
  current: AppRecord,
  input: UpdateAppSettingsInput,
): string | null {
  const template = templateOf(current);
  if (!template) return null;
  const { source } = template;
  const portChanges =
    input.internalPort !== undefined && input.internalPort !== template.internalPort;
  const origin = `App "${current.slug}" was created from the ${template.id} template`;
  if (source.type === "git") {
    return portChanges ||
      (input.dockerfilePath !== undefined && input.dockerfilePath !== source.dockerfilePath)
      ? `${origin}, so its port and Dockerfile are fixed. Redeploy it as an ordinary app to change them.`
      : null;
  }
  const types = (companions: AppRecord["companions"]) =>
    companions
      .map(({ type, version }) => `${type}:${version ?? ""}`)
      .sort()
      .join();
  if (input.image !== undefined && input.image.trim() !== current.image) {
    return `${origin}, so its version is fixed here. Use “Update” on the app's “First steps” page, or deploy the same template again.`;
  }
  return portChanges ||
    (input.companions !== undefined &&
      types(input.companions) !== types(current.companions))
    ? `${origin}, so its port and database are fixed. Without them the app would stop working or lose its data.`
    : null;
}

/** What an AI gets back after deploying a template: steps and links, never a secret. */
export function templateFollowUp(
  links: DashboardLinks,
  templateId: string,
  slug: string,
  domain: string | null,
): Record<string, unknown> {
  const template = getAppTemplate(templateId);
  return {
    afterDeploySteps: templateNextSteps(template, domain),
    ...(template.id === "t3-code"
      ? { pairingDashboardUrl: links.app(slug, "pairing") }
      : { firstStepsUrl: links.app(slug, "start") }),
  };
}

export function readyMadeShelf(templates: readonly AppTemplateDefinition[]): ShelfEntry[] {
  return templates.flatMap((template) =>
    template.source.type === "image"
      ? [
          {
            id: template.id,
            name: template.name,
            summary: template.summary,
            homepage: template.homepage,
            licence: template.licence,
            version: template.source.version,
            memoryMb: resolveWorkloadRequirements({ template: template.id }).totalMemoryMb,
            databases: template.companions.map(({ type }) =>
              type === "postgres" ? "Postgres" : "Redis",
            ),
            imageDiskMb: template.imageDiskMb ?? 0,
            ...(template.firstVisitorAdmin ? { startsPrivate: true } : {}),
          },
        ]
      : [],
  );
}

export function firstStepsFor(store: RegistryStore, slug: string): FirstSteps {
  const app = store.getApp(slug);
  const template = readyMadeOf(app);
  if (!app || !template) {
    throw new RuntimeBridgeError(404, `"${slug}" is not a ready-made app.`);
  }
  return {
    name: template.name,
    summary: template.summary,
    homepage: template.homepage,
    licence: template.licence,
    steps: templateOwnerSteps(template, app.domain),
    passwordLabel: savedSecret(store, app, template)?.label ?? null,
    installedVersion: imageVersion(app.image),
    offeredVersion: template.source.version,
    update: templateUpdateKind(template, app.image),
  };
}

/** Owner only, and only over the dashboard: the password the server made up at the install. */
export function revealFirstPassword(
  store: RegistryStore,
  slug: string,
): { label: string; password: string } {
  const app = store.getApp(slug);
  const template = readyMadeOf(app);
  const secret = app && template ? savedSecret(store, app, template) : null;
  if (!app || !secret) {
    throw new RuntimeBridgeError(404, `There is no saved password for "${slug}".`);
  }
  store.recordAudit({
    actor: "user",
    action: "reveal_first_password",
    targetSlug: slug,
    summary: `Showed the ${secret.key} of "${slug}" on the dashboard`,
    riskLevel: "medium",
  });
  return { label: secret.label, password: secret.password };
}

function savedSecret(
  store: RegistryStore,
  app: AppRecord,
  template: AppTemplateDefinition,
): { key: string; label: string; password: string } | null {
  if (template.secrets.length === 0) return null;
  const env = store.getAppEnvMapForRuntime(app.slug);
  const secret = template.secrets.find(({ key }) => env[key]);
  return secret ? { ...secret, password: env[secret.key]! } : null;
}
