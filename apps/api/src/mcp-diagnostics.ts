import {
  analyzePerformanceInsights,
  isAsleep,
  type RegistryStore,
  type RuntimeBridge,
} from "@vpsagent/shared";
import { getCoalescedHostPerformance } from "./telemetry.js";

interface Finding {
  code: string;
  severity: "high" | "warn" | "info";
  reason: string;
  suggestion: string;
}

function report(slug: string | null, findings: Finding[]) {
  const priority = { high: 0, warn: 1, info: 2 };
  findings.sort((left, right) => priority[left.severity] - priority[right.severity]);
  return {
    target: slug ? "app" : "server",
    slug,
    severity: findings[0]?.severity ?? "ok",
    findings,
  };
}

const hostSuggestions: Record<string, string> = {
  "cpu-steal": "Compare CPU steal over time with get_telemetry_history. If it persists, contact the VPS provider.",
  "disk-iowait": "Check disk activity in get_host_performance and look for heavy writes or swapping.",
  "cpu-high": "Use get_host_performance to identify the busiest apps and processes.",
  "load-queue": "Compare CPU usage and disk wait in get_host_performance to identify the bottleneck.",
  "memory-high": "Check the largest memory users in get_host_performance before adjusting app limits.",
  "swap-pressure": "Compare memory and swap usage over time with get_telemetry_history.",
  "disk-full": "Review old logs and unused images with the owner before removing anything.",
};

export async function diagnoseServer(store: RegistryStore, bridge: RuntimeBridge) {
  const findings: Finding[] = [];
  const slugs = store.listApps()
    .filter((app) => app.status !== "building" && app.status !== "provisioning")
    .map((app) => app.slug);
  const [stats, statuses] = await Promise.all([
    bridge.getHostStats().catch(() => null),
    slugs.length ? bridge.getStatuses(slugs).catch(() => null) : null,
  ]);
  if (stats) {
    for (const insight of analyzePerformanceInsights({ metrics: stats.metrics, disk: stats.disk })) {
      if (insight.severity === "ok") continue;
      findings.push({
        code: insight.id,
        severity: insight.severity,
        reason: insight.detail,
        suggestion: hostSuggestions[insight.id] ?? "Check get_host_performance for more detail.",
      });
    }
  } else {
    findings.push({
      code: "host-unavailable", severity: "warn",
      reason: "Live server measurements were unavailable.",
      suggestion: "Retry get_host_health. If it still fails, ask the owner to check the Runtime Bridge.",
    });
  }
  if (slugs.some((slug) => !statuses?.[slug])) {
    findings.push({
      code: "statuses-unavailable", severity: "warn",
      reason: "Some app statuses could not be verified.",
      suggestion: "Retry diagnose with a specific app slug to check it directly.",
    });
  }
  const asleep = new Set(store.listApps().filter(isAsleep).map((app) => app.slug));
  for (const state of ["error", "stopped"] as const) {
    const affected = slugs.filter((slug) => statuses?.[slug] === state && !asleep.has(slug));
    if (!affected.length) continue;
    findings.push({
      code: `app-${state}`, severity: state === "error" ? "high" : "info",
      reason: `${affected.length} app(s) reported ${state}: ${affected.slice(0, 5).join(", ")}.`,
      suggestion: "Check whether the downtime is intentional, then call diagnose with an affected app slug.",
    });
  }
  const seen = new Set<string>();
  for (const deployment of store.listDeployments({ limit: 10 })) {
    if (seen.has(deployment.slug)) continue;
    seen.add(deployment.slug);
    if (deployment.status === "failed") findings.push(failedDeployment(deployment.slug));
  }
  return report(null, findings);
}

function failedDeployment(slug: string): Finding {
  return {
    code: "deployment-failed", severity: "warn",
    reason: `The latest deployment of ${slug} failed. An older version may still be running.`,
    suggestion: `Check the failed step in list_deployments for ${slug} before retrying.`,
  };
}

export async function diagnoseApp(store: RegistryStore, bridge: RuntimeBridge, slug: string) {
  const findings: Finding[] = [];
  const app = store.getApp(slug);
  const [latest] = store.listDeployments({ slug, limit: 1 });
  if (latest?.status === "failed") findings.push(failedDeployment(slug));
  if (!app) return findings.length ? report(slug, findings) : null;

  const deploying = latest && latest.status !== "failed" && latest.status !== "succeeded";
  if (deploying) {
    findings.push({
      code: "deployment-pending", severity: "info",
      reason: `The latest deployment is still in progress (${latest.status}).`,
      suggestion: "Wait for the deployment to finish, then check health again.",
    });
  }
  if (isAsleep(app)) {
    return report(slug, [
      ...findings,
      {
        code: "app-asleep",
        severity: "info",
        reason: "The app is asleep because nobody visited it for a while.",
        suggestion:
          "That is fine. The next visit to its web address wakes it if the server has enough free memory. Use start_app to wake it now.",
      },
    ]);
  }
  const [inspect, perf] = await Promise.all([
    bridge.inspectWorkload(slug, {
      probeHttp: app.probeHttp,
      probePath: app.probePath,
      internalPort: app.internalPort,
    }).catch(() => null),
    getCoalescedHostPerformance(bridge).catch(() => null),
  ]);
  if (!inspect || inspect.slug !== slug) {
    findings.push({
      code: "inspection-unavailable", severity: "warn",
      reason: "Live app health could not be verified.",
      suggestion: "Retry inspect_app and ask the owner to check the Runtime Bridge if it still fails.",
    });
  } else {
    const probe = inspect.httpProbe;
    if (inspect.status === "stopped" && !deploying) {
      findings.push({
        code: "app-stopped", severity: "warn",
        reason: "The app is stopped.",
        suggestion: "Confirm whether it was stopped intentionally and check get_app_logs for shutdown errors.",
      });
    }
    if (inspect.status === "error" || inspect.containers.some((container) => container.healthStatus === "unhealthy")) {
      findings.push({
        code: "app-unhealthy", severity: "high",
        reason: "The runtime reported an app or container health error.",
        suggestion: "Check get_app_logs for startup failures and inspect_app for failed health checks.",
      });
    }
    if ((probe?.attempted && !probe.ok) || inspect.hostHttpHealth?.status === "unhealthy") {
      findings.push({
        code: "http-unhealthy", severity: "high",
        reason: probe?.attempted && !probe.ok
          ? `The live HTTP check failed${probe.statusCode ? ` with status ${probe.statusCode}` : ""}.`
          : "The recurring HTTP monitor reported repeated failures.",
        suggestion: "Check that the app listens on the configured internal port and serves the health check path.",
      });
    }
    const restarts = Math.max(0, ...inspect.containers.map((container) => container.restartCount));
    if (restarts >= 3) {
      findings.push({
        code: "container-restarts", severity: "warn",
        reason: `A container has restarted ${restarts} times.`,
        suggestion: "Check get_app_logs for repeated crashes and compare memory usage with the app limit.",
      });
    }
  }

  const containers = perf?.dockerStatsAvailable ? perf.containers.filter(
    (container) => container.appSlug === slug && (container.role === "app" || container.role === "companion"),
  ) : [];
  const main = containers.find((container) => container.role === "app");
  if (!main && inspect?.slug === slug && inspect.status === "running") {
    findings.push({
      code: "resources-unavailable", severity: "warn",
      reason: "Live app CPU and memory measurements were unavailable.",
      suggestion: "Retry when container statistics are available.",
    });
  }
  const inspectedMain = inspect?.containers.find(
    (container) =>
      (main?.id && container.id === main.id) ||
      container.name === `vpsagent-app-${slug}`,
  );
  const liveNanoCpus = inspectedMain?.security?.nanoCpus;
  const hasLiveSecurity = Boolean(inspectedMain?.security);
  const cpuLimit =
    typeof liveNanoCpus === "number" && liveNanoCpus > 0
      ? liveNanoCpus / 1e9
      : hasLiveSecurity
        ? 0
        : Number(app.cpuLimit);
  if (main && cpuLimit > 0 && main.cpuPercent >= 85 * cpuLimit) {
    findings.push({
      code: "app-cpu-high", severity: "warn",
      reason: `The app is using ${Math.round(main.cpuPercent / cpuLimit)}% of its CPU allowance.`,
      suggestion: "Check for traffic spikes or busy background jobs and recheck usage before changing the limit.",
    });
  }
  const memory = Math.max(0, ...containers.map((container) => container.memoryLimitMb ? container.memoryPercent : 0));
  if (memory >= 85) {
    findings.push({
      code: "app-memory-high", severity: memory >= 94 ? "high" : "warn",
      reason: `A container is using ${Math.round(memory)}% of its memory limit.`,
      suggestion: "Check for growing memory use or large requests before considering a higher limit.",
    });
  }
  return report(slug, findings);
}
