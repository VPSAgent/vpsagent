import { type FleetMemberLinkRecord, type RegistryStore } from "@vpsagent/shared";
import type { FleetSigningIdentity } from "./fleet-service.js";

export type ManagedIdentity = { link: FleetMemberLinkRecord; key: FleetSigningIdentity };

/** This server's own HTTPS dashboard address, or null when none works yet. */
export function buildActiveDashboardBaseUrl(store: RegistryStore): string | null {
  const setup = store.getSetupState();
  if (setup.domain && setup.httpsActive && setup.tlsStatus === "active") {
    return `https://${setup.domain}`;
  }
  if (setup.tailscaleDomain && setup.tailscaleServeEnabled) {
    return `https://${setup.tailscaleDomain}`;
  }
  return null;
}

/** Hash of a page of another server on the main dashboard, e.g. `#servers/<id>/apps/shop/env`. */
export const serverPageHash = (serverId: string, page: string): string =>
  `#servers/${encodeURIComponent(serverId)}/${page}`;

/** Links to give to the owner. On a managed server they open the main server's dashboard. */
export interface DashboardLinks {
  home(): string | null;
  page(page: string): string;
  app(slug: string, section: "env" | "pairing" | "deployments" | "start"): string;
  /** Where the owner approves requests, or null when no secure address works yet. */
  approvals(): string | null;
  /** Turns an alert's local path such as `/#/apps/shop/security` into a full address. */
  forAlert(linkPath: string | null | undefined): string | null;
}

export function createDashboardLinks(
  store: RegistryStore,
  getManaged: () => ManagedIdentity | null,
): DashboardLinks {
  const own = () => {
    const { domain } = store.getSetupState();
    return buildActiveDashboardBaseUrl(store) ?? (domain ? `https://${domain}` : null);
  };
  const onMain = ({ link, key }: ManagedIdentity, page: string) =>
    `${link.hubOrigin}/${serverPageHash(key.serverId, page)}`;
  const page = (path: string) => {
    const managed = getManaged();
    return managed ? onMain(managed, path) : `${own() ?? ""}/#${path}`;
  };
  const mainApprovals = (managed: ManagedIdentity) => `${managed.link.hubOrigin}/#approvals`;

  return {
    page,
    home() {
      const managed = getManaged();
      return managed ? onMain(managed, "overview") : own();
    },
    app: (slug, section) => page(`apps/${encodeURIComponent(slug)}/${section}`),
    approvals() {
      const managed = getManaged();
      return managed ? mainApprovals(managed) : buildActiveDashboardBaseUrl(store);
    },
    forAlert(linkPath) {
      const managed = getManaged();
      if (managed) {
        const path = linkPath?.replace(/^\/#\/?/, "") || "overview";
        return path === "approvals" ? mainApprovals(managed) : onMain(managed, path);
      }
      const base = buildActiveDashboardBaseUrl(store);
      return base && linkPath ? `${base}${linkPath}` : base;
    },
  };
}
