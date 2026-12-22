import { LoadFailed } from "../components/LoadFailed";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { FleetInviteSafeRecord } from "../api";
import { Check, CheckCircle2, Loader2 } from "../components/Icons";
import { CopyBox } from "../components/CopyBox";
import { Notice } from "../components/Notice";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { useNow } from "../components/useNow";
import { useSession } from "../data/SessionProvider";
import { serverErrorMessage } from "../errors";
import { formatRoute } from "../server/routes";
import { useMainApi, useServers } from "../server/ServersProvider";
import { PageFallback } from "../shell/PageFallback";
import {
  addServerStep,
  formatCountdown,
  unfinishedInvites,
  type AddServerStep,
} from "./add-server";
import { useLinkStatus } from "./useLinkStatus";
import { useOwnerCheck } from "./useOwnerCheck";
import { hasWebAddress } from "./web-address";

interface Started {
  inviteId: string;
  label: string;
  installCommand: string;
  joinCode: string;
}

/**
 * The command is only ever sent once. It is kept in memory, never in browser storage, so
 * leaving this page and coming back works while a reload asks for a new one.
 */
let started: Started | null = null;

const STEPS = ["Name it", "Run one command", "Compare the code", "Connected"];
const STEP_NUMBER: Record<AddServerStep, number> = {
  name: 0,
  command: 1,
  expired: 1,
  locked: 1,
  gone: 1,
  compare: 2,
  finishing: 3,
  connected: 3,
};
const WAITING: ReadonlySet<AddServerStep> = new Set(["command", "compare", "finishing"]);

/** Adds a server, one step at a time. What the main server knows decides the step. */
export function AddServerPage() {
  const { servers, refresh: refreshServers } = useServers();
  const [inviteId, setInviteId] = useState<string | null>(started?.inviteId ?? null);
  const [message, setMessage] = useState<string | null>(null);

  const stepOf = (invites: readonly FleetInviteSafeRecord[]) =>
    addServerStep({ inviteId, invites, servers, nowMs: Date.now() });
  const { data, error, refresh } = useLinkStatus(({ invites }) => WAITING.has(stepOf(invites)));
  const invites = data?.invites;
  const step = invites ? stepOf(invites) : null;
  const invite = invites?.find((i) => i.id === inviteId) ?? null;
  const now = useNow(step === "command" || step === "compare");
  const unfinished = useMemo(() => unfinishedInvites(invites ?? [], Date.now()), [invites]);

  // After a reload: continue where it was.
  const [resumed, setResumed] = useState(inviteId !== null);
  if (invites && !resumed) {
    setResumed(true);
    if (unfinished[0]) setInviteId(unfinished[0].id);
  }

  // The new server shows up in the list of servers once it is connected.
  useEffect(() => {
    if (step === "finishing") void refreshServers();
  }, [step, data, refreshServers]);

  const startOver = (text: string | null = null) => {
    started = null;
    setInviteId(null);
    setMessage(text);
  };

  if (!step) {
    return error ? (
      <LoadFailed onRetry={() => void refresh()}>{error}</LoadFailed>
    ) : (
      <PageFallback />
    );
  }

  const label = invite?.label ?? started?.label ?? "the new server";
  const renderStep = () => {
    switch (step) {
      case "name":
        return (
          <NameStep
            unfinished={unfinished}
            onContinue={setInviteId}
            onStarted={async (next) => {
              started = next;
              await refresh();
              setMessage(null);
              setInviteId(next.inviteId);
            }}
          />
        );
      case "command":
        return (
          <CommandStep
            invite={invite!}
            command={started?.inviteId === inviteId ? started : null}
            now={now}
            onCancelled={startOver}
          />
        );
      case "compare":
        return (
          <CompareStep invite={invite!} now={now} onConfirmed={refresh} onCancelled={startOver} />
        );
      case "finishing":
        return <FinishingStep label={label} />;
      case "connected":
        return (
          <ConnectedStep
            label={label}
            serverId={invite!.memberServerId!}
            onAnother={() => startOver()}
          />
        );
      default:
        return <StoppedStep step={step} label={label} onAgain={() => startOver()} />;
    }
  };

  return (
    <div className="max-w-[680px] space-y-6">
      <StepList current={STEP_NUMBER[step]} done={step === "connected"} />
      <Notice tone="plain">{message}</Notice>
      {error && <Notice tone="warn">{error} Trying again by itself.</Notice>}
      <section aria-live="polite" className="surface-panel space-y-5 p-5 sm:p-7">
        {renderStep()}
      </section>
      {step === "name" && servers.length < 2 && (
        <p className="text-[14px] text-muted">
          Do you already have a main server?{" "}
          <a href="#join-main-server" className="link">
            Manage this server from there
          </a>
        </p>
      )}
    </div>
  );
}

function StepList({ current, done }: { current: number; done: boolean }) {
  return (
    <ol className="grid grid-cols-4 gap-2">
      {STEPS.map((title, i) => {
        const finished = i < current || done;
        const active = i === current;
        return (
          <li key={title} aria-current={active ? "step" : undefined}>
            <span
              className={`block h-1 rounded-full ${
                finished ? "bg-cpu" : active ? "bg-fg" : "bg-line-strong"
              }`}
            />
            <span
              className={`mt-2 block text-[13px] ${
                active ? "font-medium text-fg" : "text-muted max-sm:sr-only"
              }`}
            >
              {title}
              {finished && <span className="sr-only"> (done)</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function StepTitle({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div>
      <h2 className="text-[21px] font-medium tracking-[-0.03em] text-fg break-words">{title}</h2>
      {children && <p className="mt-1.5 text-[14px] leading-relaxed text-fg-2">{children}</p>}
    </div>
  );
}

function NeedsAddress() {
  return (
    <Notice tone="warn">
      <strong className="font-semibold">This server needs a web address first.</strong> Other
      servers connect to it over a secure https address, and it does not have one yet.{" "}
      <a href="#keys/network" className="link font-medium">
        Set up the address
      </a>
    </Notice>
  );
}

function NameStep({
  unfinished,
  onContinue,
  onStarted,
}: {
  unfinished: readonly FleetInviteSafeRecord[];
  onContinue: (inviteId: string) => void;
  onStarted: (started: Started) => Promise<void>;
}) {
  const api = useMainApi();
  const owner = useOwnerCheck();
  const { session } = useSession();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsAddress, setNeedsAddress] = useState(() => !hasWebAddress(session.setup));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.createJoinCode({ label: name.trim(), ...owner.proof });
      await onStarted({ ...res, label: name.trim() });
    } catch (err) {
      setBusy(false);
      if ((err as { code?: unknown }).code === "https_required") setNeedsAddress(true);
      else setError(serverErrorMessage(err, "Could not start adding a server."));
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="space-y-5"
    >
      <StepTitle title="What should the new server be called?">
        You need a server with a fresh Ubuntu from any hosting company. You can also add one that
        already runs VPSAgent.
      </StepTitle>
      {needsAddress && <NeedsAddress />}
      <TextField
        label="Name"
        placeholder="Paris"
        required
        maxLength={64}
        value={name}
        onChange={setName}
      />
      {owner.fields}
      <Notice tone="bad">{error}</Notice>
      <button
        type="submit"
        disabled={busy || !name.trim() || !owner.ready}
        className={buttonPrimary}
      >
        {busy ? "One moment…" : "Continue"}
      </button>
      {unfinished.length > 0 && (
        <p className="border-t border-line pt-4 text-[14px] text-muted">
          Not finished yet:{" "}
          {unfinished.map((invite, i) => (
            <span key={invite.id}>
              {i > 0 && ", "}
              <button
                type="button"
                onClick={() => onContinue(invite.id)}
                className="link cursor-pointer"
              >
                {invite.label}
              </button>
            </span>
          ))}
        </p>
      )}
    </form>
  );
}

function CancelButton({
  invite,
  label,
  className = buttonGhost,
  onCancelled,
}: {
  invite: FleetInviteSafeRecord;
  label: string;
  className?: string;
  onCancelled: (message: string | null) => void;
}) {
  const api = useMainApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          api.cancelFleetInvite(invite.id).then(
            () => onCancelled(`Cancelled. ${invite.label} was not connected.`),
            (err: unknown) => {
              setBusy(false);
              setError(serverErrorMessage(err, "Could not cancel."));
            },
          );
        }}
        className={className}
      >
        {label}
      </button>
      {error && (
        <div className="basis-full">
          <Notice tone="bad">{error}</Notice>
        </div>
      )}
    </>
  );
}

function CommandStep({
  invite,
  command,
  now,
  onCancelled,
}: {
  invite: FleetInviteSafeRecord;
  /** Null after a reload: it is shown only once. */
  command: Started | null;
  now: number;
  onCancelled: (message: string | null) => void;
}) {
  const [hasVpsAgent, setHasVpsAgent] = useState(false);
  if (!command) {
    return (
      <>
        <StepTitle title={`Waiting for ${invite.label}`}>
          The command was shown once and is gone after reloading the page. If you already ran it,
          the next step appears here by itself. If not, cancel and start again.
        </StepTitle>
        <Waiting until={invite.expiresAt} now={now} />
        <div className="flex flex-wrap gap-2">
          <CancelButton
            invite={invite}
            label="Cancel and start again"
            className={buttonSecondary}
            onCancelled={() => onCancelled(null)}
          />
        </div>
      </>
    );
  }
  return (
    <>
      {hasVpsAgent ? (
        <>
          <StepTitle title={`Paste this code on ${invite.label}`}>
            Open the dashboard of that server, choose “Add server”, then “Manage this server from
            there”, and paste the code.
          </StepTitle>
          <CopyBox key="code" text={command.joinCode} label="Copy code" primary />
        </>
      ) : (
        <>
          <StepTitle title="Run this on the new Ubuntu server">
            Log in to the new server as root, paste the command and press Enter. It installs
            VPSAgent and connects by itself. This takes a few minutes.
          </StepTitle>
          <CopyBox key="command" text={command.installCommand} label="Copy command" primary />
        </>
      )}
      <Waiting until={invite.expiresAt} now={now} />
      <p className="text-[13px] text-muted">
        {hasVpsAgent
          ? "Works for one server only."
          : "Works for one server only. If the window closes before you are done, run the same command there again."}{" "}
        Do not share it with anyone, also not with an AI chat.
      </p>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
        <button
          type="button"
          onClick={() => setHasVpsAgent((v) => !v)}
          className="link min-h-[44px] text-left text-[14px] cursor-pointer"
        >
          {hasVpsAgent ? "It is a new, empty server" : "This server already has VPSAgent"}
        </button>
        <CancelButton invite={invite} label="Cancel" onCancelled={onCancelled} />
      </div>
    </>
  );
}

function Waiting({ until, now }: { until: string; now: number }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[14px] text-fg-2">
      <Loader2 className="h-4 w-4 animate-spin text-cpu" />
      Waiting for the server…
      <span className="text-muted tabular-nums" aria-live="off">
        {formatCountdown(until, now)} left
      </span>
    </p>
  );
}

function CompareStep({
  invite,
  now,
  onConfirmed,
  onCancelled,
}: {
  invite: FleetInviteSafeRecord;
  now: number;
  onConfirmed: () => Promise<void>;
  onCancelled: (message: string | null) => void;
}) {
  const api = useMainApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.confirmFleetInvite(invite.id);
      await onConfirmed();
    } catch (err) {
      setError(serverErrorMessage(err, "Could not connect the server."));
      setBusy(false);
    }
  };
  return (
    <>
      <StepTitle title={`Does ${invite.label} show the same code?`}>
        Look at the other server: in the window where you ran the command, or in its dashboard.
        This makes sure you connect your own server and nobody else’s.
      </StepTitle>
      <p className="surface-well rounded-[10px] px-4 py-6 text-center font-mono text-[26px] font-medium tracking-[0.08em] text-fg break-words sm:text-[32px]">
        {invite.sasCode ?? "…"}
      </p>
      {invite.replacesServer && (
        <Notice tone="warn">
          <strong className="font-semibold">This replaces {invite.replacesServer}.</strong> That
          server was disconnected or blocked before. The new one takes its place, and access keys
          for chosen servers no longer include it. If you did not expect this, choose “They are
          different”.
        </Notice>
      )}
      <Notice tone="bad">{error}</Notice>
      <div className="flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          disabled={busy || !invite.sasCode}
          onClick={() => void confirm()}
          className={buttonPrimary}
        >
          <Check className="h-4 w-4" />
          {busy ? "Connecting…" : "Codes match"}
        </button>
        <CancelButton
          invite={invite}
          label="They are different"
          className={buttonSecondary}
          onCancelled={onCancelled}
        />
      </div>
      <p className="border-t border-line pt-4 text-[13px] leading-relaxed text-muted">
        Closed the window on the new server? Run the same command there again: it shows the same
        code. You can still confirm as long as the code is valid:{" "}
        <span className="text-fg-2 tabular-nums" aria-live="off">
          {formatCountdown(invite.expiresAt, now)} left
        </span>
        . The server then connects by itself.
      </p>
    </>
  );
}

function FinishingStep({ label }: { label: string }) {
  return (
    <>
      <StepTitle title={`Connecting ${label}…`}>
        This usually takes less than a minute, also when the window on the new server is closed.
        If you pasted the code in that server’s own dashboard, choose “Confirm and connect” there
        now.
      </StepTitle>
      <p className="flex items-center gap-2.5 text-[14px] text-fg-2">
        <Loader2 className="h-4 w-4 animate-spin text-cpu" />
        Waiting for its first sign of life
      </p>
      <p className="text-[13px] text-muted">
        You can leave this page. The server appears under{" "}
        <a href="#servers" className="link">
          Servers
        </a>{" "}
        when it is ready.
      </p>
    </>
  );
}

function ConnectedStep({
  label,
  serverId,
  onAnother,
}: {
  label: string;
  serverId: string;
  onAnother: () => void;
}) {
  // Coming back to this page later should start fresh.
  useEffect(
    () => () => {
      started = null;
    },
    [],
  );
  return (
    <>
      <div className="flex items-start gap-3.5">
        <CheckCircle2 className="mt-0.5 h-7 w-7 shrink-0 text-ok" />
        <StepTitle title={`${label} is connected`}>
          You can manage it from this dashboard now. A good next step is to put an app on it.
        </StepTitle>
      </div>
      <div className="flex flex-wrap gap-2.5">
        <a
          href={formatRoute({ scope: serverId, page: "apps", newApp: true })}
          className={buttonPrimary}
        >
          Put an app on {label}
        </a>
        <a href={formatRoute({ scope: serverId, page: "overview" })} className={buttonSecondary}>
          Look at {label}
        </a>
        <button type="button" onClick={onAnother} className={buttonGhost}>
          Add another server
        </button>
      </div>
      <p className="border-t border-line pt-4 text-[14px] text-muted">
        Should your AI work on it too? Existing access keys only cover it if you made them for
        all servers.{" "}
        <a href="#access" className="link">
          Check the access keys
        </a>
      </p>
    </>
  );
}

const STOPPED: Record<"expired" | "locked" | "gone", { title: string; text: string }> = {
  expired: {
    title: "The time is over",
    text: "For safety the command only works for a short time. Start again to get a new one.",
  },
  locked: {
    title: "Stopped for safety",
    text: "There were too many tries with a wrong code. Start again to get a new one.",
  },
  gone: {
    title: "This was cancelled",
    text: "Nothing was connected. You can start again.",
  },
};

function StoppedStep({
  step,
  label,
  onAgain,
}: {
  step: "expired" | "locked" | "gone";
  label: string;
  onAgain: () => void;
}) {
  return (
    <>
      <StepTitle title={STOPPED[step].title}>
        {STOPPED[step].text} {label.charAt(0).toUpperCase() + label.slice(1)} was not connected.
      </StepTitle>
      <button type="button" onClick={onAgain} className={buttonPrimary}>
        Start again
      </button>
    </>
  );
}
