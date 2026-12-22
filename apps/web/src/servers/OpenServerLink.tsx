import { ExternalLink } from "../components/Icons";
import { getVerifiedOpenServerUrl } from "../fleet-display";
import { formatRoute, type PageId } from "../server/routes";
import type { DashboardServer } from "../server/server-list";

/**
 * Opens a server: here in this dashboard when it can be managed, or its own
 * dashboard in a new tab when it can only be watched.
 */
export function OpenServerLink({
  server,
  page = "overview",
  newApp,
  label = "Manage",
  className,
}: {
  server: DashboardServer;
  page?: PageId;
  newApp?: boolean;
  label?: string;
  className: string;
}) {
  if (server.connection !== "watch-only") {
    return (
      <a href={formatRoute({ scope: server.id, page, newApp })} className={className}>
        {label}
      </a>
    );
  }
  const url = getVerifiedOpenServerUrl(server.dashboardOrigin);
  if (!url) return null;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className={className}>
      Open its own dashboard
      <ExternalLink className="h-3.5 w-3.5" />
    </a>
  );
}
