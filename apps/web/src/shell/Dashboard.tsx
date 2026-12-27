import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { ConfirmProvider } from "../components/ConfirmDialog";
import { ErrorBoundary } from "../components/ErrorBoundary";
import {
  useAllApps,
  useAllApprovals,
  useJoinRequests,
  useMainServerLink,
  usePendingApprovals,
} from "../data/AllServersProvider";
import { useSession } from "../data/SessionProvider";
import { navigate, useRoute } from "../server/router";
import {
  ALL_SERVERS,
  MAIN_SERVER_ID,
  formatRoute,
  isServerPage,
  settleRoute,
  type Route,
} from "../server/routes";
import { MAIN_SERVER_NAME, type DashboardServer } from "../server/server-list";
import { useServers } from "../server/ServersProvider";
import { hasWebAddress } from "../servers/web-address";
import { forViewers } from "../streamer/mode";
import { MainLinkBanner, ManagedServerBanner } from "./ManagedServer";
import { JoinRequestBanner } from "../servers/JoinRequests";
import { PageFallback } from "./PageFallback";
import {
  AccessPage,
  AddServerPage,
  AllApprovalsPage,
  AllAppsPage,
  ChooseServerPage,
  DocsPage,
  HomePage,
  JoinMainServerPage,
  ServersPage,
  SharedSettingsPage,
  pageTitle,
} from "./pages";
import { BrokenPage, ServersNotLoaded, UnknownServer, WatchOnlyServer } from "./ServerStatus";
import { ServerWorkspace } from "./ServerWorkspace";
import { ServerTabs } from "./ServerTabs";
import { MobileMenu, QuickNav, Sidebar, type ServerSummary } from "./Sidebar";
import { AddServerLink, NewAppLink, RefreshButton, TopBar, type MenuButtonProps } from "./TopBar";

/** Used until the list of servers is loaded, so the main server's pages open at once. */
const MAIN_SERVER: DashboardServer = {
  id: MAIN_SERVER_ID,
  name: MAIN_SERVER_NAME,
  isMain: true,
  connection: "connected",
  managed: true,
  hostAdminEnabled: null,
  appVersion: null,
  lastContactAgeSeconds: null,
  dashboardOrigin: null,
};

/** The page to show, moved to where it lives now. Also corrects the address bar. */
function useSettledRoute(): Route {
  const raw = useRoute();
  const { several, overview } = useServers();
  const route = useMemo(
    () =>
      settleRoute(
        raw ?? { scope: several ? ALL_SERVERS : MAIN_SERVER_ID, page: "overview" },
        several,
      ),
    [raw, several],
  );
  const known = overview !== null;
  useEffect(() => {
    if (known) navigate(route, { replace: true });
  }, [known, route]);
  return route;
}

/** The signed-in dashboard: navigation around the pages of one server or of all. */
export function Dashboard() {
  const route = useSettledRoute();
  const { session } = useSession();
  const { servers, several, loading, error, refresh } = useServers();
  const pendingEverywhere = usePendingApprovals();
  const [menuOpen, setMenuOpen] = useState(false);
  const [summary, setSummary] = useState<ServerSummary | null>(null);
  const openMenu = useCallback(() => setMenuOpen(true), []);

  // The last opened server stays loaded, so going back to it is instant.
  const onServerPage = route.scope !== ALL_SERVERS && isServerPage(route.page);
  const [lastServerId, setLastServerId] = useState<string | null>(
    onServerPage ? route.scope : null,
  );
  if (onServerPage && route.scope !== lastServerId) setLastServerId(route.scope);
  const serverId = onServerPage
    ? route.scope
    : (lastServerId ?? (several ? null : MAIN_SERVER_ID));
  const server =
    servers.find((s) => s.id === serverId) ??
    (serverId === MAIN_SERVER_ID ? MAIN_SERVER : null);

  const address = formatRoute(route);
  const { link: mainLink } = useMainServerLink();
  const title =
    route.serversView === "join" && mainLink
      ? "Main server connection"
      : several && onServerPage && !server
        ? "Server not found"
        : pageTitle(route);
  const pageServer = onServerPage && several ? server : null;
  useEffect(() => {
    document.title = forViewers(
      `${title}${pageServer ? ` · ${pageServer.name}` : ""} · VPSAgent`,
    );
  }, [title, pageServer]);

  const currentSummary = summary?.serverId === serverId ? summary : null;
  const pendingApprovals = several
    ? pendingEverywhere
    : (currentSummary?.pendingApprovals ?? 0);
  const nav = {
    route,
    servers,
    several,
    server: onServerPage ? server : null,
    summary: onServerPage || !several ? currentSummary : null,
    pendingApprovals,
    aiReady: hasWebAddress(session.setup),
  };
  const menu: MenuButtonProps = {
    open: menuOpen,
    onOpen: openMenu,
    marked: pendingApprovals > 0,
  };
  const canOpen = server !== null && server.connection !== "watch-only";
  // An open app has tabs of its own, so there the server is only named above the title.
  const insideApps = Boolean(route.app || route.newApp);
  const heading = {
    title: pageServer && !insideApps ? pageServer.name : title,
    server: insideApps ? pageServer : null,
  };
  const tabs =
    pageServer && canOpen && !insideApps ? (
      <ServerTabs
        server={pageServer}
        route={route}
        updateLabel={currentSummary?.updateLabel ?? null}
      />
    ) : (
      <QuickNav {...nav} />
    );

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
    <div className="min-h-screen bg-canvas text-fg lg:grid lg:grid-cols-[232px_minmax(0,1fr)]">
      <a href="#main-content" className="skip-link" onClick={skipToContent}>
        Skip to the page
      </a>
      <Sidebar {...nav} />
      <div className="lg:col-start-2 min-w-0">
        <div
          className="mx-auto w-full max-w-[1496px] pb-16"
          style={{ paddingInline: "var(--gutter)" }}
        >
          {session.managedBy && <ManagedServerBanner origin={session.managedBy.origin} />}
          {mainLink && !session.managedBy && route.serversView !== "join" && (
            <MainLinkBanner link={mainLink} overview={route.page === "overview"} />
          )}
          {route.page !== "servers" && <JoinRequestBanner overview={route.page === "overview"} />}
          {canOpen && (
            <ErrorBoundary
              key={server.id}
              resetKey={address}
              fallback={
                onServerPage && (
                  <>
                    <TopBar {...heading} menu={menu} />
                    {tabs}
                    <main id="main-content" tabIndex={-1} className="pt-6 outline-none">
                      <BrokenPage server={pageServer} />
                    </main>
                  </>
                )
              }
            >
              <ServerWorkspace
                server={server}
                route={route}
                visible={onServerPage}
                onSummary={setSummary}
                menu={menu}
                heading={heading}
                tabs={tabs}
              />
            </ErrorBoundary>
          )}
          {(!onServerPage || !canOpen) && (
            <>
              <TopBar {...heading} menu={menu}>
                {!onServerPage && <AllPagesActions route={route} />}
              </TopBar>
              {tabs}
              <main id="main-content" tabIndex={-1} className="min-w-0 pt-6 outline-none">
                <ErrorBoundary resetKey={address} fallback={<BrokenPage />}>
                  <Suspense fallback={<PageFallback />}>
                    {onServerPage ? (
                      renderWithoutServer()
                    ) : (
                      <ConfirmProvider>
                        <AllPages route={route} />
                      </ConfirmProvider>
                    )}
                  </Suspense>
                </ErrorBoundary>
              </main>
            </>
          )}
        </div>
      </div>
      {menuOpen && <MobileMenu {...nav} onClose={() => setMenuOpen(false)} />}
    </div>
  );
}

/** The address after `#` is the page itself, so jumping has to be done by hand. */
function skipToContent(e: React.MouseEvent) {
  e.preventDefault();
  document.getElementById("main-content")?.focus();
}

/** Pages that are not about one server. */
function AllPages({ route }: { route: Route }) {
  switch (route.page) {
    case "overview":
      return <HomePage />;
    case "apps":
      return route.newApp ? <ChooseServerPage /> : <AllAppsPage />;
    case "approvals":
      return <AllApprovalsPage />;
    case "keys":
      return <SharedSettingsPage section={route.settings} />;
    case "docs":
      return <DocsPage guideSlug={route.doc?.guide} section={route.doc?.section} />;
    case "servers":
      if (route.serversView === "add") return <AddServerPage requestId={route.joinRequest ?? null} />;
      return route.serversView === "join" ? <JoinMainServerPage /> : <ServersPage />;
    default:
      return <AccessPage />;
  }
}

function AllPagesActions({ route }: { route: Route }) {
  const { refresh: refreshServers } = useServers();
  const { refresh: refreshApps } = useAllApps(false);
  const { refresh: refreshApprovals } = useAllApprovals();
  const { refresh: refreshJoinRequests } = useJoinRequests();
  const { keys } = useSession();
  const [busy, setBusy] = useState(false);

  const loaders: Partial<Record<Route["page"], Array<() => Promise<void>>>> = {
    overview: [refreshServers, refreshApps, refreshApprovals],
    apps: [refreshServers, refreshApps],
    approvals: [refreshServers, refreshApprovals],
    servers: [refreshServers, refreshJoinRequests],
    access: [keys.refresh],
  };
  const load = route.newApp || route.serversView ? undefined : loaders[route.page];
  return (
    <>
      {load && (
        <RefreshButton
          loading={busy}
          onClick={() => {
            setBusy(true);
            void Promise.allSettled(load.map((task) => task())).finally(() => setBusy(false));
          }}
        />
      )}
      {(route.page === "overview" || route.page === "apps") && !route.newApp && (
        <NewAppLink scope={ALL_SERVERS} />
      )}
      {route.page === "servers" && !route.serversView && <AddServerLink />}
    </>
  );
}
