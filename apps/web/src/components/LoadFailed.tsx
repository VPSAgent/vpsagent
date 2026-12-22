import type { ReactNode } from "react";
import { Notice } from "./Notice";
import { buttonSecondary } from "./PageHeader";

/** Something could not be loaded, with a button to try again. */
export function LoadFailed({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  return (
    <Notice tone="bad">
      <span className="flex flex-wrap items-center justify-between gap-3">
        <span className="min-w-0 flex-1 basis-48">{children}</span>
        <button type="button" onClick={onRetry} className={buttonSecondary}>
          Try again
        </button>
      </span>
    </Notice>
  );
}
