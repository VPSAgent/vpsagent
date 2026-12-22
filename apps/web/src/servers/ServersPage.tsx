import { useEffect, useMemo, useState } from "react";
import type { FleetServerOverviewEntry } from "../api";
import { countApps } from "../all/app-counts";
import { entryServerId } from "../all/attention";
import { ExternalLink, Plus } from "../components/Icons";
import { Notice } from "../components/Notice";
import {
  PageHeader,
  buttonGhost,
  buttonPrimary,
  buttonSecondary,
} from "../components/PageHeader";
import { useMessages } from "../components/useMessages";
import { useAllApps, useJoinRequests, useLatestVersion } from "../data/AllServersProvider";
import { serverErrorMessage } from "../errors";
import { getVerifiedOpenServerUrl } from "../fleet-display";
import { formatRoute } from "../server/routes";
import type { DashboardServer } from "../server/server-list";
import { useMainApi, useServers } from "../server/ServersProvider";
import { PageFallback } from "../shell/PageFallback";
import { ServersNotLoaded } from "../shell/ServerStatus";
import { DisconnectServerDialog } from "./DisconnectServerDialog";
import { JoinRequestList } from "./JoinRequests";
import { RenameServerDialog } from "./RenameServerDialog";
import { describeServer, newestVersion } from "./server-facts";
import { ServerCard } from "./ServerCard";

const FRESH_MS = 5_000;

type OpenDialog = { kind: "rename" | "disconnect"; entry: FleetServerOverviewEntry };

/** All servers, and where they are added, renamed, paused and disconnected. */
export function ServersPage() {
  const api = useMainApi();
  const { servers, several, error, overview, refresh, refreshIfOlderThan } = useServers();
  const { data: apps } = useAllApps();
  const latest = useLatestVersion();
  const { refreshIfOlderThan: refreshJoinRequests } = useJoinRequests();
  const { setError, setNotice, view } = useMessages();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // The list may be old when you come back to this page.
  useEffect(() => {
    void refreshIfOlderThan(FRESH_MS);
    void refreshJoinRequests(FRESH_MS);
  }, [refreshIfOlderThan, refreshJoinRequests]);

  const cards = useMemo(
    () =>
      servers.flatMap((server) => {
        const entry = overview?.servers.find((e) => entryServerId(e) === server.id);
        return entry ? [{ entry, server }] : [];
      }),
    [overview, servers],
  );
  const newest = useMemo(
    () => newestVersion([latest, ...servers.map((s) => s.appVersion)]),
    [latest, servers],
  );
  const counts = useMemo(() => countApps(apps), [apps]);

  if (!overview) {
    return error ? (
      <ServersNotLoaded error={error} onRetry={() => void refresh()} />
    ) : (
      <PageFallback />
    );
  }

  const togglePause = async (server: DashboardServer, paused: boolean) => {
    setBusyId(server.id);
    setError(null);
    try {
      if (server.isMain) {
        await (paused ? api.resumeLocalPlacements() : api.pauseLocalPlacements());
      } else {
        await (paused ? api.resumeFleetMember(server.id) : api.pauseFleetMember(server.id));
      }
      await refresh();
      setNotice(
        paused
          ? `${server.name} can get new apps again.`
          : `New apps are paused on ${server.name}. Running apps were not touched.`,
      );
    } catch (err) {
      setError(serverErrorMessage(err, "Could not change this setting."));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div>
      {view}
      <PageHeader
        description="Every server you manage from this dashboard."
        actions={
          <a href="#add-server" className={buttonPrimary}>
            <Plus className="h-4 w-4" />
            Add server
          </a>
        }
      />
      {error && (
        <div className="mb-4">
          <Notice tone="warn">Could not refresh. You see what was last known. {error}</Notice>
        </div>
      )}
      <JoinRequestList onMessage={setNotice} />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {cards.map(({ entry, server }) => {
          const { paused, state } = describeServer(entry, server.connection);
          const ownUrl = getVerifiedOpenServerUrl(server.dashboardOrigin);
          return (
            <ServerCard
              key={server.id}
              entry={entry}
              server={server}
              apps={counts.get(server.id) ?? null}
              newestVersion={newest}
            >
              {server.connection !== "watch-only" ? (
                <a
                  href={formatRoute({ scope: server.id, page: "overview" })}
                  aria-label={`Open ${server.name}`}
                  className={buttonSecondary}
                >
                  Open
                </a>
              ) : (
                ownUrl && (
                  <a
                    href={ownUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`${buttonSecondary} max-sm:col-span-2`}
                  >
                    Its own dashboard
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )
              )}
              {!server.isMain && (
                <button
                  type="button"
                  aria-label={`Rename ${server.name}`}
                  onClick={() => setDialog({ kind: "rename", entry })}
                  className={buttonGhost}
                >
                  Rename
                </button>
              )}
              {several && entry.operationalState !== "quarantined" && (
                <button
                  type="button"
                  disabled={busyId !== null || state.label === "Not connected yet"}
                  aria-label={`${paused ? "Allow new apps on" : "Pause new apps on"} ${server.name}`}
                  onClick={() => void togglePause(server, paused)}
                  className={buttonGhost}
                >
                  {paused ? "Allow new apps" : "Pause new apps"}
                </button>
              )}
              {!server.isMain && (
                <button
                  type="button"
                  aria-label={`Disconnect ${server.name}`}
                  onClick={() => setDialog({ kind: "disconnect", entry })}
                  className={`${buttonGhost} hover:text-bad sm:ml-auto ${
                    server.connection === "watch-only" ? "max-sm:col-span-2" : ""
                  }`}
                >
                  Disconnect
                </button>
              )}
            </ServerCard>
          );
        })}
      </div>

      {dialog?.kind === "rename" && (
        <RenameServerDialog
          entry={dialog.entry}
          watchOnly={
            servers.find((s) => s.id === dialog.entry.serverId)?.connection === "watch-only"
          }
          onClose={() => setDialog(null)}
          onSaved={async () => {
            await refresh();
            setNotice("Saved.");
          }}
        />
      )}
      {dialog?.kind === "disconnect" && (
        <DisconnectServerDialog
          entry={dialog.entry}
          onClose={() => setDialog(null)}
          onDisconnected={async () => {
            await refresh();
            setNotice(`${dialog.entry.label} was disconnected. Its apps keep running.`);
          }}
        />
      )}
    </div>
  );
}
