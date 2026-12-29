import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppRecord, GitCredentialRecord, HostGpuSupport, InspectResult } from "../api";
import { EmptyState } from "../components/EmptyState";
import { ArrowRight } from "../components/Icons";
import { PageHeader, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { useMessages } from "../components/useMessages";
import { ALL_SERVERS, formatRoute, type Route } from "../server/routes";
import { ActionGate, useServerScope } from "../server/ServerScope";
import { useServers } from "../server/ServersProvider";
import { AppList, type AppFilter } from "./AppList";
import { TrackedDeploymentPanel } from "./TrackedDeploymentPanel";
import { useAppActions } from "./useAppActions";
import { useTrackedDeployment } from "./useTrackedDeployment";

const AppDetail = lazy(() => import("./AppDetail").then((m) => ({ default: m.AppDetail })));
const CreateAppForm = lazy(() =>
  import("./CreateAppForm").then((m) => ({ default: m.CreateAppForm })),
);

function AppsSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading" className="space-y-4">
      <div className="h-10 w-full max-w-[380px] rounded-[8px] skeleton-bar" />
      <div className="h-52 rounded-[12px] skeleton-bar" />
    </div>
  );
}

interface AppsTabProps {
  route: Route;
  apps: AppRecord[];
  /** False until the list of apps has been loaded once. */
  appsLoaded: boolean;
  /** True while the first list is loading. */
  loading: boolean;
  appsBaseDomain: string | null;
  gpu: HostGpuSupport | null;
  git: {
    credentials: GitCredentialRecord[];
    loaded: boolean;
    refresh: () => Promise<void>;
  };
  onRefresh: () => Promise<void>;
  onInspectSync: (inspect: InspectResult) => void;
  onAppUpdated: (app: AppRecord) => void;
}

export function AppsTab({
  route,
  apps,
  appsLoaded,
  loading,
  appsBaseDomain,
  gpu,
  git,
  onRefresh,
  onInspectSync,
  onAppUpdated,
}: AppsTabProps) {
  const { server, nav, reachable } = useServerScope();
  const { several } = useServers();
  const { setError, setNotice, view } = useMessages();
  const [filter, setFilter] = useState<AppFilter>({ query: "", status: "All" });

  const openSlug = route.app?.slug ?? null;
  const openApp = apps.find((a) => a.slug === openSlug) ?? null;

  // What is on screen when slow work ends: "" is the list, null means you left Apps.
  const viewRef = useRef<string | null>(null);
  useEffect(() => {
    viewRef.current = openSlug ?? "";
    return () => {
      viewRef.current = null;
    };
  }, [openSlug]);

  // A ready-made app that was just launched here: its first steps open when it runs.
  const firstStepsForRef = useRef<string | null>(null);

  const { tracked, track, trackById } = useTrackedDeployment({
    onRefresh,
    onFinished: (deployment, missingEnvKeys) => {
      const { slug, domain } = deployment;
      if (deployment.status !== "succeeded") {
        setError(deployment.error || `${slug} could not be started.`);
        return;
      }
      setNotice(
        domain
          ? `${slug} is live at https://${domain}`
          : `${slug} is running.`,
      );
      const view = viewRef.current;
      const showFirstSteps = firstStepsForRef.current === slug;
      if (showFirstSteps) firstStepsForRef.current = null;
      if (showFirstSteps && (view === "" || view === slug)) {
        nav.openApp(slug, "start");
      } else if (missingEnvKeys.length > 0 && (view === "" || view === slug)) {
        nav.openApp(slug, "env");
      }
    },
  });

  const actions = useAppActions({
    onRefresh,
    onAppUpdated,
    onRebuildStarted: (deployment) => {
      track(deployment);
      if (viewRef.current === deployment.slug) nav.openApp(deployment.slug);
    },
    onDeleted: (slug) => {
      if (viewRef.current === slug) nav.go("apps");
    },
    setError,
    setNotice,
  });

  const linkedDeploymentId = route.app?.deploymentId;
  useEffect(() => {
    if (linkedDeploymentId) void trackById(linkedDeploymentId);
  }, [linkedDeploymentId, trackById]);

  // An app that is not listed may be brand new: look once more before saying it is gone.
  const missingSlug = appsLoaded && openSlug && !openApp ? openSlug : null;
  const [checkedSlug, setCheckedSlug] = useState<string | null>(null);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  useEffect(() => {
    if (!missingSlug) {
      setCheckedSlug(null);
      return;
    }
    let cancelled = false;
    void (reachable ? onRefreshRef.current() : Promise.resolve()).finally(() => {
      if (!cancelled) setCheckedSlug(missingSlug);
    });
    return () => {
      cancelled = true;
    };
  }, [missingSlug, reachable]);

  const runningCount = useMemo(
    () => apps.filter((a) => a.status === "running").length,
    [apps],
  );

  const closeForm = useCallback(() => nav.go("apps"), [nav]);
  const formOpen = route.newApp === true;
  // Once opened the form stays, so nothing typed is lost by looking at something else.
  const [formUsed, setFormUsed] = useState(formOpen);
  if (formOpen && !formUsed) setFormUsed(true);

  const renderBody = () => {
    if (openApp) {
      return (
        <AppDetail
          key={openApp.slug}
          app={openApp}
          section={route.app?.section ?? "deployments"}
          appsBaseDomain={appsBaseDomain}
          gpu={gpu}
          gitCredentials={git.credentials}
          actions={actions}
          tracked={tracked?.slug === openApp.slug ? tracked : null}
          onInspectSync={onInspectSync}
          onRefresh={onRefresh}
          setError={setError}
          setNotice={setNotice}
        />
      );
    }
    if (openSlug && appsLoaded && checkedSlug === openSlug) {
      return (
        <EmptyState
          title="App not found"
          actions={
            <button type="button" onClick={closeForm} className={buttonSecondary}>
              Show all apps
            </button>
          }
        >
          There is no app called “{openSlug}” on {several ? server.name : "this server"}. It may
          have been deleted.
        </EmptyState>
      );
    }
    if (openSlug || !appsLoaded) {
      if (!loading && !appsLoaded) return null;
      return <AppsSkeleton />;
    }
    if (apps.length === 0) {
      return (
        <EmptyState
          title="No apps yet"
          actions={
            <ActionGate>
              <button type="button" onClick={nav.newApp} className={buttonPrimary}>
                Launch your first app
              </button>
              <a href="#access" className={buttonSecondary}>
                Connect your AI
              </a>
            </ActionGate>
          }
        >
          Launch one yourself, or connect your AI and ask it to do it.
        </EmptyState>
      );
    }
    return <AppList apps={apps} filter={filter} onFilterChange={setFilter} />;
  };

  return (
    <div className="space-y-5">
      {view}
      {formOpen && several && (
        <p className="surface-panel flex max-w-[860px] flex-wrap items-center justify-between gap-x-4 gap-y-1 border-info-line bg-info-soft px-4 py-2 text-[14px] text-fg-2 sm:sticky sm:top-3 sm:z-10 sm:bg-[#1c2331]">
          <span className="min-w-0 break-words">
            This app will run on{" "}
            <strong className="font-semibold text-fg">{server.name}</strong>
          </span>
          <a
            href={formatRoute({ scope: ALL_SERVERS, page: "apps", newApp: true })}
            className="link inline-flex min-h-[40px] items-center"
          >
            Choose another server
          </a>
        </p>
      )}
      {!openSlug && !formOpen && (
        <PageHeader
          description={
            appsLoaded && apps.length > 0
              ? `${runningCount} of ${apps.length} running`
              : undefined
          }
          actions={
            appsLoaded &&
            apps.length > 0 && (
              <button
                type="button"
                onClick={() => nav.go("monitor")}
                className="btn-press inline-flex min-h-[40px] items-center gap-1.5 text-[14px] text-muted hover:text-fg cursor-pointer"
              >
                What they use
                <ArrowRight className="h-4 w-4" />
              </button>
            )
          }
        />
      )}

      {tracked && (
        <TrackedDeploymentPanel deployment={tracked} onClose={() => track(null)} />
      )}
      <Suspense fallback={<AppsSkeleton />}>
      {formUsed && (
      <CreateAppForm
        open={formOpen}
        apps={apps}
        appsBaseDomain={appsBaseDomain}
        gpu={gpu}
        git={git}
        onClose={closeForm}
        onLaunched={(deployment, readyMade) => {
          firstStepsForRef.current = readyMade && deployment ? deployment.slug : null;
          if (viewRef.current === "") nav.go("apps");
          if (deployment) track(deployment);
          setNotice(
            deployment
              ? readyMade
                ? `${deployment.slug} is being downloaded and started. Its first steps open here when it runs.`
                : `${deployment.slug} is being built. You can follow it here.`
              : "The app is running.",
          );
          void onRefresh();
        }}
        setError={setError}
        setNotice={setNotice}
      />
      )}
      {!formOpen && renderBody()}
      </Suspense>
    </div>
  );
}
