import { Suspense, lazy, useCallback, useEffect, useState, type ReactNode } from "react";
import type { GitCredentialRecord } from "../api";
import {
  Bell,
  DatabaseBackup,
  Github,
  Globe,
  KeyRound,
  RefreshCw,
  Settings2,
  UserRound,
  type IconComponent,
} from "../components/Icons";
import { Notice } from "../components/Notice";
import { useSession } from "../data/SessionProvider";
import type { ResourceDisplayMode } from "../resource-display";
import { formatRoute, type SettingsSection } from "../server/routes";
import { ActionGate, useServerScope } from "../server/ServerScope";
import { useServers } from "../server/ServersProvider";
import { AppsDomainForm } from "./AppsDomainForm";
import { ResourceDisplayCard } from "./ResourceDisplayCard";
import { RestartServerCard } from "./RestartServerCard";
import type { UpdateState } from "./UpdatesPane";

const NetworkPane = lazy(() =>
  import("./NetworkPane").then((m) => ({ default: m.NetworkPane })),
);
const GithubPane = lazy(() =>
  import("./GithubPane").then((m) => ({ default: m.GithubPane })),
);
const AlertsPane = lazy(() =>
  import("./AlertsPane").then((m) => ({ default: m.AlertsPane })),
);
const BackupsPane = lazy(() =>
  import("./BackupsPane").then((m) => ({ default: m.BackupsPane })),
);
const AccountPane = lazy(() =>
  import("./AccountPane").then((m) => ({ default: m.AccountPane })),
);
const UpdatesPane = lazy(() =>
  import("./UpdatesPane").then((m) => ({ default: m.UpdatesPane })),
);

interface PaneInfo {
  id: SettingsSection;
  label: string;
  icon: IconComponent;
  /** Set for things that exist once, on the main server. */
  mainOnly?: boolean;
}

const PANES: PaneInfo[] = [
  { id: "general", label: "General", icon: Settings2 },
  { id: "access", label: "AI access", icon: KeyRound, mainOnly: true },
  { id: "network", label: "Network", icon: Globe },
  { id: "github", label: "GitHub", icon: Github },
  { id: "alerts", label: "Alerts", icon: Bell, mainOnly: true },
  { id: "backups", label: "Backups", icon: DatabaseBackup },
  { id: "account", label: "Account", icon: UserRound, mainOnly: true },
  { id: "updates", label: "Updates", icon: RefreshCw },
];

interface SettingsTabProps {
  section: SettingsSection | undefined;
  hostname?: string;
  /** Null until the server has told its own setting. */
  appsBaseDomain: string | null;
  overviewLoaded: boolean;
  gitCredentials: GitCredentialRecord[];
  update: UpdateState;
  resourceDisplay: ResourceDisplayMode;
  onResourceDisplayChange: (mode: ResourceDisplayMode) => void;
  /** Loads the overview, GitHub connections and sign-in details again. */
  onRefresh: () => Promise<void>;
}

export function SettingsTab({
  section,
  hostname,
  appsBaseDomain,
  overviewLoaded,
  gitCredentials,
  update,
  resourceDisplay,
  onResourceDisplayChange,
  onRefresh,
}: SettingsTabProps) {
  const { server } = useServerScope();
  const { keys } = useSession();
  const { refresh: refreshServers } = useServers();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const panes = PANES.filter((p) => server.isMain || !p.mainOnly);
  const current =
    panes.find((p) => p.id === section && p.id !== "access")?.id ?? "general";

  // Categories stay in the page once opened, so typed text and running work survive.
  const [opened, setOpened] = useState<ReadonlySet<SettingsSection>>(
    () => new Set([current]),
  );
  if (!opened.has(current)) setOpened(new Set(opened).add(current));

  // Whether restarting is allowed comes with the list of access keys.
  const { loaded: keysLoaded, refresh: refreshKeys } = keys;
  useEffect(() => {
    if (server.isMain && !keysLoaded) refreshKeys().catch(() => {});
  }, [server.isMain, keysLoaded, refreshKeys]);

  const handleUpdated = useCallback(async () => {
    await Promise.allSettled([refreshServers(), onRefresh()]);
  }, [refreshServers, onRefresh]);

  const messages = { setError, setNotice };

  const renderPane = (id: SettingsSection): ReactNode => {
    switch (id) {
      case "general":
        return (
          <>
            <ResourceDisplayCard
              hostname={hostname}
              resourceDisplay={resourceDisplay}
              onResourceDisplayChange={onResourceDisplayChange}
            />
            <ActionGate>
              <RestartServerCard
                hostname={hostname}
                hostAdminEnabled={
                  server.isMain ? keys.hostAdminEnabled : server.hostAdminEnabled === true
                }
                onRefresh={onRefresh}
                setError={setError}
              />
            </ActionGate>
          </>
        );
      case "network":
        if (server.isMain) return <NetworkPane onRefresh={onRefresh} {...messages} />;
        return (
          <ActionGate>
            <section className="surface-panel rounded-xl p-6">
              {overviewLoaded ? (
                <AppsDomainForm
                  savedDomain={appsBaseDomain}
                  publicIp={null}
                  onRefresh={onRefresh}
                  {...messages}
                />
              ) : (
                <p className="text-xs text-muted">Loading…</p>
              )}
            </section>
          </ActionGate>
        );
      case "github":
        return (
          <ActionGate>
            <GithubPane gitCredentials={gitCredentials} onRefresh={onRefresh} {...messages} />
          </ActionGate>
        );
      case "alerts":
        return <AlertsPane {...messages} />;
      case "backups":
        return (
          <ActionGate>
            <BackupsPane {...messages} />
          </ActionGate>
        );
      case "account":
        return <AccountPane {...messages} />;
      case "updates":
        return (
          <ActionGate>
            <UpdatesPane update={update} onUpdated={handleUpdated} {...messages} />
          </ActionGate>
        );
      default:
        return null;
    }
  };

  return (
    <div className="space-y-5">
      <Notice tone="bad">{error}</Notice>
      <Notice tone="ok">{notice}</Notice>

      <div className="grid grid-cols-1 md:grid-cols-[196px_minmax(0,1fr)] gap-6 items-start">
        <nav
          aria-label="Settings categories"
          className="grid grid-cols-2 sm:flex sm:flex-wrap md:grid md:grid-cols-1 gap-1.5 content-start"
        >
          {panes.map(({ id, label, icon: Icon }) => {
            const active = current === id;
            return (
              <a
                key={id}
                href={formatRoute(
                  id === "access"
                    ? { scope: server.id, page: "access" }
                    : { scope: server.id, page: "keys", settings: id },
                )}
                aria-current={active ? "page" : undefined}
                className={`btn-press flex items-center justify-start gap-2.5 min-h-[42px] px-3 rounded-[7px] text-[14px] font-medium whitespace-nowrap ${
                  active
                    ? "nav-item-active"
                    : "text-fg-2 hover:bg-surface-2 hover:text-fg"
                }`}
              >
                <Icon
                  className={`h-[17px] w-[17px] shrink-0 ${
                    active ? "text-cpu" : "text-muted"
                  }`}
                />
                <span className="truncate">{label}</span>
                {id === "updates" && update.status?.updateAvailable && (
                  <span
                    title="An update is available"
                    className="ml-auto h-2 w-2 rounded-full bg-cpu shrink-0"
                  />
                )}
              </a>
            );
          })}
        </nav>

        <div className="min-w-0 space-y-5">
          {[...opened].map((id) => (
            <div key={id} hidden={id !== current} className="space-y-5">
              <Suspense
                fallback={<div aria-busy="true" className="h-52 rounded-[12px] skeleton-bar" />}
              >
                {renderPane(id)}
              </Suspense>
            </div>
          ))}
          {!server.isMain && (
            <p className="text-xs text-muted">
              Your password, two-step login, alerts and AI access are set once, on your
              main server.{" "}
              <a href="#keys" className="link">
                Open main server settings
              </a>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
