import crypto from "node:crypto";
import path from "node:path";
import type { Context } from "hono";
import { z } from "zod";
import {
  type AppRecord,
  type ApprovalActionType,
  FleetOperationIdSchema,
  FleetServerIdSchema,
  type McpTokenRecord,
  ProposedWorkloadInputSchema,
  type RegistryStore,
  type RiskLevel,
  type RuntimeBridge,
  RuntimeBridgeError,
  type RuntimeTailscaleStatus,
  type TelemetryRange,
  TelemetryRangeSchema,
  analyzePerformanceInsights,
  buildHostAdminDisabledError,
  canScopeMutate,
  evaluateEffectiveFleetGrants,
  getAppTemplate,
  getBridgeHostAppsRoot,
  T3_CODE_CONNECT_REQUEST_COMMAND,
  T3_CODE_CONNECT_STATUS_COMMAND,
  isBuildTimePublicEnvKey,
  isHostAdminAction,
  isHostAdminEnabled,
  isProtectedHostService,
  isSlugAllowedForToken,
  redactSecrets,
  redactStructuredValue,
  requiresApprovalForScope,
  scrubAppDeploymentRecord,
  scrubAppInspectResult,
  scrubAppLogLines,
  syncAppStatuses,
  validateAppSlug,
} from "@vpsagent/shared";
import {
  type TransportContextOptions,
  assertSecureTransport,
  getRequestHost,
  normalizeHostWithoutDefaultPort,
  validateMcpHostAndOrigin,
} from "./auth.js";
import {
  type AppExecutor,
  CreatePreviewInputSchema,
  DeleteHostFileInputSchema,
  DeployAppInputSchema,
  ExtendPreviewInputSchema,
  InspectGitInputSchema,
  DockerCleanupInputSchema,
  RestartVpsInputSchema,
  ExecInAppInputSchema,
  ManageHostServiceInputSchema,
  PromotePreviewInputSchema,
  RunHostCommandInputSchema,
  UpdateAppEnvInputSchema,
  UpdateAppSettingsInputSchema,
  WriteHostFileInputSchema,
} from "./executor.js";
import { diagnoseApp, diagnoseServer } from "./mcp-diagnostics.js";
import type { FleetService } from "./fleet-service.js";
import type { NotificationService } from "./notifications.js";
import {
  TelemetryCollector,
  getCoalescedHostPerformance,
} from "./telemetry.js";

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
const DEFAULT_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
const MAX_MCP_LOG_REPLY_BYTES = 48 * 1024;
const DEFAULT_MCP_DEPLOY_GRACE_MS = 10_000;

export const MCP_SERVER_INSTRUCTIONS = [
  "VPSAgent runs every app inside an isolated Locked Apartment container (no root capabilities, no Docker socket, isolated network, automatic HTTPS via Caddy).",
  "Recommended workflow for deploying a public or private GitHub repo:",
  "1. Call get_server_info to check available server resources, default apps base domain (if configured), whether private GitHub access is connected, and your pass permissions / allowed apps.",
  "2. If deploying a private GitHub repo, call list_github_repos first to find the exact repo URL, default branch, and gitCredentialId. If githubConnected is false, share githubSettingsUrl so the owner can paste a read-only GitHub token directly into the encrypted dashboard.",
  "3. Call inspect_git_repo first to preview the repo's detected runtime (Dockerfile, Next.js, Vite, Node.js, Python, or static HTML), suggested port, database companion hints, and .env.example key names.",
  "4. Call deploy_app (sourceType: 'git'). If no Dockerfile exists, VPSAgent auto-generates a safe non-root build recipe and detects the internal port automatically. If an appsBaseDomain is configured and you omit domain, VPSAgent assigns https://<slug>.<appsBaseDomain> automatically (pass noDomain: true or domain: null for a private app).",
  "5. Long builds continue safely in the background and return status 'deploying' with a deploymentId so your tool call never times out. Poll get_deployment(deploymentId) until status is 'succeeded' or 'failed' and inspect buildLogs if anything fails.",
  "6. Security rule for secrets: NEVER ask the user to paste secret API keys, database passwords, or GitHub tokens into chat. Call request_app_env to pre-populate a secure Variables checklist in the dashboard and share the returned envSettingsUrl (or share githubSettingsUrl for GitHub tokens). Note: NEXT_PUBLIC_*, VITE_*, PUBLIC_*, NUXT_PUBLIC_*, REACT_APP_*, EXPO_PUBLIC_*, and GATSBY_* variables are baked into frontend builds as Docker --build-args, so rebuild_app is required after changing them.",
  `7. Built-in presets: deploy_app({ template: "t3-code", slug: "t3" }) spins up a full T3 Code server (private by default, 2 CPUs / 4 GB RAM, kept /home/dev and /workspace folders). When it is running, follow afterDeploySteps: turn on T3 Connect with exec_in_app "${T3_CODE_CONNECT_REQUEST_COMMAND}" (the owner approves from a signed-in T3 device), confirm with "${T3_CODE_CONNECT_STATUS_COMMAND}", and for pairing links send the owner pairingDashboardUrl (pairing credentials are never returned over MCP). Use request_app_env for keys such as GH_TOKEN.`,
].join("\n");

const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(256), z.number().finite(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

export interface McpToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

const TOOL_ANNOTATIONS: Record<string, McpToolAnnotations> = {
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
  fleet_list_servers: {
    title: "List Granted Fleet Servers",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  fleet_get_server_capacity: {
    title: "Get Granted Server Capacity",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  fleet_recommend_placement: {
    title: "Recommend Fleet Placement",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  fleet_propose_restart_app: {
    title: "Propose Remote App Restart",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  fleet_get_proposal_status: {
    title: "Get Remote Restart Proposal Status",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export const MCP_RESOURCES = [
  {
    uri: "vpsagent://server/overview",
    name: "Server Overview",
    description:
      "Live VPS CPU, memory, disk space, uptime, domain/HTTPS status, and running app counts.",
    mimeType: "application/json",
  },
  {
    uri: "vpsagent://server/performance",
    name: "Server Performance & Telemetry",
    description:
      "Detailed VPS CPU breakdown (user/system/iowait/steal), swap, PSI pressure, disk & network I/O, per-container resource usage, top processes, and bottleneck insights.",
    mimeType: "application/json",
  },
  {
    uri: "vpsagent://apps/list",
    name: "Managed Apps",
    description: "Live list of all apps managed by VPSAgent and their current status.",
    mimeType: "application/json",
  },
  {
    uri: "vpsagent://audit/recent",
    name: "Recent Activity History",
    description: "The 30 most recent actions recorded on this VPS.",
    mimeType: "application/json",
  },
] as const;

const RAW_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "get_server_info",
    description:
      "Read VPSAgent server capabilities, live CPU/RAM/disk headroom, configured default apps base domain, dashboard URL, and your current visitor pass permissions and app restrictions.",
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
      "Inspect a public or private HTTPS GitHub repository before deploying. Automatically uses saved GitHub access tokens when needed (or an optional gitCredentialId). Detects Dockerfile or auto-build runtime (Next.js, Vite, Node.js, Python, static HTML), suggested port, slug/name, database hints, preview domain, and .env.example key names (never values).",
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
      },
      required: ["slug"],
    },
  },
  {
    name: "inspect_app",
    description:
      "Inspect an app's live container health, Locked Apartment security compliance, masked env variable names, missing .env.example keys, and direct dashboard secrets link.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        probeHttp: { type: "boolean", default: false },
        probePath: { type: "string", default: "/" },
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
      `Deploy a prebuilt Docker image or a public/private HTTPS GitHub repo (with a Dockerfile OR auto-detected Next.js/Vite/Node/Python/static site) into a Locked Apartment. Long builds continue in the background and return a deploymentId to poll via get_deployment. Built-in preset: pass template "t3-code" with just a slug to spin up a full T3 Code server (Ubuntu, Node 24, pnpm, Python + uv, gh, build tools, headless Chrome libraries; private by default; 2 CPUs / 4 GB). After it is running, follow the returned afterDeploySteps: turn on T3 Connect with exec_in_app "${T3_CODE_CONNECT_REQUEST_COMMAND}", send the owner pairingDashboardUrl for pairing links (never mint them via exec_in_app), and use request_app_env for keys like GH_TOKEN.`,
    inputSchema: {
      type: "object",
      properties: {
        template: {
          type: "string",
          enum: ["t3-code"],
          description:
            "Built-in preset. 't3-code' fills in everything (sourceType, repo, Dockerfile, port, user, kept home folder) so only slug is required. You may still set name, gitBranch, cpuLimit, memoryLimitMb, pidsLimit, shmSizeMb, domain/noDomain and envVars.",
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
      "Update an existing app's display name, CPU/RAM limits, internal port, health check path, Git branch, Dockerfile path, Docker image, or Postgres/Redis companion databases without losing data or secrets.",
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
    description: "Connect a public HTTPS domain to an app, or pass null to unroute it.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        domain: { type: ["string", "null"] },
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
      "Check the latest VPS restart, whether a new host boot was confirmed, and recovery of previously running apps visible to this pass. A running app without a health check is not marked healthy. Null means no restart on record. Never retries a restart.",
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

export const MCP_TOOLS: McpToolDefinition[] = RAW_MCP_TOOLS.map((tool) => ({
  ...tool,
  ...(TOOL_ANNOTATIONS[tool.name]
    ? { annotations: TOOL_ANNOTATIONS[tool.name] }
    : {}),
}));

const RAW_FLEET_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "fleet_list_servers",
    description:
      "List only the servers explicitly granted to this AI pass via an active, expiring fleet grant. Servers with server_read access include bounded capacity summaries; app-only grants reveal only allowed app slugs with zero server totals.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "fleet_get_server_capacity",
    description:
      "Read bounded capacity, pressure, filesystem room, and baseline fit for one explicitly targeted serverId covered by an active server_read fleet grant.",
    inputSchema: {
      type: "object",
      properties: {
        serverId: {
          type: "string",
          minLength: 4,
          maxLength: 64,
          description: "Explicit target serverId from fleet_list_servers.",
        },
      },
      required: ["serverId"],
      additionalProperties: false,
    },
  },
  {
    name: "fleet_recommend_placement",
    description:
      "Rank only servers covered by an active server_read fleet grant for a proposed app workload. Advisory only (reserves nothing) and excludes ungranted servers before counting or ranking.",
    inputSchema: {
      type: "object",
      properties: {
        serverIds: {
          type: "array",
          items: { type: "string", minLength: 4, maxLength: 64 },
          minItems: 1,
          maxItems: 50,
          description:
            "Optional explicit subset of granted serverIds to evaluate.",
        },
        sourceType: {
          type: "string",
          enum: ["image", "git"],
          description: "Workload source type ('image' or 'git'). Default 'image'.",
        },
        cpuLimit: {
          type: "string",
          description: "App CPU limit (e.g. '0.5', '1', '2'). Default '0.5'.",
        },
        memoryLimitMb: {
          type: "integer",
          minimum: 64,
          maximum: 131072,
          description: "App memory limit in MiB. Default 512.",
        },
        shmSizeMb: {
          type: "integer",
          minimum: 16,
          maximum: 1024,
          description: "Optional /dev/shm size in MiB (16-1024, must be <= memoryLimitMb).",
        },
        companions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["postgres", "redis"] },
            },
            required: ["type"],
          },
          description: "Optional companion databases (e.g. [{ type: 'postgres' }]).",
        },
        requiredArch: {
          type: "string",
          enum: ["amd64", "arm64"],
          description: "Optional required CPU architecture.",
        },
        template: {
          type: "string",
          enum: ["t3-code"],
          description: "Optional built-in preset template.",
        },
        requiresHeavyWork: {
          type: "boolean",
          description: "Whether the workload requires exclusive heavy work (e.g. build/restore).",
        },
        gitBuildBounded: {
          type: "boolean",
          description:
            "Whether Git build peak resources are bounded. Default false.",
        },
        limitsUnknown: {
          type: "boolean",
          description: "Set true when limits are not yet known (forces Needs local review).",
        },
        diskRequirements: {
          type: "array",
          items: {
            type: "object",
            properties: {
              role: {
                type: "string",
                enum: ["docker", "app_data", "backup_staging", "tmp"],
              },
              peakGrowthMb: { type: "integer", minimum: 0 },
              peakInodes: { type: "integer", minimum: 0 },
            },
            required: ["role", "peakGrowthMb"],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
];

export const FLEET_MCP_TOOLS: McpToolDefinition[] = RAW_FLEET_MCP_TOOLS.map(
  (tool) => ({
    ...tool,
    ...(TOOL_ANNOTATIONS[tool.name]
      ? { annotations: TOOL_ANNOTATIONS[tool.name] }
      : {}),
  }),
);

const RAW_FLEET_PROPOSAL_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "fleet_propose_restart_app",
    description:
      "Propose restarting one existing app on a specific paired server covered by an explicit (serverId, slug) fleet grant. Always requires local owner approval on the target server (never runs unattended).",
    inputSchema: {
      type: "object",
      properties: {
        serverId: {
          type: "string",
          minLength: 4,
          maxLength: 64,
          description: "Explicit target serverId.",
        },
        slug: {
          type: "string",
          minLength: 1,
          maxLength: 63,
          description: "Explicit target app slug.",
        },
      },
      required: ["serverId", "slug"],
      additionalProperties: false,
    },
  },
  {
    name: "fleet_get_proposal_status",
    description:
      "Check the redacted closed-enum status of a remote restart proposal covered by an active (serverId, slug) fleet grant.",
    inputSchema: {
      type: "object",
      properties: {
        operationId: {
          type: "string",
          minLength: 20,
          maxLength: 64,
          description: "Proposal correlation ID (fop_...).",
        },
      },
      required: ["operationId"],
      additionalProperties: false,
    },
  },
];

export const FLEET_PROPOSAL_MCP_TOOLS: McpToolDefinition[] =
  RAW_FLEET_PROPOSAL_MCP_TOOLS.map((tool) => ({
    ...tool,
    ...(TOOL_ANNOTATIONS[tool.name]
      ? { annotations: TOOL_ANNOTATIONS[tool.name] }
      : {}),
  }));

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message: redactSecrets(message) },
  };
}

function toolOk(data: unknown) {
  const safe = redactStructuredValue(data);
  return {
    content: [{ type: "text", text: JSON.stringify(safe) }],
    isError: false,
  };
}

function toolErr(message: string) {
  return {
    content: [{ type: "text", text: redactSecrets(message) }],
    isError: true,
  };
}

/**
 * Builds a dedicated, safe approval preview for the dashboard UI so environment
 * values marked secret (regardless of key name) or deploy env values never leak.
 */
export function buildSafeApprovalPreview(
  action: ApprovalActionType,
  rawPayload: Record<string, unknown>,
): Record<string, unknown> {
  if (action === "update_env") {
    const vars = Array.isArray(rawPayload.vars) ? rawPayload.vars : [];
    const safeVars = vars.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const item = entry as {
        key?: unknown;
        value?: unknown;
        isSecret?: unknown;
      };
      const key = String(item.key ?? "");
      const markedSecret = item.isSecret !== false;
      const rawVal = typeof item.value === "string" ? item.value : "";
      return {
        key,
        isSecret: markedSecret,
        value: markedSecret ? "[REDACTED]" : redactSecrets(rawVal),
      };
    });
    return {
      slug: rawPayload.slug,
      vars: safeVars,
      deleteKeys: Array.isArray(rawPayload.deleteKeys)
        ? rawPayload.deleteKeys
        : [],
    };
  }

  if (action === "deploy_app") {
    const copy = { ...rawPayload };
    if (copy.envVars && typeof copy.envVars === "object") {
      const maskedEnv: Record<string, string> = {};
      for (const key of Object.keys(copy.envVars as Record<string, unknown>)) {
        maskedEnv[key] = "[REDACTED]";
      }
      copy.envVars = maskedEnv;
    }
    return redactStructuredValue(copy) as Record<string, unknown>;
  }

  if (action === "create_preview") {
    const copy = { ...rawPayload };
    if (Array.isArray(copy.env)) {
      copy.env = copy.env.map((entry) => {
        if (!entry || typeof entry !== "object") return entry;
        const item = entry as {
          key?: unknown;
          value?: unknown;
          isSecret?: unknown;
        };
        const key = String(item.key ?? "");
        const markedSecret = item.isSecret !== false;
        const rawVal = typeof item.value === "string" ? item.value : "";
        return {
          key,
          isSecret: markedSecret,
          value: markedSecret ? "[REDACTED]" : redactSecrets(rawVal),
        };
      });
    }
    return redactStructuredValue(copy) as Record<string, unknown>;
  }

  if (action === "write_file") {
    const rawContent =
      typeof rawPayload.content === "string" ? rawPayload.content : "";
    const redactedContent = redactSecrets(rawContent);
    const preview =
      redactedContent.length > 500
        ? `${redactedContent.slice(0, 500)}... (${Buffer.byteLength(rawContent, "utf8")} bytes total)`
        : redactedContent;
    return {
      path: rawPayload.path,
      append: Boolean(rawPayload.append),
      createDirs: Boolean(rawPayload.createDirs),
      bytes: Buffer.byteLength(rawContent, "utf8"),
      contentPreview: preview,
    };
  }

  return redactStructuredValue(rawPayload) as Record<string, unknown>;
}

/**
 * Budgets the ACTUAL FINAL WIRE JSON-RPC RESPONSE bytes (including double JSON
 * escaping when `toolOk` serializes the text payload inside the JSON-RPC envelope),
 * keeping the newest lines and setting `truncated: true` if anything was trimmed.
 */
function budgetWireLogsResponse(
  rpcId: string | number | null,
  slug: string,
  lines: string[],
  alreadyTruncated: boolean,
  maxWireBytes = MAX_MCP_LOG_REPLY_BYTES,
): { slug: string; lines: string[]; truncated: boolean } {
  const safeSlug = redactSecrets(slug);
  const safeLines = lines.map((line) => redactSecrets(line));
  const measureWireBytes = (
    candidateLines: string[],
    truncated: boolean,
  ): number =>
    Buffer.byteLength(
      JSON.stringify(
        jsonRpcResult(rpcId, {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                slug: safeSlug,
                lines: candidateLines,
                truncated,
              }),
            },
          ],
          isError: false,
        }),
      ),
      "utf8",
    );

  if (measureWireBytes(safeLines, alreadyTruncated) <= maxWireBytes) {
    return { slug: safeSlug, lines: safeLines, truncated: alreadyTruncated };
  }

  // Binary search for the largest suffix (newest lines) that fits within maxWireBytes
  let lo = 0;
  let hi = safeLines.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = safeLines.slice(safeLines.length - mid);
    if (measureWireBytes(slice, true) <= maxWireBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  if (lo > 0) {
    return {
      slug: safeSlug,
      lines: safeLines.slice(safeLines.length - lo),
      truncated: true,
    };
  }

  // Even the single newest line exceeds the budget once JSON-escaped -> trim it safely
  const newest = safeLines.at(-1) ?? "";
  let charLo = 0;
  let charHi = newest.length;
  while (charLo < charHi) {
    const mid = Math.ceil((charLo + charHi) / 2);
    const trimmed = [`${newest.slice(0, mid)}...`];
    if (measureWireBytes(trimmed, true) <= maxWireBytes) {
      charLo = mid;
    } else {
      charHi = mid - 1;
    }
  }
  const finalLines = charLo > 0 ? [`${newest.slice(0, charLo)}...`] : [];
  if (measureWireBytes(finalLines, true) > maxWireBytes) {
    throw new Error(
      `Log response envelope exceeds maximum allowed wire budget (${maxWireBytes} bytes).`,
    );
  }
  return {
    slug: safeSlug,
    lines: finalLines,
    truncated: true,
  };
}

export const MCP_TOKEN_PLACEHOLDER = "vpsmcp_YOUR_TOKEN_HERE";

export interface McpSetupSnippets {
  mcpUrl: string;
  httpsReady: boolean;
  tokenPlaceholder: string;
  claudeCode: string;
  t3AndAgy: string;
  cursor: string;
  codex: string;
  genericHttp: string;
  curlTest: string;
}

/** Builds ready-to-paste client setup snippets for Claude Code, T3 Code / Antigravity, Cursor, Codex, generic HTTP, and curl. */
export function buildMcpSetupSnippets(
  mcpUrl: string,
  httpsReady: boolean,
): McpSetupSnippets {
  const cleanUrl = mcpUrl.replace(/\/+$/, "");
  const tokenPlaceholder = MCP_TOKEN_PLACEHOLDER;

  const standardJson = JSON.stringify(
    {
      mcpServers: {
        vpsagent: {
          url: cleanUrl,
          headers: {
            Authorization: `Bearer ${tokenPlaceholder}`,
          },
        },
      },
    },
    null,
    2,
  );

  return {
    mcpUrl: cleanUrl,
    httpsReady,
    tokenPlaceholder,
    claudeCode: `claude mcp add --transport http vpsagent ${cleanUrl} \\\n  --header "Authorization: Bearer ${tokenPlaceholder}"`,
    t3AndAgy: JSON.stringify(
      {
        mcpServers: {
          vpsagent: {
            serverUrl: cleanUrl,
            headers: {
              Authorization: `Bearer ${tokenPlaceholder}`,
            },
          },
        },
      },
      null,
      2,
    ),
    cursor: standardJson,
    codex: `[mcp_servers.vpsagent]\nurl = "${cleanUrl}"\nbearer_token_env_var = "VPSAGENT_MCP_TOKEN"\n\n# In your shell:\n# export VPSAGENT_MCP_TOKEN="${tokenPlaceholder}"`,
    genericHttp: JSON.stringify(
      {
        name: "vpsagent",
        transport: "streamable-http",
        url: cleanUrl,
        headers: {
          Authorization: `Bearer ${tokenPlaceholder}`,
        },
      },
      null,
      2,
    ),
    curlTest: `curl -sS -X POST "${cleanUrl}" \\\n  -H "Content-Type: application/json" \\\n  -H "Authorization: Bearer ${tokenPlaceholder}" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl-test","version":"1.0"}}}'`,
  };
}

const MAX_MCP_SESSIONS = 1000;

/** Server-side MCP Streamable HTTP session registry so closed sessions are actually rejected. */
export class McpSessionStore {
  private readonly sessions = new Map<string, string>();

  create(tokenId: string): string {
    if (this.sessions.size >= MAX_MCP_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest) this.sessions.delete(oldest);
    }
    const id = `vpsagent-${crypto.randomBytes(16).toString("hex")}`;
    this.sessions.set(id, tokenId);
    return id;
  }

  isValid(sessionId: string, tokenId: string): boolean {
    if (this.sessions.get(sessionId) !== tokenId) {
      return false;
    }
    // Refresh insertion order so active sessions stay hot under LRU eviction
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, tokenId);
    return true;
  }

  close(sessionId: string, tokenId: string): boolean {
    if (this.sessions.get(sessionId) !== tokenId) {
      return false;
    }
    this.sessions.delete(sessionId);
    return true;
  }
}

function buildServerInstructions(
  token: McpTokenRecord,
  dashboardUrl: string | null,
  hostAdminEnabled: boolean,
): string {
  const hostSuffix = hostAdminEnabled
    ? `host-level admin tools (run_host_command, write_file, delete_file, manage_service changes, docker_cleanup, restart_vps) queue for human approval${dashboardUrl ? ` (${dashboardUrl})` : ""}.`
    : "host-level admin tools (run_host_command, write_file, delete_file, manage_service changes, docker_cleanup, restart_vps) are turned OFF on this server and will be refused.";
  const scopeDesc =
    token.scope === "read-only"
      ? "LOOK-ONLY (read-only): you can inspect server health, apps, logs, allowed files, services, and history, but you cannot make changes or run commands."
      : token.scope === "approval-required"
        ? `ASK-FIRST (approval-required): read-only tools run immediately; app mutating tools queue an approval request in the owner's dashboard${dashboardUrl ? ` (${dashboardUrl})` : ""}; ${hostSuffix} When a tool returns status "pending_approval", share the dashboard link with the owner and call wait_for_approval with the approvalId if you want to wait for their decision.`
        : token.scope === "safe-auto-deploy"
          ? `SAFE AUTO-DEPLOY (safe-auto-deploy): app deploys, rebuilds, restarts, env updates, and domains run right away; deleting apps queues for human approval${dashboardUrl ? ` (${dashboardUrl})` : ""}; ${hostSuffix}`
          : token.scope === "auto-approve"
            ? `TRUSTED AUTO-PASS (auto-approve): all isolated app actions run right away; ${hostSuffix}`
            : hostAdminEnabled
              ? "FULL SERVER ADMIN (host-admin): explicit root-level host administration access; both app and host tools run immediately and are logged in History."
              : "FULL SERVER ADMIN (host-admin) — host administration is currently TURNED OFF on this server: all isolated app actions run immediately, while host-admin tools (run_host_command, write_file, delete_file, manage_service changes, docker_cleanup, restart_vps) are blocked by the host Runtime Bridge until the owner enables host administration over SSH.";

  const hostBoundaryLine = hostAdminEnabled
    ? "Tool boundaries: structured file tools (list_files/read_file/write_file/delete_file) are restricted to explicitly allowed directories and block secret files (.env, private keys, VPSAgent DB); manage_service blocks stop/disable on critical host services (ssh/sshd, docker, containerd, tailscaled, ufw, networking, systemd-journald/networkd/resolved, vpsagent-runtime). Host administration is ENABLED on this server (run_host_command executes directly on the host with full shell privileges, gated by approval unless this pass has explicit host-admin scope)."
    : "Tool boundaries: host administration is TURNED OFF on this server by default, so run_host_command, write_file, delete_file, docker_cleanup, restart_vps, and non-status manage_service actions are blocked by the host Runtime Bridge (read-only host inspection — list_files, read_file, list_services, and manage_service with action=\"status\" — remain available within your pass boundaries). Structured file tools are restricted to allowed directories and block secret files (.env, private keys, VPSAgent DB).";

  return [
    `You are connected to VPSAgent as AI pass "${token.name}".`,
    `Permission level: ${scopeDesc}`,
    MCP_SERVER_INSTRUCTIONS,
    hostBoundaryLine,
  ].join("\n");
}

export interface McpGatewayDeps {
  store: RegistryStore;
  bridge: RuntimeBridge;
  executor: AppExecutor;
  transportOptions: TransportContextOptions;
  appsRoot?: string | undefined;
  /** Host-side apps directory when different from container mount `appsRoot`. */
  hostAppsRoot?: string | undefined;
  mcpDeployGraceMs?: number | undefined;
  sessions?: McpSessionStore | undefined;
  notifier?: NotificationService | undefined;
  telemetryCollector?: TelemetryCollector | undefined;
  fleetService?: FleetService | undefined;
}

function isPathWithinDir(candidatePath: string, baseDir: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function buildActiveHttpsDashboardUrl(store: RegistryStore): string | null {
  const setup = store.getSetupState();
  if (setup.domain && setup.httpsActive && setup.tlsStatus === "active") {
    return `https://${setup.domain}`;
  }
  if (setup.tailscaleDomain && setup.tailscaleServeEnabled) {
    return `https://${setup.tailscaleDomain}`;
  }
  return null;
}

function buildDashboardBaseUrl(store: RegistryStore): string | null {
  const active = buildActiveHttpsDashboardUrl(store);
  if (active) {
    return active;
  }
  const setup = store.getSetupState();
  if (setup.domain) {
    return `https://${setup.domain}`;
  }
  return null;
}

function buildEnvSettingsUrl(store: RegistryStore, slug: string): string {
  const base = buildDashboardBaseUrl(store);
  const hash = `/#apps/${encodeURIComponent(slug)}/env`;
  return base ? `${base}${hash}` : hash;
}

/** Owner-only dashboard page where a T3 Code pairing link can be created. */
function buildPairingUrl(store: RegistryStore, slug: string): string {
  const base = buildDashboardBaseUrl(store);
  const hash = `/#apps/${encodeURIComponent(slug)}/pairing`;
  return base ? `${base}${hash}` : hash;
}

function buildDeploymentsUrl(store: RegistryStore, slug: string): string {
  const base = buildDashboardBaseUrl(store);
  const hash = `/#apps/${encodeURIComponent(slug)}/deployments`;
  return base ? `${base}${hash}` : hash;
}

function buildGithubSettingsUrl(store: RegistryStore): string {
  const base = buildDashboardBaseUrl(store);
  const hash = "/#keys/github";
  return base ? `${base}${hash}` : hash;
}

function normalizeGitUrlForComparison(rawUrl: string): string {
  return rawUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

function isRepoBoundToAllowedApp(
  store: RegistryStore,
  token: McpTokenRecord,
  rawRepoUrl: string,
): boolean {
  const target = normalizeGitUrlForComparison(rawRepoUrl);
  for (const allowedSlug of token.allowedSlugs) {
    const existing = store.getApp(allowedSlug);
    if (
      existing?.gitRepoUrl &&
      normalizeGitUrlForComparison(existing.gitRepoUrl) === target
    ) {
      return true;
    }
  }
  return false;
}

const tailscaleReconcileLastCheck = new WeakMap<RegistryStore, number>();
const TAILSCALE_RECONCILE_COOLDOWN_MS = 5_000;

// --- syncAppStatuses singleflight -------------------------------------------
// 0ms in-flight coalescing (WeakMap keyed on store + bridge) so concurrent
// list_apps / get_host_health calls from AI agents share ONE host Docker
// status query instead of each issuing its own. The slot clears the moment
// the sync settles, so no staleness is introduced between calls.
const statusSyncInFlight = new WeakMap<
  RegistryStore,
  WeakMap<RuntimeBridge, Promise<AppRecord[]>>
>();

function getCoalescedSyncAppStatuses(
  store: RegistryStore,
  bridge: RuntimeBridge,
): Promise<AppRecord[]> {
  let byBridge = statusSyncInFlight.get(store);
  if (!byBridge) {
    byBridge = new WeakMap<RuntimeBridge, Promise<AppRecord[]>>();
    statusSyncInFlight.set(store, byBridge);
  }
  const inFlight = byBridge.get(bridge);
  if (inFlight) {
    return inFlight;
  }
  const slot = byBridge;
  const started = syncAppStatuses(store, bridge).finally(() => {
    slot.delete(bridge);
  });
  slot.set(bridge, started);
  return started;
}

// --- get_setup_status tailscale memo ---------------------------------------
// Caches bridge.getTailscaleStatus() for TAILSCALE_RECONCILE_COOLDOWN_MS keyed
// on the store plus the setup state's tailscale fingerprint, so a connect/serve
// flow that updates setup state always triggers an immediate refetch. Errors
// are never cached (rejections propagate and clear the in-flight slot).
const tailscaleStatusMemo = new WeakMap<
  RegistryStore,
  { key: string; at: number; value: RuntimeTailscaleStatus }
>();
const tailscaleStatusInFlight = new WeakMap<
  RegistryStore,
  Promise<RuntimeTailscaleStatus>
>();

function tailscaleMemoKey(store: RegistryStore): string {
  const setup = store.getSetupState();
  return `${setup.tailscaleDomain ?? ""}:${setup.tailscaleServeEnabled ? 1 : 0}`;
}

async function getMemoizedTailscaleStatus(
  store: RegistryStore,
  bridge: RuntimeBridge,
): Promise<RuntimeTailscaleStatus> {
  const key = tailscaleMemoKey(store);
  const memo = tailscaleStatusMemo.get(store);
  const now = Date.now();
  if (memo && memo.key === key && now - memo.at < TAILSCALE_RECONCILE_COOLDOWN_MS) {
    return memo.value;
  }
  let inFlight = tailscaleStatusInFlight.get(store);
  if (!inFlight) {
    inFlight = bridge
      .getTailscaleStatus!()
      .then((value) => {
        tailscaleStatusMemo.set(store, { key, at: Date.now(), value });
        return value;
      })
      .finally(() => {
        tailscaleStatusInFlight.delete(store);
      });
    tailscaleStatusInFlight.set(store, inFlight);
  }
  return inFlight;
}

// --- resolveFileReadRestrictions appsRoot memo ------------------------------
// Caches the bridge-reported apps root for 60s (WeakMap keyed on the bridge,
// per AI pass) so repeated list_files / read_file calls with the same pass
// don't call bridge.health() on every call. Keying on the pass keeps a fresh
// pass's first file operation on the live health() path so a pass revoked
// while that call is in flight is still caught by the post-await revocation
// check below. Only successful non-empty lookups are cached.
const BRIDGE_APPS_ROOT_TTL_MS = 60_000;
const bridgeAppsRootMemo = new WeakMap<
  RuntimeBridge,
  Map<string, { at: number; value: string }>
>();

async function getMemoizedBridgeHostAppsRoot(
  bridge: RuntimeBridge,
  tokenKey: string,
): Promise<string | undefined> {
  let perToken = bridgeAppsRootMemo.get(bridge);
  if (!perToken) {
    perToken = new Map();
    bridgeAppsRootMemo.set(bridge, perToken);
  }
  const memo = perToken.get(tokenKey);
  if (memo && Date.now() - memo.at < BRIDGE_APPS_ROOT_TTL_MS) {
    return memo.value;
  }
  const value = await getBridgeHostAppsRoot(bridge);
  if (value) {
    perToken.set(tokenKey, { at: Date.now(), value });
  }
  return value;
}

export async function enforceMcpBoundary(
  c: Context,
  store: RegistryStore,
  transportOptions: TransportContextOptions,
  bridge?: RuntimeBridge,
): Promise<{ ok: true } | { ok: false; response: Response }> {
  let setup = store.getSetupState();
  try {
    const transport = assertSecureTransport(c, transportOptions);
    const checkHostAndOrigin = (currentSetup: typeof setup) =>
      validateMcpHostAndOrigin(c, {
        setupDomain: currentSetup.domain,
        httpsActive: currentSetup.httpsActive,
        additionalAllowedHttpsHosts:
          currentSetup.tailscaleServeEnabled && currentSetup.tailscaleDomain
            ? [currentSetup.tailscaleDomain]
            : [],
        transport,
        trustProxy: transportOptions.trustProxy,
      });

    try {
      checkHostAndOrigin(setup);
      return { ok: true };
    } catch (firstErr) {
      if (
        transport.isHttps &&
        !setup.tailscaleServeEnabled &&
        bridge?.getTailscaleStatus
      ) {
        const rawHost = getRequestHost(c, transportOptions.trustProxy);
        const normalizedHost = normalizeHostWithoutDefaultPort(rawHost, true);
        if (normalizedHost.endsWith(".ts.net")) {
          const now = Date.now();
          const lastCheck = tailscaleReconcileLastCheck.get(store) ?? 0;
          if (now - lastCheck >= TAILSCALE_RECONCILE_COOLDOWN_MS) {
            tailscaleReconcileLastCheck.set(store, now);
            try {
              const ts = await bridge.getTailscaleStatus();
              const nextDomain = ts.dnsName || null;
              const nextEnabled = Boolean(ts.serveEnabled && ts.dnsName);
              if (
                setup.tailscaleDomain !== nextDomain ||
                setup.tailscaleServeEnabled !== nextEnabled
              ) {
                setup = store.updateSetupState({
                  tailscaleDomain: nextDomain,
                  tailscaleServeEnabled: nextEnabled,
                });
              }
            } catch {
              // Ignore bridge errors and fall through to original rejection
            }
          }
          checkHostAndOrigin(setup);
          return { ok: true };
        }
      }
      throw firstErr;
    }
  } catch (err) {
    return {
      ok: false,
      response: c.json(
        {
          error:
            err instanceof Error
              ? err.message
              : "Forbidden MCP request host, origin, or transport.",
        },
        403,
      ),
    };
  }
}

export function createMcpPostHandler(deps: McpGatewayDeps) {
  const {
    store,
    bridge,
    executor,
    transportOptions,
    appsRoot,
    hostAppsRoot,
    fleetService,
  } = deps;
  const deployGraceMs = deps.mcpDeployGraceMs ?? DEFAULT_MCP_DEPLOY_GRACE_MS;
  const telemetryCollector =
    deps.telemetryCollector ?? new TelemetryCollector({ store, bridge });

  async function listVisibleApps(token: McpTokenRecord) {
    const allApps = await getCoalescedSyncAppStatuses(store, bridge);
    return allApps.filter((a) => isSlugAllowedForToken(token, a.slug));
  }

  function listVisibleApprovals(
    token: McpTokenRecord,
    options: {
      status?: "pending" | "approved" | "rejected" | "executed" | "failed";
      limit?: number;
    } = {},
  ) {
    const limit = options.limit ?? 50;
    return store
      .listApprovals(
        options.status ? { status: options.status, limit } : { limit },
      )
      .filter((a) =>
        token.allowedSlugs.length > 0
          ? Boolean(a.targetSlug && isSlugAllowedForToken(token, a.targetSlug))
          : true,
      );
  }

  function listVisibleAuditEvents(
    token: McpTokenRecord,
    options: {
      limit: number;
      query?: string;
      targetSlug?: string;
    },
  ) {
    return store.listAuditEvents({
      limit: options.limit,
      ...(options.query ? { query: options.query } : {}),
      ...(options.targetSlug ? { targetSlug: options.targetSlug } : {}),
      ...(token.allowedSlugs.length > 0
        ? { allowedSlugs: token.allowedSlugs }
        : {}),
    });
  }

  async function buildHostHealthSummary(token: McpTokenRecord) {
    const [stats, apps] = await Promise.all([
      bridge.getHostStats(),
      listVisibleApps(token),
    ]);
    telemetryCollector.recordFromStats(stats);
    const insights = analyzePerformanceInsights({
      metrics: stats.metrics,
      disk: stats.disk,
    });
    return {
      ...stats,
      insights,
      appCount: apps.length,
      runningApps: apps.filter((a) => a.status === "running").length,
    };
  }

  async function buildHostPerformanceSummary(
    token: McpTokenRecord,
    range: TelemetryRange = "1h",
  ) {
    const perf = await getCoalescedHostPerformance(bridge);
    telemetryCollector.recordFromStats({
      metrics: perf.metrics,
      disk: perf.disk,
    });
    const isAppLocked = token.allowedSlugs.length > 0;
    const registeredSlugs = isAppLocked
      ? new Set(store.listApps().map((a) => a.slug))
      : null;
    const visibleContainers = isAppLocked
      ? perf.containers.filter(
          (c) =>
            c.appSlug !== null &&
            (c.role === "app" || c.role === "companion") &&
            registeredSlugs!.has(c.appSlug) &&
            isSlugAllowedForToken(token, c.appSlug),
        )
      : perf.containers;
    const visibleProcesses = isAppLocked ? [] : perf.topProcesses;
    const insights = analyzePerformanceInsights({
      metrics: perf.metrics,
      disk: perf.disk,
      containers: visibleContainers,
    }).filter(
      (i) => i.appSlug === null || isSlugAllowedForToken(token, i.appSlug),
    );
    const { summary } = telemetryCollector.getHistory(range, 120);
    return {
      metrics: perf.metrics,
      disk: perf.disk,
      containers: visibleContainers,
      topProcesses: visibleProcesses,
      ...(isAppLocked ? { processesHiddenForAppScope: true } : {}),
      dockerStatsAvailable: perf.dockerStatsAvailable,
      range,
      summary,
      insights,
      collectedAt: perf.collectedAt,
    };
  }

  function buildScopedSetupView(token: McpTokenRecord) {
    const setup = store.getSetupState();
    if (token.allowedSlugs.length > 0) {
      return {
        appsBaseDomain: setup.appsBaseDomain,
        httpsActive: setup.httpsActive,
        tlsStatus: setup.tlsStatus,
      };
    }
    return setup;
  }

  function checkSlugAccess(
    token: McpTokenRecord,
    slug: string,
    toolName: string,
  ): ReturnType<typeof toolErr> | null {
    if (isSlugAllowedForToken(token, slug)) {
      return null;
    }
    store.recordAudit({
      actor: "agent",
      actorTokenId: token.id,
      action: "mcp.blocked_app_scope",
      targetSlug: slug,
      summary: `Blocked AI pass "${token.name}" from running ${toolName} on app "${slug}" (allowed: ${token.allowedSlugs.join(", ")})`,
      riskLevel: "high",
    });
    return toolErr(
      `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot access app "${slug}".`,
    );
  }

  function checkHostToolAccess(
    token: McpTokenRecord,
    toolName: string,
  ): ReturnType<typeof toolErr> | null {
    if (token.allowedSlugs.length === 0) {
      return null;
    }
    store.recordAudit({
      actor: "agent",
      actorTokenId: token.id,
      action: "mcp.blocked_app_scope",
      targetSlug: null,
      summary: `Blocked app-locked AI pass "${token.name}" from running host tool ${toolName} (allowed apps: ${token.allowedSlugs.join(", ")})`,
      riskLevel: "high",
    });
    return toolErr(
      `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot run host-level tool "${toolName}".`,
    );
  }

  async function resolveFileReadRestrictions(
    token: McpTokenRecord,
    targetPath: string,
    toolName: "list_files" | "read_file",
  ): Promise<
    | { ok: true; restrictToSlugs?: string[]; restrictToAppsRoot?: boolean }
    | { ok: false; error: ReturnType<typeof toolErr> }
  > {
    const canReadHostRoots =
      token.scope === "auto-approve" || token.scope === "host-admin";
    if (token.allowedSlugs.length === 0 && canReadHostRoots) {
      return { ok: true };
    }

    const bridgeAppsRoot = await getMemoizedBridgeHostAppsRoot(
      bridge,
      token.id,
    );
    // Re-verify pass status after awaiting the bridge apps-root lookup so a
    // pass revoked mid-request cannot proceed to read or list host files.
    if (!store.isMcpTokenActive(token.id)) {
      const expired = token.expiresAt && Date.parse(token.expiresAt) <= Date.now();
      store.recordAudit({
        actor: "agent",
        actorTokenId: token.id,
        action: expired ? "mcp.blocked_expired_token" : "mcp.blocked_revoked_token",
        targetSlug: null,
        summary: `Blocked ${expired ? "expired" : "revoked"} AI pass "${token.name}" from running ${toolName}`,
        riskLevel: "high",
      });
      return {
        ok: false,
        error: toolErr(
          `Permission denied: AI pass "${token.name}" has expired or been revoked.`,
        ),
      };
    }

    // Recognize both the canonical apps root reported by the bridge and the
    // configured host apps root (in case an ancestor directory is a symlink,
    // e.g. /var/lib/vpsagent -> /mnt/vpsagent). Pass restrictions are still
    // forwarded to the bridge so it enforces the real filesystem boundaries.
    const configuredAppsRoot = hostAppsRoot ?? appsRoot;
    const recognizedAppsRoots = Array.from(
      new Set(
        [bridgeAppsRoot, configuredAppsRoot]
          .filter((root): root is string => Boolean(root))
          .map((root) => path.resolve(root)),
      ),
    );

    if (token.allowedSlugs.length > 0) {
      if (recognizedAppsRoots.length > 0) {
        const withinAllowedApp = recognizedAppsRoots.some((resolvedAppsRoot) =>
          token.allowedSlugs.some((slug) =>
            isPathWithinDir(targetPath, path.join(resolvedAppsRoot, slug)),
          ),
        );
        if (!withinAllowedApp) {
          store.recordAudit({
            actor: "agent",
            actorTokenId: token.id,
            action: "mcp.blocked_app_scope",
            targetSlug: null,
            summary: `Blocked app-locked AI pass "${token.name}" from running ${toolName} outside allowed app folders (${token.allowedSlugs.join(", ")})`,
            riskLevel: "high",
          });
          return {
            ok: false,
            error: toolErr(
              `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and can only access files inside those app folders.`,
            ),
          };
        }
      }
      return { ok: true, restrictToSlugs: token.allowedSlugs };
    }

    if (
      recognizedAppsRoots.length > 0 &&
      !recognizedAppsRoots.some((root) => isPathWithinDir(targetPath, root))
    ) {
      store.recordAudit({
        actor: "agent",
        actorTokenId: token.id,
        action: "mcp.blocked_host_scope",
        targetSlug: null,
        summary: `Blocked ${token.scope} AI pass "${token.name}" from running ${toolName} outside apps root`,
        riskLevel: "high",
      });
      return {
        ok: false,
        error: toolErr(
          `Permission denied: "${token.scope}" passes can only read or list files inside the apps directory. Reading host folders (/srv, /opt/apps, /tmp/vpsagent-work) requires an "auto-approve" or "host-admin" pass.`,
        ),
      };
    }
    return { ok: true, restrictToAppsRoot: true };
  }

  async function handleMutation(
    token: McpTokenRecord,
    input: {
      action: ApprovalActionType;
      targetSlug: string | null;
      summary: string;
      payload: Record<string, unknown>;
      riskLevel: RiskLevel;
      run: () => Promise<unknown>;
    },
  ) {
    if (isHostAdminAction(input.action) || !input.targetSlug) {
      const hostDenied = checkHostToolAccess(token, input.action);
      if (hostDenied) {
        return hostDenied;
      }
    }
    if (input.targetSlug) {
      const denied = checkSlugAccess(token, input.targetSlug, input.action);
      if (denied) {
        return denied;
      }
    }

    if (!canScopeMutate(token.scope)) {
      store.recordAudit({
        actor: "agent",
        actorTokenId: token.id,
        action: "mcp.blocked_mutation",
        targetSlug: input.targetSlug,
        summary: `Blocked read-only key "${token.name}" from running ${input.action}`,
        riskLevel: "high",
      });
      return toolErr(
        `Permission denied: key "${token.name}" is read-only and cannot perform or queue "${input.action}".`,
      );
    }

    if (isHostAdminAction(input.action) && !(await isHostAdminEnabled(bridge))) {
      store.recordAudit({
        actor: "agent",
        actorTokenId: token.id,
        action: "mcp.blocked_host_admin_disabled",
        targetSlug: null,
        summary: `Blocked AI pass "${token.name}" from running ${input.action} because host administration is turned off on this server`,
        riskLevel: "medium",
      });
      return toolErr(buildHostAdminDisabledError(input.action));
    }

    // Re-verify pass status after any async check (such as isHostAdminEnabled)
    // so a pass revoked mid-request cannot queue approvals or run mutations.
    if (!store.isMcpTokenActive(token.id)) {
      return toolErr(
        `Permission denied: AI pass "${token.name}" has expired or been revoked.`,
      );
    }

    if (
      requiresApprovalForScope(token.scope, input.action) ||
      (token.scope === "safe-auto-deploy" &&
        input.action === "promote_preview" &&
        input.payload.deletePreviewAfter === true)
    ) {
      const safePreview = buildSafeApprovalPreview(input.action, input.payload);
      const approval = store.createApproval({
        action: input.action,
        targetSlug: input.targetSlug,
        summary: input.summary,
        payload: safePreview,
        executionPayload: input.payload,
        requestedBy: token.name,
        tokenId: token.id,
        tokenScope: token.scope,
        riskLevel: input.riskLevel,
      });
      store.recordAudit({
        actor: "agent",
        actorTokenId: token.id,
        action: "approval.requested",
        targetSlug: input.targetSlug,
        summary: `AI key "${token.name}" requested approval (${approval.id}): ${input.summary}`,
        riskLevel: input.riskLevel,
      });
      deps.notifier?.notifyApprovalPending(approval);
      const dashboardUrl = buildActiveHttpsDashboardUrl(store);
      return toolOk({
        status: "pending_approval",
        approvalId: approval.id,
        action: approval.action,
        targetSlug: approval.targetSlug,
        dashboardUrl,
        message:
          input.action === "delete_app" && token.scope === "safe-auto-deploy"
            ? `Deleting an app always requires human confirmation under Safe Auto-Deploy. Ask the server owner to review and click Approve in the VPSAgent dashboard${dashboardUrl ? ` (${dashboardUrl})` : ""} — you can call wait_for_approval with approvalId "${approval.id}".`
            : `Action queued for human approval. Ask the server owner to click Approve in the VPSAgent dashboard${dashboardUrl ? ` (${dashboardUrl})` : ""} — you can call wait_for_approval with approvalId "${approval.id}" to wait for their decision.`,
      });
    }

    const result = await input.run();
    if (
      result &&
      typeof result === "object" &&
      "status" in result &&
      (result as { status: unknown }).status === "deploying"
    ) {
      return toolOk(result);
    }
    const failedExit =
      result &&
      typeof result === "object" &&
      "exitCode" in result &&
      typeof (result as { exitCode: unknown }).exitCode === "number" &&
      (result as { exitCode: number }).exitCode !== 0;
    const failedOk =
      result &&
      typeof result === "object" &&
      "ok" in result &&
      (result as { ok: unknown }).ok === false;
    if (failedExit || failedOk) {
      const safe = redactStructuredValue({ status: "failed", result });
      return {
        content: [{ type: "text", text: JSON.stringify(safe) }],
        isError: true,
      };
    }
    return toolOk({ status: "executed", result });
  }

  return async (c: Context) => {
    const guard = await enforceMcpBoundary(c, store, transportOptions, bridge);
    if (!guard.ok) {
      return guard.response;
    }

    const authHeader = c.req.header("authorization") ?? "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const rawToken = match?.[1]?.trim();
    if (!rawToken) {
      return c.json({ error: "Missing Bearer token." }, 401);
    }

    const token = store.verifyMcpToken(rawToken);
    if (!token) {
      return c.json({ error: "Invalid, expired or revoked MCP token." }, 401);
    }
    const expiresAtMs = token.expiresAt ? Date.parse(token.expiresAt) : Infinity;
    const expiredResponse = () => c.json({ error: "AI pass expired." }, 401);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(jsonRpcError(null, -32700, "Invalid JSON payload."), 400);
    }

    if (Date.now() >= expiresAtMs) return expiredResponse();
    const parsed = JsonRpcRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        jsonRpcError(null, -32600, "Invalid JSON-RPC 2.0 request."),
        400,
      );
    }

    const { id = null, method, params = {} } = parsed.data;

    // Validate MCP-Protocol-Version header on post-initialize requests (Streamable HTTP spec)
    const headerVersion = c.req.header("mcp-protocol-version")?.trim();
    if (method !== "initialize" && headerVersion) {
      if (
        !(SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(
          headerVersion,
        )
      ) {
        return c.json(
          {
            error: `Unsupported MCP-Protocol-Version "${headerVersion}". Supported: ${SUPPORTED_MCP_PROTOCOL_VERSIONS.join(", ")}.`,
          },
          400,
        );
      }
      c.header("MCP-Protocol-Version", headerVersion);
    } else if (method !== "initialize") {
      c.header("MCP-Protocol-Version", DEFAULT_MCP_PROTOCOL_VERSION);
    }

    const sessionStore = deps.sessions;
    const incomingSessionId = c.req.header("mcp-session-id")?.trim();
    if (method !== "initialize" && incomingSessionId) {
      if (sessionStore && !sessionStore.isValid(incomingSessionId, token.id)) {
        return c.json(
          { error: "MCP session not found or has been closed." },
          404,
        );
      }
      c.header("Mcp-Session-Id", incomingSessionId);
    }

    if (method === "notifications/initialized") {
      return c.body(null, 202);
    }

    if (method === "ping") {
      return c.json(jsonRpcResult(id, {}));
    }

    if (method === "initialize") {
      const requestedVersion =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion.trim()
          : "";
      const negotiatedVersion = (
        SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]
      ).includes(requestedVersion)
        ? requestedVersion
        : DEFAULT_MCP_PROTOCOL_VERSION;
      const dashboardUrl = buildActiveHttpsDashboardUrl(store);
      const hostAdminEnabled = await isHostAdminEnabled(bridge);
      if (!store.isMcpTokenActive(token.id)) {
        return c.json(
          jsonRpcError(id, -32001, "AI pass has expired or been revoked."),
          401,
        );
      }
      c.header("MCP-Protocol-Version", negotiatedVersion);
      if (sessionStore) {
        c.header("Mcp-Session-Id", sessionStore.create(token.id));
      }
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: negotiatedVersion,
          serverInfo: {
            name: "vpsagent",
            version: "2.1.0",
          },
          capabilities: {
            tools: {},
            resources: {},
          },
          instructions: buildServerInstructions(
            token,
            dashboardUrl,
            hostAdminEnabled,
          ),
        }),
      );
    }

    if (method === "tools/list") {
      const tools = [...MCP_TOOLS];
      if (fleetService) {
        const fleetNowMs = fleetService.nowMs();
        const fleetNowIso = new Date(fleetNowMs).toISOString();
        const activeGrants = store.fleet.listActiveGrantsForToken(
          token.id,
          fleetNowIso,
        );
        const effective = evaluateEffectiveFleetGrants(activeGrants, fleetNowMs);
        if (effective.hasServerRead) {
          tools.push(...FLEET_MCP_TOOLS);
        } else if (effective.hasAnyGrant) {
          // App-only grant: only advertise fleet_list_servers (zero server metrics/placement tools)
          const listOnly = FLEET_MCP_TOOLS.find(
            (t) => t.name === "fleet_list_servers",
          );
          if (listOnly) tools.push(listOnly);
        }
        if (effective.restartTargetsByServer.size > 0) {
          tools.push(...FLEET_PROPOSAL_MCP_TOOLS);
        }
      }
      return c.json(jsonRpcResult(id, { tools }));
    }

    if (method === "resources/list") {
      return c.json(jsonRpcResult(id, { resources: MCP_RESOURCES }));
    }

    if (method === "resources/read") {
      const uri = typeof params.uri === "string" ? params.uri.trim() : "";
      try {
        let data: unknown;
        if (uri === "vpsagent://server/overview") {
          const [healthSummary, hostAdminEnabled] = await Promise.all([
            buildHostHealthSummary(token),
            isHostAdminEnabled(bridge),
          ]);
          data = {
            ...healthSummary,
            hostAdminEnabled,
            setup: buildScopedSetupView(token),
            pendingApprovals:
              token.allowedSlugs.length === 0
                ? store.countPendingApprovals()
                : listVisibleApprovals(token, {
                    status: "pending",
                    limit: 50,
                  }).length,
          };
        } else if (uri === "vpsagent://server/performance") {
          data = await buildHostPerformanceSummary(token, "1h");
        } else if (uri === "vpsagent://apps/list") {
          const apps = await listVisibleApps(token);
          data = { apps };
        } else if (uri === "vpsagent://audit/recent") {
          const events = listVisibleAuditEvents(token, { limit: 30 });
          data = { events };
        } else {
          return c.json(
            jsonRpcError(id, -32602, `Unknown MCP resource URI "${uri}".`),
            200,
          );
        }
        if (Date.now() >= expiresAtMs) return expiredResponse();
        return c.json(
          jsonRpcResult(id, {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(redactStructuredValue(data)),
              },
            ],
          }),
        );
      } catch (err) {
        return c.json(
          jsonRpcError(
            id,
            -32000,
            err instanceof Error ? err.message : String(err),
          ),
          200,
        );
      }
    }

    if (method !== "tools/call") {
      return c.json(
        jsonRpcError(id, -32601, `Method "${method}" not found.`),
        200,
      );
    }

    const toolName = typeof params.name === "string" ? params.name : "";
    const args =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};

    try {
      let callResult: ReturnType<typeof toolOk>;

      switch (toolName) {
        case "get_server_info": {
          const [stats, visibleApps, hostAdminEnabled] = await Promise.all([
            bridge.getHostStats(),
            listVisibleApps(token),
            isHostAdminEnabled(bridge),
          ]);
          const setup = store.getSetupState();
          const gitCredentials = store.listGitCredentials();
          const isAppLocked = token.allowedSlugs.length > 0;
          const canRunHostAdminActions =
            hostAdminEnabled && !isAppLocked && canScopeMutate(token.scope);
          callResult = toolOk({
            server: {
              dashboardUrl: buildDashboardBaseUrl(store),
              appsBaseDomain: setup.appsBaseDomain,
              httpsActive: setup.httpsActive,
              tlsStatus: setup.tlsStatus,
              tailscaleDomain: setup.tailscaleDomain,
              tailscaleServeEnabled: setup.tailscaleServeEnabled,
              tailscaleUrl:
                setup.tailscaleServeEnabled && setup.tailscaleDomain
                  ? `https://${setup.tailscaleDomain}`
                  : null,
              hostAdminEnabled,
              hostAdminStatus: hostAdminEnabled
                ? "enabled"
                : "disabled_by_default",
              publicReposSupported: true,
              privateReposSupported: true,
              githubConnected: gitCredentials.length > 0,
              githubCredentials: isAppLocked
                ? []
                : gitCredentials.map((c) => ({
                    id: c.id,
                    label: c.label,
                    accountLogin: c.accountLogin,
                    isDefault: c.isDefault,
                  })),
              githubSettingsUrl: buildGithubSettingsUrl(store),
              autoDetectedRuntimes: [
                "dockerfile",
                "nextjs",
                "vite-static",
                "node",
                "python",
                "static",
              ],
              supportedCompanions: ["postgres", "redis"],
              defaultLimits: { cpuLimit: "0.5", memoryLimitMb: 512 },
            },
            visitorPass: {
              name: token.name,
              scope: token.scope,
              allowedSlugs: token.allowedSlugs,
              restrictedToSpecificApps: token.allowedSlugs.length > 0,
              deleteRequiresApproval:
                token.scope === "approval-required" ||
                token.scope === "safe-auto-deploy",
              canRunHostAdminActions,
              hostAdminRequiresApproval:
                canRunHostAdminActions && token.scope !== "host-admin",
            },
            host: stats,
            apps: {
              totalVisible: visibleApps.length,
              running: visibleApps.filter((a) => a.status === "running").length,
            },
          });
          break;
        }

        case "diagnose": {
          const input = z.strictObject({ slug: z.string().optional() })
            .default({})
            .safeParse(params.arguments);
          if (!input.success) {
            callResult = toolErr("Expected an object with an optional app slug.");
            break;
          }
          let slug: string | undefined;
          try {
            if (input.data.slug !== undefined) slug = validateAppSlug(input.data.slug);
          } catch {
            callResult = toolErr("Invalid app slug.");
            break;
          }
          const denied = slug
            ? checkSlugAccess(token, slug, toolName)
            : checkHostToolAccess(token, toolName);
          if (denied) {
            callResult = denied;
            break;
          }
          try {
            const report = slug
              ? await diagnoseApp(store, bridge, slug)
              : await diagnoseServer(store, bridge);
            callResult = report ? toolOk(report) : toolErr("App not found.");
          } catch {
            callResult = toolErr("Could not read diagnostic data. Please retry.");
          }
          break;
        }

        case "get_host_health": {
          callResult = toolOk(await buildHostHealthSummary(token));
          break;
        }

        case "get_host_performance": {
          const rawRange =
            typeof args.range === "string" && args.range.trim()
              ? args.range.trim()
              : "1h";
          const parsedRange = TelemetryRangeSchema.safeParse(rawRange);
          if (!parsedRange.success) {
            callResult = toolErr(
              'Invalid range. Use one of: "15m", "1h", "6h", "24h".',
            );
            break;
          }
          callResult = toolOk(
            await buildHostPerformanceSummary(token, parsedRange.data),
          );
          break;
        }

        case "get_telemetry_history": {
          const rawRange =
            typeof args.range === "string" && args.range.trim()
              ? args.range.trim()
              : "1h";
          const parsedRange = TelemetryRangeSchema.safeParse(rawRange);
          if (!parsedRange.success) {
            callResult = toolErr(
              'Invalid range. Use one of: "15m", "1h", "6h", "24h".',
            );
            break;
          }
          const maxPoints =
            typeof args.maxPoints === "number" && Number.isFinite(args.maxPoints)
              ? Math.min(Math.max(Math.trunc(args.maxPoints), 10), 120)
              : 60;
          // Ensure at least one fresh sample exists if history is currently empty
          const existing = telemetryCollector.getHistory(
            parsedRange.data,
            maxPoints,
          );
          if (existing.history.length === 0) {
            await telemetryCollector.sampleNow();
          }
          const result = telemetryCollector.getHistory(
            parsedRange.data,
            maxPoints,
          );
          callResult = toolOk({
            range: result.range,
            summary: result.summary,
            samples: result.history,
          });
          break;
        }

        case "list_github_repos": {
          if (token.allowedSlugs.length > 0) {
            store.recordAudit({
              actor: "agent",
              actorTokenId: token.id,
              action: "mcp.blocked_app_scope",
              targetSlug: null,
              summary: `Blocked AI pass "${token.name}" from listing GitHub repos (locked to ${token.allowedSlugs.join(", ")})`,
              riskLevel: "high",
            });
            callResult = toolErr(
              `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot list the owner's GitHub repositories.`,
            );
            break;
          }
          const query =
            typeof args.query === "string" && args.query.trim()
              ? args.query.trim()
              : undefined;
          const credentialId =
            typeof args.credentialId === "string" && args.credentialId.trim()
              ? args.credentialId.trim()
              : undefined;
          const limit =
            typeof args.limit === "number"
              ? Math.min(Math.max(Math.trunc(args.limit), 1), 100)
              : 30;
          const res = await executor.listGithubRepos({
            ...(credentialId ? { credentialId } : {}),
            ...(query ? { query } : {}),
            limit,
          });
          const githubSettingsUrl = buildGithubSettingsUrl(store);
          if (!res.connected) {
            callResult = toolOk({
              connected: false,
              repos: [],
              githubSettingsUrl,
              message:
                "No GitHub access token is connected yet. Share githubSettingsUrl with the owner so they can paste a Read-only Contents token directly into the encrypted VPSAgent dashboard.",
            });
            break;
          }
          callResult = toolOk({
            connected: true,
            repos: res.repos,
            hasMore: res.hasMore,
            errors: res.errors,
            githubSettingsUrl,
          });
          break;
        }

        case "inspect_git_repo": {
          const parsedInput = InspectGitInputSchema.parse(args);
          const allowSavedGitCredentials =
            token.allowedSlugs.length === 0 ||
            isRepoBoundToAllowedApp(store, token, parsedInput.gitRepoUrl);
          if (!allowSavedGitCredentials && parsedInput.gitCredentialId) {
            store.recordAudit({
              actor: "agent",
              actorTokenId: token.id,
              action: "mcp.blocked_app_scope",
              targetSlug: null,
              summary: `Blocked app-locked pass "${token.name}" from inspecting unrelated repo with saved GitHub credentials`,
              riskLevel: "high",
            });
            callResult = toolErr(
              `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot use saved GitHub credentials for an unrelated repository.`,
            );
            break;
          }
          try {
            const inspected = await executor.inspectGitRepo(parsedInput, {
              allowSavedGitCredentials,
            });
            callResult = toolOk({
              ...inspected,
              canDeployWithCurrentPass:
                canScopeMutate(token.scope) &&
                isSlugAllowedForToken(token, inspected.suggestedSlug),
              secretHandlingHint:
                inspected.envExampleKeys.length > 0
                  ? "This repository lists settings in .env.example. After deploying, share the returned envSettingsUrl with the server owner so they can enter private API keys directly in the encrypted dashboard instead of pasting secrets into chat."
                  : null,
            });
          } catch (err) {
            if (err instanceof RuntimeBridgeError && err.statusCode === 401) {
              if (!allowSavedGitCredentials) {
                callResult = toolErr(
                  `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot access unrelated private repositories using the owner's saved GitHub credentials.`,
                );
                break;
              }
              callResult = toolErr(
                `${err.message} Connect or update a GitHub token at ${buildGithubSettingsUrl(store)}.`,
              );
              break;
            }
            throw err;
          }
          break;
        }

        case "list_apps": {
          const apps = await listVisibleApps(token);
          callResult = toolOk({ apps });
          break;
        }

        case "get_deployment": {
          const deploymentId = String(args.deploymentId ?? "").trim();
          if (!deploymentId) {
            callResult = toolErr("Field 'deploymentId' is required.");
            break;
          }
          const deployment = store.getDeployment(deploymentId);
          if (!deployment) {
            callResult = toolErr(`Deployment "${deploymentId}" not found.`);
            break;
          }
          const denied = checkSlugAccess(token, deployment.slug, toolName);
          if (denied) {
            callResult = denied;
            break;
          }
          const app = store.getApp(deployment.slug);
          const missingEnvKeys = executor.getMissingEnvKeys(
            deployment.slug,
            app,
          );
          const scrubbedDeployment = scrubAppDeploymentRecord(
            deployment,
            store.getAppSecretValuesForScrubbing(deployment.slug),
          );
          callResult = toolOk({
            deployment: scrubbedDeployment,
            app,
            liveUrl: app?.domain ? `https://${app.domain}` : null,
            missingEnvKeys,
            envSettingsUrl:
              missingEnvKeys.length > 0
                ? buildEnvSettingsUrl(store, deployment.slug)
                : null,
            deploymentsUrl: buildDeploymentsUrl(store, deployment.slug),
          });
          break;
        }

        case "list_deployments": {
          const rawSlug =
            typeof args.slug === "string" && args.slug.trim()
              ? validateAppSlug(args.slug.trim())
              : undefined;
          if (rawSlug) {
            const denied = checkSlugAccess(token, rawSlug, toolName);
            if (denied) {
              callResult = denied;
              break;
            }
          }
          const rawLimit =
            typeof args.limit === "number"
              ? Math.min(Math.max(Math.trunc(args.limit), 1), 50)
              : 10;
          const secretCache = new Map<string, string[]>();
          const deployments = store
            .listDeployments({
              ...(rawSlug ? { slug: rawSlug } : {}),
              limit: rawLimit,
            })
            .filter((d) => isSlugAllowedForToken(token, d.slug))
            .map((d) => {
              let secrets = secretCache.get(d.slug);
              if (!secrets) {
                secrets = store.getAppSecretValuesForScrubbing(d.slug);
                secretCache.set(d.slug, secrets);
              }
              return scrubAppDeploymentRecord(d, secrets);
            });
          callResult = toolOk({ deployments });
          break;
        }

        case "get_app_logs": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          const denied = checkSlugAccess(token, slug, toolName);
          if (denied) {
            callResult = denied;
            break;
          }
          const tail =
            typeof args.tail === "number"
              ? Math.min(Math.max(Math.trunc(args.tail), 1), 500)
              : 100;
          const detailed = bridge.getLogsDetailed
            ? await bridge.getLogsDetailed(slug, tail)
            : { slug, lines: await bridge.getLogs(slug, tail), truncated: false };
          const appSecrets = store.getAppSecretValuesForScrubbing(slug);
          const scrubbedLines = scrubAppLogLines(detailed.lines, appSecrets);
          const budgeted = budgetWireLogsResponse(
            id,
            slug,
            scrubbedLines,
            Boolean(detailed.truncated),
          );
          callResult = toolOk(budgeted);
          break;
        }

        case "inspect_app": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          const denied = checkSlugAccess(token, slug, toolName);
          if (denied) {
            callResult = denied;
            break;
          }
          const app = store.getApp(slug);
          const rawInspect = await bridge.inspectWorkload(slug, {
            probeHttp:
              typeof args.probeHttp === "boolean"
                ? args.probeHttp
                : (app?.probeHttp ?? false),
            internalPort: app?.internalPort ?? 8080,
            probePath:
              typeof args.probePath === "string"
                ? args.probePath
                : (app?.probePath ?? "/"),
          });
          const appSecrets = store.getAppSecretValuesForScrubbing(slug);
          const inspect = scrubAppInspectResult(rawInspect, appSecrets);
          const envVars = store.listAppEnvVars(slug);
          const missingEnvKeys = executor.getMissingEnvKeys(slug, app);
          const envRequest = store.getAppEnvRequest(slug);
          const recentDeployments = store
            .listDeployments({ slug, limit: 5 })
            .map((d) => scrubAppDeploymentRecord(d, appSecrets));
          callResult = toolOk({
            app,
            inspect,
            envVars,
            liveUrl: app?.domain ? `https://${app.domain}` : null,
            missingEnvKeys,
            envRequest,
            envSettingsUrl:
              missingEnvKeys.length > 0 || envRequest !== null
                ? buildEnvSettingsUrl(store, slug)
                : null,
            recentDeployments,
          });
          break;
        }

        case "list_approvals": {
          const status =
            typeof args.status === "string"
              ? (args.status as
                  | "pending"
                  | "approved"
                  | "rejected"
                  | "executed"
                  | "failed")
              : undefined;
          const approvals = listVisibleApprovals(token, {
            ...(status ? { status } : {}),
            limit: 50,
          });
          callResult = toolOk({ approvals });
          break;
        }

        case "deploy_app": {
          const input = DeployAppInputSchema.parse(args);
          const slug = validateAppSlug(input.slug);
          const templateNextSteps = input.template
            ? getAppTemplate(input.template).nextSteps
            : undefined;
          let allowSavedGitCredentials = true;
          if (token.allowedSlugs.length > 0 && input.sourceType === "git") {
            const existingForSlug = store.getApp(slug);
            allowSavedGitCredentials = Boolean(
              existingForSlug?.gitRepoUrl &&
                input.gitRepoUrl &&
                normalizeGitUrlForComparison(existingForSlug.gitRepoUrl) ===
                  normalizeGitUrlForComparison(input.gitRepoUrl),
            );
            if (!allowSavedGitCredentials && input.gitCredentialId) {
              store.recordAudit({
                actor: "agent",
                actorTokenId: token.id,
                action: "mcp.blocked_app_scope",
                targetSlug: slug,
                summary: `Blocked app-locked pass "${token.name}" from deploying unrelated private repo into "${slug}"`,
                riskLevel: "high",
              });
              callResult = toolErr(
                `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot deploy an unrelated private repository using the owner's saved GitHub credentials.`,
              );
              break;
            }
          }
          callResult = await handleMutation(token, {
            action: "deploy_app",
            targetSlug: slug,
            summary: `Deploy ${input.template ? `${input.template} template` : input.sourceType} app "${input.name}" (${slug})`,
            payload: input as unknown as Record<string, unknown>,
            riskLevel: "medium",
            run: async () => {
              const started = await executor.startDeployApp(input, "agent", {
                actorTokenId: token.id,
                waitMs: deployGraceMs,
                throwOnImmediateFailure: true,
                allowSavedGitCredentials,
              });
              if (!started.done) {
                return {
                  status: "deploying",
                  deploymentId: started.deployment.id,
                  deployment: started.deployment,
                  slug,
                  deploymentsUrl: buildDeploymentsUrl(store, slug),
                  nextStep:
                    "Build is continuing in the background so your tool call does not time out. Poll get_deployment with this deploymentId to check live progress and build logs.",
                  ...(templateNextSteps
                  ? {
                      afterDeploySteps: templateNextSteps,
                      pairingDashboardUrl: buildPairingUrl(store, slug),
                    }
                  : {}),
                };
              }
              return {
                app: started.app,
                deployment: started.deployment,
                readinessAttempts: started.readinessAttempts ?? 1,
                liveUrl: started.app?.domain
                  ? `https://${started.app.domain}`
                  : null,
                missingEnvKeys: started.missingEnvKeys,
                envSettingsUrl:
                  started.missingEnvKeys.length > 0
                    ? buildEnvSettingsUrl(store, slug)
                    : null,
                ...(templateNextSteps
                  ? {
                      afterDeploySteps: templateNextSteps,
                      pairingDashboardUrl: buildPairingUrl(store, slug),
                    }
                  : {}),
              };
            },
          });
          break;
        }

        case "rebuild_app": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          callResult = await handleMutation(token, {
            action: "rebuild_app",
            targetSlug: slug,
            summary: `Rebuild and restart app "${slug}"`,
            payload: { slug },
            riskLevel: "medium",
            run: async () => {
              const started = await executor.startRebuildApp(slug, "agent", {
                actorTokenId: token.id,
                waitMs: deployGraceMs,
                throwOnImmediateFailure: true,
              });
              if (!started.done) {
                return {
                  status: "deploying",
                  deploymentId: started.deployment.id,
                  deployment: started.deployment,
                  slug,
                  deploymentsUrl: buildDeploymentsUrl(store, slug),
                  nextStep:
                    "Rebuild is continuing in the background. Poll get_deployment with this deploymentId to track live progress and build logs.",
                };
              }
              return {
                app: started.app,
                deployment: started.deployment,
                liveUrl: started.app?.domain
                  ? `https://${started.app.domain}`
                  : null,
                missingEnvKeys: started.missingEnvKeys,
                envSettingsUrl:
                  started.missingEnvKeys.length > 0
                    ? buildEnvSettingsUrl(store, slug)
                    : null,
              };
            },
          });
          break;
        }

        case "rollback_app": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          callResult = await handleMutation(token, {
            action: "rollback_app",
            targetSlug: slug,
            summary: `Roll back app "${slug}" to previous version`,
            payload: { slug },
            riskLevel: "medium",
            run: () => executor.rollbackApp(slug, "agent", token.id),
          });
          break;
        }

        case "update_app_settings": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          const settingsInput = UpdateAppSettingsInputSchema.parse(args);
          if (
            token.allowedSlugs.length > 0 &&
            settingsInput.gitCredentialId !== undefined
          ) {
            store.recordAudit({
              actor: "agent",
              actorTokenId: token.id,
              action: "mcp.blocked_app_scope",
              targetSlug: slug,
              summary: `Blocked app-locked pass "${token.name}" from modifying GitHub credentials on "${slug}"`,
              riskLevel: "high",
            });
            callResult = toolErr(
              `Permission denied: visitor pass "${token.name}" is locked to [${token.allowedSlugs.join(", ")}] and cannot change GitHub access credentials.`,
            );
            break;
          }
          callResult = await handleMutation(token, {
            action: "update_app_settings",
            targetSlug: slug,
            summary: `Update settings for "${slug}"`,
            payload: { slug, ...settingsInput } as Record<string, unknown>,
            riskLevel: "medium",
            run: () =>
              executor.updateAppSettings(slug, settingsInput, "agent", token.id),
          });
          break;
        }

        case "update_app_env": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          const envInput = UpdateAppEnvInputSchema.parse(args);
          const changedBuildTimeKeys = Array.from(
            new Set(
              [...envInput.vars.map((v) => v.key), ...envInput.deleteKeys].filter(
                (k) => isBuildTimePublicEnvKey(k),
              ),
            ),
          );
          callResult = await handleMutation(token, {
            action: "update_env",
            targetSlug: slug,
            summary: `Update environment variables for "${slug}" (${envInput.vars.map((v) => v.key).join(", ") || "delete only"})`,
            payload: { slug, ...envInput },
            riskLevel: "medium",
            run: async () => {
              const app = await executor.updateAppEnv(
                slug,
                envInput,
                "agent",
                token.id,
              );
              const needsRebuild =
                app.sourceType === "git" && changedBuildTimeKeys.length > 0;
              return {
                ...app,
                app,
                needsRebuild,
                ...(changedBuildTimeKeys.length > 0
                  ? {
                      buildTimeKeys: changedBuildTimeKeys,
                      ...(needsRebuild
                        ? {
                            message: `Updated environment variables for "${slug}". Build-time public vars (${changedBuildTimeKeys.join(", ")}) changed — call rebuild_app("${slug}") to bake them into the frontend build.`,
                          }
                        : {}),
                    }
                  : {}),
              };
            },
          });
          break;
        }

        case "request_app_env": {
          if (!canScopeMutate(token.scope)) {
            callResult = toolErr(
              "Read-only AI passes cannot create environment variable checklists.",
            );
            break;
          }
          const slug = validateAppSlug(String(args.slug ?? ""));
          if (!isSlugAllowedForToken(token, slug)) {
            callResult = toolErr(
              `This AI pass is not allowed to access app "${slug}".`,
            );
            break;
          }
          const appRecord = store.getApp(slug);
          if (!appRecord) {
            callResult = toolErr(`App "${slug}" not found.`);
            break;
          }
          if (
            token.scope === "approval-required" &&
            store.getAppEnvRequest(slug) !== null
          ) {
            callResult = toolErr(
              `App "${slug}" already has a pending Variables checklist. Under approval-required scope, ask the owner to complete or dismiss the existing checklist in the dashboard before replacing it.`,
            );
            break;
          }
          const parsedReq = z
            .object({
              note: z.string().max(400).optional(),
              keys: z
                .array(
                  z.object({
                    key: z.string().min(1).max(128),
                    description: z.string().max(240).optional(),
                    isSecret: z.boolean().optional(),
                    required: z.boolean().optional(),
                  }),
                )
                .min(1)
                .max(60),
              rebuildAfterSave: z.boolean().optional(),
            })
            .parse(args);

          const savedRequest = store.upsertAppEnvRequest({
            slug,
            note: parsedReq.note,
            keys: parsedReq.keys,
            rebuildAfterSave: parsedReq.rebuildAfterSave,
            requestedBy: token.name,
          });
          const existingKeys = new Set(
            store.listAppEnvVars(slug).map((entry) => entry.key),
          );
          const alreadySetKeys = savedRequest.keys
            .map((k) => k.key)
            .filter((k) => existingKeys.has(k));
          const envSettingsUrl = buildEnvSettingsUrl(store, slug);
          store.recordAudit({
            actor: "agent",
            actorTokenId: token.id,
            action: "app.env_requested",
            targetSlug: slug,
            summary: `Requested ${savedRequest.keys.length} environment variable(s) for "${slug}" via dashboard checklist`,
            riskLevel: "low",
          });
          callResult = toolOk({
            status: "awaiting_user_input",
            slug,
            envRequest: savedRequest,
            alreadySetKeys,
            rebuildRecommended:
              appRecord.sourceType === "git" && savedRequest.rebuildAfterSave,
            envSettingsUrl,
            message: `Prepared a secure Variables checklist for "${slug}" (${savedRequest.keys.length} setting${savedRequest.keys.length === 1 ? "" : "s"}). Share this dashboard link with the owner so they can paste a .env block or fill in values directly without putting secrets in chat: ${envSettingsUrl}`,
          });
          break;
        }

        case "set_app_domain": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          const domain =
            args.domain === null || args.domain === undefined
              ? null
              : String(args.domain);
          callResult = await handleMutation(token, {
            action: "set_domain",
            targetSlug: slug,
            summary: domain
              ? `Connect domain ${domain} to "${slug}"`
              : `Remove domain from "${slug}"`,
            payload: { slug, domain },
            riskLevel: "medium",
            run: () => executor.setAppDomain(slug, domain, "agent", token.id),
          });
          break;
        }

        case "restart_app": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          callResult = await handleMutation(token, {
            action: "restart_app",
            targetSlug: slug,
            summary: `Restart app "${slug}"`,
            payload: { slug },
            riskLevel: "low",
            run: () => executor.lifecycleApp(slug, "restart", "agent", token.id),
          });
          break;
        }

        case "stop_app": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          callResult = await handleMutation(token, {
            action: "stop_app",
            targetSlug: slug,
            summary: `Stop app "${slug}"`,
            payload: { slug },
            riskLevel: "medium",
            run: () => executor.lifecycleApp(slug, "stop", "agent", token.id),
          });
          break;
        }

        case "delete_app": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          const removeFiles = args.removeFiles !== false;
          callResult = await handleMutation(token, {
            action: "delete_app",
            targetSlug: slug,
            summary: `Delete app "${slug}"`,
            payload: { slug, removeFiles },
            riskLevel: "high",
            run: () => executor.deleteApp(slug, removeFiles, "agent", token.id),
          });
          break;
        }

        case "start_app": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          callResult = await handleMutation(token, {
            action: "start_app",
            targetSlug: slug,
            summary: `Start app "${slug}"`,
            payload: { slug },
            riskLevel: "low",
            run: () => executor.lifecycleApp(slug, "start", "agent", token.id),
          });
          break;
        }

        case "list_previews": {
          const parentSlugRaw =
            typeof args.parentSlug === "string" && args.parentSlug.trim()
              ? validateAppSlug(args.parentSlug.trim())
              : null;
          if (parentSlugRaw) {
            const denied = checkSlugAccess(
              token,
              parentSlugRaw,
              "list_previews",
            );
            if (denied) {
              callResult = denied;
              break;
            }
            const previews = store.listPreviewsForApp(parentSlugRaw);
            callResult = toolOk({ previews });
          } else {
            const previews = store
              .listApps()
              .filter(
                (a) =>
                  a.previewOfSlug !== null &&
                  isSlugAllowedForToken(token, a.previewOfSlug),
              );
            callResult = toolOk({ previews });
          }
          break;
        }

        case "create_preview": {
          const parsed = CreatePreviewInputSchema.parse(args);
          const parentSlug = validateAppSlug(parsed.parentSlug);
          callResult = await handleMutation(token, {
            action: "create_preview",
            targetSlug: parentSlug,
            summary: `Create preview of "${parentSlug}" from branch "${parsed.branch}"`,
            payload: parsed as unknown as Record<string, unknown>,
            riskLevel: "low",
            run: async () => {
              const res = await executor.createPreview(
                parsed,
                "agent",
                token.id,
              );
              const secrets = store.getAppSecretValuesForScrubbing(
                res.app.slug,
              );
              return {
                app: res.app,
                previewUrl: res.app.domain ? `https://${res.app.domain}` : null,
                deployment: scrubAppDeploymentRecord(res.deployment, secrets),
              };
            },
          });
          break;
        }

        case "extend_preview": {
          const parsed = ExtendPreviewInputSchema.parse(args);
          const slug = validateAppSlug(parsed.slug);
          const preview = store.getApp(slug);
          const scopeSlug = preview?.previewOfSlug ?? slug;
          callResult = await handleMutation(token, {
            action: "extend_preview",
            targetSlug: scopeSlug,
            summary: `Extend preview "${slug}" by ${parsed.ttlHours}h`,
            payload: { slug, ttlHours: parsed.ttlHours },
            riskLevel: "low",
            run: async () =>
              executor.extendPreview(slug, parsed.ttlHours, "agent", token.id),
          });
          break;
        }

        case "delete_preview": {
          const slug = validateAppSlug(String(args.slug ?? ""));
          const preview = store.getApp(slug);
          const scopeSlug = preview?.previewOfSlug ?? slug;
          callResult = await handleMutation(token, {
            action: "delete_preview",
            targetSlug: scopeSlug,
            summary: `Delete preview "${slug}"`,
            payload: { slug },
            riskLevel: "low",
            run: () => executor.deletePreview(slug, "agent", token.id),
          });
          break;
        }

        case "promote_preview": {
          const parsed = PromotePreviewInputSchema.parse(args);
          const slug = validateAppSlug(parsed.slug);
          const preview = store.getApp(slug);
          const scopeSlug = preview?.previewOfSlug ?? slug;
          callResult = await handleMutation(token, {
            action: "promote_preview",
            targetSlug: scopeSlug,
            summary: `Promote preview "${slug}" to live app "${scopeSlug}"`,
            payload: {
              slug,
              deletePreviewAfter: parsed.deletePreviewAfter,
            },
            riskLevel: "medium",
            run: () =>
              executor.promotePreview(
                slug,
                { deletePreviewAfter: parsed.deletePreviewAfter },
                "agent",
                token.id,
              ),
          });
          break;
        }

        case "get_audit_history": {
          const query =
            typeof args.query === "string" && args.query.trim()
              ? args.query.trim()
              : undefined;
          const targetSlug =
            typeof args.targetSlug === "string" && args.targetSlug.trim()
              ? validateAppSlug(args.targetSlug.trim())
              : undefined;
          if (targetSlug) {
            const denied = checkSlugAccess(
              token,
              targetSlug,
              "get_audit_history",
            );
            if (denied) {
              callResult = denied;
              break;
            }
          }
          const limit =
            typeof args.limit === "number"
              ? Math.min(Math.max(Math.trunc(args.limit), 1), 200)
              : 50;
          const events = listVisibleAuditEvents(token, {
            limit,
            ...(query ? { query } : {}),
            ...(targetSlug ? { targetSlug } : {}),
          });
          callResult = toolOk({ events });
          break;
        }

        case "get_setup_status": {
          let setup = store.getSetupState();
          if (args.recheckTls === true && setup.domain && bridge.checkCoreTls) {
            const checked = await bridge.checkCoreTls(setup.domain);
            setup = store.updateSetupState({
              httpsActive: checked.httpsActive,
              tlsStatus: checked.tlsStatus,
              tlsError: checked.tlsError,
            });
          }
          let tailscale = null;
          if (bridge.getTailscaleStatus) {
            try {
              const rawTs = await getMemoizedTailscaleStatus(store, bridge);
              const nextDomain = rawTs.dnsName || null;
              const nextEnabled = Boolean(
                rawTs.serveEnabled && rawTs.dnsName,
              );
              if (
                setup.tailscaleDomain !== nextDomain ||
                setup.tailscaleServeEnabled !== nextEnabled
              ) {
                setup = store.updateSetupState({
                  tailscaleDomain: nextDomain,
                  tailscaleServeEnabled: nextEnabled,
                });
              }
              tailscale = {
                ...rawTs,
                loginUrl: null,
              };
            } catch {
              tailscale = null;
            }
          }
          callResult = toolOk({ setup, tailscale });
          break;
        }

        case "exec_in_app": {
          const input = ExecInAppInputSchema.parse(args);
          const slug = validateAppSlug(input.slug);
          const cmdPreview = redactSecrets(input.command).slice(0, 120);
          callResult = await handleMutation(token, {
            action: "exec_in_app",
            targetSlug: slug,
            summary: `Run command in "${slug}" (${input.service ?? "app"}): ${cmdPreview}`,
            payload: input as unknown as Record<string, unknown>,
            riskLevel: "medium",
            run: () => executor.execInApp(input, "agent", token.id),
          });
          break;
        }

        case "run_host_command": {
          const input = RunHostCommandInputSchema.parse(args);
          const cmdPreview = redactSecrets(input.command).slice(0, 140);
          callResult = await handleMutation(token, {
            action: "run_host_command",
            targetSlug: null,
            summary: `Run host command: ${cmdPreview}`,
            payload: input as unknown as Record<string, unknown>,
            riskLevel: "high",
            run: () => executor.runHostCommand(input, "agent", token.id),
          });
          break;
        }

        case "list_files": {
          const targetPath = z.string().trim().min(1).max(1024).parse(args.path);
          const restriction = await resolveFileReadRestrictions(
            token,
            targetPath,
            "list_files",
          );
          if (!restriction.ok) {
            callResult = restriction.error;
            break;
          }
          const res = await bridge.listHostFiles({
            path: targetPath,
            showHidden:
              typeof args.showHidden === "boolean"
                ? args.showHidden
                : undefined,
            maxEntries:
              typeof args.maxEntries === "number"
                ? Math.min(Math.max(Math.trunc(args.maxEntries), 1), 500)
                : undefined,
            ...(restriction.restrictToAppsRoot
              ? { restrictToAppsRoot: true }
              : {}),
            ...(restriction.restrictToSlugs
              ? { restrictToSlugs: restriction.restrictToSlugs }
              : {}),
          });
          callResult = toolOk(res);
          break;
        }

        case "read_file": {
          const targetPath = z.string().trim().min(1).max(1024).parse(args.path);
          const restriction = await resolveFileReadRestrictions(
            token,
            targetPath,
            "read_file",
          );
          if (!restriction.ok) {
            callResult = restriction.error;
            break;
          }
          const res = await bridge.readHostFile({
            path: targetPath,
            startLine:
              typeof args.startLine === "number"
                ? Math.max(Math.trunc(args.startLine), 1)
                : undefined,
            endLine:
              typeof args.endLine === "number"
                ? Math.max(Math.trunc(args.endLine), 1)
                : undefined,
            maxBytes:
              typeof args.maxBytes === "number"
                ? Math.min(Math.max(Math.trunc(args.maxBytes), 256), 131072)
                : undefined,
            ...(restriction.restrictToAppsRoot
              ? { restrictToAppsRoot: true }
              : {}),
            ...(restriction.restrictToSlugs
              ? { restrictToSlugs: restriction.restrictToSlugs }
              : {}),
          });
          callResult = toolOk(res);
          break;
        }

        case "write_file": {
          const input = WriteHostFileInputSchema.parse(args);
          callResult = await handleMutation(token, {
            action: "write_file",
            targetSlug: null,
            summary: `${input.append ? "Append to" : "Write"} file ${input.path}`,
            payload: input as unknown as Record<string, unknown>,
            riskLevel: "high",
            run: () => executor.writeHostFile(input, "agent", token.id),
          });
          break;
        }

        case "delete_file": {
          const input = DeleteHostFileInputSchema.parse(args);
          callResult = await handleMutation(token, {
            action: "delete_file",
            targetSlug: null,
            summary: `Delete ${input.recursive ? "path recursively" : "path"} ${input.path}`,
            payload: input as unknown as Record<string, unknown>,
            riskLevel: "high",
            run: () => executor.deleteHostFile(input, "agent", token.id),
          });
          break;
        }

        case "list_services": {
          const hostDenied = checkHostToolAccess(token, "list_services");
          if (hostDenied) {
            callResult = hostDenied;
            break;
          }
          const res = await bridge.listHostServices({
            filter: typeof args.filter === "string" ? args.filter : undefined,
            state:
              args.state === "running" ||
              args.state === "failed" ||
              args.state === "all"
                ? args.state
                : undefined,
            limit:
              typeof args.limit === "number"
                ? Math.min(Math.max(Math.trunc(args.limit), 1), 300)
                : undefined,
          });
          callResult = toolOk(res);
          break;
        }

        case "manage_service": {
          const hostDenied = checkHostToolAccess(token, "manage_service");
          if (hostDenied) {
            callResult = hostDenied;
            break;
          }
          const input = ManageHostServiceInputSchema.parse(args);
          if (
            (input.action === "stop" || input.action === "disable") &&
            isProtectedHostService(input.service)
          ) {
            store.recordAudit({
              actor: "agent",
              actorTokenId: token.id,
              action: "mcp.blocked_protected_service",
              targetSlug: null,
              summary: `Blocked AI pass "${token.name}" from running systemctl ${input.action} on protected service "${input.service}"`,
              riskLevel: "high",
            });
            callResult = toolErr(
              `Blocked: cannot ${input.action} protected system service "${input.service}" because it could lock you out or break VPSAgent. Restart, reload, and status remain allowed.`,
            );
            break;
          }
          if (input.action === "status") {
            const res = await bridge.manageHostService(input);
            if (!res.ok) {
              const safe = redactStructuredValue(res);
              callResult = {
                content: [{ type: "text", text: JSON.stringify(safe) }],
                isError: true,
              };
            } else {
              callResult = toolOk(res);
            }
            break;
          }
          callResult = await handleMutation(token, {
            action: "manage_service",
            targetSlug: null,
            summary: `Run systemctl ${input.action} on ${input.service}`,
            payload: input as unknown as Record<string, unknown>,
            riskLevel: "high",
            run: () => executor.manageHostService(input, "agent", token.id),
          });
          break;
        }

        case "get_vps_restart_status": {
          z.object({}).strict().parse(args);
          callResult = toolOk({ status: executor.restartRecovery.status(token) });
          break;
        }

        case "restart_vps": {
          const input = RestartVpsInputSchema.parse(args);
          callResult = await handleMutation(token, {
            action: "restart_vps",
            targetSlug: null,
            summary: "Restart the entire VPS. All apps, the dashboard and MCP will go offline temporarily.",
            payload: input,
            riskLevel: "high",
            run: () => executor.restartVps(input, "agent", token.id),
          });
          break;
        }

        case "docker_cleanup": {
          const input = DockerCleanupInputSchema.parse(args);
          callResult = await handleMutation(token, {
            action: "docker_cleanup",
            targetSlug: null,
            summary: `Prune unused Docker resources (images=${String(input.pruneImages)}, cache=${String(input.pruneBuildCache)}, volumes=${String(input.pruneVolumes)})`,
            payload: input as unknown as Record<string, unknown>,
            riskLevel: "medium",
            run: () => executor.dockerCleanup(input, "agent", token.id),
          });
          break;
        }

        case "wait_for_approval": {
          const approvalId = z.string().trim().min(1).max(128).parse(args.approvalId);
          const timeoutSeconds =
            typeof args.timeoutSeconds === "number"
              ? Math.min(Math.max(Math.trunc(args.timeoutSeconds), 1), 60)
              : 30;
          const deadline = Math.min(Date.now() + timeoutSeconds * 1000, expiresAtMs);
          const initialApproval = store.getApproval(approvalId);
          if (!initialApproval || initialApproval.tokenId !== token.id) {
            callResult = toolErr(`Approval request "${approvalId}" not found.`);
            break;
          }
          let approval = initialApproval;
          const isTerminal = (status: string): boolean =>
            status === "executed" || status === "rejected" || status === "failed";
          if (!isTerminal(approval.status)) {
            approval = await new Promise<typeof initialApproval>((resolve) => {
              let settled = false;
              let unsubscribe: (() => void) | null = null;
              let timer: ReturnType<typeof setTimeout> | null = null;
              let latestKnown = initialApproval;

              const finish = (latest: typeof initialApproval) => {
                if (settled) return;
                settled = true;
                if (unsubscribe) unsubscribe();
                if (timer) clearTimeout(timer);
                resolve(latest);
              };

              unsubscribe = store.onApprovalUpdated(approvalId, (updated) => {
                if (updated.tokenId !== token.id) {
                  finish(latestKnown);
                  return;
                }
                latestKnown = updated;
                if (isTerminal(updated.status)) {
                  finish(updated);
                }
              });

              // Re-check immediately after subscribing so a concurrent transition is never missed
              const rechecked = store.getApproval(approvalId);
              if (!rechecked || rechecked.tokenId !== token.id) {
                finish(latestKnown);
                return;
              }
              latestKnown = rechecked;
              if (isTerminal(rechecked.status)) {
                finish(rechecked);
                return;
              }

              const remainingMs = Math.max(0, deadline - Date.now());
              timer = setTimeout(() => {
                const latest = store.getApproval(approvalId);
                finish(latest && latest.tokenId === token.id ? latest : latestKnown);
              }, remainingMs);
              timer.unref();
            });
          }
          const done = isTerminal(approval.status);
          const safeOutcome = redactStructuredValue({
            done,
            status: approval.status,
            approvalId: approval.id,
            action: approval.action,
            targetSlug: approval.targetSlug,
            resultSummary: approval.resultSummary,
            decisionNote: approval.decisionNote,
            message: done
              ? `Approval ${approval.id} finished with status "${approval.status}": ${approval.resultSummary ?? approval.decisionNote ?? approval.summary}`
              : `Approval ${approval.id} is still "${approval.status}" after waiting ${timeoutSeconds}s. Ask the server owner to approve it in the dashboard and call wait_for_approval again.`,
          });
          // Approved template deploys get the same credential-free follow-up data as
          // direct deploys (setup still waits for the deployment to succeed).
          const approvedTemplateApp =
            approval.action === "deploy_app" &&
            approval.status === "executed" &&
            approval.targetSlug
              ? store.getApp(approval.targetSlug)
              : null;
          const approvedTemplate = approvedTemplateApp?.runtimeOptions.template ?? null;
          const outcome =
            approvedTemplate && approvedTemplateApp
              ? {
                  ...(safeOutcome as Record<string, unknown>),
                  afterDeploySteps: getAppTemplate(approvedTemplate).nextSteps,
                  pairingDashboardUrl: buildPairingUrl(store, approvedTemplateApp.slug),
                  deploymentsUrl: buildDeploymentsUrl(store, approvedTemplateApp.slug),
                  nextStep:
                    "Wait until the latest deployment for this app (list_deployments / get_deployment) has status 'succeeded', then follow afterDeploySteps.",
                }
              : safeOutcome;
          callResult = {
            content: [{ type: "text", text: JSON.stringify(outcome) }],
            isError: approval.status === "failed",
          };
          break;
        }

        case "fleet_list_servers": {
          const inputCheck = z.strictObject({}).default({}).safeParse(params.arguments);
          if (!inputCheck.success) {
            callResult = toolErr("fleet_list_servers takes no arguments.");
            break;
          }
          if (!fleetService) {
            callResult = toolErr("No active fleet grant is attached to this AI pass.");
            break;
          }
          const fleetNowMs = fleetService.nowMs();
          const fleetNowIso = new Date(fleetNowMs).toISOString();
          const activeGrants = store.fleet.listActiveGrantsForToken(
            token.id,
            fleetNowIso,
          );
          const result = fleetService.listServersForGrants(activeGrants, fleetNowMs);
          if (result.matchedGrantIds.length > 0) {
            store.fleet.touchGrantsUsed(result.matchedGrantIds, fleetNowIso);
          }
          callResult = toolOk({
            generatedAt: result.generatedAt,
            visibleServerCount: result.visibleServerCount,
            servers: result.servers,
          });
          break;
        }

        case "fleet_get_server_capacity": {
          const inputCheck = z
            .strictObject({
              serverId: FleetServerIdSchema,
            })
            .safeParse(args);
          if (!inputCheck.success) {
            callResult = toolErr(
              "Explicit serverId is required for fleet_get_server_capacity.",
            );
            break;
          }
          if (!fleetService) {
            callResult = toolErr(
              "Server not found or not covered by an active server_read fleet grant.",
            );
            break;
          }
          const fleetNowMs = fleetService.nowMs();
          const fleetNowIso = new Date(fleetNowMs).toISOString();
          const activeGrants = store.fleet.listActiveGrantsForToken(
            token.id,
            fleetNowIso,
          );
          const result = fleetService.getServerCapacityForGrants(
            activeGrants,
            inputCheck.data.serverId,
            fleetNowMs,
          );
          if (result.matchedGrantIds.length > 0) {
            store.fleet.touchGrantsUsed(result.matchedGrantIds, fleetNowIso);
          }
          callResult = toolOk({
            generatedAt: result.generatedAt,
            server: result.server,
          });
          break;
        }

        case "fleet_recommend_placement": {
          const normalizedArgs =
            typeof args === "object" &&
            args !== null &&
            Array.isArray((args as { companions?: unknown }).companions)
              ? {
                  ...args,
                  companions: (args as { companions: unknown[] }).companions.map(
                    (entry) =>
                      typeof entry === "string" ? { type: entry } : entry,
                  ),
                }
              : args;
          const RecommendArgsSchema = ProposedWorkloadInputSchema.extend({
            serverIds: z
              .array(FleetServerIdSchema)
              .min(1)
              .max(50)
              .optional(),
          }).strict();
          const inputCheck = RecommendArgsSchema.safeParse(normalizedArgs);
          if (!inputCheck.success) {
            callResult = toolErr(
              `Invalid fleet_recommend_placement arguments: ${inputCheck.error.issues[0]?.message ?? "invalid input"}`,
            );
            break;
          }
          if (!fleetService) {
            callResult = toolErr(
              "Placement recommendations require an active server_read fleet grant.",
            );
            break;
          }
          const fleetNowMs = fleetService.nowMs();
          const fleetNowIso = new Date(fleetNowMs).toISOString();
          const activeGrants = store.fleet.listActiveGrantsForToken(
            token.id,
            fleetNowIso,
          );
          const { serverIds, ...workload } = inputCheck.data;
          const result = fleetService.recommendPlacementForGrants(
            activeGrants,
            workload,
            serverIds,
            fleetNowMs,
          );
          if (result.matchedGrantIds.length > 0) {
            store.fleet.touchGrantsUsed(result.matchedGrantIds, fleetNowIso);
          }
          callResult = toolOk({
            generatedAt: result.generatedAt,
            evaluatedServerCount: result.evaluatedServerCount,
            advisoryOnly: result.advisoryOnly,
            workload: result.workload,
            recommended: result.recommended,
            fits: result.fits,
            needsReview: result.needsReview,
            excluded: result.excluded,
            summary: result.summary,
          });
          break;
        }

        case "fleet_propose_restart_app": {
          const inputCheck = z
            .strictObject({
              serverId: FleetServerIdSchema,
              slug: z.string().trim().min(1).max(63),
            })
            .safeParse(args);
          if (!inputCheck.success) {
            callResult = toolErr(
              "Explicit serverId and slug are required for fleet_propose_restart_app (no other action or parameters allowed).",
            );
            break;
          }
          if (!fleetService) {
            callResult = toolErr(
              "Target (serverId, slug) is not covered by an active app restart fleet grant.",
            );
            break;
          }
          const fleetNowMs = fleetService.nowMs();
          const fleetNowIso = new Date(fleetNowMs).toISOString();
          const activeGrants = store.fleet.listActiveGrantsForToken(
            token.id,
            fleetNowIso,
          );
          const proposal = fleetService.createRestartProposal({
            serverId: inputCheck.data.serverId,
            slug: inputCheck.data.slug,
            initiatorKind: "ai_pass",
            initiatorTokenId: token.id,
            initiatorLabel: `AI pass: ${token.name}`,
            grants: activeGrants,
          });
          const effective = evaluateEffectiveFleetGrants(
            activeGrants,
            fleetNowMs,
          );
          const touched =
            effective.grantIdsByAppTarget.get(
              `${proposal.serverId}\0${proposal.slug}`,
            ) ?? [];
          if (touched.length > 0) {
            store.fleet.touchGrantsUsed(touched, fleetNowIso);
          }
          callResult = toolOk({
            operationId: proposal.operationId,
            serverId: proposal.serverId,
            slug: proposal.slug,
            action: proposal.action,
            status: proposal.status,
            reasonCode: proposal.reasonCode,
            expiresAt: proposal.expiresAt,
            requiresLocalApproval: true,
          });
          break;
        }

        case "fleet_get_proposal_status": {
          const inputCheck = z
            .strictObject({
              operationId: FleetOperationIdSchema,
            })
            .safeParse(args);
          if (!inputCheck.success) {
            callResult = toolErr(
              "Valid operationId (fop_...) is required for fleet_get_proposal_status.",
            );
            break;
          }
          if (!fleetService) {
            callResult = toolErr(
              "Proposal not found or not covered by an active fleet grant.",
            );
            break;
          }
          const fleetNowMs = fleetService.nowMs();
          const fleetNowIso = new Date(fleetNowMs).toISOString();
          const activeGrants = store.fleet.listActiveGrantsForToken(
            token.id,
            fleetNowIso,
          );
          const res = fleetService.getHubProposalForGrants(
            activeGrants,
            inputCheck.data.operationId,
            fleetNowMs,
          );
          if (res.matchedGrantIds.length > 0) {
            store.fleet.touchGrantsUsed(res.matchedGrantIds, fleetNowIso);
          }
          callResult = toolOk(res.proposal);
          break;
        }

        default:
          return c.json(
            jsonRpcError(id, -32601, `Unknown MCP tool "${toolName}".`),
            200,
          );
      }

      const isReadOnlyTool = Boolean(TOOL_ANNOTATIONS[toolName]?.readOnlyHint);
      if (isReadOnlyTool && Date.now() >= expiresAtMs) return expiredResponse();
      return c.json(jsonRpcResult(id, callResult));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json(jsonRpcResult(id, toolErr(msg)));
    }
  };
}
