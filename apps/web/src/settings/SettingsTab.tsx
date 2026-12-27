import { lazy, useCallback, useEffect, type ReactNode } from "react";
import type { GitCredentialRecord } from "../api";
import { useMessages } from "../components/useMessages";
import { useSession } from "../data/SessionProvider";
import type { ResourceDisplayMode } from "../resource-display";
import type { SettingsSection } from "../server/routes";
import { ActionGate, useServerScope } from "../server/ServerScope";
import { useServers } from "../server/ServersProvider";
import { OverloadProtection } from "../servers/OverloadProtection";
import { AppsDomainForm } from "./AppsDomainForm";
import { AccountPane, AlertsPane, GithubPane } from "./panes";
import { ResourceDisplayCard } from "./ResourceDisplayCard";
import { RestartServerCard } from "./RestartServerCard";
import { SettingsLayout, type SettingsPane } from "./SettingsLayout";
import type { UpdateState } from "./UpdatesPane";

const NetworkPane = lazy(() =>
  import("./NetworkPane").then((m) => ({ default: m.NetworkPane })),
);
const BackupsPane = lazy(() =>
  import("./BackupsPane").then((m) => ({ default: m.BackupsPane })),
);
const UpdatesPane = lazy(() =>
  import("./UpdatesPane").then((m) => ({ default: m.UpdatesPane })),
);

/** With one server everything is in one list. */
const ONLY_SERVER: SettingsPane[] = [
  "general",
  "network",
  "updates",
  "backups",
  "alerts",
  "github",
  "account",
];
/** With several, what they share has its own page. */
const MAIN_SERVER: SettingsPane[] = ["general", "network", "updates", "backups"];
const OTHER_SERVER: SettingsPane[] = ["general", "network", "updates", "backups", "github"];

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

/** The settings of one server. */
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
  const { several, refresh: refreshServers } = useServers();
  const { setError, setNotice, view } = useMessages();
  const messages = { setError, setNotice };

  const sections = !several ? ONLY_SERVER : server.isMain ? MAIN_SERVER : OTHER_SERVER;
  const current = sections.find((id) => id === section) ?? "general";

  // Whether restarting is allowed comes with the list of access keys.
  const { loaded: keysLoaded, refresh: refreshKeys } = keys;
  useEffect(() => {
    if (server.isMain && !keysLoaded) refreshKeys().catch(() => {});
  }, [server.isMain, keysLoaded, refreshKeys]);

  const handleUpdated = useCallback(async () => {
    await Promise.allSettled([refreshServers(), onRefresh()]);
  }, [refreshServers, onRefresh]);

  const render = (id: SettingsPane): ReactNode => {
    switch (id) {
      case "general":
        return (
          <>
            <ActionGate>
              <OverloadProtection {...messages} />
            </ActionGate>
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
            <ResourceDisplayCard
              resourceDisplay={resourceDisplay}
              onResourceDisplayChange={onResourceDisplayChange}
            />
          </>
        );
      case "network":
        if (server.isMain) return <NetworkPane onRefresh={onRefresh} {...messages} />;
        return (
          <ActionGate>
            {overviewLoaded ? (
              <AppsDomainForm
                savedDomain={appsBaseDomain}
                publicIp={null}
                onRefresh={onRefresh}
                {...messages}
              />
            ) : (
              <div aria-busy="true" aria-label="Loading" className="h-52 rounded-[12px] skeleton-bar" />
            )}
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
    <>
      {view}
      <SettingsLayout
        scope={server.id}
        sections={sections}
        current={current}
        marked={update.status?.updateAvailable ? "updates" : null}
        nested={several}
        render={render}
        about={
          several && (
            <>
              Only for <strong className="font-medium text-fg">{server.name}</strong>. Your
              password{server.isMain ? ", alerts and GitHub" : " and alerts"} are shared:{" "}
              <a href="#all/keys" className="link">
                open the settings for all servers
              </a>
              .
            </>
          )
        }
      />
    </>
  );
}
