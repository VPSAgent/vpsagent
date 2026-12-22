import { Layers } from "./Icons";

/** Which server something belongs to. Looks the same on every page. */
export function ServerTag({ name, strong = false }: { name: string; strong?: boolean }) {
  return (
    <span
      title={`Server: ${name}`}
      className={`inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-[6px] border px-2 py-0.5 text-[12px] font-medium ${
        strong ? "border-info-line bg-info-soft text-info" : "border-line-strong bg-surface-2 text-fg-2"
      }`}
    >
      <Layers className="h-3 w-3 shrink-0" />
      <span className="sr-only">Server: </span>
      <span className="truncate">{name}</span>
    </span>
  );
}
