export interface DeploymentPollGuard {
  /** Updates the currently tracked deployment ID and resets terminal tracking when switching IDs. */
  setTrackedId(deploymentId: string | null): void;
  /** Marks the owner component mounted or unmounted. */
  setMounted(mounted: boolean): void;
  /** Starts a new poll request for `deploymentId` and returns a monotonic sequence number. */
  beginPoll(deploymentId: string): number;
  /**
   * Returns true only when `(deploymentId, seq)` belongs to the mounted owner, matches the
   * currently tracked deployment, is the latest poll sequence, and has not already reached a
   * terminal state.
   */
  canApplyReply(deploymentId: string, seq: number): boolean;
  /** Marks `deploymentId` as terminally completed so no late poll reply can revert it. */
  markTerminal(deploymentId: string): void;
  /**
   * Returns true if post-terminal completion work (e.g. after a slow Overview refresh) should
   * still apply its notice and missing-env handoff.
   */
  canFinishTerminal(deploymentId: string, seq: number): boolean;
}

/**
 * Pure state guard for deployment progress polling:
 * - Invalidates stale replies from earlier poll requests, even for the same deployment ID.
 * - Prevents late non-terminal replies (e.g. "building") from overwriting a terminal status.
 * - Allows the winning terminal completion handler to finish after an async refresh even when
 *   the polling timer itself has already stopped.
 */
export function createDeploymentPollGuard(): DeploymentPollGuard {
  let mounted = true;
  let trackedId: string | null = null;
  let latestSeq = 0;
  let terminalId: string | null = null;

  return {
    setTrackedId(deploymentId: string | null) {
      if (deploymentId !== trackedId) {
        trackedId = deploymentId;
        terminalId = null;
        latestSeq += 1;
      }
    },
    setMounted(isMounted: boolean) {
      mounted = isMounted;
    },
    beginPoll(deploymentId: string): number {
      latestSeq += 1;
      if (deploymentId !== trackedId) {
        trackedId = deploymentId;
        terminalId = null;
      }
      return latestSeq;
    },
    canApplyReply(deploymentId: string, seq: number): boolean {
      return (
        mounted &&
        trackedId === deploymentId &&
        seq === latestSeq &&
        terminalId !== deploymentId
      );
    },
    markTerminal(deploymentId: string) {
      if (trackedId === deploymentId) {
        terminalId = deploymentId;
      }
    },
    canFinishTerminal(deploymentId: string, seq: number): boolean {
      return (
        mounted &&
        trackedId === deploymentId &&
        seq === latestSeq &&
        terminalId === deploymentId
      );
    },
  };
}
