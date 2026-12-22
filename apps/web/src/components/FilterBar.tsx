import type { ReactNode } from "react";
import { Search } from "./Icons";

/** Search box with filters next to it, the same on every list. */
export function FilterBar({
  label,
  query,
  onQueryChange,
  children,
}: {
  label: string;
  query: string;
  onQueryChange: (query: string) => void;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <label className="relative min-w-0 flex-1 basis-60 sm:max-w-[380px]">
        <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
        <input
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder={label}
          aria-label={label}
          className="field-input w-full rounded-[8px] py-2 pl-10 pr-3.5 text-[14px]"
        />
      </label>
      <div className="flex min-w-0 gap-3 max-sm:w-full">{children}</div>
    </div>
  );
}

export function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: ReadonlyArray<readonly [value: string, label: string]>;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="field-input min-w-0 rounded-[8px] px-3 py-2 text-[14px] max-sm:flex-1 sm:max-w-[220px] cursor-pointer"
    >
      {options.map(([id, text]) => (
        <option key={id} value={id}>
          {text}
        </option>
      ))}
    </select>
  );
}
