import { Suspense, lazy, useEffect, useRef, useState } from "react";
import type {
  AppRecord,
  DeploymentRecord,
  GitCredentialRecord,
  HostGpuSupport,
  InspectResult,
} from "../api";
import { AppIcon } from "../components/AppIcon";
import { AppStatus } from "../components/AppStatus";
import { ArrowLeft, RefreshCw, Rocket, RotateCcw } from "../components/Icons";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { ALL_SERVERS, formatRoute, type AppSection } from "../server/routes";
import { ActionGate, useServerScope } from "../server/ServerScope";
import { useServers } from "../server/ServersProvider";
import type { WebhookSecret } from "./sections/AutoDeploySection";
import { DeploymentsSection } from "./sections/DeploymentsSection";
import { isAsleep } from "./asleep";
import { isReadyMade, shortImage } from "./ready-made";
import type { SectionProps } from "./types";
import type { AppAction, AppActions } from "./useAppActions";
import { useAppSection } from "./useAppSection";
import { formatFullTime } from "../format";

// Only the versions are needed at once; every other section is loaded when it is opened.
const loadRecovery = () => import("../components/AppRecoveryPanel");
const loadSettings = () => import("./sections/SettingsSection");
const loadSleep = () => import("./sections/SleepSection");
const loadAutoDeploy = () => import("./sections/AutoDeploySection");
const loadBackupDownload = () => import("./sections/BackupDownloadSection");
const loadPreviews = () => import("../components/AppPreviewsPanel");
const loadPairing = () => import("../components/T3PairingPanel");
const loadScreens = () => import("./sections/ScreensSection");
const loadFirstSteps = () => import("./sections/FirstStepsSection");
const loadLogs = () => import("./sections/LogsSection");
const loadTasks = () => import("./sections/TasksSection");
const loadDomain = () => import("./sections/DomainSection");
const loadEnv = () => import("./sections/EnvSection");
const loadHealth = () => import("./sections/HealthSection");

const AppRecoveryPanel = lazy(() => loadRecovery().then((m) => ({ default: m.AppRecoveryPanel })));
const SettingsSection = lazy(() => loadSettings().then((m) => ({ default: m.SettingsSection })));
const SleepSection = lazy(() => loadSleep().then((m) => ({ default: m.SleepSection })));
const AutoDeploySection = lazy(() =>
  loadAutoDeploy().then((m) => ({ default: m.AutoDeploySection })),
);
const BackupDownloadSection = lazy(() =>
  loadBackupDownload().then((m) => ({ default: m.BackupDownloadSection })),
);
const AppPreviewsPanel = lazy(() => loadPreviews().then((m) => ({ default: m.AppPreviewsPanel })));
const ScreensSection = lazy(() => loadScreens().then((m) => ({ default: m.ScreensSection })));
const T3PairingPanel = lazy(() => loadPairing().then((m) => ({ default: m.T3PairingPanel })));
const FirstStepsSection = lazy(() =>
  loadFirstSteps().then((m) => ({ default: m.FirstStepsSection })),
);
const LogsSection = lazy(() => loadLogs().then((m) => ({ default: m.LogsSection })));
const TasksSection = lazy(() => loadTasks().then((m) => ({ default: m.TasksSection })));
const DomainSection = lazy(() => loadDomain().then((m) => ({ default: m.DomainSection })));
const EnvSection = lazy(() => loadEnv().then((m) => ({ default: m.EnvSection })));
const HealthSection = lazy(() => loadHealth().then((m) => ({ default: m.HealthSection })));

/** Sections that first load data. Their code is fetched meanwhile instead of afterwards. */
const CODE_OF_SECTION: Partial<Record<AppSection, () => Promise<unknown>>> = {
  env: loadEnv,
  security: loadHealth,
};

const sectionFallback = (
  <div className="space-y-2.5" aria-busy="true">
    <div className="h-4 w-48 rounded skeleton-bar" />
    <div className="h-16 w-full rounded-lg skeleton-bar" />
  </div>
);

interface AppDetailProps extends SectionProps {
  app: AppRecord;
  section: AppSection;
  appsBaseDomain: string | null;
  gpu: HostGpuSupport | null;
  gitCredentials: GitCredentialRecord[];
  actions: AppActions;
  /** The deployment being followed, if it belongs to this app. */
  tracked: DeploymentRecord | null;
  onInspectSync: (inspect: InspectResult) => void;
}

/** One app's page. Use with `key={app.slug}`. */
export function AppDetail({
  app,
  section,
  appsBaseDomain,
  gpu,
  gitCredentials,
  actions,
  tracked,
  onInspectSync,
  ...common
}: AppDetailProps) {
  const { server, nav, reachable } = useServerScope();
  const { several } = useServers();
  const { onRefresh, setError, setNotice } = common;
  const data = useAppSection({ slug: app.slug, section, onInspectSync, setError });
  const [webhookSecret, setWebhookSecret] = useState<WebhookSecret | null>(null);
  const isBusy = actions.busySlug === app.slug;
  const asleep = isAsleep(app);

  // Update the list whenever the followed deployment reaches another step.
  const { refreshDeployments, invalidate } = data;
  const trackedStep = tracked ? `${tracked.id}:${tracked.status}` : null;
  const lastStepRef = useRef(trackedStep);
  useEffect(() => {
    if (lastStepRef.current === trackedStep) return;
    lastStepRef.current = trackedStep;
    if (trackedStep && section === "deployments") void refreshDeployments();
  }, [trackedStep, section, refreshDeployments]);

  const act = async (action: AppAction) => {
    invalidate();
    await actions.act(app, action);
  };
  const rollback = async () => {
    invalidate();
    if (await actions.rollback(app)) await refreshDeployments();
  };
  const rebuild = () => act("rebuild");

  const sections: Array<[AppSection, string]> = [["deployments", "Versions"]];
  if (isReadyMade(app)) sections.unshift(["start", "First steps"]);
  if (app.sourceType === "git" && !app.previewOfSlug) {
    sections.push(["previews", "Previews"]);
  }
  const hasScreens = app.runtimeOptions?.template === "t3-code";
  if (hasScreens) sections.push(["screens", "Screens"], ["pairing", "Pairing"]);
  sections.push(
    ["logs", "Logs"],
    ["tasks", "Tasks"],
    ["domain", "Address"],
    ["env", "Variables"],
    ["security", "Health"],
    ["settings", "Settings"],
  );

  useEffect(() => {
    // Opening the section tries again and shows it when this fails.
    CODE_OF_SECTION[section]?.().catch(() => {});
  }, [section]);

  // On a phone the row is wider than the screen: bring the open section into view.
  const sectionsRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const row = sectionsRef.current;
    const open = row?.querySelector<HTMLElement>("[aria-current]");
    if (!row || !open) return;
    const { left, width } = open.getBoundingClientRect();
    const middle = left - row.getBoundingClientRect().left + width / 2;
    row.scrollLeft += middle - row.clientWidth / 2;
  }, [section]);

  const showMessage = (message: string) => {
    setError(null);
    setNotice(message);
  };
  const showError = (message: string) => {
    setNotice(null);
    setError(message);
  };

  const renderSection = () => {
    if (data.loading) return sectionFallback;
    if (
      !reachable &&
      (!data.loaded || ["previews", "screens", "pairing", "tasks"].includes(section))
    ) {
      return (
        <p className="text-[13px] text-muted">
          You can see this again when {server.name} is reachable.
        </p>
      );
    }
    switch (section) {
      case "start":
        return isReadyMade(app) ? (
          <FirstStepsSection
            app={app}
            busy={isBusy}
            onUpdateStarted={actions.followUpdate}
            setError={setError}
            setNotice={setNotice}
          />
        ) : (
          <p className="text-[14px] text-muted">
            Only ready-made apps have first steps. Choose another page above.
          </p>
        );
      case "previews":
        return (
          <AppPreviewsPanel
            parentApp={app}
            appsBaseDomain={appsBaseDomain}
            onRefreshApps={onRefresh}
            onOpenApp={(slug) => nav.openApp(slug)}
            onMessage={showMessage}
            onError={showError}
          />
        );
      case "screens":
        return hasScreens ? (
          <ScreensSection app={app} />
        ) : (
          <p className="text-[14px] text-muted">
            Only T3 Code apps have agent screens. Choose another page above.
          </p>
        );
      case "pairing":
        return (
          <T3PairingPanel app={app} onError={showError} onClearError={() => setError(null)} />
        );
      case "deployments":
        return (
          <DeploymentsSection
            deployments={data.deployments}
            onReload={data.reload}
          />
        );
      case "logs":
        return <LogsSection app={app} />;
      case "tasks":
        return <TasksSection app={app} setError={setError} setNotice={setNotice} />;
      case "domain":
        return <DomainSection app={app} {...common} />;
      case "env":
        return (
          <EnvSection
            app={app}
            data={data}
            busy={isBusy}
            onRebuild={rebuild}
            setError={setError}
            setNotice={setNotice}
          />
        );
      case "security":
        return (
          <HealthSection app={app} data={data} setError={setError} setNotice={setNotice} />
        );
      case "settings":
        return (
          <div className="space-y-6">
            <SettingsSection
              app={app}
              gpu={gpu}
              gitCredentials={gitCredentials}
              busy={isBusy}
              onRebuild={rebuild}
              {...common}
            />
            <SleepSection app={app} {...common} />
            {app.sourceType === "git" && (
              <AutoDeploySection
                app={app}
                secret={webhookSecret}
                onSecret={setWebhookSecret}
                {...common}
              />
            )}
            {reachable && (
              <Suspense
                fallback={
                  <div className="surface-panel p-5 sm:p-6 text-[13px] text-muted">
                    Loading…
                  </div>
                }
              >
                <AppRecoveryPanel
                  slug={app.slug}
                  appStatus={app.status}
                  onError={setError}
                  onNotice={setNotice}
                  onRestored={onRefresh}
                />
              </Suspense>
            )}
            {server.isMain ? (
              <BackupDownloadSection app={app} setError={setError} setNotice={setNotice} />
            ) : (
              <p className="text-[13px] text-muted">
                Backup downloads are only available on the main server for now. Use
                recovery points above.
              </p>
            )}
          </div>
        );
    }
  };

  return (
    <div className="space-y-6">
      <a
        href={formatRoute({ scope: several ? ALL_SERVERS : server.id, page: "apps" })}
        className="btn-press inline-flex min-h-[40px] items-center gap-1.5 text-[14px] text-muted hover:text-fg"
      >
        <ArrowLeft className="h-4 w-4" />
        <span>All apps</span>
      </a>

      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4 min-w-0">
          <AppIcon slug={app.slug} size="xl" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-[24px] font-medium tracking-[-0.035em] text-fg leading-tight">
                {app.name}
              </h2>
              <AppStatus app={app} />
            </div>
            <p className="mt-1 text-[13px] text-muted truncate">
              <span>
                {app.detectedRuntime ??
                  (app.sourceType === "git" ? "GitHub" : "Docker")}
              </span>
              <span> &middot; </span>
              {app.domain ? (
                <a
                  href={`https://${app.domain}`}
                  target="_blank"
                  rel="noreferrer"
                  className="hover:text-fg hover:underline underline-offset-2"
                >
                  {app.domain}
                </a>
              ) : (
                "No public address"
              )}
            </p>
          </div>
        </div>
        <ActionGate>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => act("restart")}
              className={buttonSecondary}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Restart
            </button>
            {asleep && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => act("start")}
                className={buttonSecondary}
              >
                Wake up
              </button>
            )}
            {app.status === "running" || asleep ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => act("stop")}
                title={asleep ? "Stop it for good: visits no longer wake it" : undefined}
                className={buttonSecondary}
              >
                Stop
              </button>
            ) : (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => act("start")}
                className={buttonSecondary}
              >
                Start
              </button>
            )}
            <button
              type="button"
              disabled={isBusy}
              onClick={() => act("rebuild")}
              className={buttonPrimary}
            >
              <Rocket className="h-3.5 w-3.5" />
              Rebuild
            </button>
            {app.rollbackAvailable && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void rollback()}
                title={
                  app.previousCommitSha
                    ? `Go back to ${app.previousCommitSha.slice(0, 7)}`
                    : app.previousImage ?? "Go back to the version before"
                }
                className={buttonSecondary}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Go back a version
              </button>
            )}
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void actions.remove(app)}
              className={`${buttonGhost} hover:text-bad`}
            >
              Delete
            </button>
          </div>
        </ActionGate>
      </div>

      {app.previewOfSlug && (
        <div className="rounded-lg border border-line-strong bg-surface-2 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="text-[13px] text-muted">
            <span className="font-medium text-fg">Temporary preview</span>{" "}
            of{" "}
            <button
              type="button"
              onClick={() => nav.openApp(app.previewOfSlug!, "previews")}
              className="font-mono text-fg hover:underline cursor-pointer"
            >
              {app.previewOfSlug}
            </button>
            {app.previewBranch ? ` (${app.previewBranch})` : ""}
            {app.previewExpiresAt
              ? ` · auto-deletes ${formatFullTime(app.previewExpiresAt)}`
              : ""}
          </div>
          <ActionGate>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void actions.extendPreview(app)}
                className={buttonSecondary}
              >
                Keep 24 h longer
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void actions.promotePreview(app)}
                className={buttonPrimary}
              >
                Make it live
              </button>
            </div>
          </ActionGate>
        </div>
      )}

      <dl className="grid grid-cols-2 lg:grid-cols-4 gap-px overflow-hidden rounded-lg border border-line bg-line">
        {(
          [
            ["Short ID", <span key="slug" className="font-mono">{app.slug}</span>],
            [
              "Source",
              app.sourceType === "git"
                ? `${app.gitRepoUrl?.replace(/^https?:\/\/(www\.)?github\.com\//, "") ?? "GitHub"}${app.gitBranch ? ` · ${app.gitBranch}` : ""}`
                : app.image
                  ? shortImage(app.image)
                  : "Docker image",
            ],
            [
              "Made with",
              [app.detectedRuntime, `port ${app.internalPort}`].filter(Boolean).join(" · "),
            ],
            [
              "Limits",
              `${app.cpuLimit} CPU · ${app.memoryLimitMb} MB${
                app.runtimeOptions?.gpu ? " · NVIDIA GPU" : ""
              }${
                app.companions.length > 0
                  ? ` · with ${app.companions.map((c) => (c.type === "postgres" ? "database" : "fast storage")).join(" and ")}`
                  : ""
              }`,
            ],
          ] as Array<[string, React.ReactNode]>
        ).map(([label, value]) => (
          <div key={label} className="bg-surface px-4 py-3 min-w-0">
            <dt className="text-[13px] text-muted">{label}</dt>
            <dd className="mt-1 text-sm [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>

      <nav
        ref={sectionsRef}
        aria-label={`${app.name} sections`}
        className="flex gap-x-6 no-scrollbar overflow-x-auto border-b border-line"
      >
        {sections.map(([key, label]) => {
          const active = section === key;
          return (
            <a
              key={key}
              href={formatRoute({
                scope: server.id,
                page: "apps",
                app: { slug: app.slug, section: key },
              })}
              aria-current={active ? "page" : undefined}
              className={`btn-press inline-flex min-h-[44px] shrink-0 items-center border-b-2 text-[14px] font-medium ${
                active
                  ? "border-cpu text-fg"
                  : "border-transparent text-muted hover:text-fg"
              }`}
            >
              {label}
            </a>
          );
        })}
      </nav>

      {section === "logs" ? (
        // Changes nothing on the server, so reading and copying always work.
        <Suspense fallback={sectionFallback}>{renderSection()}</Suspense>
      ) : (
        <ActionGate>
          <div>
            <Suspense fallback={sectionFallback}>{renderSection()}</Suspense>
          </div>
        </ActionGate>
      )}
    </div>
  );
}
