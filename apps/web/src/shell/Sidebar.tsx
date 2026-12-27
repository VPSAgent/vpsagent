import { useState } from "react";
import { Logo } from "../brand/Logo";
import { Link2, LogOut, Plus, X, type IconComponent } from "../components/Icons";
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
import { StreamerSwitch } from "../streamer/StreamerSwitch";
import { ConnectionDot, connectionLabel } from "./ConnectionDot";
import { pageInfo } from "./pages";

/** The few facts about the open server that the navigation shows. */
export interface ServerSummary {
  serverId: string;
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
  /** AI tools can reach the main server. */
  aiReady: boolean;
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
  /** A small dot, with what it means. */
  mark?: { tone: "ok" | "warn"; meaning: string } | undefined;
}

function navItem(props: NavigationProps, page: PageId, scope: string): NavItem {
  const { route, summary, pendingApprovals } = props;
  return {
    page,
    ...pageInfo(page, scope),
    href: formatRoute({ scope, page }),
    // Pages that exist once have a fixed scope of their own.
    active:
      route.page === page &&
      (route.scope === scope || page === "servers" || page === "access" || page === "docs"),
    count: page === "approvals" ? pendingApprovals : 0,
    mark:
      page === "keys" && scope !== ALL_SERVERS && summary?.updateLabel
        ? { tone: "ok", meaning: "An update is available" }
        : page === "access" && !props.aiReady
          ? { tone: "warn", meaning: "Needs a web address" }
          : undefined,
  };
}

/** Every line of the menu looks like this. */
const menuRow =
  "btn-press flex min-h-[38px] w-full items-center gap-3 rounded-[7px] px-3 text-left text-[14px] font-medium max-lg:min-h-[44px]";
const idleRow = "text-fg-2 hover:bg-surface-2 hover:text-fg";

function MenuIcon({ icon: Icon, active = false }: { icon: IconComponent; active?: boolean }) {
  return (
    <Icon
      className={`h-[18px] w-[18px] shrink-0 ${active ? "text-cpu" : "text-muted"}`}
      strokeWidth={1.75}
    />
  );
}

function NavLink({ item, onNavigate }: { item: NavItem; onNavigate?: () => void }) {
  const { label, icon, preload, active, count, mark, href } = item;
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
      className={`${menuRow} ${active ? "nav-item-active" : idleRow}`}
    >
      <MenuIcon icon={icon} active={active} />
      <span className="truncate">{label}</span>
      {count > 0 && <Count value={count} className="ml-auto" />}
      {mark && (
        <span
          title={mark.meaning}
          className={`ml-auto h-2 w-2 shrink-0 rounded-full ${mark.tone === "ok" ? "bg-cpu" : "bg-warn"}`}
        >
          <span className="sr-only">{mark.meaning}</span>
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
    <nav aria-label={label} className="grid gap-0.5">
      {title && <p className="mb-1 ml-3 text-[13px] text-muted">{title}</p>}
      {items.map((item) => (
        <NavLink key={item.page} item={item} onNavigate={onNavigate} />
      ))}
    </nav>
  );
}

function NavSections(props: NavigationProps) {
  const { several, onNavigate } = props;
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
      <NavGroup
        label="Pages for all servers"
        items={items(["overview", "apps", "approvals", "access"], ALL_SERVERS)}
        onNavigate={onNavigate}
      />
      <ServerList {...props} />
    </>
  );
}

/** Every server has its own line. Its pages are tabs on the page that opens. */
function ServerList({ servers, server: current, route, onNavigate }: NavigationProps) {
  const managing = route.page === "servers" && !route.serversView;
  return (
    <nav aria-label="Servers" className="grid gap-0.5">
      <div className="mb-1 flex items-center justify-between pl-3 text-[13px]">
        <p className="text-muted">Servers</p>
        <a
          href="#servers"
          onClick={onNavigate}
          aria-label="Manage servers"
          aria-current={managing ? "page" : undefined}
          className={`btn-press inline-flex min-h-[28px] items-center rounded-[6px] px-3 max-lg:min-h-[44px] ${
            managing ? "nav-item-active" : idleRow
          }`}
        >
          Manage
        </a>
      </div>
      {servers.map((server) => {
        const active = server.id === current?.id;
        const note = connectionLabel(server);
        return (
          <a
            key={server.id}
            href={formatRoute({ scope: server.id, page: "overview" })}
            onClick={() => {
              window.scrollTo({ top: 0 });
              onNavigate?.();
            }}
            aria-current={active ? "page" : undefined}
            className={`${menuRow} ${note ? "py-1.5" : ""} ${active ? "nav-item-active" : idleRow}`}
          >
            <span className="flex w-[18px] shrink-0 justify-center">
              <ConnectionDot server={server} />
            </span>
            <span className="min-w-0">
              <span className="block truncate">{server.name}</span>
              {note && (
                <span
                  className={`block text-[13px] font-normal ${
                    server.connection === "offline" ? "text-bad" : "text-muted"
                  }`}
                >
                  {note}
                </span>
              )}
            </span>
          </a>
        );
      })}
      <AddServerEntry active={route.serversView === "add"} onNavigate={onNavigate} />
    </nav>
  );
}

function AddServerEntry({ active, onNavigate }: { active: boolean; onNavigate?: () => void }) {
  const adding = useJoinRequests().requests.some(
    ({ step }) => step === "compare" || step === "command",
  );
  return (
    <MenuEntry
      href="#add-server"
      icon={Plus}
      label="Add server"
      {...(adding ? { state: { label: "Not finished yet", tone: "warn" } } : {})}
      active={active}
      onNavigate={onNavigate}
    />
  );
}

const STATE_TEXT: Record<Tone, string> = {
  ok: "text-muted",
  muted: "text-muted",
  warn: "text-warn",
  bad: "text-bad",
};

function MenuEntry({
  href,
  icon,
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
      className={`${menuRow} ${state ? "py-1.5" : ""} ${active ? "nav-item-active" : idleRow}`}
    >
      <MenuIcon icon={icon} active={active} />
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
  const { session, signOut } = useSession();
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const { several, route, summary, onNavigate } = props;
  const { link: record } = useMainServerLink();
  // The sign-in answer already says it when this server is managed.
  const link = record ? mainLinkKind(record) : session.managedBy ? "managed" : null;
  return (
    <div className="grid gap-2.5">
      {!several && summary?.updateLabel && (
        <a
          href={formatRoute({ scope: MAIN_SERVER_ID, page: "keys", settings: "updates" })}
          onClick={onNavigate}
          className="btn-press block w-full rounded-[9px] border border-ok-line bg-ok-soft px-3 py-2 text-left text-[13px] leading-[1.4] hover:border-ok"
        >
          <span className="block font-medium text-ok">Update available</span>
          <span className="block truncate text-fg-2">{summary.updateLabel} ready to install</span>
        </a>
      )}

      <div className="grid gap-0.5">
        {link && (
          <MenuEntry
            href="#join-main-server"
            icon={Link2}
            label="Main server connection"
            state={MAIN_LINK_STATES[link]}
            active={route.serversView === "join"}
            onNavigate={onNavigate}
          />
        )}
        {!several && link !== "managed" && link !== "waiting" && (
          <AddServerEntry
            active={route.serversView === "add" || (!link && route.serversView === "join")}
            onNavigate={onNavigate}
          />
        )}
        <NavLink
          item={navItem(props, "keys", several ? ALL_SERVERS : MAIN_SERVER_ID)}
          onNavigate={onNavigate}
        />
        <NavLink
          item={navItem(props, "docs", ALL_SERVERS)}
          onNavigate={onNavigate}
        />
      </div>

      <div className="grid gap-0.5 border-t border-line pt-2.5">
        <StreamerSwitch className={menuRow} />
        <button
          type="button"
          onClick={() => {
            setSignOutError(null);
            signOut().catch((err: unknown) =>
              setSignOutError(errorMessage(err, "Could not sign you out. Try again in a moment.")),
            );
          }}
          className={`${menuRow} ${idleRow} cursor-pointer`}
        >
          <MenuIcon icon={LogOut} />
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

/** Desktop menu. Only the pages scroll, so the lines at the bottom are always there. */
export function Sidebar(props: NavigationProps) {
  return (
    <aside className="hidden lg:flex fixed inset-y-0 left-0 w-[232px] flex-col overflow-y-auto border-r border-line bg-nav">
      <div className="flex h-[72px] shrink-0 items-center px-[26px]">
        <Logo markSize={24} textClassName="text-[19px]" className="gap-2.5" />
      </div>
      <div className="flex min-h-[160px] flex-1 flex-col gap-5 overflow-y-auto px-3.5 py-2">
        <NavSections {...props} />
      </div>
      <div className="shrink-0 px-3.5 pb-3.5 pt-2">
        <SidebarFoot {...props} />
      </div>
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

/** Tablet page tabs (640px to 1023px), with one server. With several, the menu has them. */
export function QuickNav(props: NavigationProps) {
  if (props.several) return null;
  const items = (
    ["overview", "monitor", "apps", "approvals", "access", "activity", "keys", "docs"] as const
  ).map((page) => navItem(props, page, page === "docs" ? ALL_SERVERS : MAIN_SERVER_ID));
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
