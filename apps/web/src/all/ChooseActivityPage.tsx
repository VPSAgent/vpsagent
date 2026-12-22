import { ChevronRight } from "../components/Icons";
import { formatRoute } from "../server/routes";
import { useServers } from "../server/ServersProvider";
import { ConnectionDot, connectionLabel } from "../shell/ServerSwitcher";

/** Every server keeps its own activity. */
export function ChooseActivityPage() {
  const { servers } = useServers();
  return (
    <div className="max-w-[760px] space-y-3">
      <p className="text-[14px] text-muted">
        Every server keeps its own record of what you and your AI did. Choose one.
      </p>
      <ul className="surface-panel divide-y divide-rule overflow-hidden">
        {servers
          .filter((s) => s.connection !== "watch-only")
          .map((server) => (
            <li key={server.id}>
              <a
                href={formatRoute({ scope: server.id, page: "activity" })}
                className="row-interactive flex min-h-[60px] items-center gap-3 px-4 py-3 sm:px-5"
              >
                <ConnectionDot server={server} />
                <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-fg">
                  {server.name}
                </span>
                <span className="text-[13px] text-muted">{connectionLabel(server)}</span>
                <ChevronRight className="h-4 w-4 text-muted" />
              </a>
            </li>
          ))}
      </ul>
    </div>
  );
}
