import { useEffect, useRef } from "react";

export interface LinkTab {
  id: string;
  href: string;
  label: string;
  active: boolean;
  /** Shows a small dot: what is new there. */
  mark?: string | null;
  preload?: () => Promise<unknown>;
}

/** A row of links to the parts of a page. */
export function LinkTabs({
  label,
  tabs,
  nested = false,
  className = "",
}: {
  label: string;
  tabs: readonly LinkTab[];
  /** Below another row of tabs. It looks different, so it is clear which belongs to which. */
  nested?: boolean;
  className?: string;
}) {
  // On a phone the row is wider than the screen: bring the open one into view.
  const rowRef = useRef<HTMLElement>(null);
  const current = tabs.find((tab) => tab.active)?.id;
  useEffect(() => {
    const row = rowRef.current;
    const link = row?.querySelector<HTMLElement>("[aria-current=page]");
    if (!row || !link) return;
    row.scrollLeft = link.offsetLeft - row.offsetLeft - (row.clientWidth - link.offsetWidth) / 2;
  }, [current]);

  const rowLook = nested
    ? "w-fit max-w-full gap-0.5 rounded-[9px] border border-line bg-well p-1"
    : "gap-x-6 border-b border-line";
  const tabLook = (active: boolean) =>
    nested
      ? `min-h-[34px] rounded-[6px] px-3 text-[13px] max-lg:min-h-[42px] ${
          active ? "bg-surface-2 text-fg" : "text-muted hover:text-fg"
        }`
      : `min-h-[44px] border-b-2 text-[14px] ${
          active ? "border-cpu text-fg" : "border-transparent text-muted hover:text-fg"
        }`;
  return (
    <nav
      ref={rowRef}
      aria-label={label}
      className={`flex no-scrollbar overflow-x-auto ${rowLook} ${className}`}
    >
      {tabs.map(({ id, href, label: text, active, mark, preload }) => (
        <a
          key={id}
          href={href}
          onMouseEnter={() => void preload?.()}
          onFocus={() => void preload?.()}
          aria-current={active ? "page" : undefined}
          className={`btn-press inline-flex shrink-0 items-center gap-2 font-medium whitespace-nowrap ${tabLook(active)}`}
        >
          {text}
          {mark && (
            <span title={mark} className="h-2 w-2 shrink-0 rounded-full bg-cpu">
              <span className="sr-only">{mark}</span>
            </span>
          )}
        </a>
      ))}
    </nav>
  );
}
