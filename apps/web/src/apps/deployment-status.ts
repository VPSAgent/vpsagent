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

export function deploymentToneClass(status: DeploymentRecord["status"]): string {
  if (status === "succeeded") return "text-ok";
  if (status === "failed") return "text-bad";
  return "text-warn";
}
