import { useState } from "react";
import { useConfirm } from "../components/ConfirmDialog";
import { Notice } from "../components/Notice";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { useNow } from "../components/useNow";
import { useJoinRequests } from "../data/AllServersProvider";
import { serverErrorMessage } from "../errors";
import { ALL_SERVERS, formatRoute } from "../server/routes";
import { useMainApi } from "../server/ServersProvider";
import { formatCountdown, type JoinRequest } from "./add-server";
import { Badge } from "./Badge";
import type { Tone } from "./server-facts";

/** The page where this request goes on. The address has its id, never the secret code. */
export const joinRequestHref = (inviteId: string) =>
  formatRoute({
    scope: ALL_SERVERS,
    page: "servers",
    serversView: "add",
    joinRequest: inviteId,
  });

const STATES: Record<
  JoinRequest["step"],
  { label: string; tone: Tone; text: string; action: string }
> = {
  compare: {
    label: "Waiting for you",
    tone: "warn",
    text: "The server answered. Compare the codes to connect it.",
    action: "Compare codes",
  },
  command: {
    label: "Waiting for the server",
    tone: "muted",
    text: "It has not answered yet. The installer can take a few minutes.",
    action: "Continue",
  },
  finishing: {
    label: "Connecting",
    tone: "warn",
    text: "The codes match. Waiting for its first sign of life.",
    action: "Show",
  },
  expired: {
    label: "Time is over",
    tone: "muted",
    text: "It was not connected in time.",
    action: "Try again",
  },
  locked: {
    label: "Stopped for safety",
    tone: "bad",
    text: "Too many tries with a wrong code. It was not connected.",
    action: "Try again",
  },
};

const canStillConnect = ({ step }: JoinRequest) => step === "compare" || step === "command";

/** Servers that are being added, to continue or cancel. Renders nothing without any. */
export function JoinRequestList({ onMessage }: { onMessage: (text: string) => void }) {
  const api = useMainApi();
  const confirm = useConfirm();
  const { requests, refresh } = useJoinRequests();
  const now = useNow(requests.some(canStillConnect));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (requests.length === 0) return null;

  const remove = async (request: JoinRequest) => {
    const { id, label } = request.invite;
    const live = canStillConnect(request);
    if (
      live &&
      !(await confirm({
        title: `Stop adding ${label}?`,
        message: "Its command and check code stop working. Nothing is connected.",
        confirmLabel: "Stop adding",
        danger: true,
      }))
    ) {
      return;
    }
    setBusyId(id);
    setError(null);
    try {
      await api.cancelFleetInvite(id);
      if (live) onMessage(`Cancelled. ${label} was not connected.`);
    } catch (err) {
      setError(serverErrorMessage(err, "Could not cancel."));
    }
    await refresh();
    setBusyId(null);
  };

  return (
    <section aria-labelledby="join-requests" className="mb-6">
      <h2 id="join-requests" className="section-title mb-3">
        Being added
      </h2>
      <ul className="surface-panel divide-y divide-rule overflow-hidden">
        {requests.map((request) => {
          const { invite, step } = request;
          const { label, tone, text, action } = STATES[step];
          return (
            <li
              key={invite.id}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-4 py-4 sm:px-5"
            >
              <div className="min-w-0 max-sm:basis-full sm:flex-1">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <span className="min-w-0 text-[15px] font-medium text-fg break-words">
                    {invite.label}
                  </span>
                  <Badge tone={tone} label={label} />
                </div>
                <p className="mt-1 text-[14px] text-muted">
                  {text}
                  {canStillConnect(request) && (
                    <span className="tabular-nums">
                      {" "}
                      {formatCountdown(invite.expiresAt, now)} left.
                    </span>
                  )}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <a
                  href={joinRequestHref(invite.id)}
                  aria-label={`${action}: ${invite.label}`}
                  className={step === "compare" ? buttonPrimary : buttonSecondary}
                >
                  {action}
                </a>
                {step !== "finishing" && (
                  <button
                    type="button"
                    disabled={busyId !== null}
                    aria-label={`${canStillConnect(request) ? "Cancel" : "Dismiss"}: ${invite.label}`}
                    onClick={() => void remove(request)}
                    className={buttonGhost}
                  >
                    {canStillConnect(request) ? "Cancel" : "Dismiss"}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {error && (
        <div className="mt-3">
          <Notice tone="bad">{error}</Notice>
        </div>
      )}
    </section>
  );
}

/** Says on other pages that a server waits for the owner. */
export function JoinRequestBanner({
  overview,
}: {
  /** An unused command is not urgent, so it is mentioned on the first page only. */
  overview: boolean;
}) {
  const { requests } = useJoinRequests();
  const request = requests.find(({ step }) => step === "compare" || (overview && step === "command"));
  if (!request) return null;
  const { invite, step } = request;
  return (
    <div
      role="status"
      className={`mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 rounded-[10px] border px-4 py-2.5 text-[13px] text-fg ${
        step === "compare" ? "border-warn-line bg-warn-soft" : "border-info-line bg-info-soft"
      }`}
    >
      <span className="min-w-0 break-words">
        {step === "compare"
          ? `${invite.label} waits for you to compare the codes.`
          : `Adding ${invite.label} is not finished yet.`}
      </span>
      <a href={joinRequestHref(invite.id)} className="link font-medium">
        {STATES[step].action}
      </a>
    </div>
  );
}
