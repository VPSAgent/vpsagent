import { LinkTabs } from "../components/LinkTabs";
import { formatRoute, type PageId, type Route } from "../server/routes";
import type { DashboardServer } from "../server/server-list";
import { pageInfo } from "./pages";

const SERVER_PAGES: PageId[] = ["overview", "monitor", "apps", "activity", "keys"];

/** The pages of one server, with several servers. */
export function ServerTabs({
  server,
  route,
  updateLabel,
}: {
  server: DashboardServer;
  route: Route;
  /** Set when an update can be installed. */
  updateLabel: string | null;
}) {
  return (
    <LinkTabs
      label={`Pages of ${server.name}`}
      tabs={SERVER_PAGES.map((page) => {
        const { label, preload } = pageInfo(page, server.id);
        return {
          id: page,
          href: formatRoute({ scope: server.id, page }),
          label,
          preload,
          active: route.page === page,
          mark: page === "keys" && updateLabel ? "An update is available" : null,
        };
      })}
    />
  );
}
