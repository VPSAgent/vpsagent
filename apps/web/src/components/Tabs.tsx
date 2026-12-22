import { useRef } from "react";

/** A small row of choices that switches what is shown below. Arrow keys work too. */
export function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
  panelId,
}: {
  label: string;
  tabs: ReadonlyArray<readonly [id: T, label: string]>;
  value: T;
  onChange: (value: T) => void;
  panelId: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: React.KeyboardEvent) => {
    const at = tabs.findIndex(([id]) => id === value);
    const last = tabs.length - 1;
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? last
          : e.key === "ArrowRight"
            ? (at + 1) % tabs.length
            : e.key === "ArrowLeft"
              ? (at + last) % tabs.length
              : null;
    if (next === null) return;
    e.preventDefault();
    onChange(tabs[next]![0]);
    ref.current?.querySelectorAll<HTMLElement>("[role=tab]")[next]?.focus();
  };
  return (
    <div
      ref={ref}
      role="tablist"
      aria-label={label}
      onKeyDown={onKeyDown}
      className="inline-flex max-w-full flex-wrap gap-0.5 rounded-[9px] border border-line bg-well p-1"
    >
      {tabs.map(([id, text]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={value === id}
          aria-controls={panelId}
          tabIndex={value === id ? 0 : -1}
          onClick={() => onChange(id)}
          className={`btn-press min-h-[34px] rounded-[6px] px-3 text-[13px] font-medium max-lg:min-h-[42px] cursor-pointer ${
            value === id ? "bg-surface-2 text-fg" : "text-muted hover:text-fg"
          }`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
