import { useCallback, useEffect, useRef, useState } from "react";
import type { DeploymentRecord } from "../api";
import {
  createDeploymentPollGuard,
  createDeploymentPollTimer,
} from "../deployment-polling";
import { useServerScope } from "../server/ServerScope";
import { isDeploymentActive } from "./deployment-status";

/** Follows one running deployment until it is finished. */
export function useTrackedDeployment({
  onRefresh,
  onFinished,
}: {
  onRefresh: () => Promise<void>;
  onFinished: (deployment: DeploymentRecord, missingEnvKeys: string[]) => void;
}) {
  const { api, reachable } = useServerScope();
  const [tracked, setTracked] = useState<DeploymentRecord | null>(null);
  const [guard] = useState(createDeploymentPollGuard);
  const trackedId = tracked?.id ?? null;
  const active = tracked !== null && isDeploymentActive(tracked.status);
  guard.setTrackedId(trackedId);

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  useEffect(() => {
    guard.setMounted(true);
    return () => guard.setMounted(false);
  }, [guard]);

  useEffect(() => {
    if (!trackedId || !active || !reachable) return;
    let inFlight = false;

    const poll = async () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      const seq = guard.beginPoll(trackedId);
      try {
        const res = await api.getDeployment(trackedId);
        if (!guard.canApplyReply(trackedId, seq)) return;
        const finished = !isDeploymentActive(res.deployment.status);
        if (finished) {
          timer.stop();
          guard.markTerminal(trackedId);
        }
        setTracked(res.deployment);
        if (!finished) return;
        await onRefreshRef.current();
        if (!guard.canFinishTerminal(trackedId, seq)) return;
        onFinishedRef.current(res.deployment, res.missingEnvKeys);
      } catch {
        // The next poll tries again.
      } finally {
        inFlight = false;
      }
    };

    // Polls every 1.5 s at first and more slowly during long builds.
    const timer = createDeploymentPollTimer(() => void poll(), {
      setTimeoutFn: (callback, delayMs) => window.setTimeout(callback, delayMs),
      clearTimeoutFn: (handle) => window.clearTimeout(handle as number),
    });
    timer.start();
    const onVisibilityChange = () => void poll();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      timer.stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [api, guard, trackedId, active, reachable]);

  const trackById = useCallback(
    async (deploymentId: string) => {
      try {
        setTracked((await api.getDeployment(deploymentId)).deployment);
      } catch {
        // The list of deployments still shows it.
      }
    },
    [api],
  );

  return { tracked, track: setTracked, trackById };
}
