import type { ReactNode } from "react";
import { LogoMark } from "../brand/Logo";
import { Menu, Plus, RefreshCw } from "../components/Icons";
import { buttonGhost, buttonPrimary } from "../components/PageHeader";
import { formatRoute } from "../server/routes";
import type { DashboardServer } from "../server/server-list";
import { ConnectionDot } from "./ConnectionDot";

export interface MenuButtonProps {
  open: boolean;
  onOpen: () => void;
  /** Something in the menu needs attention. */
  marked: boolean;
}

/** Page title, the server it is about, and the page's main buttons. */
export function TopBar({
  title,
  server,
  menu,
  children,
}: {
  title: string;
  /** Shown above the title: where the open app or form belongs, with several servers. */
  server?: DashboardServer | null;
  menu: MenuButtonProps;
  children?: ReactNode;
}) {
  return (
    <header className="flex h-[64px] sm:h-[72px] items-center justify-between gap-3 border-b border-line">
      <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
        <button
          type="button"
          onClick={menu.onOpen}
          aria-label={menu.marked ? "Open menu. Requests are waiting" : "Open menu"}
          aria-expanded={menu.open}
          className="btn-press relative lg:hidden -ml-2.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[7px] text-muted hover:bg-surface-2 hover:text-fg cursor-pointer"
        >
          <Menu className="h-5 w-5" />
          {menu.marked && (
            <span className="absolute right-2 top-2 h-2.5 w-2.5 rounded-full border-2 border-canvas bg-warn" />
          )}
        </button>
        <span className="hidden sm:inline-flex lg:hidden items-center text-fg">
          <LogoMark size={22} />
        </span>
        <div className="min-w-0 sm:border-l sm:border-line sm:pl-3.5 lg:border-none lg:pl-0">
          {server && (
            <a
              href={formatRoute({ scope: server.id, page: "overview" })}
              className="flex items-center gap-1.5 text-[13px] leading-[1.3] text-fg-2 hover:text-fg hover:underline"
            >
              <ConnectionDot server={server} />
              <span className="truncate">{server.name}</span>
            </a>
          )}
          <h1
            className={`truncate text-[18px] sm:text-[21px] font-semibold tracking-[-0.025em] text-fg ${
              server ? "leading-[1.3]" : ""
            }`}
          >
            {title}
          </h1>
        </div>
      </div>
      <div className="flex items-center gap-2.5 sm:gap-3 shrink-0">{children}</div>
    </header>
  );
}

export function RefreshButton({
  loading,
  disabled = false,
  onClick,
}: {
  loading: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={loading || disabled}
      aria-label="Refresh this page"
      className={buttonGhost}
    >
      <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
      <span className="hidden sm:inline">Refresh</span>
    </button>
  );
}

export function AddServerLink() {
  return (
    <a href="#add-server" className={buttonPrimary}>
      <Plus className="h-4 w-4" strokeWidth={2.2} />
      Add server
    </a>
  );
}

/** Opens the form for a new app, or first the choice of server. */
export function NewAppLink({ scope, disabled = false }: { scope: string; disabled?: boolean }) {
  const content = (
    <>
      <Plus className="h-4 w-4" strokeWidth={2.2} />
      New app
    </>
  );
  if (disabled) {
    return (
      <button type="button" disabled className={buttonPrimary}>
        {content}
      </button>
    );
  }
  return (
    <a href={formatRoute({ scope, page: "apps", newApp: true })} className={buttonPrimary}>
      {content}
    </a>
  );
}
