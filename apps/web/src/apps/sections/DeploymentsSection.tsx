import type { AppRecord, DeploymentRecord } from "../../api";
import { CheckCircle2, Loader2 } from "../../components/Icons";
import { formatFullTime, formatRelativeTime } from "../../format";
import { DEPLOYMENT_LABELS, deploymentToneClass } from "../deployment-status";

const STATUS_RANK: Record<DeploymentRecord["status"], number> = {
  queued: 0,
  cloning: 1,
  building: 2,
  starting: 3,
  verifying: 4,
  succeeded: 5,
  failed: 2,
};

const ACTION_LABELS: Record<string, string> = {
  deploy_app: "New version",
  rebuild_app: "Rebuild",
  rollback_app: "Back to an earlier version",
};

export function DeploymentsSection({
  app,
  deployments,
  onReload,
}: {
  app: AppRecord;
  deployments: DeploymentRecord[];
  onReload: () => void;
}) {
  const latest = deployments[0];
  const steps = [
    { key: "queued", label: "Received", rank: 0 },
    { key: "cloning", label: "Downloaded", rank: 1 },
    { key: "building", label: "Built", rank: 2 },
    { key: "starting", label: "Started", rank: 3 },
    { key: "verifying", label: "Checked", rank: 4 },
  ];

  return (
    <div className="space-y-5">
      {latest && (
        <section className="surface-panel overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 min-h-[58px]">
            <h3 className="section-title">
              Latest version
            </h3>
            <span
              className={`text-[13px] font-medium first-letter:uppercase ${deploymentToneClass(latest.status)}`}
            >
              {DEPLOYMENT_LABELS[latest.status]} &middot;{" "}
              {formatRelativeTime(latest.createdAt)}
            </span>
          </div>
          <div className="flex border-t border-line px-3 sm:px-6 py-5">
            {steps.map((step) => {
              const curRank =
                STATUS_RANK[latest.status] ?? 0;
              const done =
                latest.status === "succeeded" ||
                curRank > step.rank;
              const activeStep =
                latest.status !== "succeeded" &&
                latest.status !== "failed" &&
                curRank === step.rank;
              return (
                <div
                  key={step.key}
                  data-done={done ? "true" : "false"}
                  className="pipeline-step grid justify-items-center gap-2 text-[12px] sm:text-[13px] text-fg-2"
                >
                  <span className="relative z-10 flex h-[21px] w-[21px] items-center justify-center rounded-full bg-surface">
                    {activeStep ? (
                      <Loader2 className="h-[18px] w-[18px] animate-spin text-warn" />
                    ) : (
                      <CheckCircle2
                        className={`h-[20px] w-[20px] ${
                          done
                            ? "text-cpu"
                            : "text-line-strong"
                        }`}
                      />
                    )}
                  </span>
                  <span>{step.label}</span>
                </div>
              );
            })}
          </div>
        </section>
      )}
      <div className="flex items-center justify-between">
        <span className="text-[13px] text-muted">
          Earlier versions. Passwords and keys are removed from these logs.
        </span>
        <button
          type="button"
          onClick={onReload}
          className="link min-h-[40px] shrink-0 text-[14px] font-medium cursor-pointer"
        >
          Refresh
        </button>
      </div>
      {deployments.length === 0 ? (
        <p className="text-[13px] text-subtle">
          No versions yet.
        </p>
      ) : (
        <div className="divide-y divide-line border-t border-line">
          {deployments.map((dep) => (
            <div key={dep.id} className="cv-auto py-3.5 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`font-medium first-letter:uppercase ${deploymentToneClass(dep.status)}`}
                  >
                    {DEPLOYMENT_LABELS[dep.status]}
                  </span>
                  <span className="text-fg-2">
                    {ACTION_LABELS[dep.action] ?? dep.action}
                  </span>
                  {dep.detectedRuntime && (
                    <span className="text-muted">
                      {dep.detectedRuntime}
                      {dep.usedAutoDockerfile ? " (auto)" : ""}
                    </span>
                  )}
                  {dep.commitSha && (
                    <span className="font-mono text-subtle">
                      @{dep.commitSha.slice(0, 7)}
                    </span>
                  )}
                </div>
                <span className="text-subtle tabular-nums">
                  {formatFullTime(dep.createdAt)}
                </span>
              </div>
              {dep.phaseDetail && (
                <p className="text-[13px] text-muted">
                  {dep.phaseDetail}
                </p>
              )}
              {dep.error && (
                <p className="text-[13px] text-bad">
                  {dep.error}
                </p>
              )}
              {dep.buildLogs.length > 0 && (
                <pre className="max-h-40 overflow-auto rounded-lg border border-line bg-canvas p-3 text-[12px] font-mono text-fg-2 whitespace-pre-wrap">
                  {dep.buildLogs.join("\n")}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
