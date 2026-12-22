import type { ReactNode } from "react";

/** First line of a page. The page name itself is in the top bar, so a title is optional. */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title?: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
      <div className="min-w-0">
        {title && (
          <h2 className="mb-1.5 text-[24px] font-medium tracking-[-0.035em] text-fg leading-tight break-words">
            {title}
          </h2>
        )}
        {description && (
          <p className="text-[14px] text-muted leading-relaxed">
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

/* The size and touch area of buttons are set by `.button` in index.css. */
export const buttonPrimary =
  "button btn-press bg-primary font-semibold text-on-primary hover:bg-primary-hover";

export const buttonSecondary =
  "button btn-press border border-line-strong bg-surface-2 font-medium text-fg hover:border-muted";

/** For actions that matter less than their neighbours. */
export const buttonGhost =
  "button btn-press px-3 font-medium text-fg-2 hover:bg-surface-2 hover:text-fg";

export const buttonDanger =
  "button btn-press border border-bad-line bg-bad-soft font-semibold text-bad hover:bg-bad/20";
