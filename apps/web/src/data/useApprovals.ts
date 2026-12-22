import { useCallback, useEffect, useRef, useState } from "react";
import type { ApprovalRequest } from "../api";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";

const FRESH_MS = 4_000;

/**
 * Approval requests of the only server, loaded when their page is open. With several
 * servers there is one list for all of them instead, see `useAllApprovals`.
 */
export function useApprovals({
  visible,
  onPendingCount,
}: {
  visible: boolean;
  onPendingCount: (count: number) => void;
}) {
  const api = useApi();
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
      onPendingCount(
        res.pendingApprovals ??
          res.approvals.filter((a) => a.status === "pending").length,
      );
    } catch (err) {
      if (seqRef.current !== seq) return;
      freshAtRef.current = 0;
      setError(errorMessage(err, "Could not load the requests."));
    }
  }, [api, onPendingCount]);

  useEffect(() => {
    if (visible && Date.now() - freshAtRef.current >= FRESH_MS) void refresh();
  }, [visible, refresh]);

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
