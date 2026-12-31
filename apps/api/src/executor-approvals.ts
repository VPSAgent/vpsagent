import {
  ExtraDomainsSchema,
  type DeploymentRecord,
  type RegistryStore,
  RuntimeBridgeError,
  redactSecrets,
} from "@vpsagent/shared";
import type {
  AppTasks,
  SaveTaskPayload,
  TaskActionPayload,
  TaskRequester,
} from "./app-tasks.js";
import type { AppExecutor } from "./executor.js";
import type {
  CreatePreviewInput,
  DeleteHostFileInput,
  DeployAppInput,
  DockerCleanupInput,
  ExecInAppInput,
  ManageHostServiceInput,
  RunHostCommandInput,
  UpdateAppEnvInput,
  UpdateAppSettingsInput,
  WriteHostFileInput,
} from "./executor-schemas.js";

function approvedBy(claimed: {
  tokenId: string | null;
  requestedBy: string;
}): TaskRequester {
  return {
    actor: "agent",
    tokenId: claimed.tokenId,
    name: claimed.requestedBy,
    isApproved: true,
  };
}

/**
 * Atomically claims an approved request and runs its underlying action strictly
 * from its sealed encrypted execution payload (never falling back to the redacted preview).
 */
export async function runApprovedRequest(
  executor: AppExecutor,
  store: RegistryStore,
  tasks: AppTasks,
  approvalId: string,
  options?: { asyncDeploy?: boolean; expectedPayloadSha256?: string },
): Promise<{
  ok: boolean;
  summary: string;
  data?: unknown;
  deployment?: DeploymentRecord;
}> {
  const claimed = store.claimApprovalForExecution(
    approvalId,
    `executor-${Date.now()}`,
  );
  if (!claimed) {
    throw new RuntimeBridgeError(
      409,
      `Approval "${approvalId}" could not be claimed for execution.`,
    );
  }

  let execPayload: Record<string, unknown> | null = null;
  try {
    execPayload = store.consumeApprovalExecutionPayload(approvalId, {
      expectedSha256: options?.expectedPayloadSha256 ?? null,
    });
  } catch (err) {
    const msg = redactSecrets(
      err instanceof Error && err.name === "ApprovalPayloadMismatchError"
        ? err.message
        : `Sealed execution payload could not be decrypted; refusing to execute from redacted preview (${err instanceof Error ? err.message : String(err)}).`,
    );
    store.completeApprovalExecution(approvalId, "failed", msg);
    return { ok: false, summary: msg };
  }

  if (!execPayload) {
    const msg =
      "Sealed execution payload is missing; refusing to execute from redacted preview.";
    store.completeApprovalExecution(approvalId, "failed", msg);
    return { ok: false, summary: msg };
  }

  const tokenId = claimed.tokenId;

  try {
    let data: unknown;
    let summary: string;
    let deployment: DeploymentRecord | undefined;

    switch (claimed.action) {
      case "deploy_app": {
        if (options?.asyncDeploy) {
          const started = await executor.startDeployApp(
            execPayload as DeployAppInput,
            "agent",
            { actorTokenId: tokenId, waitMs: 0, ownerApproved: true },
          );
          deployment = started.deployment;
          data = started;
          summary = `Started deployment ${started.deployment.id} for "${started.deployment.slug}"`;
        } else {
          const res = await executor.deployApp(
            execPayload as DeployAppInput,
            "agent",
            tokenId,
            { ownerApproved: true },
          );
          deployment = res.deployment;
          data = res.app;
          summary = `Deployed "${res.app.slug}" (${res.app.status})`;
        }
        break;
      }
      case "rebuild_app": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        if (options?.asyncDeploy) {
          const started = await executor.startRebuildApp(slug, "agent", {
            actorTokenId: tokenId,
            waitMs: 0,
          });
          deployment = started.deployment;
          data = started;
          summary = `Started rebuild ${started.deployment.id} for "${slug}"`;
        } else {
          const app = await executor.rebuildApp(slug, "agent", tokenId);
          data = app;
          summary = `Rebuilt "${app.slug}" (${app.status})`;
        }
        break;
      }
      case "update_env": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const app = await executor.updateAppEnv(
          slug,
          {
            vars: (execPayload.vars as UpdateAppEnvInput["vars"]) ?? [],
            deleteKeys: (execPayload.deleteKeys as string[]) ?? [],
          },
          "agent",
          tokenId,
        );
        data = app;
        summary = `Updated environment settings for "${app.slug}"`;
        break;
      }
      case "update_app_settings": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const { slug: _ignored, ...settingsPatch } = execPayload;
        const res = await executor.updateAppSettings(
          slug,
          settingsPatch as UpdateAppSettingsInput,
          "agent",
          tokenId,
          { ownerApproved: true },
        );
        data = res;
        summary = `Updated app settings for "${res.app.slug}"${res.needsRebuild ? " (rebuild needed)" : ""}`;
        break;
      }
      case "rollback_app": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const res = await executor.rollbackApp(slug, "agent", tokenId, {
          ownerApproved: true,
        });
        deployment = res.deployment;
        data = res;
        summary = `Rolled back "${res.app.slug}" (${res.app.status})`;
        break;
      }
      case "set_domain": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const domain =
          execPayload.domain === null || execPayload.domain === undefined
            ? null
            : String(execPayload.domain);
        const extraDomains = ExtraDomainsSchema.optional().parse(
          execPayload.extraDomains,
        );
        const app = await executor.setAppDomain(
          slug,
          { domain, extraDomains },
          "agent",
          tokenId,
          { ownerApproved: true },
        );
        data = app;
        summary = domain
          ? `Bound domain ${domain} to "${app.slug}"`
          : `Removed domain from "${app.slug}"`;
        break;
      }
      case "start_app": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const app = await executor.lifecycleApp(slug, "start", "agent", tokenId);
        data = app;
        summary = `Started "${app.slug}" (${app.status})`;
        break;
      }
      case "restart_app": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const app = await executor.lifecycleApp(slug, "restart", "agent", tokenId);
        data = app;
        summary = `Restarted "${app.slug}" (${app.status})`;
        break;
      }
      case "stop_app": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const app = await executor.lifecycleApp(slug, "stop", "agent", tokenId);
        data = app;
        summary = `Stopped "${app.slug}" (${app.status})`;
        break;
      }
      case "delete_app": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const removeFiles = execPayload.removeFiles !== false;
        const res = await executor.deleteApp(slug, removeFiles, "agent", tokenId);
        data = res;
        summary = `Deleted "${slug}"`;
        break;
      }
      case "create_preview": {
        const res = await executor.createPreview(
          execPayload as CreatePreviewInput,
          "agent",
          tokenId,
        );
        deployment = res.deployment;
        data = res.app;
        summary = `Created preview "${res.app.slug}" for "${res.app.previewOfSlug}" (${res.app.previewBranch})${res.app.domain ? ` at https://${res.app.domain}` : ""}`;
        break;
      }
      case "extend_preview": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const ttlHours =
          typeof execPayload.ttlHours === "number" ? execPayload.ttlHours : 24;
        const app = executor.extendPreview(slug, ttlHours, "agent", tokenId);
        data = app;
        summary = `Extended preview "${app.slug}" expiry to ${app.previewExpiresAt}`;
        break;
      }
      case "delete_preview": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const res = await executor.deletePreview(slug, "agent", tokenId);
        data = res;
        summary = `Deleted preview "${slug}"`;
        break;
      }
      case "promote_preview": {
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        const deletePreviewAfter = execPayload.deletePreviewAfter === true;
        const res = await executor.promotePreview(
          slug,
          { deletePreviewAfter },
          "agent",
          tokenId,
        );
        data = res;
        summary = `Promoted preview "${slug}" (${res.branch}) to "${res.parentApp.slug}"`;
        break;
      }
      case "exec_in_app": {
        const res = await executor.execInApp(
          execPayload as ExecInAppInput,
          "agent",
          tokenId,
        );
        data = res;
        const slug = String(execPayload.slug ?? claimed.targetSlug ?? "");
        if (res.exitCode !== 0) {
          const detail = redactSecrets(
            (res.stderr || res.stdout || "").trim(),
          ).slice(0, 300);
          throw new Error(
            `Command in "${slug}" failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`,
          );
        }
        const outSnippet = redactSecrets(res.stdout.trim()).slice(0, 200);
        summary = `Ran command in "${slug}" (exit 0)${outSnippet ? `: ${outSnippet}` : ""}`;
        break;
      }
      case "save_task": {
        const task = tasks.save(execPayload as SaveTaskPayload, approvedBy(claimed));
        data = task;
        summary = `Saved the scheduled task "${task.name}" of "${task.slug}": ${task.scheduleText}`;
        break;
      }
      case "delete_task": {
        const payload = execPayload as TaskActionPayload;
        tasks.delete(payload, approvedBy(claimed));
        summary = `Deleted the scheduled task "${payload.name}" of "${payload.slug}"`;
        break;
      }
      case "run_task": {
        const payload = execPayload as TaskActionPayload;
        const res = await tasks.runForAgent(payload, approvedBy(claimed), 10_000);
        data = res;
        if (!res.ok) {
          throw new Error(
            `The task "${res.name}" did not succeed. ${res.run.detail ?? ""}`,
          );
        }
        summary =
          res.run.status === "succeeded"
            ? `Ran the task "${payload.name}" of "${payload.slug}"`
            : `Started the task "${payload.name}" of "${payload.slug}"; its result will be in the task's history`;
        break;
      }
      case "run_host_command": {
        const res = await executor.runHostCommand(
          execPayload as RunHostCommandInput,
          "agent",
          tokenId,
        );
        data = res;
        if (res.exitCode !== 0) {
          const detail = redactSecrets(
            (res.stderr || res.stdout || "").trim(),
          ).slice(0, 300);
          throw new Error(
            `Host command failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`,
          );
        }
        const outSnippet = redactSecrets(res.stdout.trim()).slice(0, 200);
        summary = `Ran host command (exit 0)${outSnippet ? `: ${outSnippet}` : ""}`;
        break;
      }
      case "write_file": {
        const res = await executor.writeHostFile(
          execPayload as WriteHostFileInput,
          "agent",
          tokenId,
        );
        data = res;
        summary = `${res.appended ? "Appended to" : "Wrote"} ${res.path} (${res.bytesWritten} bytes)`;
        break;
      }
      case "delete_file": {
        const res = await executor.deleteHostFile(
          execPayload as DeleteHostFileInput,
          "agent",
          tokenId,
        );
        data = res;
        summary = `Deleted ${res.deletedType} ${res.path}`;
        break;
      }
      case "manage_service": {
        const res = await executor.manageHostService(
          execPayload as ManageHostServiceInput,
          "agent",
          tokenId,
        );
        data = res;
        if (!res.ok) {
          const detail = redactSecrets(res.output.trim()).slice(0, 300);
          throw new Error(
            `Service action ${res.action} on ${res.service} failed (state: ${res.activeState})${detail ? `: ${detail}` : ""}`,
          );
        }
        summary = `Ran ${res.action} on ${res.service} (state: ${res.activeState})`;
        break;
      }
      case "restart_vps": {
        const result = await executor.restartVps(execPayload, "agent", tokenId);
        data = result;
        summary = result.summary;
        break;
      }
      case "shutdown_vps": {
        const result = await executor.shutdownVps(execPayload, "agent", tokenId);
        data = result;
        summary = result.summary;
        break;
      }
      case "docker_cleanup": {
        const res = await executor.dockerCleanup(
          execPayload as DockerCleanupInput,
          "agent",
          tokenId,
        );
        data = res;
        if (!res.ok) {
          throw new Error(res.reclaimedSummary || "Docker cleanup failed.");
        }
        summary = res.reclaimedSummary;
        break;
      }
      default: {
        throw new Error(
          `Unsupported approval action "${String(claimed.action)}".`,
        );
      }
    }

    store.completeApprovalExecution(approvalId, "executed", summary);
    return {
      ok: true,
      summary,
      data,
      ...(deployment ? { deployment } : {}),
    };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    store.completeApprovalExecution(approvalId, "failed", msg);
    return { ok: false, summary: msg };
  }
}
