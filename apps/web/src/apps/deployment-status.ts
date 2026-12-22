import type { DeploymentRecord } from "../api";

export function isDeploymentActive(status: DeploymentRecord["status"]): boolean {
  return (
    status === "queued" ||
    status === "cloning" ||
    status === "building" ||
    status === "starting" ||
    status === "verifying"
  );
}

/** What the server calls the steps, in plain words. */
export const DEPLOYMENT_LABELS: Record<DeploymentRecord["status"], string> = {
  queued: "Waiting",
  cloning: "Downloading",
  building: "Building",
  starting: "Starting",
  verifying: "Checking",
  succeeded: "Done",
  failed: "Failed",
};

export function deploymentToneClass(status: DeploymentRecord["status"]): string {
  if (status === "succeeded") return "text-ok";
  if (status === "failed") return "text-bad";
  return "text-warn";
}
