import { useEffect, useState } from "react";
import { EmptyState } from "../components/EmptyState";
import { ExternalLink } from "../components/Icons";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { formatLastContactAge, getVerifiedOpenServerUrl } from "../fleet-display";
import { useMainApi } from "../server/ServersProvider";
import type { DashboardServer } from "../server/server-list";

/** Shown above every page of a server that cannot be reached. Nothing is blocked. */
export function OfflineBanner({
  server,
  hasData,
}: {
  server: DashboardServer;
  /** Null for pages that never show saved data. */
  hasData: boolean | null;
}) {
  return (
    <div
      role="status"
      className="mt-5 rounded-[10px] border border-warn-line bg-warn-soft px-4 py-3 text-[14px] text-warn"
    >
      <strong className="font-semibold">{server.name} is not reachable.</strong>{" "}
      {hasData === null
        ? null
        : hasData
          ? "Showing the last known data."
          : "Nothing was saved for this page."}
      <span className="mt-0.5 block text-[13px] text-fg-2">
        Last contact: {formatLastContactAge(server.lastContactAgeSeconds).toLowerCase()}. Changes are
        switched off until it is back. This page updates by itself.
      </span>
      <TurnOnServer server={server} />
    </div>
  );
}

/** Only for a server on the same local network as the main server, which sends the signal. */
function TurnOnServer({ server }: { server: DashboardServer }) {
  const mainApi = useMainApi();
  const [canWake, setCanWake] = useState(false);
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const load = () => {
      mainApi
        .getServerWake(server.id)
        .then((res) => {
          if (!cancelled) setCanWake(res.canWake);
        })
        .catch(() => {
          if (!cancelled) timer = window.setTimeout(load, 5_000);
        });
    };
    load();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mainApi, server.id]);

  async function turnOn() {
    setState("sending");
    setError(null);
    try {
      await mainApi.wakeServer(server.id);
      setState("sent");
    } catch (err) {
      setState("idle");
      setError(err instanceof Error ? err.message : "Could not send the signal.");
    }
  }

  if (!canWake) return null;
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-fg-2">
      <button
        type="button"
        className={buttonSecondary}
        disabled={state === "sending"}
        onClick={() => void turnOn()}
      >
        {state === "sending" ? "Sending…" : state === "sent" ? "Send again" : "Turn server on"}
      </button>
      <span className="min-w-0 flex-1">
        {error ??
          (state === "sent"
            ? "Signal sent. If the server reacts, it is back in a few minutes. If not, use its power button."
            : "If it is switched off, your main server can send it a signal to turn on.")}
      </span>
    </div>
  );
}

/** The address names a server that is not in the list (any more). */
export function UnknownServer() {
  return (
    <EmptyState
      title="This server is no longer connected"
      actions={
        <>
          <a href="#servers" className={buttonPrimary}>
            Show all servers
          </a>
        </>
      }
    >
      It may have been disconnected from this dashboard. The server itself and its apps were
      not changed.
    </EmptyState>
  );
}

/** A page failed because of what a server sent, or because of a mistake in the dashboard. */
export function BrokenPage({ server }: { server?: DashboardServer | null }) {
  return (
    <EmptyState
      title={server ? `This page of ${server.name} cannot be shown` : "This page cannot be shown"}
      actions={
        <>
          <a href="#servers" className={buttonPrimary}>
            Show servers
          </a>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className={buttonSecondary}
          >
            Reload
          </button>
        </>
      }
    >
      {server
        ? "It sent something we cannot read. Your other servers are not affected."
        : "Something went wrong while showing it. Nothing was changed on your servers."}
    </EmptyState>
  );
}

export function ServersNotLoaded({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <EmptyState
      title="Could not load your servers"
      actions={
        <button type="button" onClick={onRetry} className={buttonPrimary}>
          Try again
        </button>
      }
    >
      {error}
    </EmptyState>
  );
}

/** A server whose health is visible but that cannot be managed from here. */
export function WatchOnlyServer({ server }: { server: DashboardServer }) {
  const url = getVerifiedOpenServerUrl(server.dashboardOrigin);
  return (
    <EmptyState
      title={`${server.name} can only be watched from here`}
      actions={
        <>
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonPrimary}
            >
              Open its own dashboard
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
          <a href="#servers" className={buttonSecondary}>
            See its health
          </a>
        </>
      }
    >
      To manage it from here too, open its own dashboard and turn on “Let the main server
      manage this server”.
    </EmptyState>
  );
}
