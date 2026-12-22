import { useMemo } from "react";
import type { DeploymentRecord } from "../api";
import { Loader2 } from "../components/Icons";
import { deploymentToneClass, isDeploymentActive } from "./deployment-status";

/** Live progress of the deployment that was just started. */
export function TrackedDeploymentPanel({
  deployment,
  onDismiss,
}: {
  deployment: DeploymentRecord;
  onDismiss: () => void;
}) {
  const buildLogsText = useMemo(
    () => deployment.buildLogs.join("\n"),
    [deployment.buildLogs],
  );

  return (
    <div className="surface-panel rounded-xl p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          {isDeploymentActive(deployment.status) ? (
            <Loader2 className="h-4 w-4 animate-spin text-warn" />
          ) : null}
          <span className="text-sm font-medium text-fg">
            Deployment for{" "}
            <code className="text-fg">
              {deployment.slug}
            </code>
          </span>
          <span
            className={`font-medium capitalize ${deploymentToneClass(deployment.status)}`}
          >
            {deployment.status}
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
            onClick={onDismiss}
            className="btn-press text-xs text-muted hover:text-fg cursor-pointer"
          >
            Dismiss
          </button>
        )}
      </div>
      {deployment.phaseDetail && (
        <p className="text-xs text-fg-2">
          {deployment.phaseDetail}
        </p>
      )}
      {deployment.error && (
        <p className="text-xs text-bad">{deployment.error}</p>
      )}
      {deployment.buildLogs.length > 0 && (
        <pre className="surface-well max-h-48 overflow-auto rounded-lg p-3 text-xs font-mono text-fg-2 whitespace-pre-wrap">
          {buildLogsText}
        </pre>
      )}
    </div>
  );
}
