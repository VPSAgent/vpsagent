import type { ReactNode } from "react";
import { Badge } from "../servers/Badge";
import type { Tone } from "../servers/server-facts";

/** One setting: what it is, how it stands now, and what you can do about it. */
export function SettingsCard({
  title,
  status,
  description,
  action,
  children,
}: {
  title: string;
  status?: { tone: Tone; label: string } | null | undefined;
  description?: ReactNode;
  /** The one button that belongs to the whole card. Forms have theirs in `CardButtons`. */
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="surface-panel space-y-5 p-5 sm:p-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between sm:gap-8">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h2 className="section-title">{title}</h2>
            {status && <Badge {...status} />}
          </div>
          {description && (
            <p className="mt-1 max-w-[68ch] text-[14px] leading-relaxed text-muted">{description}</p>
          )}
        </div>
        {action && <div className="flex shrink-0 flex-wrap items-center gap-2.5">{action}</div>}
      </div>
      {children}
    </section>
  );
}

/** The last line of a form. The main button comes last, so it is always bottom right. */
export function CardButtons({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-end gap-2.5">{children}</div>;
}

/** Things most people never need. */
export function MoreOptions({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details>
      <summary className="w-fit cursor-pointer py-1 text-[14px] font-medium text-fg-2 hover:text-fg">
        {label}
      </summary>
      <div className="space-y-4 pt-3">{children}</div>
    </details>
  );
}
