import { Suspense, useCallback, useEffect, useState } from "react";
import { useSession } from "../data/SessionProvider";
import { MAIN_SERVER_ID, isServerPage } from "../server/routes";
import { useRoute } from "../server/router";
import { useServers } from "../server/ServersProvider";
import type { DashboardServer } from "../server/server-list";
import { ManagedServerBanner } from "./ManagedServer";
import { PageFallback } from "./PageFallback";
import { AccessTab, PAGES, PAGE_ORDER, ServersTab } from "./pages";
import { ServersNotLoaded, UnknownServer, WatchOnlyServer } from "./ServerStatus";
import { ServerWorkspace } from "./ServerWorkspace";
import { MobileMenu, QuickNav, Sidebar, type ServerSummary } from "./Sidebar";
import { RefreshButton, TopBar } from "./TopBar";

/** Used until the list of servers is loaded, so the main server's pages open at once. */
const MAIN_SERVER: DashboardServer = {
  id: MAIN_SERVER_ID,
  name: "Main server",
  isMain: true,
  connection: "connected",
  managed: true,
  hostAdminEnabled: null,
  appVersion: null,
  lastContactAgeSeconds: null,
  dashboardOrigin: null,
};

/** The signed-in dashboard: navigation around the pages of one server or of all. */
export function Dashboard() {
  const route = useRoute();
  const { session, keys } = useSession();
  const { servers, several, loading, error, refresh } = useServers();
  const [menuOpen, setMenuOpen] = useState(false);
  const [summary, setSummary] = useState<ServerSummary | null>(null);
  const openMenu = useCallback(() => setMenuOpen(true), []);

  // Pages about all servers keep the last server, so its links and data stay around.
  const onServerPage = isServerPage(route.page);
  const [serverId, setServerId] = useState(onServerPage ? route.scope : MAIN_SERVER_ID);
  if (onServerPage && route.scope !== serverId) setServerId(route.scope);
  const currentId = onServerPage ? route.scope : serverId;
  const server =
    servers.find((s) => s.id === currentId) ??
    (currentId === MAIN_SERVER_ID ? MAIN_SERVER : null);

  // On the main server its overview brings the number of active keys along.
  const { loaded: keysLoaded, refresh: refreshKeys } = keys;
  const needsKeyCount = !keysLoaded && currentId !== MAIN_SERVER_ID;
  useEffect(() => {
    if (needsKeyCount) refreshKeys().catch(() => {});
  }, [needsKeyCount, refreshKeys]);

  const nav = {
    route,
    servers,
    several,
    server,
    serverId: currentId,
    summary: summary?.serverId === currentId ? summary : null,
  };
  const quickNav = <QuickNav {...nav} pages={PAGE_ORDER} />;
  const canOpen = server !== null && server.connection !== "watch-only";

  const renderWithoutServer = () => {
    if (server) return <WatchOnlyServer server={server} />;
    if (loading) return <PageFallback />;
    // Without a list we cannot know whether the server is gone.
    if (servers.length === 0 && error) {
      return <ServersNotLoaded error={error} onRetry={() => void refresh()} />;
    }
    return <UnknownServer />;
  };

  return (
    <div className="min-h-screen bg-canvas text-fg lg:grid lg:grid-cols-[224px_minmax(0,1fr)]">
      <Sidebar {...nav} />
      <div className="lg:col-start-2 min-w-0">
        <div
          className="mx-auto w-full max-w-[1496px] pb-12"
          style={{ paddingInline: "var(--gutter)" }}
        >
          {session.managedBy && <ManagedServerBanner origin={session.managedBy.origin} />}
          {canOpen && (
            <ServerWorkspace
              key={server.id}
              server={server}
              route={route}
              visible={onServerPage}
              onSummary={setSummary}
              menuOpen={menuOpen}
              onOpenMenu={openMenu}
              quickNav={quickNav}
            />
          )}
          {(!onServerPage || !canOpen) && (
            <>
              <TopBar
                title={PAGES[route.page].label}
                server={onServerPage && several ? server : null}
                menuOpen={menuOpen}
                onOpenMenu={openMenu}
              >
                {route.page === "access" && (
                  <RefreshKeysButton refresh={keys.refresh} />
                )}
              </TopBar>
              {quickNav}
              <main className="min-w-0 pt-6">
                <Suspense fallback={<PageFallback />}>
                  {onServerPage ? (
                    renderWithoutServer()
                  ) : route.page === "servers" ? (
                    <ServersTab />
                  ) : (
                    <AccessTab />
                  )}
                </Suspense>
              </main>
            </>
          )}
        </div>
      </div>
      {menuOpen && <MobileMenu {...nav} onClose={() => setMenuOpen(false)} />}
    </div>
  );
}

function RefreshKeysButton({ refresh }: { refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <RefreshButton
      loading={busy}
      onClick={() => {
        setBusy(true);
        void refresh()
          .catch(() => {})
          .finally(() => setBusy(false));
      }}
    />
  );
}
