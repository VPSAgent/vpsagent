import { useMemo } from "react";
import { buttonGhost } from "../components/PageHeader";
import type { DeploymentRecord } from "../api";
import { Loader2 } from "../components/Icons";
import { DEPLOYMENT_LABELS, deploymentToneClass, isDeploymentActive } from "./deployment-status";

/** Live progress of the deployment that was just started. */
export function TrackedDeploymentPanel({
  deployment,
  onClose,
}: {
  deployment: DeploymentRecord;
  onClose: () => void;
}) {
  const buildLogsText = useMemo(
    () => deployment.buildLogs.join("\n"),
    [deployment.buildLogs],
  );

  return (
    <div className="surface-panel p-5 sm:p-6 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5 text-[13px]">
          {isDeploymentActive(deployment.status) ? (
            <Loader2 className="h-4 w-4 animate-spin text-warn" />
          ) : null}
          <span className="text-sm font-medium text-fg">
            New version of{" "}
            <code className="text-fg">
              {deployment.slug}
            </code>
          </span>
          <span
            className={`font-medium first-letter:uppercase ${deploymentToneClass(deployment.status)}`}
          >
            {DEPLOYMENT_LABELS[deployment.status]}
          </span>
          {deployment.detectedRuntime && (
            <span className="font-mono text-muted">
              &middot; {deployment.detectedRuntime}
              {deployment.usedAutoDockerfile ? " (auto)" : ""}
            </span>
          )}
          {deployment.commitSha && (
            <span className="inline-flex items-center gap-1 font-mono text-muted">
              {deployment.commitSha.slice(0, 7)}
            </span>
          )}
        </div>
        {!isDeploymentActive(deployment.status) && (
          <button
            type="button"
            onClick={onClose}
            className={buttonGhost}
          >
            Close
          </button>
        )}
      </div>
      {deployment.phaseDetail && (
        <p className="text-[13px] text-fg-2">
          {deployment.phaseDetail}
        </p>
      )}
      {deployment.error && (
        <p className="text-[13px] text-bad">{deployment.error}</p>
      )}
      {deployment.buildLogs.length > 0 && (
        <pre className="surface-well max-h-48 overflow-auto rounded-lg p-3 text-[13px] font-mono text-fg-2 whitespace-pre-wrap">
          {buildLogsText}
        </pre>
      )}
    </div>
  );
}
