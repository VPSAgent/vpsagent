import { useMemo } from "react";
import type { ApprovalRequest } from "../api";
import { useMessages } from "../components/useMessages";
import { formatRoute } from "../server/routes";
import { useServerScope } from "../server/ServerScope";
import { ApprovalBoard, type ApprovalItem } from "./ApprovalBoard";
import { useDecisions } from "./useDecisions";

/** The requests when there is only one server. */
export function ApprovalsTab({
  approvals,
  onRefresh,
  onApprovalDecided,
}: {
  approvals: ApprovalRequest[];
  onRefresh: () => Promise<void>;
  onApprovalDecided: (approval: ApprovalRequest) => void;
}) {
  const { api, nav, server } = useServerScope();
  const { setNotice, setError, view } = useMessages();
  const items = useMemo<ApprovalItem[]>(
    () =>
      approvals.map((request) => ({
        key: request.id,
        serverId: server.id,
        serverName: null,
        request,
        blocker: null,
      })),
    [approvals, server.id],
  );
  const decisions = useDecisions({
    apiFor: () => api,
    onDecided: (_item, request) => onApprovalDecided(request),
    refresh: onRefresh,
    tell: (tone, text) => (tone === "ok" ? setNotice : setError)(text),
    onDone: (_item, { approved, summary, deployment }) => {
      if (deployment) nav.openApp(deployment.slug, "deployments", deployment.id);
      else setNotice(approved ? `Approved and done: ${summary}` : "Rejected. Nothing was changed.");
    },
  });
  return (
    <>
      {view}
      <ApprovalBoard
        items={items}
        decisions={decisions}
        activityHref={formatRoute({ scope: server.id, page: "activity" })}
      />
    </>
  );
}
