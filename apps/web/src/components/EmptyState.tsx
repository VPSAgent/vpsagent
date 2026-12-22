import type { ReactNode } from "react";

/** Says why a page or list is empty and what to do next. */
export function EmptyState({
  title,
  children,
  actions,
}: {
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section className="surface-panel px-6 py-12 text-center">
      <h2 className="text-[17px] font-semibold text-fg break-words">{title}</h2>
      {children && (
        <div className="mx-auto mt-1.5 max-w-md text-[14px] leading-relaxed text-muted">
          {children}
        </div>
      )}
      {actions && <div className="mt-4 flex flex-wrap justify-center gap-2.5">{actions}</div>}
    </section>
  );
}
