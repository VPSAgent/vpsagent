import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Layers, Plus } from "../components/Icons";
import { ALL_SERVERS, formatRoute, routeOnServer, type Route } from "../server/routes";
import type { DashboardServer } from "../server/server-list";

export function connectionLabel(server: DashboardServer): string | null {
  if (server.connection === "offline") return "Not reachable";
  if (server.connection === "watch-only") return "Watch only";
  return null;
}

export function ConnectionDot({ server }: { server: DashboardServer }) {
  const color =
    server.connection === "connected"
      ? "bg-cpu"
      : server.connection === "offline"
        ? "bg-bad"
        : "bg-muted";
  return (
    <span
      aria-hidden="true"
      className={`inline-block h-[7px] w-[7px] shrink-0 rounded-full ${color}`}
    />
  );
}

/** Chooses one server, or all of them. Only rendered when there are several. */
export function ServerSwitcher({
  servers,
  current,
  route,
  onNavigate,
}: {
  servers: DashboardServer[];
  /** Null while a page about all servers is open. */
  current: DashboardServer | null;
  route: Route;
  onNavigate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const choose = () => {
    setOpen(false);
    buttonRef.current?.focus();
    onNavigate?.();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) return;
    if (e.key === "Escape") {
      // Close only this list, not the mobile menu around it.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const links = [...(rootRef.current?.querySelectorAll<HTMLElement>("a") ?? [])];
    const at = links.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "ArrowDown" ? at + 1 : at <= 0 ? links.length - 1 : at - 1;
    links[next % links.length]?.focus();
  };

  return (
    <div
      ref={rootRef}
      onKeyDown={onKeyDown}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-label={`Showing ${current?.name ?? "all servers"}. Choose a server`}
        onClick={() => setOpen((v) => !v)}
        className="btn-press flex min-h-[46px] w-full items-center gap-2.5 rounded-[9px] border border-line-strong bg-surface-2 px-3 text-left hover:border-muted cursor-pointer"
      >
        {current ? (
          <ConnectionDot server={current} />
        ) : (
          <Layers className="h-4 w-4 shrink-0 text-muted" />
        )}
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-fg">
          {current?.name ?? "All servers"}
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-muted ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <ul className="mt-1.5 max-h-[50vh] overflow-y-auto rounded-[9px] border border-line-strong bg-surface p-1">
          <li className="mb-1 border-b border-line pb-1">
            <a
              href={formatRoute(routeOnServer(route, ALL_SERVERS))}
              onClick={choose}
              aria-current={current ? undefined : "true"}
              className="flex min-h-[44px] items-center gap-2.5 rounded-[7px] px-2.5 text-[14px] text-fg hover:bg-surface-2"
            >
              <Layers className="h-4 w-4 shrink-0 text-muted" />
              <span className="flex-1">All servers</span>
              {!current && <Check className="h-4 w-4 shrink-0 text-cpu" />}
            </a>
          </li>
          {servers.map((server) => {
            const selected = server.id === current?.id;
            const note = connectionLabel(server);
            return (
              <li key={server.id}>
                <a
                  href={formatRoute(routeOnServer(route, server.id))}
                  onClick={choose}
                  aria-current={selected ? "true" : undefined}
                  className="flex min-h-[44px] items-center gap-2.5 rounded-[7px] px-2.5 py-1.5 hover:bg-surface-2"
                >
                  <ConnectionDot server={server} />
                  <span className="min-w-0 flex-1 leading-[1.35]">
                    <span className="block truncate text-[14px] text-fg">
                      {server.name}
                    </span>
                    {note && <span className="block text-[12px] text-muted">{note}</span>}
                  </span>
                  {selected && <Check className="h-4 w-4 shrink-0 text-cpu" />}
                </a>
              </li>
            );
          })}
          <li className="mt-1 border-t border-line pt-1">
            <a
              href="#add-server"
              onClick={choose}
              className="flex min-h-[44px] items-center gap-2 rounded-[7px] px-2.5 text-[14px] text-fg-2 hover:bg-surface-2 hover:text-fg"
            >
              <Plus className="h-4 w-4 shrink-0 text-muted" />
              Add server
            </a>
          </li>
        </ul>
      )}
    </div>
  );
}
