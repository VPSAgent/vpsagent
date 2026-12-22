import { useMemo } from "react";
import { createApi, type ServerApi } from "../api";
import { Notice } from "../components/Notice";
import { buttonSecondary } from "../components/PageHeader";
import { UnreadableNotice } from "../components/UnreadableNotice";
import { useMessages } from "../components/useMessages";
import { useAllApprovals } from "../data/AllServersProvider";
import { formatRelativeTime } from "../format";
import { formatRoute } from "../server/routes";
import { useServers } from "../server/ServersProvider";
import { PageFallback } from "../shell/PageFallback";
import { ApprovalBoard, type ApprovalItem } from "./ApprovalBoard";
import { decisionBlocker } from "./decision";
import { useDecisions } from "./useDecisions";

const clients = new Map<string, ServerApi>();
function apiFor(serverId: string): ServerApi {
  let client = clients.get(serverId);
  if (!client) clients.set(serverId, (client = createApi(serverId)));
  return client;
}

/** Every request from every server in one list. */
export function AllApprovalsPage() {
  const { servers, refresh: refreshServers } = useServers();
  const { data, error, refresh, applyDecision } = useAllApprovals();
  const { setNotice, view } = useMessages();

  const items = useMemo<ApprovalItem[]>(() => {
    const blockers = new Map(
      (data?.servers ?? []).map((part) => [
        part.serverId,
        decisionBlocker({
          name: part.serverName,
          connection:
            servers.find((s) => s.id === part.serverId)?.connection ??
            (part.state === "ok" ? "connected" : "offline"),
          dataState: part.state,
        }),
      ]),
    );
    return (data?.approvals ?? []).map((request) => ({
      key: `${request.serverId}:${request.id}`,
      serverId: request.serverId,
      serverName: request.serverName,
      request,
      blocker: blockers.get(request.serverId) ?? null,
    }));
  }, [data, servers]);

  const decisions = useDecisions({
    apiFor,
    onDecided: (item, request) => applyDecision(item.serverId, request),
    refresh: async () => {
      await Promise.all([refresh(), refreshServers()]);
    },
    onFoundOut: setNotice,
    onDone: (item, { approved, summary, deployment }) => {
      if (!approved) {
        setNotice(`Rejected on ${item.serverName}. Nothing was changed.`);
        return;
      }
      setNotice(
        <>
          {deployment ? `Approved. ${item.serverName} is working on it.` : `Done on ${item.serverName}: ${summary}`}
          {deployment && (
            <a
              href={formatRoute({
                scope: item.serverId,
                page: "apps",
                app: {
                  slug: deployment.slug,
                  section: "deployments",
                  deploymentId: deployment.id,
                },
              })}
              className="link mt-1 block font-medium"
            >
              Follow the progress
            </a>
          )}
        </>,
      );
    },
  });

  if (!data) {
    if (!error) return <PageFallback />;
    return (
      <Notice tone="bad">
        <span className="flex flex-wrap items-center justify-between gap-3">
          {error}
          <button type="button" onClick={() => void refresh()} className={buttonSecondary}>
            Try again
          </button>
        </span>
      </Notice>
    );
  }

  const away = data.servers.filter((s) => s.state !== "ok");
  return (
    <div className="space-y-5">
      {view}
      {error && <Notice tone="warn">Could not refresh the list: {error}</Notice>}
      <UnreadableNotice servers={data.unreadable} what="requests" />
      {away.map((s) => (
        <Notice key={s.serverId} tone="warn">
          <strong className="font-semibold">{s.serverName} is not reachable.</strong>{" "}
          {s.asOf
            ? `Its requests are shown as they were ${formatRelativeTime(s.asOf)}.`
            : "Its requests cannot be shown until it is back."}
        </Notice>
      ))}
      <ApprovalBoard items={items} decisions={decisions} />
    </div>
  );
}
