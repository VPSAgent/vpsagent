import crypto from "node:crypto";
import {
  type McpTokenRecord,
  READY_MADE_APP_LIST,
  T3_CODE_CONNECT_REQUEST_COMMAND,
  T3_CODE_CONNECT_STATUS_COMMAND,
} from "@vpsagent/shared";

import { AUTO_BUILD_KINDS } from "./project-kinds.js";

export const MCP_SERVER_INSTRUCTIONS = [
  "VPSAgent runs every app inside an isolated Locked Apartment container (no root capabilities, no Docker socket, isolated network, automatic HTTPS via Caddy).",
  "Recommended workflow for deploying a public or private GitHub repo:",
  "1. Call get_server_info to check available server resources, default apps base domain (if configured), whether private GitHub access is connected, and your pass permissions / allowed apps.",
  "2. If deploying a private GitHub repo, call list_github_repos first to find the exact repo URL, default branch, and gitCredentialId. If githubConnected is false, share githubSettingsUrl so the owner can paste a read-only GitHub token directly into the encrypted dashboard.",
  `3. Call inspect_git_repo first to preview the repo's detected runtime (Dockerfile, or automatically built: ${AUTO_BUILD_KINDS}), suggested port, database companion hints, and .env.example key names. If detectedRuntime is "unknown", buildPlanSummary says what the repo is missing. If the notes name a secret the app needs (such as APP_KEY or SECRET_KEY_BASE), have the owner enter it before the first build.`,
  "4. Call deploy_app (sourceType: 'git'). If no Dockerfile exists, VPSAgent auto-generates a safe non-root build recipe and detects the internal port automatically. If an appsBaseDomain is configured and you omit domain, VPSAgent assigns https://<slug>.<appsBaseDomain> automatically (pass noDomain: true or domain: null for a private app).",
  "5. Long builds continue safely in the background and return status 'deploying' with a deploymentId so your tool call never times out. Poll get_deployment(deploymentId) until status is 'succeeded' or 'failed' and inspect buildLogs if anything fails.",
  "6. Security rule for secrets: NEVER ask the user to paste secret API keys, database passwords, or GitHub tokens into chat. Call request_app_env to pre-populate a secure Variables checklist in the dashboard and share the returned envSettingsUrl (or share githubSettingsUrl for GitHub tokens). Note: NEXT_PUBLIC_*, VITE_*, PUBLIC_*, NUXT_PUBLIC_*, REACT_APP_*, EXPO_PUBLIC_*, and GATSBY_* variables are baked into frontend builds as Docker --build-args, so rebuild_app is required after changing them.",
  `7. Built-in presets: deploy_app({ template: "t3-code", slug: "t3" }) spins up a full T3 Code server (private by default, 2 CPUs / 4 GB RAM, kept /home/dev and /workspace folders). When it is running, follow afterDeploySteps: turn on T3 Connect with exec_in_app "${T3_CODE_CONNECT_REQUEST_COMMAND}" (the owner approves from a signed-in T3 device), confirm with "${T3_CODE_CONNECT_STATUS_COMMAND}", and for pairing links send the owner pairingDashboardUrl (pairing credentials are never returned over MCP). Use request_app_env for keys such as GH_TOKEN.`,
  `8. Ready-made apps: ${READY_MADE_APP_LIST}. Prefer these over writing your own recipe: deploy_app({ template: "miniflux", slug: "news" }). When it is running, tell the owner the afterDeploySteps straight away and give them firstStepsUrl; generated passwords are only shown there, never to you.`,
].join("\n");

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

export function buildServerInstructions(
  token: McpTokenRecord,
  dashboardUrl: string | null,
  hostAdminEnabled: boolean,
  servers: string | null,
): string {
  const hostSuffix = hostAdminEnabled
    ? `host-level admin tools (run_host_command, write_file, delete_file, manage_service changes, docker_cleanup, restart_vps, shutdown_vps) queue for human approval${dashboardUrl ? ` (${dashboardUrl})` : ""}.`
    : "host-level admin tools (run_host_command, write_file, delete_file, manage_service changes, docker_cleanup, restart_vps, shutdown_vps) are turned OFF on this server and will be refused.";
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
              : "FULL SERVER ADMIN (host-admin) — host administration is currently TURNED OFF on this server: all isolated app actions run immediately, while host-admin tools (run_host_command, write_file, delete_file, manage_service changes, docker_cleanup, restart_vps, shutdown_vps) are blocked by the host Runtime Bridge until the owner enables host administration over SSH.";

  const hostBoundaryLine = hostAdminEnabled
    ? "Tool boundaries: structured file tools (list_files/read_file/write_file/delete_file) are restricted to explicitly allowed directories and block secret files (.env, private keys, VPSAgent DB); manage_service blocks stop/disable on critical host services (ssh/sshd, docker, containerd, tailscaled, ufw, networking, systemd-journald/networkd/resolved, vpsagent-runtime). Host administration is ENABLED on this server (run_host_command executes directly on the host with full shell privileges, gated by approval unless this pass has explicit host-admin scope)."
    : "Tool boundaries: host administration is TURNED OFF on this server by default, so run_host_command, write_file, delete_file, docker_cleanup, restart_vps, shutdown_vps, and non-status manage_service actions are blocked by the host Runtime Bridge (read-only host inspection — list_files, read_file, list_services, and manage_service with action=\"status\" — remain available within your pass boundaries). Structured file tools are restricted to allowed directories and block secret files (.env, private keys, VPSAgent DB).";

  return [
    `You are connected to VPSAgent as AI pass "${token.name}".`,
    `Permission level: ${scopeDesc}`,
    ...(servers ? [servers] : []),
    MCP_SERVER_INSTRUCTIONS,
    hostBoundaryLine,
  ].join("\n");
}
