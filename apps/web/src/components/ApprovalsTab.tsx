import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type ApprovalExecutionReview,
  type ApprovalRequest,
  type AuditEvent,
  type FleetMemberProposalsResponse,
} from "../api";
import { formatFullTime, formatRelativeTime, formatTimeLeft } from "../format";
import { ArrowRight, ShieldAlert } from "./Icons";
import { buttonPrimary, buttonSecondary } from "./PageHeader";

type Risk = ApprovalRequest["riskLevel"];

const RISK: Record<Risk, { text: string; dot: string; label: string }> = {
  high: { text: "text-bad", dot: "bg-bad", label: "High risk" },
  medium: { text: "text-warn", dot: "bg-warn", label: "Medium risk" },
  low: { text: "text-muted", dot: "bg-subtle", label: "Low risk" },
};
const RISK_ORDER: Record<Risk, number> = { high: 0, medium: 1, low: 2 };
const risk = (level: Risk) => RISK[level] ?? RISK.medium;

const STATUS_TEXT: Record<ApprovalRequest["status"], string> = {
  pending: "text-warn",
  approved: "text-ok",
  executed: "text-ok",
  rejected: "text-muted",
  failed: "text-bad",
};

function humanize(action: string): string {
  const words = action.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function useHumanizedActions(): (action: string) => string {
  const cache = useMemo(() => new Map<string, string>(), []);
  return useCallback(
    (action: string) => {
      let label = cache.get(action);
      if (label === undefined) {
        label = humanize(action);
        cache.set(action, label);
      }
      return label;
    },
    [cache],
  );
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/** The exact request, as a readable list instead of raw JSON. */
function RequestDetails({
  payload,
  executionReview,
}: {
  payload: Record<string, unknown>;
  executionReview?: ApprovalExecutionReview;
}) {
  const hiddenKeys = new Set<string>();
  if (executionReview) {
    if (
      executionReview.kind === "host_command" ||
      executionReview.kind === "app_command" ||
      executionReview.kind === "container_command"
    ) {
      hiddenKeys.add("command");
    } else if (executionReview.kind === "file_write") {
      hiddenKeys.add("contentPreview");
      hiddenKeys.add("content");
    }
  }
  const entries = Object.entries(payload ?? {}).filter(
    ([key]) => !hiddenKeys.has(key),
  );
  if (entries.length === 0 && !executionReview) return null;

  return (
    <div className="space-y-3">
      {executionReview && (
        <div className="space-y-2">
          {executionReview.containsPossibleSecrets && (
            <div className="rounded-[8px] border border-warn-line bg-warn-soft px-3.5 py-2.5 text-xs text-warn">
              This request contains text that looks like a password, API key, or
              secret value. Review every character below carefully before
              approving — the exact unedited text shown here will run on your
              server.
            </div>
          )}
          <div className="rounded-[8px] bg-well border border-line overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3.5 py-2 text-[11px] text-subtle">
              <span className="font-medium text-fg-2">
                {executionReview.label}
              </span>
              <span
                className="font-mono text-[10px] text-subtle"
                title={`SHA-256: ${executionReview.payloadSha256}`}
              >
                sha256:{executionReview.payloadSha256.slice(0, 12)}
              </span>
            </div>
            <pre className="max-h-96 overflow-y-auto px-3.5 py-3 font-mono text-xs text-fg-2 whitespace-pre-wrap break-all select-text">
              {executionReview.text}
            </pre>
          </div>
        </div>
      )}

      {entries.length > 0 && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 rounded-[8px] bg-well border border-line px-4 py-3 text-xs">
          {entries.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="font-mono text-muted">{key}</dt>
              <dd className="font-mono text-fg-2 break-all">
                {formatValue(value)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

interface ApprovalsTabProps {
  approvals: ApprovalRequest[];
  events: AuditEvent[];
  onRefresh: (query?: string) => Promise<void>;
  onSearchAudit?: (query?: string) => Promise<void>;
  onWatchDeployment?: (slug: string, deploymentId: string) => void;
  onApprovalDecided?: (approval: ApprovalRequest) => void;
  onOpenActivity?: () => void;
}

export function ApprovalsTab({
  approvals,
  onRefresh,
  onWatchDeployment,
  onApprovalDecided,
  onOpenActivity,
}: ApprovalsTabProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const searchQueryRef = useRef("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [remoteState, setRemoteState] =
    useState<FleetMemberProposalsResponse | null>(null);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [busyProposalIds, setBusyProposalIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pauseBusy, setPauseBusy] = useState(false);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const remotePollInFlightRef = useRef(false);
  const [showRemotePolicy, setShowRemotePolicy] = useState(false);
  const [policyAllowlistText, setPolicyAllowlistText] = useState("");
  const [policyPassphrase, setPolicyPassphrase] = useState("");
  const [policyTotp, setPolicyTotp] = useState("");
  const [showRevokeHub, setShowRevokeHub] = useState(false);
  const [revokePassphrase, setRevokePassphrase] = useState("");
  const [revokeTotp, setRevokeTotp] = useState("");
  const humanizeAction = useHumanizedActions();

  const loadRemoteProposals = useCallback(async (fresh = false) => {
    if (remotePollInFlightRef.current && !fresh) return;
    remotePollInFlightRef.current = true;
    try {
      const res = await api.listMemberProposals({ fresh });
      setRemoteState(res);
      setRemoteError(null);
    } catch (err) {
      setRemoteError(
        err instanceof Error
          ? err.message
          : "Could not load remote restart requests.",
      );
    } finally {
      remotePollInFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    void loadRemoteProposals(true);
    const interval = window.setInterval(() => {
      void loadRemoteProposals(false);
    }, 10_000);
    return () => {
      window.clearInterval(interval);
    };
  }, [loadRemoteProposals]);

  const awaitingRemote = useMemo(
    () =>
      (remoteState?.proposals ?? []).filter(
        (p) => p.status === "awaiting_approval",
      ),
    [remoteState],
  );

  const handleRemoteDecision = async (operationId: string, approve: boolean) => {
    setBusyProposalIds((prev) => {
      const next = new Set(prev);
      next.add(operationId);
      return next;
    });
    setError(null);
    setNotice(null);
    try {
      if (approve) {
        const res = await api.approveMemberProposal(operationId);
        if (res.proposal.status === "failed") {
          setError(
            `Approved remote restart for "${res.proposal.slug}", but the restart failed (${res.proposal.reasonCode}).`,
          );
        } else {
          setNotice(
            `Approved remote restart for "${res.proposal.slug}" (${res.proposal.status}).`,
          );
        }
      } else {
        await api.rejectMemberProposal(operationId);
        setNotice("Remote restart request rejected. Cooldown timer updated.");
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not process remote restart request.",
      );
    } finally {
      await loadRemoteProposals(true);
      await onRefresh(searchQueryRef.current);
      setBusyProposalIds((prev) => {
        const next = new Set(prev);
        next.delete(operationId);
        return next;
      });
    }
  };

  const handlePauseRemoteProposals = async () => {
    setPauseBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.updateMemberProposalPolicy({ allowRemoteProposals: false });
      setNotice(
        "Remote restart requests paused on this server. No remote request can start.",
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not pause remote requests.",
      );
    } finally {
      await loadRemoteProposals(true);
      setPauseBusy(false);
    }
  };

  const handleSaveRemotePolicy = async (allowRemoteProposals: boolean) => {
    if (!policyPassphrase) return;
    setPolicyBusy(true);
    setError(null);
    setNotice(null);
    try {
      const allowedSlugs = policyAllowlistText
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const res = await api.updateMemberProposalPolicy({
        allowRemoteProposals,
        allowedSlugs,
        passphrase: policyPassphrase,
        ...(policyTotp.trim() ? { totpCode: policyTotp.trim() } : {}),
      });
      setPolicyPassphrase("");
      setPolicyTotp("");
      setShowRemotePolicy(false);
      setNotice(
        res.policy.allowRemoteProposals
          ? res.policy.allowedSlugs.length > 0
            ? `Remote restart requests enabled for: ${res.policy.allowedSlugs.join(", ")}. Every request still requires your approval here.`
            : "Remote restart requests enabled, but no apps are allowlisted yet (empty list blocks all remote restarts)."
          : "Remote restart settings saved (currently paused).",
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not update remote restart settings.",
      );
    } finally {
      await loadRemoteProposals(true);
      setPolicyBusy(false);
    }
  };

  const handleRevokeHubLink = async () => {
    if (!revokePassphrase) return;
    setRevokeBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.revokeMemberLink({
        passphrase: revokePassphrase,
        ...(revokeTotp.trim() ? { totpCode: revokeTotp.trim() } : {}),
      });
      setRevokePassphrase("");
      setRevokeTotp("");
      setShowRevokeHub(false);
      setNotice("Hub link revoked locally. All pending remote requests cancelled.");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not revoke hub link.",
      );
    } finally {
      await loadRemoteProposals(true);
      setRevokeBusy(false);
    }
  };

  const { pending, resolved } = useMemo(() => {
    const pendingItems: ApprovalRequest[] = [];
    const resolvedItems: ApprovalRequest[] = [];
    for (const item of approvals) {
      if (item.status === "pending") {
        pendingItems.push(item);
      } else {
        resolvedItems.push(item);
      }
    }
    pendingItems.sort(
      (a, b) => (RISK_ORDER[a.riskLevel] ?? 1) - (RISK_ORDER[b.riskLevel] ?? 1),
    );
    return { pending: pendingItems, resolved: resolvedItems };
  }, [approvals]);

  const handleDecision = async (
    req: ApprovalRequest,
    approve: boolean,
  ) => {
    setBusyId(req.id);
    setError(null);
    setNotice(null);
    let appliedDecision = false;
    try {
      if (approve) {
        const res = await api.approveRequest(
          req.id,
          undefined,
          true,
          req.executionReview?.payloadSha256,
        );
        onApprovalDecided?.(res.approval);
        appliedDecision = true;
        if (res.deployment && onWatchDeployment) {
          onWatchDeployment(res.deployment.slug, res.deployment.id);
          return;
        }
        setNotice(`Approved and done: ${res.summary}`);
      } else {
        const res = await api.rejectRequest(req.id);
        onApprovalDecided?.(res.approval);
        appliedDecision = true;
        setNotice("Request rejected.");
      }
    } catch (err) {
      if (appliedDecision) onApprovalDecided?.(req);
      setError(err instanceof Error ? err.message : "That didn’t work.");
    } finally {
      await onRefresh(searchQueryRef.current);
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      {error && (
        <div className="rounded-[10px] border border-bad-line bg-bad-soft px-4 py-3 text-sm text-bad">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-[10px] border border-ok-line bg-ok-soft px-4 py-3 text-sm text-fg">
          {notice}
        </div>
      )}

      {/* Remote restart requests error fallback */}
      {remoteError && !remoteState && (
        <section className="surface-panel p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-bad">
            Could not load remote restart requests: {remoteError}
          </p>
          <button
            type="button"
            onClick={() => void loadRemoteProposals(true)}
            className={buttonSecondary}
          >
            Retry
          </button>
        </section>
      )}

      {/* Remote restart requests from a verified hub (shown only when linked or present) */}
      {remoteState &&
        (remoteState.linkStatus === "active" ||
          remoteState.proposals.length > 0) && (
          <section className="surface-panel p-4 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-[17px] font-semibold tracking-[-0.025em] text-fg">
                  Remote restart requests
                </h2>
                <p className="mt-0.5 text-xs text-muted">
                  Verified hub:{" "}
                  <span className="font-mono text-fg-2">
                    {remoteState.hubOrigin ?? "Disconnected"}
                  </span>
                  {" · "}
                  Remote requests are{" "}
                  <strong className="text-fg">
                    {remoteState.policy.allowRemoteProposals
                      ? "enabled"
                      : "paused (off)"}
                  </strong>
                  .
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {remoteState.linkStatus === "active" && (
                  <button
                    type="button"
                    disabled={policyBusy}
                    onClick={() => {
                      setPolicyAllowlistText(
                        remoteState.policy.allowedSlugs.join(", "),
                      );
                      setShowRemotePolicy((prev) => !prev);
                    }}
                    className={buttonSecondary}
                  >
                    {remoteState.policy.allowRemoteProposals
                      ? "Edit allowed apps"
                      : "Enable remote requests"}
                  </button>
                )}
                {remoteState.policy.allowRemoteProposals && (
                  <button
                    type="button"
                    disabled={pauseBusy}
                    onClick={() => void handlePauseRemoteProposals()}
                    className={buttonSecondary}
                  >
                    {pauseBusy ? "Pausing…" : "Pause remote requests"}
                  </button>
                )}
                {remoteState.linkStatus === "active" && (
                  <button
                    type="button"
                    disabled={revokeBusy}
                    onClick={() => setShowRevokeHub((prev) => !prev)}
                    className="btn-press inline-flex items-center justify-center min-h-[34px] rounded-[7px] border border-bad-line bg-bad-soft px-3 py-1.5 text-xs font-semibold text-bad hover:bg-bad/20 cursor-pointer"
                  >
                    Revoke hub
                  </button>
                )}
              </div>
            </div>

            {showRemotePolicy && remoteState.linkStatus === "active" && (
              <div className="rounded-[8px] border border-line bg-well p-3.5 space-y-2.5">
                <p className="text-xs font-semibold text-fg">
                  Configure remote restart requests (every request still requires your approval here)
                </p>
                <label className="block space-y-1 text-xs">
                  <span className="text-muted">
                    Allowed app short IDs (comma-separated; empty list blocks all remote restarts)
                  </span>
                  <input
                    type="text"
                    value={policyAllowlistText}
                    onChange={(e) => setPolicyAllowlistText(e.target.value)}
                    placeholder="shop, api"
                    className="w-full rounded-[7px] border border-line bg-surface px-3 py-1.5 text-xs font-mono text-fg"
                  />
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="password"
                    value={policyPassphrase}
                    onChange={(e) => setPolicyPassphrase(e.target.value)}
                    placeholder="Owner password"
                    className="w-full rounded-[7px] border border-line bg-surface px-3 py-1.5 text-xs text-fg"
                  />
                  <input
                    type="text"
                    value={policyTotp}
                    onChange={(e) => setPolicyTotp(e.target.value)}
                    placeholder="2FA code (if enabled)"
                    className="w-full rounded-[7px] border border-line bg-surface px-3 py-1.5 text-xs font-mono text-fg"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={!policyPassphrase || policyBusy}
                    onClick={() => void handleSaveRemotePolicy(true)}
                    className={buttonPrimary}
                  >
                    {policyBusy
                      ? "Saving…"
                      : remoteState.policy.allowRemoteProposals
                        ? "Save allowed apps"
                        : "Enable remote requests"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowRemotePolicy(false)}
                    className={buttonSecondary}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {remoteError && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-bad-line bg-bad-soft px-3 py-2 text-xs text-bad">
                <span>Could not refresh remote requests: {remoteError}</span>
                <button
                  type="button"
                  onClick={() => void loadRemoteProposals(true)}
                  className={buttonSecondary}
                >
                  Retry
                </button>
              </div>
            )}

            {showRevokeHub && (
              <div className="rounded-[8px] border border-bad-line bg-bad-soft p-3.5 space-y-2.5">
                <p className="text-xs font-semibold text-bad">
                  Confirm local hub revocation (cancels all pending remote requests immediately)
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="password"
                    value={revokePassphrase}
                    onChange={(e) => setRevokePassphrase(e.target.value)}
                    placeholder="Owner password"
                    className="w-full rounded-[7px] border border-line bg-well px-3 py-1.5 text-xs text-fg"
                  />
                  <input
                    type="text"
                    value={revokeTotp}
                    onChange={(e) => setRevokeTotp(e.target.value)}
                    placeholder="2FA code (if enabled)"
                    className="w-full rounded-[7px] border border-line bg-well px-3 py-1.5 text-xs font-mono text-fg"
                  />
                </div>
                <button
                  type="button"
                  disabled={!revokePassphrase || revokeBusy}
                  onClick={() => void handleRevokeHubLink()}
                  className="btn-press inline-flex items-center justify-center min-h-[32px] rounded-[7px] border border-bad-line bg-bad text-white px-3 py-1 text-xs font-semibold cursor-pointer disabled:opacity-40"
                >
                  {revokeBusy ? "Revoking…" : "Confirm revoke hub"}
                </button>
              </div>
            )}

            {awaitingRemote.length === 0 ? (
              <p className="text-xs text-muted">
                No remote restart requests waiting for your approval.
              </p>
            ) : (
              <div className="space-y-3">
                {awaitingRemote.map((p) => {
                  const busy = busyProposalIds.has(p.operationId);
                  return (
                    <article
                      key={`${p.pairingGeneration}:${p.operationId}`}
                      className="rounded-[9px] border border-line bg-well p-4 space-y-3"
                    >
                      <div className="rounded-[7px] border border-warn-line bg-warn-soft px-3 py-2 text-xs text-warn flex items-start gap-2">
                        <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
                        <span>
                          Hub-claimed initiator{" "}
                          <strong className="font-mono">
                            {p.unverifiedInitiatorLabel}
                          </strong>{" "}
                          is <strong>unverified by this server</strong>. Confirm
                          the target app and hub below before approving.
                        </span>
                      </div>

                      <dl className="grid grid-cols-[max-content_1fr] gap-x-5 gap-y-1 text-xs">
                        <dt className="text-muted">Action</dt>
                        <dd className="font-medium text-fg">
                          Restart app (only restart is allowed)
                        </dd>
                        <dt className="text-muted">Target app</dt>
                        <dd className="font-mono text-fg">{p.slug}</dd>
                        <dt className="text-muted">App revision</dt>
                        <dd className="font-mono text-fg-2">
                          {p.capturedAppRevision}
                          {!p.appRevisionMatches && (
                            <span className="ml-2 text-bad font-sans font-semibold">
                              (App changed since request — blocked)
                            </span>
                          )}
                        </dd>
                        <dt className="text-muted">Verified hub</dt>
                        <dd className="font-mono text-fg-2">{p.hubOrigin}</dd>
                        <dt className="text-muted">Expires</dt>
                        <dd className="text-fg-2">
                          {formatTimeLeft(p.expiresAt)}
                        </dd>
                      </dl>

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          disabled={
                            busy ||
                            !remoteState.policy.allowRemoteProposals ||
                            !p.appRevisionMatches
                          }
                          onClick={() =>
                            void handleRemoteDecision(p.operationId, true)
                          }
                          className={buttonPrimary}
                        >
                          {busy ? "Confirming & restarting…" : "Approve & restart"}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handleRemoteDecision(p.operationId, false)
                          }
                          className={buttonSecondary}
                        >
                          Reject
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

      {/* Pending requests */}
      {pending.length === 0 ? (
        <section className="surface-panel px-6 py-12 text-center">
          <h2 className="text-[17px] font-semibold text-fg">
            No requests waiting
          </h2>
          <p className="mt-1.5 text-[14px] text-muted">
            Changes your AI wants to make will wait here until you approve them.
          </p>
        </section>
      ) : (
        <div className="space-y-4">
          {pending.map((req) => {
            const r = risk(req.riskLevel);
            const busy = busyId === req.id;
            return (
              <article
                key={req.id}
                className="surface-panel approval-notice p-5 sm:p-6 space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-[14px] font-medium text-warn">
                    <ShieldAlert className="h-[18px] w-[18px]" />
                    Waiting for approval
                  </span>
                  <span
                    className="text-[13px] text-muted tabular-nums"
                    title={formatFullTime(req.createdAt)}
                  >
                    {formatRelativeTime(req.createdAt)}
                    {req.expiresAt ? ` · ${formatTimeLeft(req.expiresAt)}` : ""}
                  </span>
                </div>

                <div>
                  <h2 className="text-[22px] sm:text-[24px] font-medium tracking-[-0.03em] text-fg leading-snug">
                    {req.summary}
                  </h2>
                  <p className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-fg-2">
                    <span
                      className={`inline-flex items-center gap-1.5 font-medium ${r.text}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${r.dot}`} />
                      {r.label}
                    </span>
                    <span className="text-faint">&middot;</span>
                    <span>{humanizeAction(req.action)}</span>
                    <span className="text-faint">&middot;</span>
                    <span>
                      Requested by{" "}
                      <strong className="font-medium text-fg">
                        {req.requestedBy}
                      </strong>
                    </span>
                    {req.targetSlug && (
                      <>
                        <span className="text-faint">&middot;</span>
                        <span className="font-mono text-fg">
                          {req.targetSlug}
                        </span>
                      </>
                    )}
                  </p>
                </div>

                <RequestDetails
                  payload={req.payload}
                  executionReview={req.executionReview}
                />

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleDecision(req, true)}
                    className={buttonPrimary}
                  >
                    {busy ? "Running…" : "Approve"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleDecision(req, false)}
                    className={buttonSecondary}
                  >
                    Reject
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Recently decided */}
      <section className="surface-panel overflow-hidden">
        <div className="flex items-center justify-between gap-3 px-4 sm:px-6 min-h-[64px]">
          <h2 className="text-[17px] font-semibold tracking-[-0.025em] text-fg">
            Recently decided
          </h2>
          {onOpenActivity && (
            <button
              type="button"
              onClick={onOpenActivity}
              className="btn-press inline-flex items-center gap-1.5 text-[13px] text-muted hover:text-fg cursor-pointer"
            >
              <span>Activity</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          )}
        </div>

        {resolved.length === 0 ? (
          <div className="border-t border-rule px-6 py-8 text-center text-[13px] text-muted">
            No past approval decisions yet.
          </div>
        ) : (
          <ul className="divide-y divide-rule border-t border-rule">
            {resolved.slice(0, 12).map((req) => (
              <li
                key={req.id}
                className="flex flex-wrap items-center justify-between gap-4 px-4 sm:px-6 py-4"
              >
                <div className="min-w-0">
                  <p className="truncate text-[14px] font-medium text-fg">
                    {req.summary}
                  </p>
                  <p className="mt-0.5 text-[13px] text-muted">
                    {req.requestedBy} &middot;{" "}
                    <span
                      title={formatFullTime(req.decidedAt ?? req.createdAt)}
                    >
                      {formatRelativeTime(req.decidedAt ?? req.createdAt)}
                    </span>
                    {req.resultSummary ? ` · ${req.resultSummary}` : ""}
                  </p>
                </div>
                <span
                  className={`shrink-0 text-[13px] font-medium capitalize ${
                    STATUS_TEXT[req.status] ?? "text-muted"
                  }`}
                >
                  {req.status}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
