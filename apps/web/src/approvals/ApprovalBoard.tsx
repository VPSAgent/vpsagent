import { useEffect, useId, useMemo, useRef } from "react";
import type { ApprovalRequest } from "../api";
import { ArrowRight, ShieldAlert } from "../components/Icons";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { EmptyState } from "../components/EmptyState";
import { Notice } from "../components/Notice";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { ServerTag } from "../components/ServerTag";
import { formatFullTime, formatRelativeTime, formatTimeLeft } from "../format";
import { describeSize, detailText } from "./full-request";
import { StreamerBlock } from "../streamer/StreamerSwitch";
import { isStreamerMode } from "../streamer/mode";
import { RequestDetails } from "./RequestDetails";
import type { Decisions } from "./useDecisions";

type Risk = ApprovalRequest["riskLevel"];

const RISK: Record<Risk, { text: string; dot: string; label: string; order: number }> = {
  high: { text: "text-bad", dot: "bg-bad", label: "High risk", order: 0 },
  medium: { text: "text-warn", dot: "bg-warn", label: "Medium risk", order: 1 },
  low: { text: "text-muted", dot: "bg-subtle", label: "Low risk", order: 2 },
};
const riskOf = (request: ApprovalRequest) => RISK[request.riskLevel] ?? RISK.medium;

const DECIDED: Record<ApprovalRequest["status"], { label: string; text: string }> = {
  pending: { label: "Waiting", text: "text-warn" },
  approved: { label: "Approved", text: "text-ok" },
  executed: { label: "Done", text: "text-ok" },
  rejected: { label: "Rejected", text: "text-muted" },
  failed: { label: "Failed", text: "text-bad" },
};

const SHOWN_DECISIONS = 12;

function humanize(action: string): string {
  const words = action.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export interface ApprovalItem {
  /** Unique across servers; two servers can use the same request id. */
  key: string;
  serverId: string;
  /** Null with one server, where naming it would only distract. */
  serverName: string | null;
  request: ApprovalRequest;
  /** Why it cannot be decided right now. */
  blocker: string | null;
}

/** The waiting requests with everything needed to decide, then the recent decisions. */
export function ApprovalBoard({
  items,
  decisions,
  activityHref,
}: {
  items: ApprovalItem[];
  decisions: Decisions;
  activityHref?: string;
}) {
  const { pending, decided } = useMemo(() => {
    const waiting = items.filter((i) => i.request.status === "pending");
    waiting.sort(
      (a, b) =>
        riskOf(a.request).order - riskOf(b.request).order ||
        a.request.createdAt.localeCompare(b.request.createdAt),
    );
    const when = (i: ApprovalItem) => i.request.decidedAt ?? i.request.createdAt;
    const done = items.filter((i) => i.request.status !== "pending");
    done.sort((a, b) => when(b).localeCompare(when(a)));
    return { pending: waiting, decided: done.slice(0, SHOWN_DECISIONS) };
  }, [items]);

  return (
    <div className="space-y-5">
      {pending.length === 0 ? (
        <EmptyState title="No requests waiting">
          Changes your AI wants to make wait here until you approve them.
        </EmptyState>
      ) : (
        <div className="space-y-4">
          {pending.map((item) => (
            <ErrorBoundary
              key={item.key}
              resetKey={item.request.createdAt}
              fallback={
                <Notice tone="bad">
                  A request{item.serverName ? ` from ${item.serverName}` : ""} cannot be shown.{" "}
                  <a href="#servers" className="link">
                    Check your servers
                  </a>
                </Notice>
              }
            >
              <PendingRequest item={item} decisions={decisions} />
            </ErrorBoundary>
          ))}
        </div>
      )}

      <section className="surface-panel overflow-hidden">
        <div className="flex min-h-[60px] items-center justify-between gap-3 px-4 sm:px-6">
          <h2 className="text-[17px] font-semibold tracking-[-0.025em] text-fg">
            Recently decided
          </h2>
          {activityHref && (
            <a
              href={activityHref}
              className="btn-press inline-flex items-center gap-1.5 text-[13px] text-muted hover:text-fg"
            >
              Activity
              <ArrowRight className="h-4 w-4" />
            </a>
          )}
        </div>
        {decided.length === 0 ? (
          <p className="border-t border-rule px-6 py-8 text-center text-[13px] text-muted">
            Nothing decided yet.
          </p>
        ) : (
          <ul className="divide-y divide-rule border-t border-rule">
            {decided.map(({ key, request, serverName }) => {
              const at = request.decidedAt ?? request.createdAt;
              const state = DECIDED[request.status] ?? DECIDED.approved;
              return (
                <li key={key} className="flex items-center justify-between gap-4 px-4 py-3.5 sm:px-6">
                  <div className="min-w-0">
                    <p className="text-[14px] font-medium text-fg break-words">{request.summary}</p>
                    <p className="mt-0.5 text-[13px] text-muted break-words">
                      {serverName && <>{serverName} &middot; </>}
                      {request.requestedBy} &middot;{" "}
                      <span title={formatFullTime(at)}>{formatRelativeTime(at)}</span>
                      {request.resultSummary ? ` · ${request.resultSummary}` : ""}
                    </p>
                  </div>
                  <span className={`shrink-0 text-[13px] font-medium ${state.text}`}>
                    {state.label}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

function PendingRequest({ item, decisions }: { item: ApprovalItem; decisions: Decisions }) {
  const { request, serverName, blocker } = item;
  const risk = riskOf(request);
  const busy = decisions.busy.get(item.key);
  const problem = decisions.problems.get(item.key);
  const unsure = problem?.kind === "unknown";
  const read = decisions.fullRead(item);
  const full = read?.state === "ready" ? read.request : null;
  const unread = decisions.isUnread(item);
  const unreadId = useId();
  const where = serverName ? ` on ${serverName}` : "";

  return (
    <article
      aria-label={`${request.summary}${where}`}
      className="surface-panel approval-notice space-y-4 p-4 sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[14px] font-medium text-warn">
          <span className="inline-flex items-center gap-2">
            <ShieldAlert className="h-[18px] w-[18px]" />
            Waiting for approval
          </span>
          {serverName && <ServerTag name={serverName} strong />}
        </span>
        <span
          className="text-[13px] text-muted tabular-nums"
          title={formatFullTime(request.createdAt)}
        >
          {formatRelativeTime(request.createdAt)}
          {request.expiresAt ? ` · ${formatTimeLeft(request.expiresAt)}` : ""}
        </span>
      </div>

      <div>
        <h2 className="text-[20px] font-medium leading-snug tracking-[-0.03em] text-fg break-words sm:text-[22px]">
          {request.summary}
        </h2>
        <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-fg-2">
          <span className={`inline-flex items-center gap-1.5 font-medium ${risk.text}`}>
            <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${risk.dot}`} />
            {risk.label}
          </span>
          <span>{humanize(request.action)}</span>
          {request.targetSlug && (
            <span>
              App <span className="font-mono text-fg">{request.targetSlug}</span>
            </span>
          )}
          <span>
            Asked by <strong className="font-medium text-fg">{request.requestedBy}</strong>
          </span>
        </p>
      </div>

      {full ? (
        <FullRequest request={full} />
      ) : (
        <RequestDetails request={request} />
      )}
      {unread && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-warn-line bg-warn-soft px-4 py-3 text-[14px]">
          <p id={unreadId} className="min-w-0 flex-1 basis-64 text-fg-2">
            You see only the beginning of this long request. Read all of it before you approve.
          </p>
          <button
            type="button"
            disabled={read?.state === "loading" || busy !== undefined}
            onClick={() => void decisions.openFull(item)}
            className={`${buttonPrimary} max-sm:w-full`}
          >
            {read?.state === "loading" ? "Loading…" : "Read the full request"}
          </button>
          {read?.state === "failed" && (
            <p role="alert" className="w-full text-bad">
              {read.text}
            </p>
          )}
        </div>
      )}

      {problem && !(problem.kind === "read-first" && full) && (
        <Notice tone={problem.kind === "refused" ? "bad" : "warn"}>{problem.text}</Notice>
      )}
      {blocker && !unsure && <Notice tone="plain">{blocker}</Notice>}
      {!unsure && (
        <StreamerBlock>
          Streamer mode hides what this request does. Turn it off to read and approve it.
        </StreamerBlock>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        {unsure ? (
          <button
            type="button"
            disabled={busy !== undefined}
            onClick={() => void decisions.checkAgain(item)}
            className={buttonPrimary}
          >
            {busy ? "Checking…" : "Check what happened"}
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={busy !== undefined || blocker !== null || unread || isStreamerMode()}
              aria-describedby={unread ? unreadId : undefined}
              onClick={() => void decisions.decide(item, true)}
              className={`${buttonPrimary} max-sm:flex-1`}
            >
              {busy === "approve" ? "Approving…" : `Approve${where}`}
            </button>
            <button
              type="button"
              disabled={busy !== undefined || blocker !== null}
              onClick={() => void decisions.decide(item, false)}
              className={`${buttonSecondary} max-sm:flex-1`}
            >
              {busy === "reject" ? "Rejecting…" : "Reject"}
            </button>
          </>
        )}
      </div>
    </article>
  );
}

/** The complete text. Focus moves here, because the button that opened it is gone. */
function FullRequest({ request }: { request: ApprovalRequest }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const size = [
    request.executionReview?.text ?? "",
    ...(request.executionReview ? [] : Object.values(request.payload).map(detailText)),
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <div ref={ref} tabIndex={-1} aria-label="Full request" role="group" className="space-y-2 outline-none">
      <p className="text-[13px] text-muted">
        This is the full request: {describeSize(size)}. Read to the end before you decide.
      </p>
      <RequestDetails request={request} />
    </div>
  );
}
