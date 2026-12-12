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

/**
 * Adaptive backoff buckets for deployment polling: poll fast while a build is
 * fresh, then ease off so long builds don't hammer the server.
 * 1.5s for the first 15s, 3s up to 60s, 5s thereafter.
 */
export const ADAPTIVE_POLL_DELAYS: ReadonlyArray<{
  upToMs: number;
  delayMs: number;
}> = [
  { upToMs: 15_000, delayMs: 1_500 },
  { upToMs: 60_000, delayMs: 3_000 },
  { upToMs: Number.POSITIVE_INFINITY, delayMs: 5_000 },
];

/** Delay before the next poll, given how long the current deployment has been running. */
export function adaptivePollDelay(elapsedMs: number): number {
  const elapsed = Number.isFinite(elapsedMs)
    ? Math.max(0, elapsedMs)
    : Number.POSITIVE_INFINITY;
  for (const bucket of ADAPTIVE_POLL_DELAYS) {
    if (elapsed < bucket.upToMs) return bucket.delayMs;
  }
  return ADAPTIVE_POLL_DELAYS[ADAPTIVE_POLL_DELAYS.length - 1]!.delayMs;
}

export interface DeploymentPollTimerOptions {
  now?: () => number;
  setTimeoutFn?: (callback: () => void, delayMs: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

export interface DeploymentPollTimer {
  /** Starts the recursive adaptive-timeout loop (no-op when already running). */
  start(): void;
  /** Stops the loop and clears any pending tick. */
  stop(): void;
  /** Restarts the backoff clock, e.g. when a new deployment starts polling. */
  reset(): void;
  isRunning(): boolean;
}

/**
 * Recursive `setTimeout` poll loop with adaptive backoff (see
 * {@link adaptivePollDelay}). Unlike a fixed `setInterval`, the next delay is
 * recomputed after every tick based on the deployment's age.
 */
export function createDeploymentPollTimer(
  tick: () => void,
  options: DeploymentPollTimerOptions = {},
): DeploymentPollTimer {
  const now = options.now ?? (() => Date.now());
  const setTimeoutFn =
    options.setTimeoutFn ??
    ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const clearTimeoutFn =
    options.clearTimeoutFn ??
    ((handle: unknown) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]));

  let handle: unknown = null;
  let running = false;
  let startedAtMs = now();

  const scheduleNext = () => {
    if (!running) return;
    const delayMs = adaptivePollDelay(now() - startedAtMs);
    handle = setTimeoutFn(() => {
      handle = null;
      if (!running) return;
      tick();
      scheduleNext();
    }, delayMs);
  };

  return {
    start() {
      if (running) return;
      running = true;
      scheduleNext();
    },
    stop() {
      running = false;
      if (handle !== null) {
        clearTimeoutFn(handle);
        handle = null;
      }
    },
    reset() {
      startedAtMs = now();
      // Reschedule immediately so the next tick uses the fast interval.
      if (running && handle !== null) {
        clearTimeoutFn(handle);
        handle = null;
        scheduleNext();
      }
    },
    isRunning() {
      return running;
    },
  };
}
