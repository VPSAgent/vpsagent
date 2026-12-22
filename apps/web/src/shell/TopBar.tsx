import type { ReactNode } from "react";
import { LogoMark } from "../brand/Logo";
import { Menu, Plus, RefreshCw } from "../components/Icons";
import type { DashboardServer } from "../server/server-list";
import { ConnectionDot } from "./ServerSwitcher";

/** Page title, the server it is about, and the page's main buttons. */
export function TopBar({
  title,
  server,
  menuOpen,
  onOpenMenu,
  children,
}: {
  title: string;
  /** Only when there are several servers and the page is about one of them. */
  server?: DashboardServer | null;
  menuOpen: boolean;
  onOpenMenu: () => void;
  children?: ReactNode;
}) {
  return (
    <header className="flex h-[64px] sm:h-[72px] items-center justify-between gap-3 border-b border-line">
      <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
        <button
          type="button"
          onClick={onOpenMenu}
          aria-label="Open navigation"
          aria-expanded={menuOpen}
          className="btn-press lg:hidden -ml-1.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[7px] text-muted hover:bg-surface-2 hover:text-fg cursor-pointer"
        >
          <Menu className="h-[18px] w-[18px]" />
        </button>
        <span className="hidden sm:inline-flex lg:hidden items-center text-fg">
          <LogoMark size={22} />
        </span>
        <div className="min-w-0 sm:border-l sm:border-line sm:pl-3.5 lg:border-none lg:pl-0">
          {server && (
            <p className="flex items-center gap-1.5 text-[12px] leading-[1.3] text-fg-2">
              <ConnectionDot server={server} />
              <span className="truncate">{server.name}</span>
            </p>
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
      aria-label="Refresh server data"
      className="btn-press inline-flex min-h-[36px] items-center gap-1.5 rounded-[7px] px-2 text-[13px] text-muted hover:text-fg disabled:opacity-60 cursor-pointer"
    >
      <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
      <span className="hidden sm:inline">
        {loading ? "Refreshing…" : disabled ? "Not reachable" : "Updated just now"}
      </span>
    </button>
  );
}

export function NewAppButton({
  disabled,
  onClick,
}: {
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="btn-press inline-flex min-h-[36px] items-center gap-1.5 rounded-[7px] bg-primary px-3 sm:px-3.5 text-[13px] sm:text-[14px] font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-50 whitespace-nowrap cursor-pointer"
    >
      <Plus className="h-4 w-4" strokeWidth={2.2} />
      <span>New app</span>
    </button>
  );
}
