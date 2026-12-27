/**
 * Dashboard addresses. Everything after `#` says which server and page is open, so
 * links, reload and back/forward work.
 *
 *   #overview  #apps  #apps/<app>/<section>[/<deployment>]  #new-app  #keys/<section>
 *       the main server (these are the original addresses and keep working)
 *   #servers/<serverId>/<any of the above>
 *       another server
 *   #servers  #add-server[/<request>]  #join-main-server  #access
 *       pages about the whole dashboard, not about one server
 *   #all/<page>
 *       one page for all servers together (see ALL_SERVERS_PAGES)
 */

import { isDocSlug } from "../docs/catalog.ts";

export const MAIN_SERVER_ID = "main";
export const ALL_SERVERS = "all";

export type PageId =
  | "overview"
  | "monitor"
  | "apps"
  | "servers"
  | "approvals"
  | "access"
  | "activity"
  | "keys"
  | "docs";

export const APP_SECTIONS = [
  "start",
  "deployments",
  "previews",
  "screens",
  "pairing",
  "logs",
  "tasks",
  "domain",
  "env",
  "security",
  "settings",
] as const;
export type AppSection = (typeof APP_SECTIONS)[number];

export const SETTINGS_SECTIONS = [
  "general",
  "access",
  "network",
  "github",
  "alerts",
  "backups",
  "account",
  "updates",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export interface AppRoute {
  slug: string;
  section: AppSection;
  /** A deployment whose progress should be followed. */
  deploymentId?: string;
}

export interface DocRoute {
  guide: string;
  section?: string;
}

export interface Route {
  /** "main", "all", or the id of another server. */
  scope: string;
  page: PageId;
  app?: AppRoute;
  /** The "New app" form is open. */
  newApp?: boolean;
  settings?: SettingsSection;
  /** A guide and optional heading anchor on the Docs page. */
  doc?: DocRoute;
  /** A step-by-step page that belongs to the Servers page. */
  serversView?: "add" | "join";
  /** With `add`: the request to continue. This is its id, never the secret join code. */
  joinRequest?: string;
}

/** Pages about the whole dashboard and the scope they always have. */
const DASHBOARD_PAGES: Partial<Record<PageId, string>> = {
  servers: ALL_SERVERS,
  access: MAIN_SERVER_ID,
  docs: ALL_SERVERS,
};

/** Pages that can show every server at once. */
const ALL_SERVERS_PAGES: ReadonlySet<PageId> = new Set<PageId>([
  "overview",
  "apps",
  "servers",
  "approvals",
  "keys",
]);

/** Settings that exist once, on the main server, and count for every server. */
export const SHARED_SETTINGS: ReadonlySet<SettingsSection> = new Set<SettingsSection>([
  "account",
  "alerts",
  "github",
]);

const SLUG = /^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const DOC_ANCHOR = /^[\p{L}\p{N}][\p{L}\p{N}-]{0,127}$/u;

const JOIN_REQUEST = /^inv_[a-f0-9]{20}$/;

const SIMPLE_PAGES: Record<string, PageId> = {
  overview: "overview",
  monitor: "monitor",
  performance: "monitor",
  apps: "apps",
  approvals: "approvals",
  access: "access",
  activity: "activity",
  keys: "keys",
  settings: "keys",
  docs: "docs",
};

/** True for pages that belong to one server (so its name must be shown). */
export function isServerPage(page: PageId): boolean {
  return DASHBOARD_PAGES[page] === undefined;
}

function parsePage(parts: string[], scope: string): Route | null {
  const [head = "", ...rest] = parts;
  const word = head.toLowerCase();
  if (word === "new-app" && rest.length === 0) {
    return { scope, page: "apps", newApp: true };
  }
  const page = SIMPLE_PAGES[word];
  if (!page) return null;
  if (rest.length === 0) return { scope, page };

  if (page === "apps") {
    const slug = rest[0]!.toLowerCase();
    const section = (rest[1] ?? "deployments").toLowerCase() as AppSection;
    if (!SLUG.test(slug) || !APP_SECTIONS.includes(section) || rest.length > 3) {
      return null;
    }
    const deploymentId = rest[2];
    if (deploymentId === undefined) return { scope, page, app: { slug, section } };
    if (section !== "deployments" || !ID.test(deploymentId)) return null;
    return { scope, page, app: { slug, section, deploymentId } };
  }
  if (page === "keys" && rest.length === 1) {
    const section = rest[0]!.toLowerCase() as SettingsSection;
    if (!SETTINGS_SECTIONS.includes(section)) return null;
    // "AI access" has its own page.
    if (section === "access") return { scope, page: "access" };
    return { scope, page, settings: section };
  }
  if (page === "docs" && rest.length <= 2) {
    const guide = rest[0]!.toLowerCase();
    if (!isDocSlug(guide)) return null;
    const section = rest[1]?.toLowerCase();
    if (section === undefined) return { scope, page, doc: { guide } };
    if (!DOC_ANCHOR.test(section)) return null;
    return { scope, page, doc: { guide, section } };
  }
  return null;
}

/** Reads a location hash. Returns null when it is not a dashboard address. */
export function parseRoute(hash: string): Route | null {
  const parts = hash
    .trim()
    .replace(/^#?\/?/, "")
    .replace(/\/$/, "")
    .split("/");
  const head = parts[0]!.toLowerCase();
  if (head === "") return null;

  if (head === "add-server") {
    const add: Route = { scope: ALL_SERVERS, page: "servers", serversView: "add" };
    if (parts.length === 1) return add;
    // Anything else, such as a join code pasted by mistake, must not stay in the address.
    return parts.length === 2 && JOIN_REQUEST.test(parts[1]!)
      ? { ...add, joinRequest: parts[1]! }
      : add;
  }
  if (parts.length === 1 && head === "join-main-server") {
    return { scope: ALL_SERVERS, page: "servers", serversView: "join" };
  }
  if (head === "servers") {
    if (parts.length === 1) return { scope: ALL_SERVERS, page: "servers" };
    const id = parts[1]!;
    if (!ID.test(id) || id.toLowerCase() === ALL_SERVERS) return null;
    const scope = id.toLowerCase() === MAIN_SERVER_ID ? MAIN_SERVER_ID : id;
    if (parts.length === 2) return { scope, page: "overview" };
    return withValidScope(parsePage(parts.slice(2), scope));
  }
  if (head === ALL_SERVERS) {
    if (parts.length === 1) return withValidScope({ scope: ALL_SERVERS, page: "overview" });
    return withValidScope(parsePage(parts.slice(1), ALL_SERVERS));
  }
  return withValidScope(parsePage(parts, MAIN_SERVER_ID));
}

function withValidScope(route: Route | null): Route | null {
  if (!route) return null;
  const fixed = DASHBOARD_PAGES[route.page];
  if (fixed !== undefined) return { ...route, scope: fixed };
  if (route.scope !== ALL_SERVERS) return route;
  // An app always belongs to one server.
  if (!ALL_SERVERS_PAGES.has(route.page) || route.app) {
    return { scope: ALL_SERVERS, page: route.app ? "apps" : "overview" };
  }
  return route;
}

/** The address for a route, including the leading `#`. */
export function formatRoute(route: Route): string {
  if (route.page === "servers") {
    if (route.serversView === "add") {
      return route.joinRequest ? `#add-server/${route.joinRequest}` : "#add-server";
    }
    return route.serversView === "join" ? "#join-main-server" : "#servers";
  }
  if (route.page === "access") return "#access";
  if (route.page === "docs") {
    if (!route.doc) return "#docs";
    return route.doc.section
      ? `#docs/${route.doc.guide}/${route.doc.section}`
      : `#docs/${route.doc.guide}`;
  }
  let path: string = route.page;
  if (route.page === "apps" && route.newApp) path = "new-app";
  else if (route.page === "apps" && route.app) {
    const { slug, section, deploymentId } = route.app;
    path = `apps/${slug}/${section}${
      deploymentId && section === "deployments" ? `/${deploymentId}` : ""
    }`;
  } else if (route.page === "keys" && route.settings) {
    path = `keys/${route.settings}`;
  }
  if (route.scope === MAIN_SERVER_ID) return `#${path}`;
  if (route.scope === ALL_SERVERS) return `#all/${path}`;
  return `#servers/${route.scope}/${path}`;
}

/**
 * Moves an address to where its page lives now. With several servers there is one
 * approvals list and one place for shared settings; with one server there is no "all".
 */
export function settleRoute(route: Route, several: boolean): Route {
  if (!several) {
    return route.scope === ALL_SERVERS && isServerPage(route.page)
      ? { ...route, scope: MAIN_SERVER_ID }
      : route;
  }
  if (route.page === "approvals") return { scope: ALL_SERVERS, page: "approvals" };
  if (route.page !== "keys") return route;
  const shared = route.settings !== undefined && SHARED_SETTINGS.has(route.settings);
  if (route.scope === ALL_SERVERS && route.settings && !shared) {
    return { ...route, scope: MAIN_SERVER_ID };
  }
  // GitHub connections are also saved on each server.
  const onOtherServer = route.scope !== MAIN_SERVER_ID && route.settings === "github";
  return shared && !onOtherServer ? { ...route, scope: ALL_SERVERS } : route;
}
