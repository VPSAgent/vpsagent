import type { DeploymentRecord } from "@vpsagent/shared";

/** For all versions in one list, so that it always fits through the relay. */
const MAX_LISTED_LOG_BYTES = 1_000_000;

/** Keeps the end of very long build logs. `GET /api/deployments/:id` has all of a log. */
export function shortenBuildLogs(deployments: DeploymentRecord[]): DeploymentRecord[] {
  const room = Math.floor(MAX_LISTED_LOG_BYTES / Math.max(deployments.length, 1));
  return deployments.map((deployment) => {
    const { buildLogs } = deployment;
    let start = buildLogs.length;
    let bytes = 0;
    while (start > 0) {
      bytes += Buffer.byteLength(JSON.stringify(buildLogs[start - 1]), "utf8") + 1;
      if (bytes > room) break;
      start -= 1;
    }
    if (start === 0) return deployment;
    return {
      ...deployment,
      buildLogs: [`[${start} earlier lines are not shown in this list]`, ...buildLogs.slice(start)],
    };
  });
}
