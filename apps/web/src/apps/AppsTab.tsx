import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppRecord, GitCredentialRecord, InspectResult } from "../api";
import { ArrowRight } from "../components/Icons";
import { Notice } from "../components/Notice";
import { PageHeader, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import type { Route } from "../server/routes";
import { ActionGate, useServerScope } from "../server/ServerScope";
import { AppDetail } from "./AppDetail";
import { AppList, type AppFilter } from "./AppList";
import { CreateAppForm } from "./CreateAppForm";
import { TrackedDeploymentPanel } from "./TrackedDeploymentPanel";
import { useAppActions } from "./useAppActions";
import { useTrackedDeployment } from "./useTrackedDeployment";

interface AppsTabProps {
  route: Route;
  apps: AppRecord[];
  /** False until the list of apps has been loaded once. */
  appsLoaded: boolean;
  /** True while the first list is loading. */
  loading: boolean;
  hostname?: string;
  appsBaseDomain: string | null;
  gitCredentials: GitCredentialRecord[];
  onRefresh: () => Promise<void>;
  onInspectSync: (inspect: InspectResult) => void;
  onAppUpdated: (app: AppRecord) => void;
}

export function AppsTab({
  route,
  apps,
  appsLoaded,
  loading,
  hostname,
  appsBaseDomain,
  gitCredentials,
  onRefresh,
  onInspectSync,
  onAppUpdated,
}: AppsTabProps) {
  const { nav, reachable } = useServerScope();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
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

  const { tracked, track, trackById } = useTrackedDeployment({
    onRefresh,
    onFinished: (deployment, missingEnvKeys) => {
      const { slug, domain } = deployment;
      if (deployment.status !== "succeeded") {
        setError(deployment.error || `Deployment failed for ${slug}.`);
        return;
      }
      setNotice(
        domain
          ? `${slug} is live at https://${domain}`
          : `${slug} finished deploying and is running safely.`,
      );
      const view = viewRef.current;
      if (missingEnvKeys.length > 0 && (view === "" || view === slug)) {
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

  const renderBody = () => {
    if (openApp) {
      return (
        <AppDetail
          key={openApp.slug}
          app={openApp}
          section={route.app?.section ?? "deployments"}
          appsBaseDomain={appsBaseDomain}
          gitCredentials={gitCredentials}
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
        <div className="surface-panel px-6 py-12 text-center space-y-3">
          <p className="text-[16px] font-semibold text-fg">App not found</p>
          <p className="text-[13px] text-muted">
            There is no app called “{openSlug}” on this server. It may have been deleted.
          </p>
          <button type="button" onClick={closeForm} className={buttonSecondary}>
            Show all apps
          </button>
        </div>
      );
    }
    if (openSlug || !appsLoaded) {
      if (!loading && !appsLoaded) return null;
      return (
        <div aria-busy="true" aria-label="Loading apps" className="space-y-4">
          <div className="h-10 w-full max-w-[380px] rounded-[7px] skeleton-bar" />
          <div className="h-52 rounded-[12px] skeleton-bar" />
        </div>
      );
    }
    if (apps.length === 0) {
      return (
        <div className="surface-panel px-6 py-12 text-center space-y-3">
          <p className="text-[16px] font-semibold text-fg">No apps yet</p>
          <p className="text-[13px] text-muted max-w-md mx-auto">
            Deploy a GitHub repo or Docker image yourself, or create an access
            key so your AI agent can deploy for you.
          </p>
          {!formOpen && (
            <ActionGate>
              <button
                type="button"
                onClick={nav.newApp}
                className={`${buttonPrimary} mt-1`}
              >
                Deploy your first app
              </button>
            </ActionGate>
          )}
        </div>
      );
    }
    return <AppList apps={apps} filter={filter} onFilterChange={setFilter} />;
  };

  return (
    <div className="space-y-5">
      {!openSlug && (
        <PageHeader
          title={hostname ? `Apps on ${hostname}` : "Apps"}
          description={
            appsLoaded ? `${runningCount} of ${apps.length} running` : undefined
          }
          actions={
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => nav.go("monitor")}
                className="btn-press inline-flex items-center gap-1.5 text-[13px] text-muted hover:text-fg cursor-pointer"
              >
                <span>View usage</span>
                <ArrowRight className="h-4 w-4" />
              </button>
              {formOpen && (
                <button type="button" onClick={closeForm} className={buttonSecondary}>
                  Cancel
                </button>
              )}
            </div>
          }
        />
      )}

      <Notice tone="bad">{error}</Notice>
      <Notice tone="plain">{notice}</Notice>
      {tracked && (
        <TrackedDeploymentPanel deployment={tracked} onDismiss={() => track(null)} />
      )}
      <CreateAppForm
        open={formOpen}
        apps={apps}
        appsBaseDomain={appsBaseDomain}
        gitCredentials={gitCredentials}
        onClose={closeForm}
        onLaunched={(deployment) => {
          if (viewRef.current === "") nav.go("apps");
          if (deployment) track(deployment);
          setNotice(
            deployment
              ? `Deployment started for ${deployment.slug}. Watching build progress live.`
              : "App deployed.",
          );
          void onRefresh();
        }}
        setError={setError}
        setNotice={setNotice}
      />
      {renderBody()}
    </div>
  );
}
