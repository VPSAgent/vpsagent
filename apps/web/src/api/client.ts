import {
  type ReadyMadeLaunch,
  readFirstPassword,
  readFirstSteps,
  readShelf,
} from "../apps/ready-made.ts";
import { readAgentScreens } from "../apps/screens.ts";
import { createSend, downloadBackupArchive, type Send } from "./http.ts";
import type {
  AddressCheck,
  AllApprovalsResponse,
  AllAppsResponse,
  AppAccess,
  AppEnvEntry,
  AppEnvRequest,
  AppRecord,
  ApprovalProof,
  ApprovalRequest,
  AuditEvent,
  BackupJob,
  BackupRunRecord,
  BackupStorageSettings,
  BigBackupSizeResponse,
  CapacityAdmissionStatusResponse,
  CompanionService,
  DeploymentRecord,
  EarlyWarningSwitches,
  ExtraDomain,
  FleetManagementMode,
  FleetRecommendRequest,
  FleetRecommendResponse,
  FleetServersOverviewResponse,
  FleetStatusOverviewResponse,
  GitCredentialRecord,
  GitInspectResult,
  GithubRepoSummary,
  InspectResult,
  McpConnectionTestResult,
  McpSnippets,
  McpTokenRecord,
  McpTokenScope,
  McpTokenTtlHours,
  NotificationChannel,
  NotificationSettings,
  OverviewResponse,
  PerformanceResponse,
  RecoveryPointRecord,
  PowerAction,
  RestartStatus,
  ServerAccess,
  SelfHealingStatus,
  SessionInfo,
  SetupState,
  SystemUpdateStatus,
  TaskFields,
  TailscaleStatus,
  TailscaleStatusResponse,
  TelemetryRange,
  TwoFactorSetupStartResponse,
  TwoFactorStatus,
  UpdateBackupStorageInput,
} from "./types";

/** Calls that can be sent to any server. */
const serverCalls = (send: Send, remote: boolean) => ({
  updateAppsBaseDomain: (appsBaseDomain: string | null) =>
    send<{ ok: true; setup: SetupState }>("/api/setup/apps-base-domain", {
      method: "POST",
      body: JSON.stringify({ appsBaseDomain }),
    }),
  getTailscaleStatus: () =>
    send<TailscaleStatusResponse>("/api/tailscale/status"),
  getOverview: () => send<OverviewResponse>("/api/overview"),
  getMetrics: (options?: { light?: boolean; history?: boolean }) => {
    const params = new URLSearchParams();
    if (options?.light) params.set("light", "1");
    if (options?.history === false) params.set("history", "0");
    const qs = params.toString();
    return send<
      Pick<
        OverviewResponse,
        "metrics" | "disk" | "telemetryHistory" | "insights" | "apps" | "pendingApprovals"
      > & {
        approvals: ApprovalRequest[];
      }
    >(qs ? `/api/metrics?${qs}` : "/api/metrics");
  },
  getPerformance: (range: TelemetryRange = "1h", options?: { since?: string }) => {
    const params = new URLSearchParams({ range });
    if (options?.since) params.set("since", options.since);
    return send<PerformanceResponse>(`/api/performance?${params.toString()}`);
  },
  listApps: () => send<{ apps: AppRecord[] }>("/api/apps"),
  listAppPreviews: (slug: string) =>
    send<{ previews: AppRecord[] }>(
      `/api/apps/${encodeURIComponent(slug)}/previews`,
    ),
  createAppPreview: (
    parentSlug: string,
    body: {
      branch: string;
      ttlHours?: number;
      domain?: string | null;
      copyEnv?: boolean;
    },
  ) =>
    send<{ ok: true; app: AppRecord; deployment: DeploymentRecord }>(
      `/api/apps/${encodeURIComponent(parentSlug)}/previews`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  createT3PairingLink: (slug: string, ttlMinutes = 15) =>
    send<{
      pairingUrl: string;
      token: string;
      expiresAt: string;
      expiresInMinutes: number;
    }>(`/api/apps/${encodeURIComponent(slug)}/t3-pairing-link`, {
      method: "POST",
      body: JSON.stringify({ ttlMinutes }),
    }),
  listAgentScreens: async (slug: string) =>
    readAgentScreens(await send<unknown>(`/api/apps/${encodeURIComponent(slug)}/screens`)),
  listReadyMadeApps: async (signal?: AbortSignal) =>
    readShelf(await send<unknown>("/api/apps/_ready-made", signal ? { signal } : {})),
  /** Also updates one: launch it again with the same short name. */
  launchReadyMadeApp: (body: ReadyMadeLaunch) =>
    send<{ app: AppRecord | null; deployment?: DeploymentRecord }>("/api/apps?async=true", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getFirstSteps: async (slug: string, signal?: AbortSignal) =>
    readFirstSteps(
      await send<unknown>(
        `/api/apps/${encodeURIComponent(slug)}/first-steps`,
        signal ? { signal } : {},
      ),
    ),
  showFirstPassword: async (slug: string) =>
    readFirstPassword(
      await send<unknown>(`/api/apps/${encodeURIComponent(slug)}/first-password`, {
        method: "POST",
        body: "{}",
      }),
    ),
  extendPreview: (slug: string, ttlHours = 24) =>
    send<{ ok: true; app: AppRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/preview/extend`,
      {
        method: "POST",
        body: JSON.stringify({ ttlHours }),
      },
    ),
  promotePreview: (slug: string, deletePreviewAfter = false) =>
    send<{
      ok: true;
      parentApp: AppRecord;
      branch: string;
      deletedPreview: boolean;
    }>(`/api/apps/${encodeURIComponent(slug)}/preview/promote`, {
      method: "POST",
      body: JSON.stringify({ deletePreviewAfter }),
    }),
  inspectGitRepo: (
    gitRepoUrl: string,
    gitBranch?: string | null,
    dockerfilePath?: string,
    gitCredentialId?: string | null,
  ) =>
    send<{ inspect: GitInspectResult }>("/api/git/inspect", {
      method: "POST",
      body: JSON.stringify({
        gitRepoUrl,
        ...(gitBranch ? { gitBranch } : {}),
        ...(dockerfilePath ? { dockerfilePath } : {}),
        ...(gitCredentialId ? { gitCredentialId } : {}),
      }),
    }),
  listGitCredentials: () =>
    send<{ credentials: GitCredentialRecord[] }>("/api/git/credentials"),
  createGitCredential: (body: {
    label?: string;
    token: string;
    isDefault?: boolean;
  }) =>
    send<{
      credential: GitCredentialRecord;
      accountLogin: string | null;
      accessibleRepoCount: number;
      warning: string | null;
    }>("/api/git/credentials", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  setDefaultGitCredential: (id: string) =>
    send<{ ok: true; credential: GitCredentialRecord }>(
      `/api/git/credentials/${encodeURIComponent(id)}/default`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),
  testGitCredential: (id: string) =>
    send<{
      ok: true;
      credential: GitCredentialRecord;
      accountLogin: string | null;
      accessibleRepoCount: number;
      warning: string | null;
    }>(`/api/git/credentials/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  deleteGitCredential: (id: string) =>
    send<{ ok: true }>(`/api/git/credentials/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listGithubRepos: (options?: {
    credentialId?: string;
    query?: string;
    limit?: number;
    signal?: AbortSignal;
  }) => {
    const params = new URLSearchParams();
    if (options?.credentialId) params.set("credentialId", options.credentialId);
    if (options?.query) params.set("query", options.query);
    if (options?.limit) params.set("limit", String(options.limit));
    const qs = params.toString();
    return send<{
      connected: boolean;
      repos: GithubRepoSummary[];
      hasMore?: boolean;
      errors: Array<{ credentialId: string; label: string; error: string }>;
    }>(
      `/api/git/repos${qs ? `?${qs}` : ""}`,
      options?.signal ? { signal: options.signal } : undefined,
    );
  },
  listDeployments: (slug?: string, limit = 15, signal?: AbortSignal) =>
    send<{ deployments: DeploymentRecord[] }>(
      `/api/deployments?limit=${limit}${slug ? `&slug=${encodeURIComponent(slug)}` : ""}`,
      signal ? { signal } : undefined,
    ),
  getDeployment: (id: string) =>
    send<{
      deployment: DeploymentRecord;
      app: AppRecord | null;
      missingEnvKeys: string[];
    }>(`/api/deployments/${encodeURIComponent(id)}`),
  deployApp: (
    body: {
      slug: string;
      name: string;
      sourceType: "image" | "git";
      image?: string | null;
      gitRepoUrl?: string | null;
      gitBranch?: string | null;
      gitCredentialId?: string | null;
      dockerfilePath?: string;
      domain?: string | null;
      noDomain?: boolean;
      internalPort?: number;
      cpuLimit: string;
      memoryLimitMb: number;
      companions: CompanionService[];
      envVars: Record<string, string>;
      gpu?: boolean;
      createOnly?: boolean;
    },
    asyncMode = true,
  ) =>
    send<{ app: AppRecord | null; deployment?: DeploymentRecord }>(
      `/api/apps${asyncMode ? "?async=true" : ""}`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  appAction: (
    slug: string,
    action: "start" | "stop" | "restart" | "rebuild",
    asyncRebuild = false,
  ) =>
    send<{ app: AppRecord | null; deployment?: DeploymentRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/${action}${action === "rebuild" && asyncRebuild ? "?async=true" : ""}`,
      {
        method: "POST",
      },
    ),
  deleteApp: (slug: string) =>
    send<{ ok: true }>(`/api/apps/${encodeURIComponent(slug)}?removeFiles=true`, {
      method: "DELETE",
    }),
  updateAppSettings: (
    slug: string,
    patch: {
      name?: string;
      cpuLimit?: string;
      memoryLimitMb?: number;
      internalPort?: number;
      probeHttp?: boolean;
      probePath?: string;
      image?: string;
      gitBranch?: string | null;
      dockerfilePath?: string;
      gitCredentialId?: string | null;
      companions?: CompanionService[];
      gpu?: boolean;
      /** null switches sleeping off. */
      sleepAfterHours?: number | null;
    },
  ) =>
    send<{ app: AppRecord; needsRebuild: boolean; needsStart?: boolean }>(
      `/api/apps/${encodeURIComponent(slug)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    ),
  rollbackApp: (slug: string) =>
    send<{ app: AppRecord; deployment: DeploymentRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/rollback`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),
  enableAppWebhook: (slug: string) =>
    send<{
      app: AppRecord;
      webhookUrl: string;
      rawSecret: string;
      branch: string;
      publicDomainReady: boolean;
    }>(`/api/apps/${encodeURIComponent(slug)}/webhook`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  disableAppWebhook: (slug: string) =>
    send<{ app: AppRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/webhook`,
      {
        method: "DELETE",
      },
    ),
  getNotifications: () =>
    send<{ settings: NotificationSettings }>("/api/notifications"),
  updateNotifications: (payload: {
    enabled?: boolean;
    channel?: NotificationChannel;
    webhookUrl?: string | null;
    telegramBotToken?: string | null;
    telegramChatId?: string | null;
    notifyOnApproval?: boolean;
    notifyOnAppDown?: boolean;
    notifyOnDeployFailure?: boolean;
    notifyOnTaskFailure?: boolean;
    notifyOnSignIn?: boolean;
  } & Partial<EarlyWarningSwitches>) =>
    send<{ settings: NotificationSettings }>("/api/notifications", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  testNotification: () =>
    send<{
      ok: boolean;
      error: string | null;
      settings: NotificationSettings;
    }>("/api/notifications/test", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  /** What an app wrote since a place in its log. The answer is checked in `readLogAnswer`. */
  getAppLogs: (slug: string, tail: number, since: string) =>
    send<unknown>(
      `/api/apps/${encodeURIComponent(slug)}/logs?tail=${tail}&since=${encodeURIComponent(since)}`,
    ),
  inspectApp: (slug: string, signal?: AbortSignal) =>
    send<{ inspect: InspectResult }>(
      `/api/apps/${encodeURIComponent(slug)}/inspect`,
      signal ? { signal } : undefined,
    ),
  /** Extra addresses that are left out stay as they are. */
  setAppDomain: (slug: string, domain: string | null, extraDomains?: ExtraDomain[]) =>
    send<{ app: AppRecord }>(
      `/api/apps/${encodeURIComponent(slug)}/domain`,
      {
        method: "PUT",
        body: JSON.stringify({ domain, extraDomains }),
      },
    ),
  /** The server visits every saved address of the app. This can take 20 seconds. */
  checkAppAddresses: (slug: string, signal: AbortSignal) =>
    send<{ addresses: AddressCheck[] }>(
      `/api/apps/${encodeURIComponent(slug)}/address-check`,
      { method: "POST", signal },
    ),
  getAppAccess: (slug: string, signal: AbortSignal) =>
    send<AppAccess>(`/api/apps/${encodeURIComponent(slug)}/access`, { signal }),
  /** Turns the password for visitors on, or replaces it. */
  setAppPassword: (slug: string, login: { user: string; password: string }) =>
    send<{ app: AppRecord }>(`/api/apps/${encodeURIComponent(slug)}/password`, {
      method: "PUT",
      body: JSON.stringify(login),
    }),
  removeAppPassword: (slug: string) =>
    send<{ app: AppRecord }>(`/api/apps/${encodeURIComponent(slug)}/password`, {
      method: "DELETE",
    }),
  getAppEnv: (slug: string, signal?: AbortSignal) =>
    send<{
      envVars: AppEnvEntry[];
      missingEnvKeys: string[];
      envRequest?: AppEnvRequest | null;
    }>(
      `/api/apps/${encodeURIComponent(slug)}/env`,
      signal ? { signal } : undefined,
    ),
  updateAppEnv: (
    slug: string,
    vars: Array<{ key: string; value: string; isSecret?: boolean }>,
  ) =>
    send<{
      app: AppRecord;
      envVars: AppEnvEntry[];
      missingEnvKeys: string[];
      envRequest?: AppEnvRequest | null;
      needsRebuild?: boolean;
      changedBuildTimeKeys?: string[];
    }>(`/api/apps/${encodeURIComponent(slug)}/env`, {
      method: "PUT",
      body: JSON.stringify({ vars, deleteKeys: [] }),
    }),
  deleteAppEnv: (slug: string, key: string) =>
    send<{
      app: AppRecord;
      envVars: AppEnvEntry[];
      missingEnvKeys: string[];
      envRequest?: AppEnvRequest | null;
      needsRebuild?: boolean;
      changedBuildTimeKeys?: string[];
    }>(`/api/apps/${encodeURIComponent(slug)}/env/${encodeURIComponent(key)}`, {
      method: "DELETE",
    }),
  setAppEnvVisibility: (slug: string, key: string, isSecret: boolean) =>
    send<{
      app: AppRecord;
      envVars: AppEnvEntry[];
      missingEnvKeys: string[];
      envRequest?: AppEnvRequest | null;
      needsRebuild?: boolean;
      changedBuildTimeKeys?: string[];
    }>(
      `/api/apps/${encodeURIComponent(slug)}/env/${encodeURIComponent(key)}/visibility`,
      {
        method: "PATCH",
        body: JSON.stringify({ isSecret }),
      },
    ),
  dismissAppEnvRequest: (slug: string) =>
    send<{ ok: true; envRequest: null }>(
      `/api/apps/${encodeURIComponent(slug)}/env-request`,
      {
        method: "DELETE",
      },
    ),
  getAppSelfHealing: (slug: string, signal?: AbortSignal) =>
    send<{ selfHealing: SelfHealingStatus }>(
      `/api/apps/${encodeURIComponent(slug)}/self-healing`,
      { signal },
    ),
  setAppSelfHealing: (slug: string, enabled: boolean) =>
    send<{ selfHealing: SelfHealingStatus }>(
      `/api/apps/${encodeURIComponent(slug)}/self-healing`,
      {
        method: "PUT",
        body: JSON.stringify({ enabled }),
      },
    ),
  // The answers about tasks are checked by `apps/tasks.ts` before they are shown.
  listTasks: (slug: string) => send<unknown>(`/api/apps/${encodeURIComponent(slug)}/tasks`),
  checkTaskSchedule: (
    slug: string,
    schedule: Pick<TaskFields, "schedule" | "timeZone">,
    signal?: AbortSignal,
  ) =>
    send<unknown>(`/api/apps/${encodeURIComponent(slug)}/tasks/check`, {
      method: "POST",
      body: JSON.stringify(schedule),
      signal,
    }),
  createTask: (slug: string, fields: Omit<TaskFields, "enabled">) =>
    send<unknown>(`/api/apps/${encodeURIComponent(slug)}/tasks`, {
      method: "POST",
      body: JSON.stringify(fields),
    }),
  updateTask: (slug: string, taskId: string, fields: Partial<TaskFields> & { revision: number }) =>
    send<unknown>(
      `/api/apps/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(taskId)}`,
      { method: "PATCH", body: JSON.stringify(fields) },
    ),
  deleteTask: (slug: string, taskId: string) =>
    send<unknown>(
      `/api/apps/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(taskId)}`,
      { method: "DELETE" },
    ),
  runTask: (slug: string, taskId: string) =>
    send<unknown>(
      `/api/apps/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(taskId)}/run`,
      { method: "POST" },
    ),
  listTaskRuns: (slug: string, taskId: string, signal?: AbortSignal) =>
    send<unknown>(
      `/api/apps/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(taskId)}/runs`,
      { signal },
    ),
  getBackupStorageSettings: () =>
    send<{ settings: BackupStorageSettings; runs: BackupRunRecord[] }>(
      "/api/system/backups/settings",
    ),
  updateBackupStorageSettings: (input: UpdateBackupStorageInput) =>
    send<{ settings: BackupStorageSettings }>(
      "/api/system/backups/settings",
      {
        method: "PUT",
        body: JSON.stringify(input),
      },
    ),
  testBackupStorage: (override?: UpdateBackupStorageInput) =>
    send<{ ok: true }>("/api/system/backups/test", {
      method: "POST",
      body: override ? JSON.stringify(override) : "{}",
    }),
  runScheduledBackupsNow: () =>
    send<{
      run: BackupRunRecord;
      settings: BackupStorageSettings;
      runs: BackupRunRecord[];
    }>("/api/system/backups/run", {
      method: "POST",
      body: "{}",
    }),
  getAppBackupSize: (slug: string, signal?: AbortSignal) =>
    send<BigBackupSizeResponse>(
      `/api/apps/${encodeURIComponent(slug)}/backup-size`,
      { signal },
    ),
  listAppRecoveryPoints: (slug: string, signal?: AbortSignal) =>
    send<{
      recoveryPoints: RecoveryPointRecord[];
      storageConfigured: boolean;
      includeWorkspace?: boolean;
      bigBackupsSupported?: boolean;
      activeJob?: BackupJob | null;
      recentJob?: BackupJob | null;
    }>(`/api/apps/${encodeURIComponent(slug)}/recovery-points`, { signal }),
  updateAppBackupSettings: (slug: string, includeWorkspace: boolean) =>
    send<{ includeWorkspace: boolean }>(
      `/api/apps/${encodeURIComponent(slug)}/recovery-points/settings`,
      {
        method: "PUT",
        body: JSON.stringify({ includeWorkspace }),
      },
    ),
  createAppRecoveryPoint: (
    slug: string,
    options?: { includeWorkspace?: boolean; async?: boolean },
  ) =>
    send<{
      recoveryPoint?: RecoveryPointRecord;
      recoveryPoints?: RecoveryPointRecord[];
      job?: BackupJob;
    }>(`/api/apps/${encodeURIComponent(slug)}/recovery-points`, {
      method: "POST",
      body: JSON.stringify(options ?? {}),
    }),
  verifyAppRecoveryPoint: (
    slug: string,
    id: string,
    options?: { async?: boolean },
  ) =>
    send<{
      verified?: boolean;
      recoveryPoint?: RecoveryPointRecord;
      job?: BackupJob;
    }>(
      `/api/apps/${encodeURIComponent(slug)}/recovery-points/${encodeURIComponent(id)}/verify`,
      { method: "POST", body: JSON.stringify(options ?? {}) },
    ),
  restoreAppRecoveryPoint: (
    slug: string,
    id: string,
    options?: { async?: boolean },
  ) =>
    send<{
      restored?: true;
      recoveryPoint?: RecoveryPointRecord;
      job?: BackupJob;
    }>(
      `/api/apps/${encodeURIComponent(slug)}/recovery-points/${encodeURIComponent(id)}/restore`,
      {
        method: "POST",
        body: JSON.stringify(options ?? {}),
      },
    ),
  getAppBackupJob: (slug: string, jobId: string, signal?: AbortSignal) =>
    send<{ job: BackupJob }>(
      `/api/apps/${encodeURIComponent(slug)}/backup-jobs/${encodeURIComponent(jobId)}`,
      { signal, fresh: true },
    ),
  cancelAppBackupJob: (slug: string, jobId: string) =>
    send<{ job: BackupJob }>(
      `/api/apps/${encodeURIComponent(slug)}/backup-jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: "POST", body: "{}" },
    ),
  deleteAppRecoveryPoint: (slug: string, id: string) =>
    send<{ ok: true; recoveryPoints: RecoveryPointRecord[] }>(
      `/api/apps/${encodeURIComponent(slug)}/recovery-points/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
      },
    ),
  listApprovals: () =>
    send<{ approvals: ApprovalRequest[]; pendingApprovals?: number }>(
      "/api/approvals",
    ),
  /** One request with its complete text. */
  getApproval: (id: string) =>
    send<{ approval: ApprovalRequest }>(`/api/approvals/${encodeURIComponent(id)}`, {
      fresh: true,
    }),
  /** Long work goes on in the background; the answer then has a deployment to follow. */
  approveRequest: (id: string, proof: ApprovalProof | null) =>
    send<{
      ok: boolean;
      approval: ApprovalRequest;
      summary: string;
      deployment?: DeploymentRecord;
    }>(
      `/api/approvals/${encodeURIComponent(id)}/approve?async=true`,
      {
        method: "POST",
        body: JSON.stringify({ async: true, ...proof }),
      },
    ),
  rejectRequest: (id: string) =>
    send<{ ok: boolean; approval: ApprovalRequest }>(
      `/api/approvals/${encodeURIComponent(id)}/reject`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),
  listAudit: (query?: string) =>
    send<{ events: AuditEvent[] }>(
      `/api/audit${query ? `?query=${encodeURIComponent(query)}` : ""}`,
    ),
  getRestartStatus: () =>
    send<{ status: RestartStatus | null }>("/api/system/restart/status", {
      signal: AbortSignal.timeout(remote ? 15_000 : 5_000),
      cache: "no-store",
    }),
  powerVps: (action: PowerAction) =>
    send<{ scheduled: true; delaySeconds: number; restartId: string }>(`/api/system/${action}`, {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
      signal: AbortSignal.timeout(30_000),
    }),
  getSystemUpdateStatus: () =>
    send<{ status: SystemUpdateStatus }>("/api/system/update/status"),
  checkSystemUpdate: () =>
    send<{ status: SystemUpdateStatus }>("/api/system/update/check", {
      method: "POST",
    }),
  applySystemUpdate: (source?: "auto" | "release" | "git") =>
    send<{ ok: boolean; started: boolean; status: SystemUpdateStatus }>(
      "/api/system/update/apply",
      {
        method: "POST",
        ...(source ? { body: JSON.stringify({ source }) } : {}),
      },
    ),
  getAdmissionStatus: (options?: { fresh?: boolean }) =>
    send<CapacityAdmissionStatusResponse>("/api/capacity/admission", {
      cache: "no-store",
      ...(options?.fresh ? { fresh: true } : {}),
    }),
  setAdmissionEnforced: (params: {
    enforced: boolean;
    passphrase: string;
    totpCode?: string;
  }) =>
    send<{ enforced: boolean }>("/api/capacity/admission", {
      method: "POST",
      body: JSON.stringify(params),
    }),
});

/**
 * Calls that only make sense on the server the dashboard runs on: signing in,
 * password, two-step login, access keys, linking servers and direct downloads.
 */
const mainOnlyCalls = (send: Send) => ({
  getSession: () => send<SessionInfo>("/api/auth/session"),
  claimSetup: (claimToken: string, passphrase: string) =>
    send<{ ok: true; setup: SetupState }>("/api/setup/claim", {
      method: "POST",
      body: JSON.stringify({ claimToken, passphrase }),
    }),
  updateSetupDomain: (domain: string | null, acmeEmail: string | null) =>
    send<{ ok: true; setup: SetupState }>("/api/setup/domain", {
      method: "POST",
      body: JSON.stringify({ domain, acmeEmail }),
    }),
  recheckTls: () =>
    send<{ ok: true; setup: SetupState }>("/api/setup/tls-recheck", {
      method: "POST",
    }),
  setTailscaleServe: (enabled: boolean, force = false) =>
    send<{
      ok: boolean;
      status: TailscaleStatus;
      actionUrl: string | null;
      setup: SetupState;
    }>("/api/tailscale/serve", {
      method: "POST",
      body: JSON.stringify({ enabled, force }),
    }),
  connectTailscale: (body?: { mode?: "login" | "authkey"; authKey?: string }) =>
    send<{
      ok: boolean;
      status: TailscaleStatus;
      loginUrl: string | null;
      setup: SetupState;
    }>("/api/tailscale/connect", {
      method: "POST",
      body: JSON.stringify(body ?? { mode: "login" }),
    }),
  login: (passphrase: string) =>
    send<
      | { ok: true; requiresTwoFactor?: false; setup: SetupState }
      | { ok: true; requiresTwoFactor: true; challengeToken: string }
    >("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ passphrase }),
    }),
  verifyTwoFactorLogin: (challengeToken: string, code: string) =>
    send<{
      ok: true;
      setup: SetupState;
      usedRecoveryCode: boolean;
      recoveryCodesRemaining: number;
    }>("/api/auth/login/verify-2fa", {
      method: "POST",
      body: JSON.stringify({ challengeToken, code }),
    }),
  getTwoFactorStatus: () =>
    send<{ status: TwoFactorStatus }>("/api/auth/2fa/status"),
  startTwoFactorSetup: (currentPassword: string) =>
    send<TwoFactorSetupStartResponse>("/api/auth/2fa/setup/start", {
      method: "POST",
      body: JSON.stringify({ currentPassword }),
    }),
  confirmTwoFactorSetup: (code: string) =>
    send<{
      ok: true;
      recoveryCodes: string[];
      status: TwoFactorStatus;
    }>("/api/auth/2fa/setup/confirm", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  disableTwoFactor: (currentPassword: string, code: string) =>
    send<{ ok: true; status: TwoFactorStatus }>("/api/auth/2fa/disable", {
      method: "POST",
      body: JSON.stringify({ currentPassword, code }),
    }),
  regenerateTwoFactorRecoveryCodes: (currentPassword: string, code: string) =>
    send<{
      ok: true;
      recoveryCodes: string[];
      status: TwoFactorStatus;
    }>("/api/auth/2fa/recovery-codes/regenerate", {
      method: "POST",
      body: JSON.stringify({ currentPassword, code }),
    }),
  logout: () => send<{ ok: true }>("/api/auth/logout", { method: "POST" }),
  changePassword: (currentPassword: string, newPassword: string) =>
    send<{ ok: true }>("/api/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  logoutAll: (keepCurrent = false) =>
    send<{ ok: true; signedOutCurrent: boolean }>("/api/auth/logout-all", {
      method: "POST",
      body: JSON.stringify({ keepCurrent }),
    }),
  downloadAppBackup: (slug: string) =>
    downloadBackupArchive(
      `/api/apps/${encodeURIComponent(slug)}/backup`,
      {},
      `vpsagent-app-${slug}.tar.gz`,
    ),
  downloadSystemBackup: (includeAppData = false) =>
    downloadBackupArchive(
      "/api/system/backup",
      { includeAppData },
      "vpsagent-server-backup.tar.gz",
    ),
  listTokens: (options?: { fresh?: boolean }) =>
    send<{
      tokens: McpTokenRecord[];
      hostAdminEnabled?: boolean;
      serverNow?: string;
    }>("/api/mcp/tokens", options?.fresh ? { cache: "no-store", fresh: true } : undefined),
  createToken: (
    name: string,
    scope: McpTokenScope,
    allowedSlugs: string[] = [],
    ttlHours: McpTokenTtlHours = null,
    serverAccess: ServerAccess = "main",
  ) =>
    send<{ token: McpTokenRecord; rawToken: string }>("/api/mcp/tokens", {
      method: "POST",
      body: JSON.stringify({ name, scope, allowedSlugs, ttlHours, serverAccess }),
    }),
  revokeToken: (id: string) =>
    send<{ ok: true }>(`/api/mcp/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  getSnippets: () => send<McpSnippets>("/api/mcp/snippets"),
  testMcpConnection: () =>
    send<McpConnectionTestResult>("/api/mcp/test", { method: "POST" }),
  getFleetServers: (options?: { fresh?: boolean }) =>
    send<FleetServersOverviewResponse>("/api/fleet/servers", {
      cache: "no-store",
      ...(options?.fresh ? { fresh: true } : {}),
    }),
  getFleetStatus: (options?: { fresh?: boolean }) =>
    send<FleetStatusOverviewResponse>("/api/fleet/status", {
      cache: "no-store",
      ...(options?.fresh ? { fresh: true } : {}),
    }),
  recommendFleetPlacement: (payload: FleetRecommendRequest) =>
    send<FleetRecommendResponse>("/api/fleet/recommend", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  createJoinCode: (params: {
    label: string;
    /** The unused or ended request that the new command takes the place of. */
    replaces?: string;
    passphrase: string;
    totpCode?: string;
  }) =>
    send<{
      inviteId: string;
      joinCode: string;
      installCommand: string;
      expiresAt: string;
    }>("/api/fleet/join-codes", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  confirmFleetInvite: (inviteId: string) =>
    send<{ member: { serverId: string; label: string } }>(
      `/api/fleet/invites/${encodeURIComponent(inviteId)}/confirm`,
      { method: "POST" },
    ),
  cancelFleetInvite: (inviteId: string) =>
    send<{ ok: true }>(`/api/fleet/invites/${encodeURIComponent(inviteId)}`, {
      method: "DELETE",
    }),
  updateFleetMember: (
    serverId: string,
    params: { label?: string; dashboardOrigin?: string },
  ) =>
    send<{ member: { serverId: string; label: string; dashboardOrigin: string } }>(
      `/api/fleet/members/${encodeURIComponent(serverId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(params),
      },
    ),
  /** Whether the main server can turn this server on when it is off. */
  getServerWake: (serverId: string) =>
    send<{ canWake: boolean }>(`/api/fleet/members/${encodeURIComponent(serverId)}/wake`, {
      cache: "no-store",
    }),
  wakeServer: (serverId: string) =>
    send<{ sent: true }>(`/api/fleet/members/${encodeURIComponent(serverId)}/wake`, {
      method: "POST",
    }),
  pauseFleetMember: (serverId: string) =>
    send<{ member: { serverId: string } }>(
      `/api/fleet/members/${encodeURIComponent(serverId)}/pause`,
      { method: "POST" },
    ),
  resumeFleetMember: (serverId: string) =>
    send<{ member: { serverId: string } }>(
      `/api/fleet/members/${encodeURIComponent(serverId)}/resume`,
      { method: "POST" },
    ),
  revokeFleetMember: (
    serverId: string,
    params: { passphrase: string; totpCode?: string },
  ) =>
    send<{ member: { serverId: string } }>(
      `/api/fleet/members/${encodeURIComponent(serverId)}/revoke`,
      {
        method: "POST",
        body: JSON.stringify(params),
      },
    ),
  pauseLocalPlacements: () =>
    send<{ paused: true }>("/api/fleet/local/pause", { method: "POST" }),
  resumeLocalPlacements: () =>
    send<{ paused: false }>("/api/fleet/local/resume", { method: "POST" }),
  joinMainServer: (params: {
    joinCode: string;
    passphrase: string;
    totpCode?: string;
  }) =>
    send<{ checkCode: string; mainServer: string }>("/api/fleet/member/join", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  confirmMemberPairing: () =>
    send<{ status: string; pairingGeneration: number }>("/api/fleet/member/confirm", {
      method: "POST",
    }),
  setManagementMode: (params: {
    mode: FleetManagementMode;
    passphrase: string;
    totpCode?: string;
  }) =>
    send<{ mode: FleetManagementMode }>("/api/fleet/member/management", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  /** Lets another server use a GitHub connection that is saved on the main server. */
  shareGitCredential: (serverId: string, credentialId: string) =>
    send<unknown>(`/api/fleet/members/${encodeURIComponent(serverId)}/git-credentials`, {
      method: "POST",
      body: JSON.stringify({ credentialId }),
    }),
  rotateMemberKey: (params: { passphrase: string; totpCode?: string }) =>
    send<{ status: string; pairingGeneration: number }>(
      "/api/fleet/member/rotate-key",
      {
        method: "POST",
        body: JSON.stringify(params),
      },
    ),
  revokeMemberLink: (params: { passphrase: string; totpCode?: string }) =>
    send<{ status: string }>("/api/fleet/member/revoke", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  // Combined answers for all servers
  getAllApps: () => send<AllAppsResponse>("/api/fleet/apps"),
  getAllApprovals: () => send<AllApprovalsResponse>("/api/fleet/approvals"),
});

export type ServerApi = ReturnType<typeof serverCalls>;
export type MainApi = ServerApi & ReturnType<typeof mainOnlyCalls>;

/**
 * Client for one server, fixed for its whole life: work started with it can never
 * reach another server. Main-only calls are left out on purpose, so a page for
 * "London" cannot change the main server by mistake.
 */
export function createApi(serverId: string | null): ServerApi {
  const id = serverId === "main" ? null : serverId;
  return serverCalls(createSend(id), id !== null);
}

/** Client for the main server, including the main-only calls. */
export function createMainApi(): MainApi {
  const send = createSend(null);
  return { ...serverCalls(send, false), ...mainOnlyCalls(send) };
}
