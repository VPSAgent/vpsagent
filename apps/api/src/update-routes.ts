import {
  buildHostAdminDisabledError,
  isHostAdminEnabled,
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
} from "@vpsagent/shared";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppExecutor } from "./executor.js";
import { handleError } from "./route-helpers.js";

const ApplySystemUpdateBodySchema = z.object({
  source: z.enum(["auto", "release", "git"]).optional(),
});

export interface UpdateRoutesDeps {
  installedVersion: string | null;
  bridge: RuntimeBridge;
  serverWork: { selfUpdating: boolean; manualBackupDownloads: number };
  assertSameOriginPost: (c: Context) => Response | null;
  executor: AppExecutor;
  store: RegistryStore;
}

/** Updating VPSAgent and restarting the server. */
export function registerUpdateRoutes(
  app: Hono,
  { installedVersion, bridge, serverWork, assertSameOriginPost, executor, store }: UpdateRoutesDeps,
): void {
  const unavailableUpdateStatus = {
    state: "idle" as const,
    phase: null,
    canUpdate: false,
    unavailableReason:
      "The host Runtime Bridge needs a one-time update before dashboard updates can run. Re-run the installer once on your server.",
    repoDir: null,
    branch: null,
    updateSource: "none" as const,
    releaseRepo: null,
    releaseStatus: "unchecked" as const,
    releaseNote: null,
    installedFrom: "unknown" as const,
    currentVersion: installedVersion,
    currentReleaseTag: null,
    currentCommit: null,
    latestVersion: null,
    latestReleaseTag: null,
    latestReleaseName: null,
    latestReleaseUrl: null,
    latestReleaseNotes: null,
    latestReleasePublishedAt: null,
    latestReleasePrerelease: false,
    latestReleaseAssetName: null,
    checksumAvailable: false,
    checksumStatus: "none" as const,
    checksumSha256: null,
    latestCommit: null,
    latestCommitSubject: null,
    latestCommitDate: null,
    commitsBehind: 0,
    updateAvailable: false,
    dirtyWorkingTree: false,
    checkedAt: null,
    startedAt: null,
    finishedAt: null,
    message: null,
    error: null,
    logs: [] as string[],
  };

  app.get("/api/system/update/status", async (c) => {
    try {
      if (!bridge.getCoreUpdateStatus) {
        return c.json({ status: unavailableUpdateStatus });
      }
      const status = await bridge.getCoreUpdateStatus();
      serverWork.selfUpdating = status.state === "updating";
      return c.json({
        status: {
          ...status,
          currentVersion: status.currentVersion ?? installedVersion,
        },
      });
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ status: unavailableUpdateStatus });
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/system/update/check", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (!bridge.checkCoreUpdate) {
        return c.json({ status: unavailableUpdateStatus });
      }
      const status = await bridge.checkCoreUpdate();
      serverWork.selfUpdating = status.state === "updating";
      return c.json({
        status: {
          ...status,
          currentVersion: status.currentVersion ?? installedVersion,
        },
      });
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ status: unavailableUpdateStatus });
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/system/restart/status", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ status: executor.restartRecovery.status() });
  });

  app.post("/api/system/restart", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    try {
      if (!(await isHostAdminEnabled(bridge))) {
        return c.json({ error: buildHostAdminDisabledError("restart_vps") }, 403);
      }
      const body = await c.req.json().catch(() => null);
      return c.json(await executor.restartVps(body, "user"), 202);
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ error: "Update the Runtime Bridge before restarting the VPS." }, 501);
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  /** Asked by the main server, so that it can turn this server on again later. */
  app.get("/api/system/wake-card", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ card: (await bridge.getWakeCard?.().catch(() => null)) ?? null });
  });

  app.post("/api/system/shutdown", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) return csrfBlocked;
    try {
      if (!(await isHostAdminEnabled(bridge))) {
        return c.json({ error: buildHostAdminDisabledError("shutdown_vps") }, 403);
      }
      const body = await c.req.json().catch(() => null);
      return c.json(await executor.shutdownVps(body, "user"), 202);
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json({ error: "Update the Runtime Bridge before shutting down the VPS." }, 501);
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/system/update/apply", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (!bridge.applyCoreUpdate) {
        return c.json(
          { error: unavailableUpdateStatus.unavailableReason },
          501,
        );
      }
      let applyInput: { source?: "auto" | "release" | "git" | undefined } | undefined;
      const rawBody = await c.req.text();
      if (rawBody.trim()) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody);
        } catch {
          return c.json({ error: "Invalid JSON body." }, 400);
        }
        const parsedBody = ApplySystemUpdateBodySchema.parse(parsedJson);
        if (parsedBody.source !== undefined) {
          applyInput = { source: parsedBody.source };
        }
      }
      const result = await bridge.applyCoreUpdate(applyInput);
      serverWork.selfUpdating = result.status.state === "updating";
      const releaseSummary =
        result.status.updateSource === "release" &&
        result.status.latestReleaseTag
          ? `Started VPSAgent self-update to release ${result.status.latestReleaseTag}`
          : null;
      store.recordAudit({
        actor: "user",
        action: "system.update_started",
        summary:
          releaseSummary ??
          (result.status.branch
            ? `Started VPSAgent self-update from branch ${result.status.branch}`
            : "Started VPSAgent self-update"),
        riskLevel: "high",
      });
      return c.json(result, 202);
    } catch (err) {
      if (err instanceof RuntimeBridgeError && err.statusCode === 404) {
        return c.json(
          { error: unavailableUpdateStatus.unavailableReason },
          501,
        );
      }
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });
}
