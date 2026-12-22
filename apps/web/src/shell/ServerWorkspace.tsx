import { Suspense, useCallback, useEffect, useState } from "react";
import { ConfirmProvider } from "../components/ConfirmDialog";
import { Notice } from "../components/Notice";
import { buttonSecondary } from "../components/PageHeader";
import { useSession } from "../data/SessionProvider";
import { useApprovals } from "../data/useApprovals";
import { useOverview } from "../data/useOverview";
import { useActivity, useGitCredentials, useUpdateStatus } from "../data/useServerExtras";
import {
  loadResourceDisplayMode,
  saveResourceDisplayMode,
  type ResourceDisplayMode,
} from "../resource-display";
import { formatRoute, type Route } from "../server/routes";
import { ServerScope, useServerScope } from "../server/ServerScope";
import type { DashboardServer } from "../server/server-list";
import { useServers } from "../server/ServersProvider";
import { PageFallback } from "./PageFallback";
import {
  ActivityTab,
  ApprovalsTab,
  AppsTab,
  MonitorTab,
  OverviewTab,
  SettingsTab,
  pageTitle,
} from "./pages";
import { OfflineBanner } from "./ServerStatus";
import type { ServerSummary } from "./Sidebar";
import { NewAppLink, RefreshButton, TopBar, type MenuButtonProps } from "./TopBar";

interface ServerWorkspaceProps {
  server: DashboardServer;
  route: Route;
  /** False while a page about all servers is open. The data is kept meanwhile. */
  visible: boolean;
  onSummary: (summary: ServerSummary) => void;
  menu: MenuButtonProps;
  /** The tablet page tabs, shown between the title and the page. */
  quickNav: React.ReactNode;
}

/** All pages of one server and the data they share. Use below a `key={server.id}`. */
export function ServerWorkspace(props: ServerWorkspaceProps) {
  const { several } = useServers();
  return (
    <ServerScope server={props.server}>
      <ConfirmProvider serverName={several ? props.server.name : null}>
        <WorkspacePages {...props} />
      </ConfirmProvider>
    </ServerScope>
  );
}

function WorkspacePages({
  route,
  visible,
  onSummary,
  menu,
  quickNav,
}: ServerWorkspaceProps) {
  const { server, reachable } = useServerScope();
  const { several } = useServers();
  const { session, refreshSession, keys } = useSession();
  const page = visible ? route.page : null;

  const [resourceDisplay, setResourceDisplay] = useState<ResourceDisplayMode>(
    loadResourceDisplayMode,
  );
  const changeResourceDisplay = useCallback((mode: ResourceDisplayMode) => {
    setResourceDisplay(mode);
    saveResourceDisplayMode(mode);
  }, []);

  const main = useOverview({
    live: page === "overview" && resourceDisplay === "chart",
    showApps: page === "apps",
  });
  const { overview, refresh: refreshOverview } = main;
  const ready = !main.loading;
  const activity = useActivity({
    ready,
    visible: page === "activity",
  });
  const approvals = useApprovals({
    visible: page === "approvals",
    onPendingCount: main.setPendingApprovals,
  });
  const git = useGitCredentials({ needed: page === "apps" || page === "keys" });
  const update = useUpdateStatus({ ready });

  // The setup of the main server comes with the sign-in check and is always current.
  const setup = server.isMain ? session.setup : (overview?.setup ?? null);
  const hostname = overview?.metrics.hostname;
  const pendingApprovals = overview?.pendingApprovals ?? 0;
  const updateLabel =
    update.status?.updateAvailable && update.status.canUpdate
      ? (update.status.latestReleaseTag ?? "New version")
      : null;

  useEffect(() => {
    onSummary({
      serverId: server.id,
      // The menu is shared by all servers, so only plain values may get there.
      hostname: typeof hostname === "string" ? hostname : null,
      pendingApprovals: typeof pendingApprovals === "number" ? pendingApprovals : 0,
      updateLabel: typeof updateLabel === "string" ? updateLabel : null,
    });
  }, [onSummary, server.id, hostname, pendingApprovals, updateLabel]);

  const { reportActiveCount, loaded: keysLoaded, refresh: refreshKeys } = keys;
  const activeKeys = server.isMain ? overview?.activeMcpTokens : undefined;
  useEffect(() => {
    if (activeKeys !== undefined && !keysLoaded) reportActiveCount(activeKeys);
  }, [activeKeys, keysLoaded, reportActiveCount]);

  const { refresh: refreshGit } = git;
  const refreshSettings = useCallback(async () => {
    await Promise.allSettled([
      refreshOverview(),
      refreshGit(),
      ...(server.isMain ? [refreshSession(), refreshKeys()] : []),
    ]);
  }, [refreshOverview, refreshGit, refreshSession, refreshKeys, server.isMain]);

  const refreshPage = () => {
    if (page === "overview") {
      void refreshOverview();
      void activity.refresh();
    } else if (page === "apps") void refreshOverview();
    else if (page === "approvals") void approvals.refresh();
    else if (page === "activity") void activity.refresh();
    else void refreshSettings();
  };

  if (!page) return null;

  const pageError =
    page === "approvals"
      ? approvals.error
      : page === "activity"
        ? activity.error
        : page === "monitor"
          ? null
          : main.error;
  // While the server is away: is there anything saved to show on this page?
  const hasSavedData =
    page === "overview"
      ? overview !== null
      : page === "apps"
        ? main.appsLoaded
        : page === "approvals"
          ? approvals.approvals.length > 0
          : page === "activity" && activity.events.length > 0;
  const renderPage = () => {
    switch (page) {
      case "overview":
        if (!reachable && !overview && main.appsLoaded) {
          return (
            <p className="pt-6 text-[14px] text-muted">
              Its list of apps was saved.{" "}
              <a href={formatRoute({ scope: server.id, page: "apps" })} className="link">
                Show {main.apps.length === 1 ? "1 app" : `${main.apps.length} apps`}
              </a>
            </p>
          );
        }
        return (
          <OverviewTab
            data={overview}
            loading={main.loading}
            resourceDisplay={resourceDisplay}
            resourceHistory={main.resourceHistory}
            recentEvents={activity.events}
            onRefresh={refreshOverview}
          />
        );
      case "monitor":
        return <MonitorTab />;
      case "apps":
        return (
          <AppsTab
            route={route}
            apps={main.apps}
            appsLoaded={main.appsLoaded}
            loading={main.loading}
            appsBaseDomain={setup?.appsBaseDomain ?? null}
            git={git}
            onRefresh={refreshOverview}
            onInspectSync={main.syncInspect}
            onAppUpdated={main.updateApp}
          />
        );
      case "approvals":
        return (
          <ApprovalsTab
            approvals={approvals.approvals}
            onRefresh={approvals.refresh}
            onApprovalDecided={approvals.applyDecision}
          />
        );
      case "activity":
        return <ActivityTab events={activity.events} onSearchAudit={activity.refresh} />;
      case "keys":
        return (
          <SettingsTab
            section={route.settings}
            hostname={hostname}
            appsBaseDomain={setup?.appsBaseDomain ?? null}
            overviewLoaded={overview !== null}
            gitCredentials={git.credentials}
            update={update}
            resourceDisplay={resourceDisplay}
            onResourceDisplayChange={changeResourceDisplay}
            onRefresh={refreshSettings}
          />
        );
      default:
        return null;
    }
  };

  return (
    <>
      <TopBar
        title={pageTitle(route)}
        server={several ? server : null}
        menu={menu}
      >
        {page !== "monitor" && (
          <RefreshButton
            loading={main.loading}
            disabled={!reachable}
            onClick={refreshPage}
          />
        )}
        {(page === "overview" || page === "apps") && !route.newApp && (
          <NewAppLink scope={server.id} disabled={!reachable} />
        )}
      </TopBar>
      {quickNav}
      <main id="main-content" tabIndex={-1} className="min-w-0 outline-none">
        {!reachable && (
          <OfflineBanner server={server} hasData={hasSavedData} />
        )}
        {reachable && pageError && (
          <div className="mt-5">
            <Notice tone="warn">
              <span className="flex flex-wrap items-center justify-between gap-3">
                <span className="min-w-0 break-words">
                  <strong className="font-semibold">Could not refresh this page.</strong>{" "}
                  {pageError}
                </span>
                <button type="button" onClick={refreshPage} className={buttonSecondary}>
                  Try again
                </button>
              </span>
            </Notice>
          </div>
        )}
        <div className={page === "overview" ? "" : "pt-6"}>
          <Suspense fallback={<PageFallback />}>{renderPage()}</Suspense>
        </div>
      </main>
    </>
  );
}
