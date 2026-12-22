import { useCallback, useEffect, useRef, useState } from "react";
import type { ApprovalRequest } from "../api";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import { useMainApi, useServers } from "../server/ServersProvider";

const FRESH_MS = 4_000;

/** Approval requests of the current server. Loaded when its page is open. */
export function useApprovals({
  visible,
  onPendingCount,
}: {
  visible: boolean;
  onPendingCount: (count: number) => void;
}) {
  const { api, server, reachable } = useServerScope();
  const mainApi = useMainApi();
  const { getLastKnown, remember } = useServers();
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [error, setError] = useState<string | null>(null);
  const freshAtRef = useRef(0);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    freshAtRef.current = Date.now();
    try {
      const res = await api.listApprovals();
      if (seqRef.current !== seq) return;
      setApprovals(res.approvals);
      setError(null);
      remember(server.id, { approvals: res.approvals });
      onPendingCount(
        res.pendingApprovals ??
          res.approvals.filter((a) => a.status === "pending").length,
      );
    } catch (err) {
      if (seqRef.current !== seq) return;
      freshAtRef.current = 0;
      setError(errorMessage(err, "Could not load the requests."));
    }
  }, [api, onPendingCount, remember, server.id]);

  useEffect(() => {
    if (!visible) return;
    if (reachable) {
      if (Date.now() - freshAtRef.current >= FRESH_MS) void refresh();
      return;
    }
    if (freshAtRef.current > 0) return;
    const known = getLastKnown(server.id).approvals;
    if (known) {
      setApprovals(known);
      return;
    }
    const seq = ++seqRef.current;
    void mainApi
      .getAllApprovals()
      .then((res) => {
        if (seqRef.current !== seq) return;
        setApprovals(res.approvals.filter((a) => a.serverId === server.id));
      })
      .catch(() => {});
  }, [visible, reachable, refresh, getLastKnown, mainApi, server.id]);

  const approvalsRef = useRef(approvals);
  approvalsRef.current = approvals;
  const applyDecision = useCallback(
    (approval: ApprovalRequest) => {
      seqRef.current += 1;
      const prev = approvalsRef.current;
      const next = prev.some((a) => a.id === approval.id)
        ? prev.map((a) => (a.id === approval.id ? approval : a))
        : [approval, ...prev];
      approvalsRef.current = next;
      setApprovals(next);
      onPendingCount(next.filter((a) => a.status === "pending").length);
    },
    [onPendingCount],
  );

  return { approvals, error, refresh, applyDecision };
}
