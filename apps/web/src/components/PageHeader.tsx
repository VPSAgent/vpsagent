import type { ReactNode } from "react";

/** Consistent page title block: title, one-line description, optional actions. */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
      <div className="min-w-0">
        <h2 className="text-[24px] font-medium tracking-[-0.035em] text-fg leading-tight">
          {title}
        </h2>
        {description && (
          <p className="mt-1.5 text-[14px] text-muted leading-relaxed">
            {description}
          </p>
        )}
      </div>
      {actions && (
        <div className="flex flex-wrap items-center gap-2.5">
          {actions}
        </div>
      )}
    </div>
  );
}

/** Small section heading used inside pages. */
export function SectionHeading({
  title,
  action,
}: {
  title: string;
  action?: ReactNode;
}) {
  return (
    <div className="mb-3 flex items-baseline justify-between gap-3">
      <h2 className="text-[16px] font-semibold tracking-[-0.02em] text-fg">
        {title}
      </h2>
      {action}
    </div>
  );
}

export const buttonPrimary =
  "btn-press inline-flex items-center justify-center gap-2 min-h-[36px] rounded-[7px] bg-primary px-3.5 py-1.5 text-[13px] font-semibold text-on-primary hover:bg-primary-hover disabled:opacity-50 whitespace-nowrap cursor-pointer";

export const buttonSecondary =
  "btn-press inline-flex items-center justify-center gap-2 min-h-[36px] rounded-[7px] border border-line-strong bg-surface-2 px-3.5 py-1.5 text-[13px] font-medium text-fg hover:border-muted disabled:opacity-50 whitespace-nowrap cursor-pointer";

export const buttonGhost =
  "btn-press inline-flex items-center justify-center gap-1.5 min-h-[36px] rounded-[7px] px-2.5 py-1.5 text-[13px] font-medium text-muted hover:text-fg hover:bg-surface-2 disabled:opacity-50 whitespace-nowrap cursor-pointer";

export const buttonDanger =
  "btn-press inline-flex items-center justify-center gap-2 min-h-[36px] rounded-[7px] border border-bad-line bg-bad-soft px-3.5 py-1.5 text-[13px] font-semibold text-bad hover:bg-bad/20 disabled:opacity-40 cursor-pointer";
