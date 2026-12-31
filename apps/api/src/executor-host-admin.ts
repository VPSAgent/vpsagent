import {
  type Actor,
  type RegistryStore,
  type RuntimeBridge,
  type RuntimeCommandResult,
  type RuntimeDeleteFileResult,
  type RuntimeDockerCleanupResult,
  type RuntimeManageServiceResult,
  type RuntimeWriteFileResult,
  redactSecrets,
} from "@vpsagent/shared";
import type { RestartRecovery } from "./restart-recovery.js";
import {
  type DeleteHostFileInput,
  DeleteHostFileInputSchema,
  type DockerCleanupInput,
  DockerCleanupInputSchema,
  type ManageHostServiceInput,
  ManageHostServiceInputSchema,
  RestartVpsInputSchema,
  type RunHostCommandInput,
  RunHostCommandInputSchema,
  ShutdownVpsInputSchema,
  type WriteHostFileInput,
  WriteHostFileInputSchema,
} from "./executor-schemas.js";

/** Audited host-level operations delegated from AppExecutor. */
export class HostAdminExecutor {
  constructor(
    private readonly store: RegistryStore,
    private readonly bridge: RuntimeBridge,
    private readonly restartRecovery: RestartRecovery,
  ) {}

  async runHostCommand(
    rawInput: RunHostCommandInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeCommandResult> {
    const input = RunHostCommandInputSchema.parse(rawInput);
    const result = await this.bridge.runHostCommand({
      command: input.command,
      cwd: input.cwd,
      timeoutSeconds: input.timeoutSeconds,
    });
    const cmdPreview = redactSecrets(input.command).slice(0, 140);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "run_host_command",
      targetSlug: null,
      summary: `Ran host command (exit ${result.exitCode}): ${cmdPreview}`,
      riskLevel: "high",
    });
    return result;
  }

  async writeHostFile(
    rawInput: WriteHostFileInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeWriteFileResult> {
    const input = WriteHostFileInputSchema.parse(rawInput);
    const result = await this.bridge.writeHostFile(input);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "write_file",
      targetSlug: null,
      summary: `${result.appended ? "Appended to" : "Wrote"} ${result.path} (${result.bytesWritten} bytes)`,
      riskLevel: "high",
    });
    return result;
  }

  async deleteHostFile(
    rawInput: DeleteHostFileInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeDeleteFileResult> {
    const input = DeleteHostFileInputSchema.parse(rawInput);
    const result = await this.bridge.deleteHostFile(input);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "delete_file",
      targetSlug: null,
      summary: `Deleted ${result.deletedType} ${result.path}`,
      riskLevel: "high",
    });
    return result;
  }

  async manageHostService(
    rawInput: ManageHostServiceInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeManageServiceResult> {
    const input = ManageHostServiceInputSchema.parse(rawInput);
    const result = await this.bridge.manageHostService(input);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "manage_service",
      targetSlug: null,
      summary: `Ran systemctl ${input.action} on ${input.service} (state: ${result.activeState})`,
      riskLevel: input.action === "status" ? "low" : "high",
    });
    return result;
  }

  async restartVps(rawInput: unknown, actor: Actor, actorTokenId?: string | null) {
    RestartVpsInputSchema.parse(rawInput);
    const result = await this.restartRecovery.schedule();
    const summary = `VPS restart scheduled in ${result.delaySeconds} seconds. All apps, the dashboard and MCP will go offline temporarily.`;
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "restart_vps",
      targetSlug: null,
      summary,
      riskLevel: "high",
    });
    return { ...result, summary };
  }

  async shutdownVps(rawInput: unknown, actor: Actor, actorTokenId?: string | null) {
    ShutdownVpsInputSchema.parse(rawInput);
    const result = await this.restartRecovery.schedule("shutdown");
    const summary = `VPS shutdown scheduled in ${result.delaySeconds} seconds. All apps, the dashboard and MCP stay offline until someone turns the server on again from outside, such as in the hosting provider's control panel.`;
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "shutdown_vps",
      targetSlug: null,
      summary,
      riskLevel: "high",
    });
    return { ...result, summary };
  }

  async dockerCleanup(
    rawInput: DockerCleanupInput,
    actor: Actor,
    actorTokenId?: string | null,
  ): Promise<RuntimeDockerCleanupResult> {
    const input = DockerCleanupInputSchema.parse(rawInput);
    const result = await this.bridge.dockerCleanup(input);
    this.store.recordAudit({
      actor,
      actorTokenId: actorTokenId ?? null,
      action: "docker_cleanup",
      targetSlug: null,
      summary: `Docker cleanup: ${result.reclaimedSummary.slice(0, 200)}`,
      riskLevel: "medium",
    });
    return result;
  }
}
