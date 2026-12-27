import type { ReactNode } from "react";
import { useMessages } from "../components/useMessages";
import { useGitCredentials } from "../data/useServerExtras";
import {
  ALL_SERVERS,
  MAIN_SERVER_ID,
  formatRoute,
  type SettingsSection,
} from "../server/routes";
import { ServerScope } from "../server/ServerScope";
import { useServers } from "../server/ServersProvider";
import { PageFallback } from "../shell/PageFallback";
import { AccountPane, AlertsPane, GithubPane } from "./panes";
import { SettingsLayout, type SettingsPane } from "./SettingsLayout";

const SECTIONS: SettingsPane[] = ["account", "alerts", "github"];

/** Settings that exist once and count for every server. The main server keeps them. */
export function SharedSettingsPage({ section }: { section: SettingsSection | undefined }) {
  const { servers } = useServers();
  const main = servers.find((s) => s.id === MAIN_SERVER_ID);
  if (!main) return <PageFallback />;
  return (
    <ServerScope server={main}>
      <SharedSettings section={SECTIONS.find((id) => id === section) ?? "account"} />
    </ServerScope>
  );
}

function SharedSettings({ section }: { section: SettingsPane }) {
  const { servers } = useServers();
  const { setError, setNotice, view } = useMessages();
  const messages = { setError, setNotice };
  const git = useGitCredentials({ needed: section === "github" });

  const render = (id: SettingsPane): ReactNode => {
    if (id === "account") return <AccountPane {...messages} />;
    if (id === "alerts") return <AlertsPane {...messages} />;
    return (
      <GithubPane gitCredentials={git.credentials} onRefresh={git.refresh} {...messages} />
    );
  };

  return (
    <>
      {view}
      <SettingsLayout
        scope={ALL_SERVERS}
        sections={SECTIONS}
        current={section}
        render={render}
        about={
          <>
            Shared by <strong className="font-medium text-fg">all servers</strong>. Web addresses,
            backups, updates and restart are set per server:{" "}
            {servers
              .filter((s) => s.connection !== "watch-only")
              .map((s, i) => (
                <span key={s.id}>
                  {i > 0 && ", "}
                  <a href={formatRoute({ scope: s.id, page: "keys" })} className="link">
                    {s.name}
                  </a>
                </span>
              ))}
            .
          </>
        }
      />
    </>
  );
}
