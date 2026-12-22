import type { ReactNode } from "react";
import { ExternalLink } from "../components/Icons";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { formatLastContactAge, getVerifiedOpenServerUrl } from "../fleet-display";
import type { DashboardServer } from "../server/server-list";

/** Shown above every page of a server that cannot be reached. Nothing is blocked. */
export function OfflineBanner({
  server,
  hasData,
}: {
  server: DashboardServer;
  hasData: boolean;
}) {
  return (
    <div
      role="status"
      className="mt-5 rounded-[10px] border border-warn-line bg-warn-soft px-4 py-3 text-[13px] text-warn"
    >
      <strong className="font-semibold">{server.name} is not reachable.</strong>{" "}
      {hasData ? "Showing the last known data." : "Nothing was saved for this page."}
      <span className="mt-0.5 block text-[12px] text-fg-2">
        Last contact: {formatLastContactAge(server.lastContactAgeSeconds)}. Changes are
        switched off until it is back. This page updates by itself.
      </span>
    </div>
  );
}

function MessagePanel({
  title,
  children,
  actions,
}: {
  title: string;
  children: ReactNode;
  actions: ReactNode;
}) {
  return (
    <section className="mt-6 surface-panel px-6 py-10 text-center space-y-3">
      <h2 className="text-[17px] font-semibold text-fg break-words">{title}</h2>
      <p className="mx-auto max-w-md text-[13px] text-muted leading-relaxed">{children}</p>
      <div className="flex flex-wrap justify-center gap-2 pt-1">{actions}</div>
    </section>
  );
}

/** The address names a server that is not in the list (any more). */
export function UnknownServer() {
  return (
    <MessagePanel
      title="This server is no longer connected"
      actions={
        <>
          <a href="#overview" className={buttonPrimary}>
            Go to main server
          </a>
          <a href="#servers" className={buttonSecondary}>
            Show all servers
          </a>
        </>
      }
    >
      It may have been disconnected from this dashboard. The server itself and its apps were
      not changed.
    </MessagePanel>
  );
}

export function ServersNotLoaded({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <MessagePanel
      title="Could not load your servers"
      actions={
        <button type="button" onClick={onRetry} className={buttonPrimary}>
          Try again
        </button>
      }
    >
      {error}
    </MessagePanel>
  );
}

/** A server whose health is visible but that cannot be managed from here. */
export function WatchOnlyServer({ server }: { server: DashboardServer }) {
  const url = getVerifiedOpenServerUrl(server.dashboardOrigin);
  return (
    <MessagePanel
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
      This dashboard sees its health, but cannot change anything on it yet. Update VPSAgent on
      that server, or connect it again, to manage it from here.
    </MessagePanel>
  );
}
