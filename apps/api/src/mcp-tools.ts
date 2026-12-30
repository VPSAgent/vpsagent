import {
  AppTemplateIdSchema,
  MAX_EXTRA_DOMAINS,
  READY_MADE_APP_LIST,
  T3_CODE_CONNECT_REQUEST_COMMAND,
} from "@vpsagent/shared";
import { TASK_TOOLS, TASK_TOOL_ANNOTATIONS } from "./mcp-task-definitions.js";
import { AUTO_BUILD_KINDS } from "./project-kinds.js";

const TEMPLATE_IDS = AppTemplateIdSchema.options;

export interface McpToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

const TOOL_ANNOTATIONS: Record<string, McpToolAnnotations> = {
  ...TASK_TOOL_ANNOTATIONS,
  diagnose: {
    title: "Diagnose Server or App",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_host_health: {
    title: "Get Server Health",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_host_performance: {
    title: "Get Server Performance & Container Telemetry",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_telemetry_history: {
    title: "Get Historical Server Telemetry",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_github_repos: {
    title: "List Accessible GitHub Repositories",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  list_apps: {
    title: "List Managed Apps",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_app_logs: {
    title: "Read App Logs",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inspect_app: {
    title: "Inspect App & Security",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_approvals: {
    title: "List Approval Requests",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  wait_for_approval: {
    title: "Wait for Human Approval",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_audit_history: {
    title: "Search Activity History",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_setup_status: {
    title: "Check Domain & HTTPS Status",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_files: {
    title: "List Server Files",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  read_file: {
    title: "Read Server File",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_services: {
    title: "List System Services",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  deploy_app: {
    title: "Deploy App",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  rebuild_app: {
    title: "Rebuild App",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  rollback_app: {
    title: "Rollback App",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  update_app_settings: {
    title: "Update App Settings",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  update_app_env: {
    title: "Update App Environment",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  request_app_env: {
    title: "Request App Environment Variables",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  set_app_domain: {
    title: "Set App Domain",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  start_app: {
    title: "Start App",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  restart_app: {
    title: "Restart App",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  stop_app: {
    title: "Stop App",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  delete_app: {
    title: "Delete App",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  exec_in_app: {
    title: "Run Command Inside App",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  run_host_command: {
    title: "Run Server Command",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  write_file: {
    title: "Write Server File",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  delete_file: {
    title: "Delete Server File",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  manage_service: {
    title: "Manage System Service",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  get_vps_restart_status: {
    title: "Check VPS Restart Recovery",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  restart_vps: {
    title: "Restart Entire VPS",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  shutdown_vps: {
    title: "Shut Down Entire VPS",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  get_server_info: {
    title: "Get Server Info",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inspect_git_repo: {
    title: "Inspect Git Repository",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  get_deployment: {
    title: "Get Deployment Status",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_deployments: {
    title: "List Deployments",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_previews: {
    title: "List Preview Deployments",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  create_preview: {
    title: "Create Preview Deployment",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  extend_preview: {
    title: "Extend Preview Expiry",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  delete_preview: {
    title: "Delete Preview Deployment",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  promote_preview: {
    title: "Promote Preview to Production",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  docker_cleanup: {
    title: "Clean Up Unused Docker Space",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
};

const RAW_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "get_server_info",
    description:
      "Read VPSAgent server capabilities, live CPU/RAM/disk headroom, NVIDIA GPU availability, configured default apps base domain, dashboard URL, and your current visitor pass permissions and app restrictions.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "diagnose",
    description:
      "Check health, resource pressure and recent deployments without making changes. Returns findings with severity, reason and suggested next steps. Omit slug for the server; app-locked passes must specify an allowed app.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", minLength: 2, maxLength: 48 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_host_health",
    description:
      "Read live server CPU (real utilization & user/system/iowait/steal breakdown), load averages (1m/5m/15m), memory & swap, disk & network I/O, PSI pressure stalls, uptime, disk space, bottleneck insights, and running app counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_host_performance",
    description:
      "Read a detailed live VPS performance report: true CPU utilization & breakdown (user, system, disk I/O wait, shared-host steal), memory & swap pressure, Linux PSI stalls, disk & network throughput, per-container CPU/RAM/I/O stats, top host processes, recent range summary (avg/p95/max), and plain-English bottleneck insights.",
    inputSchema: {
      type: "object",
      properties: {
        range: {
          type: "string",
          enum: ["15m", "1h", "6h", "24h"],
          default: "1h",
          description:
            "Time window for summary statistics (min/avg/p95/max): 15m, 1h, 6h, or 24h.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_telemetry_history",
    description:
      "Read persisted historical VPS telemetry time-series samples (CPU %, steal %, I/O wait %, load averages, memory & swap %, disk & network I/O rates, and PSI pressure) plus min/avg/p95/max summaries for diagnosing intermittent slowdowns.",
    inputSchema: {
      type: "object",
      properties: {
        range: {
          type: "string",
          enum: ["15m", "1h", "6h", "24h"],
          default: "1h",
          description: "Historical time window: 15m, 1h, 6h, or 24h.",
        },
        maxPoints: {
          type: "integer",
          minimum: 10,
          maximum: 120,
          default: 60,
          description: "Maximum downsampled data points to return (10–120).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_github_repos",
    description:
      "List public and private GitHub repositories accessible via the owner's saved GitHub access token(s) in VPSAgent (never exposes raw tokens).",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional text filter matching repository name or description",
        },
        credentialId: {
          type: "string",
          description:
            "Optional saved GitHub credential ID (ghc_...) to list repos for",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 30,
        },
      },
    },
  },
  {
    name: "inspect_git_repo",
    description:
      `Inspect a public or private HTTPS GitHub repository before deploying. Automatically uses saved GitHub access tokens when needed (or an optional gitCredentialId). Detects Dockerfile or auto-build runtime (${AUTO_BUILD_KINDS}), suggested port, slug/name, database hints, preview domain, and .env.example key names (never values). When it cannot tell how to start the project, detectedRuntime is "unknown" and buildPlanSummary says what to add to the repo.`,
    inputSchema: {
      type: "object",
      properties: {
        gitRepoUrl: {
          type: "string",
          description: "HTTPS GitHub repository URL (public or private)",
        },
        gitBranch: {
          type: "string",
          description: "Optional branch name (defaults to repository default branch)",
        },
        gitCredentialId: {
          type: "string",
          description:
            "Optional saved GitHub credential ID (ghc_...) to use for private repos",
        },
        dockerfilePath: {
          type: "string",
          description: "Optional Dockerfile path (defaults to Dockerfile / auto-detect)",
        },
      },
      required: ["gitRepoUrl"],
    },
  },
  {
    name: "list_apps",
    description:
      "List apps managed by VPSAgent (scoped to your visitor pass's allowed apps if restricted) with live status, commit SHA, and detected runtime.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_deployment",
    description:
      "Check live progress, phase, commit SHA, detected runtime, redacted build logs, live URL, and missing secret settings link for a deployment ID.",
    inputSchema: {
      type: "object",
      properties: {
        deploymentId: {
          type: "string",
          description: "Deployment ID returned by deploy_app or rebuild_app (e.g. dep_...)",
        },
      },
      required: ["deploymentId"],
    },
  },
  {
    name: "list_deployments",
    description:
      "List recent deployments and build statuses, optionally filtered by app slug.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Optional app slug filter" },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 10,
        },
      },
    },
  },
  {
    name: "get_app_logs",
    description:
      "Read recent container logs for an app (all secrets are automatically scrubbed and output is byte-budgeted).",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "App slug identifier" },
        tail: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 100,
          description: "Number of recent log lines to return",
        },
        since: {
          type: "string",
          description:
            'Only return lines written after an earlier call: pass "start" first, then the `cursor` of the last answer. `skipped` means lines are missing in between. An answer without `cursor` comes from an older server and has the newest lines again.',
        },
      },
      required: ["slug"],
    },
  },
  {
    name: "inspect_app",
    description:
      "Inspect an app's live container health, Locked Apartment security compliance, masked env variable names, missing .env.example keys, and direct dashboard secrets link. app.passwordProtected means visitors need a password on every address; only the owner can change that, in the dashboard.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        probeHttp: { type: "boolean", default: false },
        probePath: { type: "string", default: "/" },
        checkAddresses: {
          type: "boolean",
          default: false,
          description:
            "true also visits every saved web address (up to 20 s) and returns addressCheck: working, not_pointing, tls_failed, unprotected or unknown, with a reason. No addressCheck in the answer means that server's version cannot do this yet.",
        },
      },
      required: ["slug"],
    },
  },
  {
    name: "list_approvals",
    description: "List pending and recent approval requests in the dashboard queue.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["pending", "approved", "rejected", "executed", "failed"],
        },
      },
    },
  },
  {
    name: "deploy_app",
    description:
      `Deploy a prebuilt Docker image or a public/private HTTPS GitHub repo (with a Dockerfile OR auto-detected: ${AUTO_BUILD_KINDS}) into a Locked Apartment. Long builds continue in the background and return a deploymentId to poll via get_deployment. Built-in preset: pass template "t3-code" with just a slug to spin up a full T3 Code server (Ubuntu, Node 24, pnpm, Python + uv, gh, ffmpeg, build tools, Chromium, and private agent screens from 6 GB of memory; private by default; 2 CPUs / 4 GB). After it is running, follow the returned afterDeploySteps: turn on T3 Connect with exec_in_app "${T3_CODE_CONNECT_REQUEST_COMMAND}", send the owner pairingDashboardUrl for pairing links (never mint them via exec_in_app), and use request_app_env for keys like GH_TOKEN. Ready-made apps: ${READY_MADE_APP_LIST}. Pass one of these as template with a slug (for vaultwarden and miniflux you may also pass a domain when there is no apps base domain; uptime-kuma, actual-budget and trilium must start private without a domain because their first visitor becomes administrator — the owner connects a web address when ready). Image, port, user, database and safe settings are filled in and passwords are made up on the server, where only the owner can see them. Pass the returned afterDeploySteps and firstStepsUrl on to the owner right away. Calling deploy_app again with the same template and slug updates the app to the version this server offers and keeps its data.`,
    inputSchema: {
      type: "object",
      properties: {
        template: {
          type: "string",
          enum: TEMPLATE_IDS,
          description:
            "Built-in preset. It fills in everything (source, port, user, kept folder, database) so only slug is required. You may still set name, cpuLimit, memoryLimitMb, pidsLimit, shmSizeMb, gpu, domain/noDomain, envVars and, for 't3-code', gitBranch.",
        },
        allowMajorUpdate: {
          type: "boolean",
          description:
            "Only when updating a ready-made app: the owner agreed to a big version step. Never set it without asking them first.",
        },
        slug: { type: "string" },
        name: { type: "string" },
        sourceType: { type: "string", enum: ["image", "git"] },
        image: { type: "string" },
        gitRepoUrl: { type: "string" },
        gitBranch: { type: "string" },
        gitCredentialId: {
          type: "string",
          description:
            "Optional saved GitHub credential ID (ghc_...) to use when cloning a private GitHub repository",
        },
        dockerfilePath: {
          type: "string",
          default: "auto",
          description:
            "Relative Dockerfile path, or 'auto' to use repo Dockerfile if present and auto-detect otherwise.",
        },
        domain: {
          type: ["string", "null"],
          description:
            "Custom domain, omit to auto-use <slug>.<appsBaseDomain> when configured, or pass null for private app.",
        },
        noDomain: {
          type: "boolean",
          description: "Set true to keep app private with no public domain even if appsBaseDomain is configured.",
        },
        internalPort: {
          type: "integer",
          description:
            "Container internal port (optional for GitHub repos — auto-detected when omitted).",
        },
        probeHttp: { type: "boolean", default: true },
        probePath: { type: "string", default: "/" },
        cpuLimit: { type: "string", default: "0.5" },
        memoryLimitMb: { type: "integer", default: 512 },
        companions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["postgres", "redis"] },
              version: { type: "string" },
              envKey: { type: "string" },
            },
            required: ["type"],
          },
        },
        envVars: {
          type: "object",
          additionalProperties: { type: "string" },
        },
        runAsUser: {
          type: ["string", "null"],
          description:
            "Run the app as a numeric non-root user, 'uid' or 'uid:gid' (e.g. '1000:1000'). Its kept folders are made writable for that user.",
        },
        dataMountTarget: {
          type: ["string", "null"],
          description:
            "Where the kept ./data folder appears inside the container: '/app/data' (default), '/data', or a home folder like '/home/dev' (needs runAsUser).",
        },
        mountWorkspace: {
          type: "boolean",
          description: "Also keep a ./workspace folder mounted at /workspace.",
        },
        pidsLimit: {
          type: ["integer", "null"],
          minimum: 64,
          maximum: 4096,
          description: "Max processes in the app container (default 512).",
        },
        shmSizeMb: {
          type: ["integer", "null"],
          minimum: 16,
          maximum: 1024,
          description:
            "Shared memory (/dev/shm) in MB, e.g. 512 for headless Chrome (default: Docker's 64).",
        },
        gpu: {
          type: "boolean",
          default: false,
          description:
            "Give the app container access to the server's NVIDIA GPU (CUDA compute, utility/nvidia-smi, and NVENC video encoding) while keeping all container locks. Off by default. Only works on servers with a working NVIDIA GPU and NVIDIA Container Toolkit (check get_server_info first).",
        },
      },
      required: ["slug"],
    },
  },
  {
    name: "rebuild_app",
    description:
      "Rebuild and restart an existing app (re-cloning Git if applicable). Returns a deploymentId if the build continues in the background.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  {
    name: "rollback_app",
    description:
      "Roll back an app to its previous working build/image and verify startup health.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  {
    name: "update_app_settings",
    description:
      "Update an existing app's display name, CPU/RAM limits, internal port, health check path, Git branch, Dockerfile path, Docker image, NVIDIA GPU access (gpu), or Postgres/Redis companion databases without losing data or secrets. Can also let the app sleep while nobody visits it (sleepAfterHours).",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        name: { type: "string" },
        cpuLimit: { type: "string" },
        memoryLimitMb: { type: "integer", minimum: 64, maximum: 131072 },
        internalPort: { type: "integer", minimum: 1, maximum: 65535 },
        probeHttp: { type: "boolean" },
        probePath: { type: "string" },
        image: { type: "string" },
        gitBranch: { type: ["string", "null"] },
        dockerfilePath: { type: "string" },
        gitCredentialId: { type: ["string", "null"] },
        pidsLimit: {
          type: ["integer", "null"],
          minimum: 64,
          maximum: 4096,
          description: "Max processes (null resets to 512).",
        },
        shmSizeMb: {
          type: ["integer", "null"],
          minimum: 16,
          maximum: 1024,
          description: "Shared memory in MB (null resets to Docker's default).",
        },
        gpu: {
          type: "boolean",
          description:
            "Turn NVIDIA GPU access on or off for this app (CUDA compute, utility/nvidia-smi, and NVENC video encoding). Off by default. Fails clearly if the server has no usable NVIDIA GPU or NVIDIA Container Toolkit.",
        },
        sleepAfterHours: {
          type: ["integer", "null"],
          enum: [1, 6, 24, 72, 168, null],
          description:
            "Stop the app after this many hours without visitors and wake it on the next visit (null: never sleep). Not for apps that work without visitors, such as bots, email senders or monitors.",
        },
        companions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["postgres", "redis"] },
              version: { type: "string" },
              envKey: { type: "string" },
            },
            required: ["type"],
          },
        },
      },
      required: ["slug"],
    },
  },
  {
    name: "update_app_env",
    description:
      "Set or remove encrypted environment variables for an app and re-apply its .env file. For sensitive secrets (API keys, webhook secrets, passwords), prefer request_app_env so the owner enters them directly in the dashboard instead of pasting secrets into chat. Changing build-time public vars (NEXT_PUBLIC_*, VITE_*, etc.) on a Git app requires rebuild_app.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        vars: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              value: { type: "string" },
              isSecret: { type: "boolean" },
            },
            required: ["key", "value"],
          },
        },
        deleteKeys: { type: "array", items: { type: "string" } },
      },
      required: ["slug"],
    },
  },
  {
    name: "request_app_env",
    description:
      "Pre-populate a secure Variables checklist in the VPSAgent dashboard so the server owner can paste or enter multiple environment variables (including secrets) directly without ever exposing secret values in chat. Returns a direct dashboard link to the app's Variables form.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Target app slug" },
        note: {
          type: "string",
          description:
            "Short plain-English note explaining what these variables enable (e.g., 'Needed for Supabase auth and Polar billing').",
        },
        keys: {
          type: "array",
          description: "List of environment variable keys to request (names and hints only — never include secret values).",
          items: {
            type: "object",
            properties: {
              key: { type: "string", description: "Environment variable name (e.g. NEXT_PUBLIC_SUPABASE_URL)" },
              description: { type: "string", description: "Optional short hint on where to find this value" },
              isSecret: {
                type: "boolean",
                description: "True for passwords/tokens/private keys; false for public URLs or NEXT_PUBLIC_*/VITE_* keys.",
              },
              required: { type: "boolean", description: "Whether this setting is required (default true)." },
            },
            required: ["key"],
          },
        },
        rebuildAfterSave: {
          type: "boolean",
          description:
            "Recommend Save & Rebuild in the dashboard (automatically true if any NEXT_PUBLIC_*, VITE_*, or other build-time public var is included).",
        },
      },
      required: ["slug", "keys"],
    },
  },
  {
    name: "set_app_domain",
    description:
      "Connect public HTTPS domains to an app: one main domain and optional extra ones (e.g. www). Pass domain null to unroute them all.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        domain: { type: ["string", "null"], description: "Main domain." },
        extraDomains: {
          type: "array",
          maxItems: MAX_EXTRA_DOMAINS,
          description:
            "Replaces the full list of extra domains. Omit to keep the current ones, pass [] to remove them. Each needs its own DNS record.",
          items: {
            type: "object",
            properties: {
              domain: { type: "string" },
              redirect: {
                type: "boolean",
                default: false,
                description: "true forwards visitors to the main domain, false serves the app here too.",
              },
            },
            required: ["domain"],
          },
        },
      },
      required: ["slug", "domain"],
    },
  },
  {
    name: "restart_app",
    description: "Restart an app container.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  {
    name: "stop_app",
    description: "Stop an app container.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  {
    name: "delete_app",
    description:
      "Stop and remove an app, its web route, and optionally its files. Always requires human approval for safe-auto-deploy and approval-required passes.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        removeFiles: { type: "boolean", default: true },
      },
      required: ["slug"],
    },
  },
  {
    name: "start_app",
    description: "Start a stopped app container.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  {
    name: "list_previews",
    description:
      "List active temporary branch preview apps (optionally filtered to one parent app slug), including their live preview URLs and expiration timestamps.",
    inputSchema: {
      type: "object",
      properties: {
        parentSlug: {
          type: "string",
          description: "Optional parent app slug to filter previews",
        },
      },
    },
  },
  {
    name: "create_preview",
    description:
      "Launch or refresh an isolated temporary preview copy of an existing GitHub app from a branch, with its own temporary HTTPS link, isolated companion database, and auto-expiry timer (default 24h).",
    inputSchema: {
      type: "object",
      properties: {
        parentSlug: {
          type: "string",
          description: "Slug of the existing GitHub-backed app to preview",
        },
        branch: {
          type: "string",
          description: "Git branch name to build for the preview",
        },
        ttlHours: {
          type: "number",
          default: 24,
          description: "Hours before the preview auto-deletes (1 to 168, default 24)",
        },
        domain: {
          type: "string",
          description:
            "Optional custom preview domain (otherwise auto-generated under Apps Base Domain if configured)",
        },
        copyEnv: {
          type: "boolean",
          default: true,
          description:
            "Copy non-database environment variables from the parent app (default true)",
        },
        env: {
          type: "array",
          description: "Optional preview-only environment variable overrides",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              value: { type: "string" },
              isSecret: { type: "boolean" },
            },
            required: ["key", "value"],
          },
        },
      },
      required: ["parentSlug", "branch"],
    },
  },
  {
    name: "extend_preview",
    description:
      "Extend a temporary preview app's expiration timer (up to 7 days from now).",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Preview app slug" },
        ttlHours: {
          type: "number",
          default: 24,
          description: "Additional hours to keep the preview alive (1 to 168)",
        },
      },
      required: ["slug"],
    },
  },
  {
    name: "delete_preview",
    description:
      "Delete a temporary preview app immediately (cannot delete non-preview live apps).",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Preview app slug to remove" },
      },
      required: ["slug"],
    },
  },
  {
    name: "promote_preview",
    description:
      "Promote a preview's Git branch to its parent live app and rebuild the parent app.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Preview app slug to promote" },
        deletePreviewAfter: {
          type: "boolean",
          default: false,
          description: "Optionally remove the preview after promoting to live",
        },
      },
      required: ["slug"],
    },
  },
  {
    name: "get_audit_history",
    description:
      "Search and read recent activity and audit history recorded on the VPS.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional text filter matching action or summary",
        },
        targetSlug: {
          type: "string",
          description: "Optional app slug to filter history for",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
        },
      },
    },
  },
  {
    name: "get_setup_status",
    description:
      "Read the server's configured domain, HTTPS/TLS certificate status, and setup state.",
    inputSchema: {
      type: "object",
      properties: {
        recheckTls: {
          type: "boolean",
          default: false,
          description: "Set true to actively re-verify live HTTPS certificate status",
        },
      },
    },
  },
  {
    name: "exec_in_app",
    description:
      "Run a shell command inside a running app container or one of its companion services (e.g., postgres or redis) for migrations, debugging, or admin tasks.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "App slug identifier" },
        command: {
          type: "string",
          description: "Shell command to execute inside the container",
        },
        service: {
          type: "string",
          default: "app",
          description: "Compose service name (default: app, or e.g. postgres, redis)",
        },
        timeoutSeconds: {
          type: "integer",
          minimum: 1,
          maximum: 180,
          default: 30,
        },
      },
      required: ["slug", "command"],
    },
  },
  {
    name: "run_host_command",
    description:
      "Run a shell command directly on the VPS host for full server management (installing packages, checking ports/processes/firewall/cron, debugging, running scripts). Output is automatically secret-redacted and logged.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Shell command to execute on the VPS host",
        },
        cwd: {
          type: "string",
          description: "Optional absolute working directory path on the host",
        },
        timeoutSeconds: {
          type: "integer",
          minimum: 1,
          maximum: 180,
          default: 30,
        },
      },
      required: ["command"],
    },
  },
  {
    name: "list_files",
    description: "List files and folders inside a directory on the VPS host.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute directory path on the host",
        },
        showHidden: { type: "boolean", default: false },
        maxEntries: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          default: 200,
        },
      },
      required: ["path"],
    },
  },
  {
    name: "read_file",
    description:
      "Read a text file on the VPS host (sensitive secret files like .env and private keys are blocked; embedded secrets are redacted).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute file path on the host" },
        startLine: { type: "integer", minimum: 1, default: 1 },
        endLine: { type: "integer", minimum: 1 },
        maxBytes: {
          type: "integer",
          minimum: 256,
          maximum: 131072,
          default: 65536,
        },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description:
      "Create, overwrite, or append to a text file on the VPS host (up to 256 KB; protected secret files are blocked).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute file path on the host" },
        content: { type: "string", description: "Text content to write" },
        append: { type: "boolean", default: false },
        createDirs: {
          type: "boolean",
          default: false,
          description: "Create missing parent directories if needed",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "delete_file",
    description:
      "Delete a file or directory on the VPS host (critical system directories and secret files are protected).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute file or folder path" },
        recursive: {
          type: "boolean",
          default: false,
          description: "Set true to delete a non-empty directory recursively",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "list_services",
    description: "List systemd background services on the VPS host.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Optional substring to filter service names or descriptions",
        },
        state: {
          type: "string",
          enum: ["all", "running", "failed"],
          default: "all",
        },
        limit: { type: "integer", minimum: 1, maximum: 300, default: 100 },
      },
    },
  },
  {
    name: "manage_service",
    description:
      "Start, stop, restart, reload, enable, disable, or check status of a systemd service on the VPS host.",
    inputSchema: {
      type: "object",
      properties: {
        service: {
          type: "string",
          description: "Systemd service unit name (e.g. nginx, caddy, cron)",
        },
        action: {
          type: "string",
          enum: [
            "start",
            "stop",
            "restart",
            "reload",
            "enable",
            "disable",
            "status",
          ],
        },
      },
      required: ["service", "action"],
    },
  },
  {
    name: "get_vps_restart_status",
    description:
      "Check the latest VPS restart or shutdown (see kind), whether a new host boot was confirmed, and recovery of previously running apps visible to this pass. A running app without a health check is not marked healthy. Null means neither is on record. Never retries either one.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "restart_vps",
    description:
      "Restart the entire VPS, not just one app. All apps, the dashboard and MCP will disconnect. Only call after explicit user confirmation. Do not retry on disconnect. Use get_vps_restart_status after reconnecting.",
    inputSchema: {
      type: "object",
      properties: { confirm: { type: "boolean", const: true } },
      required: ["confirm"],
      additionalProperties: false,
    },
  },
  {
    name: "shutdown_vps",
    description:
      "Shut down (power off) the entire VPS. Unlike restart_vps it does NOT come back by itself: all apps, the dashboard and MCP stay offline, and you cannot turn it on again. The owner must do that from outside, such as in the hosting provider's control panel. Only call after the user explicitly asked for a shutdown and confirmed they can turn the server on again. Use restart_vps for a reboot. Do not retry on disconnect.",
    inputSchema: {
      type: "object",
      properties: { confirm: { type: "boolean", const: true } },
      required: ["confirm"],
      additionalProperties: false,
    },
  },
  {
    name: "docker_cleanup",
    description:
      "Reclaim VPS disk space by pruning stopped containers and unused Docker images, build cache, or volumes.",
    inputSchema: {
      type: "object",
      properties: {
        pruneImages: { type: "boolean", default: true },
        pruneBuildCache: { type: "boolean", default: true },
        pruneVolumes: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "wait_for_approval",
    description:
      "Wait for a queued human approval request to be approved, rejected, or finished executing, and return its final status and result summary.",
    inputSchema: {
      type: "object",
      properties: {
        approvalId: {
          type: "string",
          description: "The approvalId returned when an action was queued",
        },
        timeoutSeconds: {
          type: "integer",
          minimum: 1,
          maximum: 60,
          default: 30,
          description: "How long to wait before returning current status",
        },
      },
      required: ["approvalId"],
    },
  },
];

export const MCP_TOOLS: McpToolDefinition[] = [...RAW_MCP_TOOLS, ...TASK_TOOLS].map((tool) => ({
  ...tool,
  ...(TOOL_ANNOTATIONS[tool.name]
    ? { annotations: TOOL_ANNOTATIONS[tool.name] }
    : {}),
}));

const TOOL_NAMES = new Set(MCP_TOOLS.map((tool) => tool.name));

/** True for tools that run on one server. The managed server uses this as its allow-list. */
export const isServerTool = (name: string): boolean => TOOL_NAMES.has(name);

export const isReadOnlyTool = (name: string): boolean =>
  Boolean(TOOL_ANNOTATIONS[name]?.readOnlyHint);

const LIST_SERVERS_TOOL: McpToolDefinition = {
  name: "list_servers",
  description:
    "List the servers this pass can use, with their connection, free room and number of apps. Pass a name or id as `server` to any other tool.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: {
    title: "List Servers",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const FIND_ROOM_TOOL: McpToolDefinition = {
  name: "find_room",
  description:
    "Rank the servers this pass can use for a new app, with reasons. Advice only: nothing is reserved. Then call deploy_app with the chosen `server`.",
  inputSchema: {
    type: "object",
    properties: {
      template: { type: "string", enum: TEMPLATE_IDS },
      sourceType: { type: "string", enum: ["image", "git"] },
      cpuLimit: { type: "string", description: "Default '0.5'." },
      memoryLimitMb: { type: "integer", minimum: 64, maximum: 131072, description: "Default 512." },
      companions: {
        type: "array",
        items: {
          type: "object",
          properties: { type: { type: "string", enum: ["postgres", "redis"] } },
          required: ["type"],
        },
      },
      requiredArch: { type: "string", enum: ["amd64", "arm64"] },
      diskGrowthMb: {
        type: "integer",
        minimum: 0,
        description: "Disk the app needs for its image and data. Without it no server is a confirmed fit.",
      },
    },
    additionalProperties: false,
  },
  annotations: {
    title: "Find Room for an App",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const SERVER_ARGUMENT = {
  type: "string",
  description: "Server name or id from list_servers. Omit for the default server.",
};

const MCP_TOOLS_WITH_SERVER = MCP_TOOLS.map((tool) => ({
  ...tool,
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      ...(tool.inputSchema.properties as Record<string, unknown>),
      server: SERVER_ARGUMENT,
    },
  },
}));

/** Tools for a pass that covers more than the main server. Others keep `MCP_TOOLS` as is. */
export function multiServerTools(options: { canFindRoom: boolean }): McpToolDefinition[] {
  return [
    ...MCP_TOOLS_WITH_SERVER,
    LIST_SERVERS_TOOL,
    ...(options.canFindRoom ? [FIND_ROOM_TOOL] : []),
  ];
}
