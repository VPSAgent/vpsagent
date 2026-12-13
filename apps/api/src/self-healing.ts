import type { RegistryStore, RuntimeBridge } from "@vpsagent/shared";
import type { NotificationService } from "./notifications.js";

export async function restartUnhealthyApp(
  slug: string,
  store: RegistryStore,
  bridge: RuntimeBridge,
  notifier: NotificationService | undefined,
): Promise<void> {
  const policy = store.selfHealing.get(slug);
  const app = store.getApp(slug);
  if (!policy.enabled || policy.nextAttemptAt || app?.status !== "error") return;

  const live = await bridge.inspectWorkload(slug, { probeHttp: false });
  const primary = live.containers.find((container) => container.name === `vpsagent-app-${slug}`);
  if (
    live.slug !== slug || live.status !== "error" || !primary?.running ||
    primary.state !== "running" || primary.healthStatus === "starting"
  ) return;
  const dockerFailed = primary.healthStatus === "unhealthy";
  const httpFailed = app.probeHttp && live.hostHttpHealth?.status === "unhealthy";
  if (!dockerFailed && !httpFailed) return;

  const attempt = store.selfHealing.reserve(slug);
  if (!attempt) return;
  const reason = dockerFailed ? "Docker health check" : "monitored HTTP check";
  const count = `Attempt ${attempt.attempts} of ${attempt.maxAttempts}`;
  store.recordAudit({
    actor: "system",
    action: "self_healing_attempt",
    targetSlug: slug,
    summary: `${count} to restart "${slug}" after a failed ${reason}.`,
    riskLevel: "medium",
  });

  let restarted = false;
  try {
    const result = await bridge.lifecycle(slug, "restart_unhealthy");
    if (result.slug === slug) {
      store.updateAppStatus(slug, result.status);
      restarted = result.status === "running";
    }
  } catch {
    restarted = false;
  }

  const outcome = restarted
    ? `Restarted "${slug}". The next check will verify its health.`
    : `Could not confirm a restart for "${slug}". Check the app logs and Runtime Bridge.`;
  const limit = attempt.attempts === attempt.maxAttempts
    ? ` Restart limit reached. No more attempts before ${attempt.nextAttemptAt}.`
    : "";
  const summary = `${outcome} ${count} after a failed ${reason}.${limit}`;
  store.recordAudit({
    actor: "system",
    action: restarted ? "self_healing_restart" : "self_healing_failed",
    targetSlug: slug,
    summary,
    riskLevel: "medium",
  });
  void notifier?.sendMessage({
    kind: "self_healing",
    slug,
    title: `VPSAgent: Self-healing ${restarted ? "restart" : "failed"} for "${slug}"`,
    body: summary,
    linkPath: `/#/apps/${slug}/security`,
  }).catch(() => {});
}
