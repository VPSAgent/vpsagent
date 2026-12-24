import { LoadFailed } from "../components/LoadFailed";
import { useEffect, useState, type ReactNode } from "react";
import type { FleetMemberLinkSafeRecord } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { Notice } from "../components/Notice";
import {
  buttonDanger,
  buttonPrimary,
  buttonSecondary,
} from "../components/PageHeader";
import { Switch } from "../components/Switch";
import { TextField } from "../components/TextField";
import { useMessages } from "../components/useMessages";
import { useNow } from "../components/useNow";
import { useMainServerLink } from "../data/AllServersProvider";
import { useSession } from "../data/SessionProvider";
import { serverErrorMessage } from "../errors";
import { getVerifiedOpenServerUrl } from "../fleet-display";
import { useMainApi, useServers } from "../server/ServersProvider";
import { PageFallback } from "../shell/PageFallback";
import { Badge } from "./Badge";
import { formatCountdown } from "./add-server";
import { MAIN_LINK_STATES, currentLink, isJoinOver, mainLinkKind } from "./main-link";
import { StreamerBlock } from "../streamer/StreamerSwitch";
import { isStreamerMode } from "../streamer/mode";
import { useLinkStatus } from "./useLinkStatus";
import { useOwnerCheck } from "./useOwnerCheck";

type Run = (fallback: string, task: () => Promise<string>) => Promise<void>;

/** Lets another server manage this one, and shows that connection afterwards. */
export function JoinMainServerPage() {
  const { servers } = useServers();
  const { refreshSession } = useSession();
  const { data, error, refresh } = useLinkStatus(
    ({ memberLink }) => memberLink?.status === "pending_confirmation",
  );
  const waiting = data?.memberLink?.status === "pending_confirmation";
  const now = useNow(waiting);
  const messages = useMessages();
  const [busy, setBusy] = useState(false);

  // The menu shows the same connection.
  const { show } = useMainServerLink();
  const link = data?.memberLink;
  const isOver = link ? isJoinOver(link, now) : false;
  useEffect(() => {
    if (link !== undefined) show(link);
  }, [link, isOver, show]);

  const run: Run = async (fallback, task) => {
    setBusy(true);
    messages.setError(null);
    messages.setNotice(null);
    try {
      messages.setNotice(await task());
      await Promise.allSettled([refresh(), refreshSession()]);
    } catch (err) {
      messages.setError(serverErrorMessage(err, fallback));
      // A request that was cancelled on the main server has ended here now too.
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  if (!data) {
    return error ? (
      <LoadFailed onRetry={() => void refresh()}>{error}</LoadFailed>
    ) : (
      <PageFallback />
    );
  }

  const linked = currentLink(data.memberLink);
  return (
    <div className="max-w-[680px] space-y-5">
      {messages.view}
      {linked ? (
        linked.status === "pending_confirmation" ? (
          <>
            <ConfirmCard link={linked} over={isOver} now={now} busy={busy} run={run} />
            {isOver && <PasteCard busy={busy} run={run} />}
          </>
        ) : (
          <LinkedCard
            key={linked.managementMode}
            link={linked}
            managesOthers={servers.length > 1}
            busy={busy}
            run={run}
          />
        )
      ) : servers.length > 1 ? (
        <Panel title="This is a main server itself">
          <p className="text-[14px] text-fg-2">
            It already manages other servers, so it cannot be managed by another one. Disconnect
            those servers first if you want to change that.
          </p>
          <a href="#servers" className={buttonSecondary}>
            Show servers
          </a>
        </Panel>
      ) : (
        <PasteCard busy={busy} run={run} />
      )}
    </div>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="surface-panel space-y-5 p-5 sm:p-7">
      <h2 className="text-[21px] font-medium tracking-[-0.03em] text-fg break-words">{title}</h2>
      {children}
    </section>
  );
}

function PasteCard({ busy, run }: { busy: boolean; run: Run }) {
  const api = useMainApi();
  const owner = useOwnerCheck();
  const [code, setCode] = useState("");
  return (
    <Panel title="Manage this server from another one">
      <div className="space-y-2 text-[14px] leading-relaxed text-fg-2">
        <p>
          You see and control all your servers in one dashboard, on your main server. Your apps
          here keep running as they are.
        </p>
        <p>
          <strong className="font-semibold text-fg">Good to know:</strong> the main server can
          then do everything on this server that you can. Only connect to a server that is yours.
          You can disconnect at any time.
        </p>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run("Could not connect.", async () => {
            await api.joinMainServer({ joinCode: code.trim(), ...owner.proof });
            setCode("");
            owner.clear();
            return "Almost there. Compare the codes now.";
          });
        }}
        className="space-y-5"
      >
        <TextField
          label="Code from your main server"
          hint="On your main server choose “Add server”, then “This server already has VPSAgent”."
          type="password"
          autoComplete="off"
          mono
          required
          placeholder="vpsjoin_…"
          value={code}
          onChange={setCode}
        />
        {owner.fields}
        <button
          type="submit"
          disabled={busy || !code.trim() || !owner.ready}
          className={buttonPrimary}
        >
          {busy ? "Connecting…" : "Continue"}
        </button>
      </form>
    </Panel>
  );
}

function ConfirmCard({
  link,
  over,
  now,
  busy,
  run,
}: {
  link: FleetMemberLinkSafeRecord;
  /** Too late to choose "Codes match" on the main server. It may have been done before. */
  over: boolean;
  now: number;
  busy: boolean;
  run: Run;
}) {
  const api = useMainApi();
  const owner = useOwnerCheck();
  const [cancelling, setCancelling] = useState(false);
  return (
    <Panel title={over ? "The time is over" : "Compare this code"}>
      {over ? (
        <p className="text-[14px] leading-relaxed text-fg-2">
          Did you compare this code and choose “Codes match” on your main server in time? Then you
          can still connect. If not, nothing was connected. Create a new code there and paste it
          below.
        </p>
      ) : (
        <ol className="list-decimal space-y-1 pl-5 text-[14px] text-fg-2">
          <li>Look at your main server. It shows a code too.</li>
          <li>Are they the same? Choose “Codes match” there.</li>
          <li>Then confirm here.</li>
        </ol>
      )}
      <p data-private className="surface-well rounded-[10px] px-4 py-6 text-center font-mono text-[26px] font-medium tracking-[0.08em] text-fg break-words sm:text-[32px]">
        {link.sasCode ?? "…"}
      </p>
      <p className="text-[13px] text-muted break-words">
        Main server: {link.hubOrigin}
        {!over && link.joinExpiresAt && (
          <span className="tabular-nums"> · {formatCountdown(link.joinExpiresAt, now)} left</span>
        )}
      </p>
      <StreamerBlock>Streamer mode hides this code. Turn it off to compare it.</StreamerBlock>
      {cancelling ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run("Could not cancel.", async () => {
              await api.revokeMemberLink(owner.proof);
              return "Cancelled. Nothing was connected.";
            });
          }}
          className="space-y-4 border-t border-line pt-4"
        >
          <p className="text-[14px] text-fg-2">Enter your password to cancel.</p>
          {owner.fields}
          <div className="flex flex-wrap gap-2.5">
            <button type="submit" disabled={busy || !owner.ready} className={buttonDanger}>
              Do not connect
            </button>
            <button
              type="button"
              onClick={() => setCancelling(false)}
              className={buttonSecondary}
            >
              Back
            </button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2.5">
          <button
            type="button"
            disabled={busy || isStreamerMode()}
            onClick={() =>
              void run("Could not connect yet.", async () => {
                await api.confirmMemberPairing();
                return "Connected. You can manage this server from your main server now.";
              })
            }
            className={buttonPrimary}
          >
            {busy ? "Connecting…" : "Confirm and connect"}
          </button>
          <button type="button" onClick={() => setCancelling(true)} className={buttonSecondary}>
            They are different
          </button>
        </div>
      )}
    </Panel>
  );
}

function LinkedCard({
  link,
  managesOthers,
  busy,
  run,
}: {
  link: FleetMemberLinkSafeRecord;
  /** A server that manages others cannot be managed itself. */
  managesOthers: boolean;
  busy: boolean;
  run: Run;
}) {
  const api = useMainApi();
  const owner = useOwnerCheck();
  const confirm = useConfirm();
  const kind = mainLinkKind(link);
  const active = kind !== "blocked";
  const managed = kind === "managed";
  const { tone, label } = MAIN_LINK_STATES[kind];
  const [wanted, setWanted] = useState(managed);
  const url = getVerifiedOpenServerUrl(link.hubOrigin);

  return (
    <Panel title="Your main server">
      <div className="surface-well flex flex-wrap items-center justify-between gap-3 rounded-[10px] px-4 py-3.5">
        <span className="min-w-0 text-[14px] font-medium text-fg break-words">
          {url ? (
            <a href={url} className="link">
              {new URL(url).host}
            </a>
          ) : (
            link.hubOrigin
          )}
        </span>
        <Badge tone={tone} label={label} />
      </div>
      {!active && (
        <Notice tone="warn">
          <p className="font-semibold">Your main server no longer accepts this connection.</p>
          <p className="mt-1 text-fg-2">
            This is for safety. It happens when a server was copied, or when its connection key
            is missing after restoring a backup. Your apps keep running. To connect again:
          </p>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-fg-2">
            <li>Disconnect here, with the button below.</li>
            <li>On your main server, open “Servers” and disconnect this server there too.</li>
            <li>
              Choose “Add server” there, then “This server already has VPSAgent”, and paste the
              code here.
            </li>
          </ol>
        </Notice>
      )}
      {active && (
        <Switch
          checked={wanted}
          disabled={busy || (managesOthers && !managed)}
          onChange={setWanted}
          label="Let the main server manage this server"
          hint={
            managesOthers && !managed
              ? "Not possible while this server manages other servers itself. Disconnect those first."
              : wanted
                ? "The main server can change apps and settings here, and approve AI requests."
                : "The main server only sees the health of this server. It cannot change anything."
          }
        />
      )}
      <div className="space-y-4 border-t border-line pt-5">
        <p className="text-[14px] text-fg-2">
          {!active
            ? "Enter your password to disconnect."
            : wanted === managed
              ? "Enter your password to change something about this connection."
              : "Enter your password to save this change."}
        </p>
        {owner.fields}
        <div className="flex flex-wrap items-center gap-2.5">
          {active && wanted !== managed && (
            <button
              type="button"
              disabled={busy || !owner.ready}
              onClick={() =>
                void run("Could not save this change.", async () => {
                  await api.setManagementMode({
                    mode: wanted ? "managed" : "monitor",
                    ...owner.proof,
                  });
                  owner.clear();
                  return wanted
                    ? "The main server can manage this server now."
                    : "The main server can only watch this server now.";
                })
              }
              className={buttonPrimary}
            >
              Save
            </button>
          )}
          {active && (
            <button
              type="button"
              disabled={busy || !owner.ready}
              title="Replaces the secret both servers use to recognise each other"
              onClick={() =>
                void run("Could not renew the security key.", async () => {
                  await api.rotateMemberKey(owner.proof);
                  owner.clear();
                  return "The security key of this connection was renewed.";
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
            onClick={async () => {
              const ok = await confirm({
                title: "Disconnect from the main server?",
                message:
                  "You then manage this server only from its own dashboard. Your apps, databases, addresses and backups stay as they are.",
                confirmLabel: "Disconnect",
                danger: true,
              });
              if (!ok) return;
              await run("Could not disconnect.", async () => {
                await api.revokeMemberLink(owner.proof);
                owner.clear();
                return "Disconnected. Your apps keep running.";
              });
            }}
            className={buttonDanger}
          >
            Disconnect
          </button>
        </div>
      </div>
    </Panel>
  );
}
