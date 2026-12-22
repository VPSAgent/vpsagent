import { useEffect, useMemo, useState } from "react";
import { Plus, RefreshCw, Search, ShieldAlert } from "../components/Icons";
import { Notice } from "../components/Notice";
import { PageHeader, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { useSession } from "../data/SessionProvider";
import { sortFleetServersProblemsFirst } from "../fleet-display";
import { MAIN_SERVER_ID } from "../server/routes";
import { useServers } from "../server/ServersProvider";
import { ConnectServers } from "./ConnectServers";
import { FindRoom } from "./FindRoom";
import { OverloadProtection } from "./OverloadProtection";
import { ServerCard } from "./ServerCard";
import { ServerDetails } from "./ServerDetails";

type View = "all" | "find-room" | "connect";

function Tile({ label, value, tone = "text-fg" }: { label: string; value: string | number; tone?: string }) {
  return (
    <div className="surface-panel p-4">
      <p className="text-xs text-muted">{label}</p>
      <p
        className={`mt-1 tabular-nums ${tone} ${
          typeof value === "number" ? "text-2xl font-semibold" : "text-sm font-medium"
        }`}
      >
        {value}
      </p>
    </div>
  );
}

/** All servers at a glance, and where servers are added or removed. */
export function ServersTab() {
  const { session } = useSession();
  const { servers, several, loading, error, overview, refresh } = useServers();
  const [view, setView] = useState<View>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // The list may be old when you come back to this page.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const entries = useMemo(
    () => sortFleetServersProblemsFirst(overview?.servers ?? []),
    [overview],
  );
  const findServer = (entry: (typeof entries)[number]) =>
    servers.find((s) => s.id === (entry.isLocal ? MAIN_SERVER_ID : entry.serverId)) ?? null;

  const blocked = entries.filter((s) => s.operationalState === "quarantined").length;
  const attention = entries.filter(
    (s) => s.operationalState !== "active" || s.pressureWarnings.length > 0,
  ).length;
  const mainServer = servers.find((s) => s.isMain);

  const refreshNow = async () => {
    setRefreshing(true);
    await refresh();
    setRefreshing(false);
  };

  const views: Array<[View, string]> = [
    ["all", `All servers (${entries.length})`],
    ["find-room", "Find room"],
    ["connect", "Connect servers"],
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Servers"
        description="Health and room for new apps on each of your servers."
        actions={
          <>
            <button
              type="button"
              onClick={() => void refreshNow()}
              disabled={refreshing}
              className={buttonSecondary}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setView("find-room")}
              className={buttonSecondary}
            >
              <Search className="h-3.5 w-3.5" />
              Find room
            </button>
            <button type="button" onClick={() => setView("connect")} className={buttonPrimary}>
              <Plus className="h-3.5 w-3.5" />
              Add server
            </button>
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-2 border-b border-line pb-3">
        {views.map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={view === id}
            onClick={() => setView(id)}
            className={`btn-press rounded-[7px] border px-3 py-1.5 text-[13px] font-medium cursor-pointer ${
              view === id
                ? "bg-surface-2 text-fg border-line-strong"
                : "border-transparent text-muted hover:text-fg hover:bg-surface"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <Notice tone="bad">{error}</Notice>
      {blocked > 0 && (
        <div className="rounded-[10px] border border-bad-line bg-bad-soft px-4 py-3.5 flex items-start gap-3">
          <ShieldAlert className="h-5 w-5 text-bad shrink-0 mt-0.5" />
          <div className="text-sm">
            <p className="font-semibold text-bad">
              {blocked} {blocked === 1 ? "server is" : "servers are"} blocked for safety
            </p>
            <p className="mt-0.5 text-fg-2">
              Two servers used the same identity, for example after copying a server. Check
              which one is real and connect it again.
            </p>
          </div>
        </div>
      )}

      {view === "all" &&
        (loading ? (
          <div className="surface-panel p-6 text-sm text-muted">Loading your servers…</div>
        ) : (
          <div className="space-y-5">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <Tile label="Total servers" value={entries.length} />
              <Tile label="Healthy" value={entries.length - attention} tone="text-ok" />
              <Tile
                label="Needs attention"
                value={attention}
                tone={attention > 0 ? "text-warn" : undefined}
              />
              <Tile
                label="This server"
                value={
                  session.managedBy
                    ? "Managed by another"
                    : overview?.hubEnabled
                      ? "Main server"
                      : "Single server"
                }
              />
            </div>

            <div className="grid gap-3">
              {entries.map((entry) => {
                const selected = selectedId === entry.serverId;
                return (
                  <div key={entry.serverId} className="space-y-3 min-w-0">
                    <ServerCard
                      entry={entry}
                      server={findServer(entry)}
                      several={several}
                      selected={selected}
                      onToggleDetails={() => setSelectedId(selected ? null : entry.serverId)}
                    />
                    {selected && (
                      <ServerDetails
                        entry={entry}
                        server={findServer(entry)}
                        several={several}
                        onChanged={refresh}
                        onDisconnected={() => setSelectedId(null)}
                      />
                    )}
                  </div>
                );
              })}
            </div>

            <OverloadProtection serverName={several ? (mainServer?.name ?? null) : null} />
          </div>
        ))}
      {view === "find-room" && <FindRoom />}
      {view === "connect" && <ConnectServers onChanged={refresh} />}
    </div>
  );
}
