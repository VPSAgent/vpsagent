import { LoadFailed } from "../components/LoadFailed";
import { useEffect, useState, type ReactNode } from "react";
import type { FleetInviteSafeRecord } from "../api";
import { Check, CheckCircle2, Loader2 } from "../components/Icons";
import { CopyBox } from "../components/CopyBox";
import { Notice } from "../components/Notice";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { useNow } from "../components/useNow";
import { useJoinRequests } from "../data/AllServersProvider";
import { useSession } from "../data/SessionProvider";
import { serverErrorMessage } from "../errors";
import { navigate } from "../server/router";
import { ALL_SERVERS, formatRoute, type Route } from "../server/routes";
import { useMainApi, useServers } from "../server/ServersProvider";
import { PageFallback } from "../shell/PageFallback";
import { addServerStep, formatCountdown, type AddServerStep } from "./add-server";
import { JoinRequestList } from "./JoinRequests";
import { StreamerBlock } from "../streamer/StreamerSwitch";
import { isStreamerMode } from "../streamer/mode";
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
 * The command is only ever sent once, and the main server keeps no copy. It is kept in memory,
 * never in browser storage, so leaving this page and coming back works, while after a reload
 * the owner makes a new one.
 */
let started: Started | null = null;

const STEPS = ["Name it", "Run one command", "Compare the code", "Connected"];
const STEP_NUMBER: Record<AddServerStep, number> = {
  name: 0,
  command: 1,
  expired: 1,
  locked: 1,
  gone: 1,
  removed: 3,
  compare: 2,
  finishing: 3,
  connected: 3,
};
const WAITING: ReadonlySet<AddServerStep> = new Set(["command", "compare", "finishing"]);

const ADD_SERVER: Route = { scope: ALL_SERVERS, page: "servers", serversView: "add" };

/**
 * Adds a server, one step at a time. The address names the request and the main server knows
 * its step, so a reload or another device continues at the same place.
 */
export function AddServerPage({ requestId: inviteId }: { requestId: string | null }) {
  const { servers, refresh: refreshServers } = useServers();
  const { show } = useJoinRequests();
  const [message, setMessage] = useState<string | null>(null);

  const stepOf = (invites: readonly FleetInviteSafeRecord[]) =>
    addServerStep({ inviteId, invites, servers, nowMs: Date.now() });
  const { data, error, refresh } = useLinkStatus(({ invites }) => WAITING.has(stepOf(invites)));
  const invites = data?.invites;
  const step = invites ? stepOf(invites) : null;
  const invite = invites?.find((i) => i.id === inviteId) ?? null;
  const now = useNow(step === "command" || step === "compare");

  // The menu and the Servers page show the same requests.
  useEffect(() => {
    if (invites) show(invites);
  }, [invites, show]);

  // The new server shows up in the list of servers once it is connected.
  useEffect(() => {
    if (step === "finishing") void refreshServers();
  }, [step, data, refreshServers]);

  const startOver = (text: string | null = null) => {
    started = null;
    navigate(ADD_SERVER);
    setMessage(text);
  };

  const onStarted = async (next: Started) => {
    started = next;
    await refresh();
    setMessage(null);
    navigate({ ...ADD_SERVER, joinRequest: next.inviteId });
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
        return <NameStep onStarted={onStarted} />;
      case "command":
        return (
          <CommandStep
            key={inviteId}
            invite={invite!}
            command={started?.inviteId === inviteId ? started : null}
            now={now}
            onStarted={onStarted}
            onOutdated={refresh}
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
      case "expired":
      case "locked":
        return (
          <>
            <StoppedTitle step={step} label={label} />
            <NewCommandForm
              key={inviteId}
              invite={invite!}
              onStarted={onStarted}
              onOutdated={refresh}
            />
          </>
        );
      default:
        return (
          <>
            <StoppedTitle step={step} label={label} />
            <button type="button" onClick={() => startOver()} className={buttonPrimary}>
              Start again
            </button>
          </>
        );
    }
  };

  return (
    <div className="max-w-[680px] space-y-6">
      <StepList current={STEP_NUMBER[step]} done={step === "connected"} />
      <Notice tone="plain">{message}</Notice>
      {error && <Notice tone="warn">{error} Trying again by itself.</Notice>}
      {step === "name" && <JoinRequestList onMessage={setMessage} />}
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

function NameStep({ onStarted }: { onStarted: (started: Started) => Promise<void> }) {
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
        You need a server with a fresh Ubuntu or Debian from any hosting company. You can also add
        one that already runs VPSAgent.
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
    </form>
  );
}

/** Makes a new command for the same server. The old one ends at that moment. */
function NewCommandForm({
  invite,
  onStarted,
  onOutdated,
  onBack,
}: {
  invite: FleetInviteSafeRecord;
  onStarted: (started: Started) => Promise<void>;
  /** The request is no longer in the state that is shown. */
  onOutdated: () => Promise<void>;
  onBack?: () => void;
}) {
  const api = useMainApi();
  const owner = useOwnerCheck();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const { label, id } = invite;
      const res = await api.createJoinCode({ label, replaces: id, ...owner.proof });
      await onStarted({ ...res, label });
    } catch (err) {
      setError(serverErrorMessage(err, "Could not make a new command."));
      setBusy(false);
      const { code } = err as { code?: unknown };
      if (code === "invite_in_use" || code === "invite_not_found") await onOutdated();
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="space-y-4"
    >
      {owner.fields}
      <Notice tone="bad">{error}</Notice>
      <div className="flex flex-wrap gap-2.5">
        <button type="submit" disabled={busy || !owner.ready} className={buttonPrimary}>
          {busy ? "One moment…" : "Create new command"}
        </button>
        {onBack && (
          <button type="button" onClick={onBack} className={buttonSecondary}>
            Back
          </button>
        )}
      </div>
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
  onStarted,
  onOutdated,
  onCancelled,
}: {
  invite: FleetInviteSafeRecord;
  /** Null after a reload: it is shown only once. */
  command: Started | null;
  now: number;
  onStarted: (started: Started) => Promise<void>;
  onOutdated: () => Promise<void>;
  onCancelled: (message: string | null) => void;
}) {
  const [hasVpsAgent, setHasVpsAgent] = useState(false);
  const [renewing, setRenewing] = useState(false);
  if (!command) {
    return (
      <>
        <StepTitle title={`Waiting for ${invite.label}`}>
          Did you already run the command there, or paste the code? Then just wait, also while the
          installer is still running. The next step appears here by itself.
        </StepTitle>
        <Waiting until={invite.expiresAt} now={now} />
        <div className="space-y-4 border-t border-line pt-4">
          <p className="text-[14px] leading-relaxed text-fg-2">
            <strong className="font-semibold text-fg">Not used it yet, or lost it?</strong> For
            safety it is shown only once. Create a new one, and the old one stops working.
          </p>
          {renewing ? (
            <NewCommandForm
              invite={invite}
              onStarted={onStarted}
              onOutdated={onOutdated}
              onBack={() => setRenewing(false)}
            />
          ) : (
            <div className="flex flex-wrap gap-2.5">
              <button
                type="button"
                onClick={() => setRenewing(true)}
                className={buttonSecondary}
              >
                Create new command
              </button>
              <CancelButton invite={invite} label="Cancel" onCancelled={onCancelled} />
            </div>
          )}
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
          <StepTitle title="Run this on the new server">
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
      <p data-private className="surface-well rounded-[10px] px-4 py-6 text-center font-mono text-[26px] font-medium tracking-[0.08em] text-fg break-words sm:text-[32px]">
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
      <StreamerBlock>Streamer mode hides this code. Turn it off to compare it.</StreamerBlock>
      <div className="flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          disabled={busy || !invite.sasCode || isStreamerMode()}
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

const STOPPED: Record<"expired" | "locked" | "gone" | "removed", { title: string; text: string }> = {
  expired: {
    title: "The time is over",
    text: "For safety the command only works for a short time. Create a new one to try again.",
  },
  locked: {
    title: "Stopped for safety",
    text: "There were too many tries with a wrong code. Create a new command to try again.",
  },
  gone: {
    title: "This was cancelled",
    text: "You can start again.",
  },
  removed: {
    title: "Not connected any more",
    text: "This server was disconnected after it was added. You can add it again.",
  },
};

function StoppedTitle({ step, label }: { step: keyof typeof STOPPED; label: string }) {
  const { title, text } = STOPPED[step];
  return (
    <StepTitle title={title}>
      {text}
      {step !== "removed" &&
        ` ${label.charAt(0).toUpperCase()}${label.slice(1)} was not connected.`}
    </StepTitle>
  );
}
