import type { AppTemplateDefinition } from "./app-templates.js";
import type { AppRuntimeOptions, AppTemplateId } from "./types.js";

/**
 * The shelf of ready-made apps: well-known open-source apps that run from the maker's own
 * image inside the unchanged Locked Apartment (numeric non-root user, no capabilities, no
 * host ports, no Docker socket, one kept folder, at most Postgres next to it).
 *
 * Every fact below (port, user, kept folder, settings, CPU types, licence, digest) was read
 * from the maker's documentation, source and image registry on 2026-12-23.
 *
 * Rules for whoever changes this file:
 * - Pin an exact version AND the digest of the multi-CPU image index. Never use `latest`.
 * - An installed app only moves to a new version when its owner (or the AI, with approval)
 *   deploys the template again. A new first version number additionally asks for a clear yes.
 * - Never raise the Postgres version of an existing app here: Postgres cannot open the kept
 *   files of another major version, so the app would lose its database.
 * - Never remove a setting or secret an installed app may still depend on.
 * - An app that needs root, a capability, a host port or a second kept folder does not belong
 *   here. The apartment rules do not bend.
 */

/** Postgres major version of every ready-made app. See the rule above before touching it. */
const READY_MADE_POSTGRES_VERSION = "16-alpine";

function apartment(
  template: AppTemplateId,
  runAsUser: string,
  dataMountTarget: string | null,
): AppRuntimeOptions {
  return {
    template,
    runAsUser,
    dataMountTarget,
    mountWorkspace: false,
    pidsLimit: null,
    shmSizeMb: null,
    gpu: false,
  };
}

/**
 * Images with their own health check look at it only once a minute, which is longer than
 * VPSAgent waits after a start. This keeps the image's own test, with quicker times. Compare
 * the test with the new image's when a version is raised.
 */
const quickerHealthcheck = (...test: string[]) => ({
  test,
  intervalSeconds: 15,
  timeoutSeconds: 10,
  retries: 5,
  startPeriodSeconds: 60,
});

const FIRST_VISITOR_WARNING =
  "This app starts private so nobody else can claim the admin account first. Open its Address page when you are ready, connect your web address, and open it right away to create your account.";

export const UPTIME_KUMA_TEMPLATE: AppTemplateDefinition = {
  id: "uptime-kuma",
  name: "Uptime Kuma",
  summary: "Watches your websites and apps, and warns you when one goes down.",
  description:
    "Uptime Kuma, a monitor for websites and services with alerts by email, Telegram, Discord and many others.",
  homepage: "https://uptime.kuma.pet",
  licence: "MIT",
  source: {
    type: "image",
    version: "2.5.13",
    image:
      "louislam/uptime-kuma:2.5.13-slim-rootless@sha256:fcd08ebd043fbd3ab05a5d58d908d64fe72d05afab67aa0616aa7e623c4bd227",
  },
  internalPort: 3001,
  probeHttp: true,
  probePath: "/",
  cpuLimit: "0.5",
  memoryLimitMb: 512,
  noDomain: true,
  firstVisitorAdmin: true,
  runtimeOptions: apartment("uptime-kuma", "1000:1000", null),
  companions: [],
  // Skips the "which database?" screen: SQLite in the kept folder.
  fixedEnv: { UPTIME_KUMA_DB_TYPE: "sqlite" },
  secrets: [],
  addressEnv: null,
  healthcheck: quickerHealthcheck("CMD-SHELL", "extra/healthcheck"),
  imageDiskMb: 800,
  ownerSteps: [
    `Open {address} now and create your account. ${FIRST_VISITOR_WARNING}`,
    "Click “Add New Monitor”, keep the type “HTTP(s)” and type the address of a website or app you want watched.",
    "Monitors of the type “Ping” do not work here, because VPSAgent keeps every app locked down. Use “HTTP(s)” or “TCP Port” instead.",
  ],
};

export const VAULTWARDEN_TEMPLATE: AppTemplateDefinition = {
  id: "vaultwarden",
  name: "Vaultwarden",
  summary: "Your own password manager. Works with the free Bitwarden apps and browser add-ons.",
  description:
    "Vaultwarden, a small password manager server that works with the official Bitwarden apps. Sign-up is closed except for people the owner invites.",
  homepage: "https://github.com/dani-garcia/vaultwarden",
  licence: "AGPL-3.0",
  source: {
    type: "image",
    version: "1.38.0",
    image:
      "vaultwarden/server:1.38.0@sha256:56a42f2a8c00a9cdc4ba9e4bcbbe752799d2fa602544b380aa487ca1013ff950",
  },
  internalPort: 8080,
  probeHttp: true,
  probePath: "/alive",
  cpuLimit: "0.5",
  memoryLimitMb: 256,
  noDomain: false,
  // The image does not name a user, so VPSAgent picks a non-root one and port 8080 for it.
  runtimeOptions: apartment("vaultwarden", "1000:1000", "/data"),
  companions: [],
  fixedEnv: {
    ROCKET_PORT: "8080",
    SIGNUPS_ALLOWED: "false",
    // Caddy fills this header in itself; a visitor could fake the default (X-Real-IP).
    IP_HEADER: "X-Forwarded-For",
  },
  secrets: [{ key: "ADMIN_TOKEN", label: "Admin page password" }],
  addressEnv: "DOMAIN",
  healthcheck: quickerHealthcheck("CMD", "/healthcheck.sh"),
  imageDiskMb: 500,
  ownerSteps: [
    "Click “Show password” on this page to see the admin page password, and copy it.",
    "Open {address}/admin, sign in with it, choose “Users” and invite your own email address. No email is sent.",
    "Open {address}, choose “Create account” and use that same email address. Everyone you did not invite stays locked out.",
    "Keep your master password somewhere safe. Nobody can recover it for you, not even VPSAgent.",
    "In the Bitwarden app or browser add-on, choose “Self-hosted” and enter {address}.",
    "Change settings under “Variables” on this page, not on Vaultwarden's own admin page: what you save there wins over VPSAgent, including the web address.",
  ],
};

export const MINIFLUX_TEMPLATE: AppTemplateDefinition = {
  id: "miniflux",
  name: "Miniflux",
  summary: "A calm news reader: follow websites and blogs in one place, without ads.",
  description:
    "Miniflux, a minimalist RSS and Atom feed reader with its own Postgres database.",
  homepage: "https://miniflux.app",
  licence: "Apache-2.0",
  source: {
    type: "image",
    version: "2.3.6",
    image:
      "ghcr.io/miniflux/miniflux:2.3.6@sha256:80e9be0525e4aa9f73af94eeead7aa95bbbde719539ca0622ff9c344c6c7e4bf",
  },
  internalPort: 8080,
  probeHttp: true,
  probePath: "/healthcheck",
  cpuLimit: "0.5",
  memoryLimitMb: 256,
  noDomain: false,
  runtimeOptions: apartment("miniflux", "65534:65534", null),
  companions: [
    { type: "postgres", version: READY_MADE_POSTGRES_VERSION, envKey: "DATABASE_URL" },
  ],
  fixedEnv: {
    RUN_MIGRATIONS: "1",
    CREATE_ADMIN: "1",
    ADMIN_USERNAME: "admin",
    // The database sits on the app's own private network and has no certificate.
    PGSSLMODE: "disable",
  },
  // Miniflux reads it only while no user called "admin" exists yet.
  secrets: [{ key: "ADMIN_PASSWORD", label: "First password of the user “admin”" }],
  addressEnv: "BASE_URL",
  healthcheck: null,
  imageDiskMb: 500,
  ownerSteps: [
    "Click “Show password” on this page to see your first password, and copy it.",
    "Open {address} and sign in as “admin” with it. Nobody can sign up on their own.",
    "Choose your own password in Miniflux under “Settings”. The one on this page then no longer works.",
    "Choose “Feeds”, then “Add feed”, and paste the address of a website you like to read.",
  ],
};

export const ACTUAL_BUDGET_TEMPLATE: AppTemplateDefinition = {
  id: "actual-budget",
  name: "Actual Budget",
  summary: "Keeps track of your money with a simple monthly budget, on all your devices.",
  description:
    "Actual Budget, a private budgeting app that keeps budgets in sync between devices.",
  homepage: "https://actualbudget.org",
  licence: "MIT",
  source: {
    type: "image",
    version: "26.12.0",
    image:
      "actualbudget/actual-server:26.12.0@sha256:8d54b6672b0f006b24280899baa16feb84f68b4e79b14040aaaed4227ebe3316",
  },
  internalPort: 5006,
  probeHttp: true,
  probePath: "/health",
  cpuLimit: "0.5",
  memoryLimitMb: 512,
  noDomain: true,
  firstVisitorAdmin: true,
  runtimeOptions: apartment("actual-budget", "1001:1001", "/data"),
  companions: [],
  fixedEnv: { ACTUAL_DATA_DIR: "/data" },
  secrets: [],
  addressEnv: null,
  healthcheck: null,
  imageDiskMb: 600,
  ownerSteps: [
    `Open {address} now and choose a password. ${FIRST_VISITOR_WARNING}`,
    "Start a new budget, or import one you already have.",
    "Open the same address on your phone or another computer to use the same budget there.",
  ],
};

export const TRILIUM_TEMPLATE: AppTemplateDefinition = {
  id: "trilium",
  name: "Trilium Notes",
  summary: "Your personal notebook: write, link and find notes of any size.",
  description:
    "Trilium Notes, a personal knowledge base with rich notes in a tree, search and note history.",
  homepage: "https://triliumnotes.org",
  licence: "AGPL-3.0",
  source: {
    type: "image",
    version: "0.108.1",
    image:
      "triliumnext/trilium:v0.108.1@sha256:a023f1a6ffec527b0c4bff509f2f9a910aabeed7ec9be7858067646b99487bce",
  },
  internalPort: 8080,
  probeHttp: true,
  probePath: "/api/health-check",
  cpuLimit: "0.5",
  memoryLimitMb: 512,
  noDomain: true,
  firstVisitorAdmin: true,
  runtimeOptions: apartment("trilium", "1000:1000", "/data"),
  companions: [],
  fixedEnv: { TRILIUM_DATA_DIR: "/data", TRILIUM_PORT: "8080" },
  secrets: [],
  addressEnv: null,
  healthcheck: quickerHealthcheck("CMD-SHELL", "sh /usr/src/app/docker_healthcheck.sh"),
  imageDiskMb: 600,
  ownerSteps: [
    `Open {address} now, start as a new user and choose a password. ${FIRST_VISITOR_WARNING}`,
    "Write your first note.",
    "Want the desktop app too? Choose there to sync with a server and enter {address}.",
  ],
};

/** In the order the dashboard shows them. */
export const READY_MADE_APPS: readonly AppTemplateDefinition[] = [
  UPTIME_KUMA_TEMPLATE,
  VAULTWARDEN_TEMPLATE,
  MINIFLUX_TEMPLATE,
  ACTUAL_BUDGET_TEMPLATE,
  TRILIUM_TEMPLATE,
];

/** The shelf in one line, for the AI's tool texts. */
export const READY_MADE_APP_LIST = READY_MADE_APPS.map(
  ({ id, summary }) => `"${id}" (${summary.replace(/\.$/, "")})`,
).join(", ");
