import { z } from "zod";
import {
  ExtraDomainsSchema,
  type McpTokenRecord,
  canScopeMutate,
  isBuildTimePublicEnvKey,
  isProtectedHostService,
  isSlugAllowedForToken,
  redactSecrets,
  redactStructuredValue,
  scrubAppDeploymentRecord,
  validateAppSlug,
  validateExtraDomains,
} from "@vpsagent/shared";
import {
  CreatePreviewInputSchema,
  DeleteHostFileInputSchema,
  DeployAppInputSchema,
  DockerCleanupInputSchema,
  ExecInAppInputSchema,
  ExtendPreviewInputSchema,
  ManageHostServiceInputSchema,
  PromotePreviewInputSchema,
  RestartVpsInputSchema,
  ShutdownVpsInputSchema,
  RunHostCommandInputSchema,
  UpdateAppEnvInputSchema,
  UpdateAppSettingsInputSchema,
  WriteHostFileInputSchema,
} from "./executor.js";
import { describeExtraDomains } from "./app-addresses.js";
import {
  type McpContext,
  type McpToolHandler,
  normalizeGitUrlForComparison,
  toolArguments,
} from "./mcp-context.js";
import { type McpToolResult, toolErr, toolOk } from "./mcp-results.js";
import {
  assertAgentLeavesTemplateSecrets,
  assertSafeFirstVisitorLaunch,
  describeTemplateDeploy,
  keepInstalledTemplateValues,
  templateFollowUp,
} from "./template-apps.js";

function validateExtraDomainsIfGiven(domain: string | null, raw: unknown) {
  const extraDomains = ExtraDomainsSchema.optional().parse(raw);
  return extraDomains && validateExtraDomains(domain, extraDomains);
}

/** Tools that change something. All but `request_app_env` pass the approval gate. */
export function createChangeTools(context: McpContext): McpToolHandler {
  const {
    store,
    bridge,
    executor,
    links,
    deployGraceMs,
    checkHostToolAccess,
    handleMutation,
  } = context;

  /** Checks that run before the pass check in `handleMutation` may not reveal other apps. */
  const visibleApp = (token: McpTokenRecord, slug: string) =>
    isSlugAllowedForToken(token, slug) ? store.getApp(slug) : null;

  return async ({ token, toolName, rawArgs }) => {
    const args = toolArguments(rawArgs);
    let callResult: McpToolResult;
    switch (toolName) {
      case "deploy_app": {
        const input = DeployAppInputSchema.parse(
          keepInstalledTemplateValues(store, args, (slug) => visibleApp(token, slug)),
        );
        const slug = validateAppSlug(input.slug);
        const visibleExisting = visibleApp(token, slug);
        assertAgentLeavesTemplateSecrets(visibleExisting, [
          ...Object.keys(input.envVars),
          ...Object.keys(input.envSecretFlags ?? {}),
        ]);
        const plannedDomain = executor.resolveDefaultDomain(slug, input.domain, input.noDomain);
        assertSafeFirstVisitorLaunch(input, visibleExisting, plannedDomain, "agent");
        if (
          input.gpu === true &&
          canScopeMutate(token.scope) &&
          isSlugAllowedForToken(token, slug)
        ) {
          await executor.assertHostGpuAvailable();
        }
        const templateSteps = () =>
          input.template
            ? templateFollowUp(
                links,
                input.template,
                slug,
                executor.resolveDefaultDomain(slug, input.domain, input.noDomain),
              )
            : {};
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
          summary:
            describeTemplateDeploy(input, visibleApp(token, slug)) ??
            `Deploy ${input.template ? `${input.template} template` : input.sourceType} app "${input.name}" (${slug})${input.gpu ? " with NVIDIA GPU" : ""}`,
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
                deploymentsUrl: links.app(slug, "deployments"),
                nextStep:
                  "Build is continuing in the background so your tool call does not time out. Poll get_deployment with this deploymentId to check live progress and build logs.",
                ...templateSteps(),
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
                  ? links.app(slug, "env")
                  : null,
              ...templateSteps(),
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
                deploymentsUrl: links.app(slug, "deployments"),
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
                  ? links.app(slug, "env")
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
        const visibleExisting = visibleApp(token, slug);
        if (
          settingsInput.gpu === true &&
          !visibleExisting?.runtimeOptions.gpu &&
          canScopeMutate(token.scope) &&
          isSlugAllowedForToken(token, slug)
        ) {
          await executor.assertHostGpuAvailable();
        }
        callResult = await handleMutation(token, {
          action: "update_app_settings",
          targetSlug: slug,
          summary: `Update settings for "${slug}"${
            settingsInput.gpu !== undefined
              ? ` (NVIDIA GPU ${settingsInput.gpu ? "on" : "off"})`
              : ""
          }`,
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
        assertAgentLeavesTemplateSecrets(visibleApp(token, slug), [
          ...envInput.vars.map((v) => v.key),
          ...envInput.deleteKeys,
        ]);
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
        const envSettingsUrl = links.app(slug, "env");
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
        const extraDomains = validateExtraDomainsIfGiven(domain, args.extraDomains);
        const extrasNote = !extraDomains
          ? ""
          : extraDomains.length > 0
            ? `, plus ${describeExtraDomains(extraDomains)}`
            : " as its only web address";
        callResult = await handleMutation(token, {
          action: "set_domain",
          targetSlug: slug,
          summary: domain
            ? `Connect domain ${domain} to "${slug}"${extrasNote}`
            : `Remove domain from "${slug}"`,
          payload: { slug, domain, ...(extraDomains ? { extraDomains } : {}) },
          riskLevel: "medium",
          run: () =>
            executor.setAppDomain(slug, { domain, extraDomains }, "agent", token.id),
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

      case "shutdown_vps": {
        const input = ShutdownVpsInputSchema.parse(args);
        callResult = await handleMutation(token, {
          action: "shutdown_vps",
          targetSlug: null,
          summary:
            "Shut down (power off) the entire VPS. All apps, the dashboard and MCP stay offline until someone turns the server on again from outside, such as in the hosting provider's control panel.",
          payload: input,
          riskLevel: "high",
          run: () => executor.shutdownVps(input, "agent", token.id),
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

      default:
        return null;
    }
    return callResult;
  };
}
