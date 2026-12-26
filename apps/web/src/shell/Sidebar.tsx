import { useState } from "react";
import { Logo } from "../brand/Logo";
import { ChevronRight, Link2, LogOut, Plus, X, type IconComponent } from "../components/Icons";
import { Modal } from "../components/Modal";
import { useJoinRequests, useMainServerLink } from "../data/AllServersProvider";
import { useSession } from "../data/SessionProvider";
import { errorMessage } from "../errors";
import {
  ALL_SERVERS,
  MAIN_SERVER_ID,
  formatRoute,
  type PageId,
  type Route,
} from "../server/routes";
import type { DashboardServer } from "../server/server-list";
import { MAIN_LINK_STATES, mainLinkKind } from "../servers/main-link";
import type { Tone } from "../servers/server-facts";
import { hasWebAddress } from "../servers/web-address";
import { StreamerSwitch } from "../streamer/StreamerSwitch";
import { pageInfo } from "./pages";
import { ServerSwitcher } from "./ServerSwitcher";

/** The few facts about the open server that the navigation shows. */
export interface ServerSummary {
  serverId: string;
  hostname: string | null;
  pendingApprovals: number;
  /** Set when an update can be installed. */
  updateLabel: string | null;
}

export interface NavigationProps {
  route: Route;
  servers: DashboardServer[];
  several: boolean;
  /** The server the page is about, or null for a page about all of them. */
  server: DashboardServer | null;
  summary: ServerSummary | null;
  /** On all servers together. */
  pendingApprovals: number;
  onNavigate?: () => void;
}

interface NavItem {
  page: PageId;
  href: string;
  label: string;
  icon: IconComponent;
  preload: () => Promise<unknown>;
  active: boolean;
  count: number;
  /** A small mark: an update can be installed. */
  dot: boolean;
}

const SERVER_PAGES: PageId[] = ["overview", "monitor", "apps", "activity", "keys"];
const ALL_PAGES: PageId[] = [
  "overview",
  "apps",
  "approvals",
  "servers",
  "access",
  "activity",
  "keys",
];

function navItem(props: NavigationProps, page: PageId, scope: string): NavItem {
  const { route, summary, pendingApprovals } = props;
  return {
    page,
    ...pageInfo(page, scope),
    href: formatRoute({ scope, page }),
    // Pages that exist once have a fixed scope of their own.
    active:
      route.page === page &&
      (route.scope === scope || page === "servers" || page === "access"),
    count: page === "approvals" ? pendingApprovals : 0,
    dot: page === "keys" && scope !== ALL_SERVERS && Boolean(summary?.updateLabel),
  };
}

function NavLink({ item, onNavigate }: { item: NavItem; onNavigate?: () => void }) {
  const { label, icon: Icon, preload, active, count, dot, href } = item;
  return (
    <a
      href={href}
      onClick={() => {
        window.scrollTo({ top: 0 });
        onNavigate?.();
      }}
      onMouseEnter={() => void preload()}
      onFocus={() => void preload()}
      aria-current={active ? "page" : undefined}
      className={`btn-press flex min-h-[42px] w-full items-center gap-3 rounded-[7px] px-3 text-[14px] font-medium max-lg:min-h-[44px] ${
        active ? "nav-item-active" : "text-fg-2 hover:bg-surface-2 hover:text-fg"
      }`}
    >
      <Icon
        className={`h-[18px] w-[18px] shrink-0 ${active ? "text-cpu" : "text-muted"}`}
        strokeWidth={1.75}
      />
      <span className="truncate">{label}</span>
      {count > 0 && <Count value={count} className="ml-auto" />}
      {dot && (
        <span className="ml-auto h-2 w-2 rounded-full bg-cpu">
          <span className="sr-only">An update is available</span>
        </span>
      )}
    </a>
  );
}

function Count({ value, className = "" }: { value: number; className?: string }) {
  return (
    <span
      className={`min-w-[20px] rounded-[5px] bg-warn-line px-1.5 text-center text-[13px] font-medium leading-[20px] text-warn tabular-nums ${className}`}
    >
      {value}
      <span className="sr-only"> waiting</span>
    </span>
  );
}

function NavGroup({
  title,
  label = title,
  items,
  onNavigate,
}: {
  title?: string;
  label?: string;
  items: NavItem[];
  onNavigate?: () => void;
}) {
  return (
    <nav aria-label={label} className="grid gap-1">
      {title && <p className="mb-1.5 ml-3 text-[13px] text-muted">{title}</p>}
      {items.map((item) => (
        <NavLink key={item.page} item={item} onNavigate={onNavigate} />
      ))}
    </nav>
  );
}

function NavSections(props: NavigationProps) {
  const { several, server, onNavigate } = props;
  const items = (pages: PageId[], scope: string) =>
    pages.map((page) => navItem(props, page, scope));

  if (!several) {
    return (
      <>
        <NavGroup
          title="Server"
          items={items(["overview", "monitor", "apps"], MAIN_SERVER_ID)}
          onNavigate={onNavigate}
        />
        <NavGroup
          title="AI agents"
          items={items(["approvals", "access", "activity"], MAIN_SERVER_ID)}
          onNavigate={onNavigate}
        />
      </>
    );
  }
  return (
    <>
      <div className="grid gap-3">
        <ServerSwitcher
          servers={props.servers}
          current={server}
          route={props.route}
          onNavigate={onNavigate}
        />
        <NavGroup
          label={server ? `Pages for ${server.name}` : "Pages for all servers"}
          items={server ? items(SERVER_PAGES, server.id) : items(ALL_PAGES, ALL_SERVERS)}
          onNavigate={onNavigate}
        />
      </div>
      {server && (
        <NavGroup
          title="All servers"
          items={items(["overview", "approvals", "servers", "access"], ALL_SERVERS)}
          onNavigate={onNavigate}
        />
      )}
    </>
  );
}

const STATE_TEXT: Record<Tone, string> = {
  ok: "text-muted",
  muted: "text-muted",
  warn: "text-warn",
  bad: "text-bad",
};

const footLink =
  "btn-press flex items-center gap-3 rounded-[7px] px-3 py-2 text-left leading-[1.45] group";

function FootEntry({
  href,
  icon: Icon,
  label,
  state,
  active,
  onNavigate,
}: {
  href: string;
  icon: IconComponent;
  label: string;
  state?: { label: string; tone: Tone };
  active: boolean;
  onNavigate?: () => void;
}) {
  return (
    <a
      href={href}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      className={`btn-press flex min-h-[42px] items-center gap-3 rounded-[7px] px-3 text-[14px] font-medium max-lg:min-h-[44px] ${
        state ? "py-1.5" : ""
      } ${active ? "nav-item-active" : "text-fg-2 hover:bg-surface-2 hover:text-fg"}`}
    >
      <Icon
        className={`h-[18px] w-[18px] shrink-0 ${active ? "text-cpu" : "text-muted"}`}
        strokeWidth={1.75}
      />
      <span className="min-w-0">
        <span className="block truncate">{label}</span>
        {state && (
          <span className={`block text-[13px] font-normal ${STATE_TEXT[state.tone]}`}>
            {state.label}
          </span>
        )}
      </span>
    </a>
  );
}

function SidebarFoot(props: NavigationProps) {
  const { session, keys, signOut } = useSession();
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const { several, route, server, summary, onNavigate } = props;
  const { link: record } = useMainServerLink();
  const adding = useJoinRequests().requests.some(
    ({ step }) => step === "compare" || step === "command",
  );
  // The sign-in answer already says it when this server is managed.
  const link = record ? mainLinkKind(record) : session.managedBy ? "managed" : null;
  const aiReady = hasWebAddress(session.setup);
  const updateScope = several ? server?.id : MAIN_SERVER_ID;
  return (
    <div className="mt-auto grid gap-3">
      {summary?.updateLabel && updateScope && (
        <a
          href={formatRoute({ scope: updateScope, page: "keys", settings: "updates" })}
          onClick={onNavigate}
          className="btn-press block w-full rounded-[9px] border border-ok-line bg-ok-soft px-3 py-2.5 text-left text-[13px] hover:border-ok"
        >
          <span className="block font-medium text-ok">Update available</span>
          <span className="mt-0.5 block text-fg-2 truncate">
            {summary.updateLabel} ready to install
          </span>
        </a>
      )}

      {(!several || link) && (
        <div className="grid gap-1">
          {link && (
            <FootEntry
              href="#join-main-server"
              icon={Link2}
              label="Main server connection"
              state={MAIN_LINK_STATES[link]}
              active={route.serversView === "join"}
              onNavigate={onNavigate}
            />
          )}
          {!several && link !== "managed" && link !== "waiting" && (
            <FootEntry
              href="#add-server"
              icon={Plus}
              label="Add server"
              {...(adding ? { state: { label: "Not finished yet", tone: "warn" } } : {})}
              active={route.serversView === "add" || (!link && route.serversView === "join")}
              onNavigate={onNavigate}
            />
          )}
          {!several && (
            <NavLink item={navItem(props, "keys", MAIN_SERVER_ID)} onNavigate={onNavigate} />
          )}
        </div>
      )}

      <div className="grid gap-1 border-t border-line pt-3">
        <StreamerSwitch />
        <a href="#access" onClick={onNavigate} className={`${footLink} hover:bg-surface-2`}>
          <span
            className={`mx-1 h-[7px] w-[7px] shrink-0 rounded-full ${
              aiReady ? "bg-cpu gateway-dot" : "bg-muted"
            }`}
          />
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-medium text-fg">AI connection</span>
            <span className="block truncate text-[13px] text-muted">
              {aiReady
                ? `${keys.activeCount} active ${keys.activeCount === 1 ? "key" : "keys"}`
                : "Needs a web address"}
            </span>
          </span>
          <ChevronRight className="h-4 w-4 shrink-0 text-muted group-hover:text-fg" />
        </a>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-line pt-3 pl-3">
        <span
          className="truncate font-mono text-[12px] text-muted"
          title={summary?.hostname ?? undefined}
        >
          {summary?.hostname ?? "VPSAgent"}
        </span>
        <button
          type="button"
          onClick={() => {
            setSignOutError(null);
            signOut().catch((err: unknown) =>
              setSignOutError(errorMessage(err, "Could not sign you out. Try again in a moment.")),
            );
          }}
          className="btn-press inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-[7px] px-2 text-[13px] text-muted hover:bg-surface-2 hover:text-fg max-lg:min-h-[44px] cursor-pointer"
        >
          <LogOut className="h-3.5 w-3.5" />
          Sign out
        </button>
      </div>
      {signOutError && (
        <p role="alert" className="px-3 text-[13px] text-bad">
          {signOutError}
        </p>
      )}
    </div>
  );
}

/** Desktop fixed left navigation rail. */
export function Sidebar(props: NavigationProps) {
  return (
    <aside className="hidden lg:flex fixed inset-y-0 left-0 w-[232px] flex-col gap-7 overflow-y-auto border-r border-line bg-nav px-3.5 pb-4">
      <div className="flex h-[72px] shrink-0 items-center px-3">
        <Logo markSize={24} textClassName="text-[19px]" className="gap-2.5" />
      </div>
      <NavSections {...props} />
      <SidebarFoot {...props} />
    </aside>
  );
}

/** Phone and tablet navigation. */
export function MobileMenu({
  onClose,
  ...props
}: Omit<NavigationProps, "onNavigate"> & { onClose: () => void }) {
  const nav = { ...props, onNavigate: onClose };
  return (
    <Modal label="Menu" onClose={onClose} className="lg:hidden">
      <div className="flex items-center justify-between border-b border-line py-2.5 pl-5 pr-3">
        <Logo markSize={22} textClassName="text-[18px]" />
        <button
          type="button"
          onClick={onClose}
          aria-label="Close menu"
          className="btn-press inline-flex h-11 w-11 items-center justify-center rounded-[7px] text-muted hover:bg-surface-2 hover:text-fg cursor-pointer"
        >
          <X className="h-5 w-5" />
        </button>
      </div>
      <div className="p-4 space-y-5">
        <NavSections {...nav} />
        <SidebarFoot {...nav} />
      </div>
    </Modal>
  );
}

/** Tablet page tabs (640px to 1023px). */
export function QuickNav(props: NavigationProps) {
  const { several, server } = props;
  const items: NavItem[] = !several
    ? (["overview", "monitor", "apps", "approvals", "access", "activity", "keys"] as const).map(
        (page) => navItem(props, page, MAIN_SERVER_ID),
      )
    : server
      ? SERVER_PAGES.map((page) => navItem(props, page, server.id))
      : ALL_PAGES.map((page) => navItem(props, page, ALL_SERVERS));
  return (
    <nav
      aria-label="Pages"
      className="hidden sm:flex lg:hidden items-center gap-6 no-scrollbar overflow-x-auto border-b border-line"
    >
      {items.map((item) => (
        <a
          key={item.page}
          href={item.href}
          onMouseEnter={() => void item.preload()}
          aria-current={item.active ? "page" : undefined}
          className={`btn-press inline-flex min-h-[46px] shrink-0 items-center gap-1.5 border-b-2 text-[14px] font-medium whitespace-nowrap ${
            item.active ? "border-cpu text-fg" : "border-transparent text-muted hover:text-fg"
          }`}
        >
          {item.label}
          {item.count > 0 && <Count value={item.count} />}
        </a>
      ))}
    </nav>
  );
}
