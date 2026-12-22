import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { FleetStatusOverviewResponse } from "../api";
import { Check, Copy, KeyRound, Lock } from "../components/Icons";
import { Notice } from "../components/Notice";
import {
  buttonDanger,
  buttonPrimary,
  buttonSecondary,
} from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { useCopy } from "../components/useCopy";
import { errorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";
import { Badge } from "./Badge";
import { useOwnerCheck } from "./useOwnerCheck";

type Run = (fallback: string, task: () => Promise<string | null>) => Promise<void>;

interface PartProps {
  status: FleetStatusOverviewResponse;
  busy: boolean;
  run: Run;
}

/** Links servers: a one-time code is made on the main server and used on the other. */
export function ConnectServers({ onChanged }: { onChanged: () => Promise<void> }) {
  const api = useMainApi();
  const [status, setStatus] = useState<FleetStatusOverviewResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await api.getFleetStatus({ fresh: true }));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err, "Could not load the connection status."));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);

  // Someone is working on the other server: show the next step here by itself.
  const waiting =
    status !== null &&
    ((status.invites ?? []).some(
      (i) => i.status === "open" || i.status === "pending_confirmation",
    ) ||
      status.memberLink?.status === "pending_confirmation");
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [waiting, load]);

  const run: Run = async (fallback, task) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await task());
      await Promise.all([load(), onChanged()]);
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      setBusy(false);
    }
  };

  if (!status) {
    return (
      <div className="surface-panel p-5 space-y-3 text-sm text-muted">
        <p>{loadError ?? "Loading the connection status…"}</p>
        {loadError && (
          <button type="button" onClick={() => void load()} className={buttonSecondary}>
            Try again
          </button>
        )}
      </div>
    );
  }

  const part = { status, busy, run };
  return (
    <div className="space-y-5">
      <Notice tone="ok">{notice}</Notice>
      <Notice tone="bad">{error}</Notice>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
        <Card icon={<Lock className="h-4 w-4 text-cpu" />} title="Add a server to this dashboard">
          <InviteServer {...part} />
        </Card>
        <Card
          icon={<KeyRound className="h-4 w-4 text-ram" />}
          title="Let another server manage this one"
        >
          <JoinMainServer {...part} />
        </Card>
      </div>
    </div>
  );
}

function Card({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="surface-panel p-5 space-y-4">
      <div className="flex items-center gap-2">
        {icon}
        <h3 className="text-base font-semibold text-fg">{title}</h3>
      </div>
      {children}
    </section>
  );
}

function InviteServer({ status, busy, run }: PartProps) {
  const api = useMainApi();
  const owner = useOwnerCheck();
  const { copiedId, copy } = useCopy();
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{
    inviteId: string;
    joinCode: string;
    installCommand: string;
  } | null>(null);
  const waiting = (status.invites ?? []).filter((i) => i.status === "pending_confirmation");
  // Once used, the code is worthless and only distracts from the check code below.
  const showCreated =
    created &&
    (status.invites ?? []).some((i) => i.id === created.inviteId && i.status === "open");

  return (
    <div className="space-y-4">
      <div className="space-y-2.5">
        <p className="text-xs font-semibold text-fg">1. Create a one-time code</p>
        <TextField
          label="Name for the other server"
          placeholder="Paris"
          value={name}
          onChange={setName}
        />
        {owner.fields}
        <button
          type="button"
          disabled={busy || !name.trim() || !owner.ready}
          onClick={() =>
            void run("Could not create a code.", async () => {
              setCreated(await api.createJoinCode({ label: name.trim(), ...owner.proof }));
              setName("");
              owner.clear();
              return null;
            })
          }
          className={buttonPrimary}
        >
          Create one-time code
        </button>
      </div>

      {showCreated && (
        <div className="rounded-[9px] border border-warn-line bg-warn-soft p-3.5 space-y-2.5 text-xs">
          <p className="font-semibold text-warn">Shown once. Works for a short time only.</p>
          <p className="text-fg-2">
            Use one of these on the other server. Never share them in a chat or with an AI.
          </p>
          {(
            [
              ["New server: run this command on it", created.installCommand],
              ["Already has VPSAgent: paste this code in its dashboard", created.joinCode],
            ] as const
          ).map(([label, value]) => (
            <div key={label} className="space-y-1">
              <p className="text-fg-2">{label}</p>
              <div className="flex items-center justify-between gap-2 bg-well rounded px-2.5 py-1.5 font-mono">
                <span className="break-all line-clamp-3">{value}</span>
                <button
                  type="button"
                  aria-label={copiedId === label ? "Copied" : `Copy. ${label}`}
                  onClick={() => void copy(label, value)}
                  className="shrink-0 p-1 text-muted hover:text-fg cursor-pointer"
                >
                  {copiedId === label ? (
                    <Check className="h-3.5 w-3.5 text-ok" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {waiting.length > 0 && (
        <div className="space-y-2.5 border-t border-line pt-3">
          <p className="text-xs font-semibold text-fg">2. Compare the check code</p>
          {waiting.map((invite) => (
            <div key={invite.id} className="surface-well rounded-[8px] p-3 space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-fg break-words min-w-0">
                  {invite.label} wants to join
                </span>
                <span className="font-mono text-ok font-semibold">{invite.sasCode}</span>
              </div>
              <p className="text-muted">
                The other server must show the same code. If it is different, choose “Do not
                connect”.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run("Could not confirm the connection.", async () => {
                      const res = await api.confirmFleetInvite(invite.id);
                      return `Confirmed "${res.member.label}". It connects by itself, or after you confirm on that server.`;
                    })
                  }
                  className={buttonPrimary}
                >
                  Codes match
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run("Could not cancel.", async () => {
                      await api.cancelFleetInvite(invite.id);
                      return "Cancelled. That server was not connected.";
                    })
                  }
                  className={buttonSecondary}
                >
                  Do not connect
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function JoinMainServer({ status, busy, run }: PartProps) {
  const api = useMainApi();
  const owner = useOwnerCheck();
  const [joinCode, setJoinCode] = useState("");
  const link = status.memberLink;

  if (
    link &&
    (link.status === "active" ||
      link.status === "pending_confirmation" ||
      link.status === "repair_required")
  ) {
    const pending = link.status === "pending_confirmation";
    return (
      <div className="space-y-3 text-xs">
        <div className="surface-well rounded-[8px] p-3 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-fg">Main server</span>
            <Badge
              tone={link.status === "active" ? "ok" : "warn"}
              label={
                link.status === "active"
                  ? "Connected"
                  : pending
                    ? "Waiting for you to confirm"
                    : "Must be connected again"
              }
            />
          </div>
          <p className="font-mono text-fg-2 break-all">{link.hubOrigin}</p>
          {pending && link.sasCode && (
            <p className="text-ok font-mono font-semibold">Check code: {link.sasCode}</p>
          )}
        </div>
        {owner.fields}
        <div className="flex flex-wrap gap-2">
          {pending && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run("Could not connect yet.", async () => {
                  await api.confirmMemberPairing();
                  return "Connected. Your main server can now manage this server.";
                })
              }
              className={buttonPrimary}
            >
              Confirm &amp; connect
            </button>
          )}
          {link.status === "active" && (
            <button
              type="button"
              disabled={busy || !owner.ready}
              onClick={() =>
                void run("Could not renew the security key.", async () => {
                  await api.rotateMemberKey(owner.proof);
                  owner.clear();
                  return "The security key for this connection was renewed.";
                })
              }
              className={buttonSecondary}
            >
              Renew security key
            </button>
          )}
          <button
            type="button"
            disabled={busy || !owner.ready}
            onClick={() =>
              void run("Could not disconnect.", async () => {
                await api.revokeMemberLink(owner.proof);
                owner.clear();
                return "Disconnected. Your apps, databases, domains and backups were not touched.";
              })
            }
            className={buttonDanger}
          >
            Disconnect from main server
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        Create a one-time code on your main server and paste it here. You can then manage this
        server from there.
      </p>
      <TextField
        label="One-time code"
        type="password"
        autoComplete="off"
        mono
        placeholder="vpsjoin_…"
        value={joinCode}
        onChange={setJoinCode}
      />
      {owner.fields}
      <button
        type="button"
        disabled={busy || !joinCode.trim() || !owner.ready}
        onClick={() =>
          void run("Could not start connecting.", async () => {
            const res = await api.joinMainServer({
              joinCode: joinCode.trim(),
              ...owner.proof,
            });
            setJoinCode("");
            owner.clear();
            return `Check code: ${res.checkCode}. Compare it on the main server and confirm there first, then confirm here.`;
          })
        }
        className={buttonPrimary}
      >
        Start connecting
      </button>
    </div>
  );
}
