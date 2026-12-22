import { Logo } from "../brand/Logo";
import { ChevronRight, LogOut, X } from "../components/Icons";
import { Modal } from "../components/Modal";
import { useSession } from "../data/SessionProvider";
import {
  formatRoute,
  type PageId,
  type Route,
} from "../server/routes";
import type { DashboardServer } from "../server/server-list";
import { PAGES } from "./pages";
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
  /** The server the pages show, or were showing before a page about all servers. */
  server: DashboardServer | null;
  serverId: string;
  summary: ServerSummary | null;
  onNavigate?: () => void;
}

function NavLink({
  page,
  props,
  dot,
}: {
  page: PageId;
  props: NavigationProps;
  dot?: boolean;
}) {
  const { route, serverId, summary, onNavigate } = props;
  const { label, icon: Icon, preload } = PAGES[page];
  const active = route.page === page;
  const count = page === "approvals" ? (summary?.pendingApprovals ?? 0) : 0;
  return (
    <a
      href={formatRoute({ scope: serverId, page })}
      onClick={() => {
        window.scrollTo({ top: 0 });
        onNavigate?.();
      }}
      onMouseEnter={() => void preload()}
      onFocus={() => void preload()}
      aria-current={active ? "page" : undefined}
      className={`btn-press w-full flex items-center justify-start gap-3 min-h-[42px] px-3 rounded-[7px] text-[14px] font-medium ${
        active ? "nav-item-active" : "text-fg-2 hover:bg-surface-2 hover:text-fg"
      }`}
    >
      <Icon
        className={`h-[18px] w-[18px] shrink-0 ${active ? "text-cpu" : "text-muted"}`}
        strokeWidth={1.75}
      />
      <span className="truncate">{label}</span>
      {count > 0 && (
        <span className="ml-auto min-w-[20px] rounded-[5px] bg-[#383024] px-1.5 text-center text-[13px] font-medium leading-[20px] text-warn tabular-nums">
          {count}
        </span>
      )}
      {dot && (
        <span
          title="An update is available"
          className="ml-auto h-2 w-2 rounded-full bg-cpu"
        />
      )}
    </a>
  );
}

function NavGroup({
  title,
  pages,
  props,
}: {
  title: string;
  pages: PageId[];
  props: NavigationProps;
}) {
  return (
    <nav aria-label={title} className="grid gap-1">
      <p className="mb-1.5 ml-3 text-[13px] text-muted">{title}</p>
      {pages.map((page) => (
        <NavLink key={page} page={page} props={props} />
      ))}
    </nav>
  );
}

function NavSections(props: NavigationProps) {
  if (!props.several) {
    return (
      <>
        <NavGroup
          title="Server"
          pages={["overview", "monitor", "apps", "servers"]}
          props={props}
        />
        <NavGroup
          title="Agents"
          pages={["approvals", "access", "activity"]}
          props={props}
        />
      </>
    );
  }
  return (
    <>
      <div className="grid gap-3">
        <ServerSwitcher
          servers={props.servers}
          current={props.server}
          route={props.route}
          onNavigate={props.onNavigate}
        />
        <nav aria-label={`Pages for ${props.server?.name ?? "this server"}`} className="grid gap-1">
          {(["overview", "monitor", "apps", "approvals", "activity"] as const).map(
            (page) => (
              <NavLink key={page} page={page} props={props} />
            ),
          )}
          <NavLink page="keys" props={props} dot={Boolean(props.summary?.updateLabel)} />
        </nav>
      </div>
      <NavGroup title="All servers" pages={["servers", "access"]} props={props} />
    </>
  );
}

function SidebarFoot(props: NavigationProps) {
  const { session, keys, signOut } = useSession();
  const { several, serverId, summary, onNavigate } = props;
  const { setup } = session;
  const gatewayOnline = Boolean(
    (setup.domain && setup.httpsActive && setup.tlsStatus === "active") ||
      (setup.tailscaleDomain && setup.tailscaleServeEnabled),
  );
  const hostname = summary?.hostname;
  return (
    <div className="mt-auto grid gap-3">
      {summary?.updateLabel && (
        <a
          href={formatRoute({ scope: serverId, page: "keys", settings: "updates" })}
          onClick={onNavigate}
          className="btn-press block w-full rounded-[9px] border border-ok-line bg-ok-soft px-3 py-2.5 text-left text-xs hover:border-ok"
        >
          <span className="block font-medium text-ok">Update available</span>
          <span className="mt-0.5 block text-fg-2 truncate">
            {summary.updateLabel} ready to install
          </span>
        </a>
      )}

      {!several && (
        <NavLink page="keys" props={props} dot={Boolean(summary?.updateLabel)} />
      )}

      <a
        href="#access"
        onClick={onNavigate}
        className="btn-press flex items-center gap-3 border-t border-line pt-4 pb-1 px-3 text-left leading-[1.45] hover:text-fg group"
      >
        <span
          className={`h-[7px] w-[7px] shrink-0 rounded-full mx-1 ${
            gatewayOnline ? "bg-cpu gateway-dot" : "bg-muted"
          }`}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-[14px] font-medium text-fg">MCP gateway</span>
          <span className="block truncate text-[13px] text-muted">
            {keys.activeCount} active {keys.activeCount === 1 ? "key" : "keys"}
          </span>
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted group-hover:text-fg" />
      </a>

      <div className="flex items-center justify-between gap-2 border-t border-line pt-3 px-3">
        <span
          className="truncate font-mono text-[12px] text-muted"
          title={hostname ?? undefined}
        >
          {hostname ?? "VPSAgent"}
        </span>
        <button
          type="button"
          onClick={() => void signOut()}
          title="Sign out"
          className="btn-press inline-flex shrink-0 items-center gap-1.5 rounded-[7px] px-2 py-1 text-[12px] text-muted hover:bg-surface-2 hover:text-fg cursor-pointer"
        >
          <LogOut className="h-3.5 w-3.5" />
          <span>Sign out</span>
        </button>
      </div>
    </div>
  );
}

/** Desktop fixed left navigation rail. */
export function Sidebar(props: NavigationProps) {
  return (
    <aside className="hidden lg:flex fixed inset-y-0 left-0 w-[224px] flex-col gap-7 overflow-y-auto border-r border-line bg-nav px-3.5 pb-4">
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
    <Modal label="Navigation menu" onClose={onClose} className="lg:hidden">
      <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
        <Logo markSize={22} textClassName="text-[18px]" />
        <button
          type="button"
          onClick={onClose}
          aria-label="Close navigation"
          className="btn-press inline-flex h-9 w-9 items-center justify-center rounded-[7px] text-muted hover:bg-surface-2 hover:text-fg cursor-pointer"
        >
          <X className="h-[18px] w-[18px]" />
        </button>
      </div>
      <div className="p-5 space-y-5">
        <NavSections {...nav} />
        <SidebarFoot {...nav} />
      </div>
    </Modal>
  );
}

/** Tablet page tabs (600px to 1023px). */
export function QuickNav({
  route,
  serverId,
  summary,
  pages,
}: NavigationProps & { pages: PageId[] }) {
  return (
    <nav
      aria-label="Dashboard pages"
      className="hidden sm:flex lg:hidden items-center justify-between gap-4 overflow-x-auto border-b border-line"
    >
      {pages.map((page) => {
        const active = route.page === page;
        const count = page === "approvals" ? (summary?.pendingApprovals ?? 0) : 0;
        return (
          <a
            key={page}
            href={formatRoute({ scope: serverId, page })}
            onMouseEnter={() => void PAGES[page].preload()}
            aria-current={active ? "page" : undefined}
            className={`btn-press shrink-0 inline-flex items-center gap-1.5 border-b-2 py-3.5 text-[13px] font-medium whitespace-nowrap ${
              active
                ? "border-cpu text-fg"
                : "border-transparent text-muted hover:text-fg"
            }`}
          >
            <span>{PAGES[page].label}</span>
            {count > 0 && (
              <span className="rounded-[5px] bg-[#383024] px-1.5 text-[12px] leading-[18px] text-warn tabular-nums">
                {count}
              </span>
            )}
          </a>
        );
      })}
    </nav>
  );
}

