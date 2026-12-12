import { memo } from "react";
import type { AppRecord } from "../api";
import { AppIcon } from "./AppIcon";
import { ChevronRight } from "./Icons";

const STATUS: Record<
  AppRecord["status"],
  { label: string; textClass: string; dotClass: string }
> = {
  running: {
    label: "Running",
    textClass: "text-fg-2",
    dotClass: "bg-cpu",
  },
  building: {
    label: "Building",
    textClass: "text-warn",
    dotClass: "bg-warn",
  },
  provisioning: {
    label: "Starting",
    textClass: "text-warn",
    dotClass: "bg-warn",
  },
  stopped: {
    label: "Stopped",
    textClass: "text-muted",
    dotClass: "bg-muted",
  },
  error: {
    label: "Error",
    textClass: "text-bad font-medium",
    dotClass: "bg-bad",
  },
};

export const AppStatus = memo(function AppStatus({
  status,
}: {
  status: AppRecord["status"];
}) {
  const s = STATUS[status] ?? STATUS.stopped;
  return (
    <span
      className={`inline-flex items-center gap-[7px] text-[13px] whitespace-nowrap ${s.textClass}`}
    >
      <span
        className={`inline-block h-[7px] w-[7px] rounded-full shrink-0 ${s.dotClass}`}
      />
      {s.label}
    </span>
  );
});

export function formatExpiryShort(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return "Expired";
  const hours = Math.ceil(ms / (60 * 60 * 1000));
  if (hours < 24) return `${hours}h left`;
  const days = Math.ceil(hours / 24);
  return `${days}d left`;
}

/** A clickable app tile: icon, name, status, address. Opens the app's page. */
export const AppCard = memo(function AppCard({
  app,
  onOpen,
}: {
  app: AppRecord;
  onOpen: (slug: string) => void;
}) {
  const failing = app.status === "error";
  const expiryLabel = app.previewOfSlug
    ? formatExpiryShort(app.previewExpiresAt)
    : null;
  return (
    <button
      type="button"
      onClick={() => onOpen(app.slug)}
      className={`btn-press group w-full text-left rounded-[12px] border bg-surface px-4 py-4 hover:bg-surface-2 cursor-pointer ${
        failing ? "border-bad-line" : "border-line hover:border-line-strong"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <AppIcon slug={app.slug} size="md" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-[14px] font-medium text-fg">
                {app.name}
              </span>
              {app.previewOfSlug && (
                <span className="shrink-0 rounded-full border border-line-strong bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-muted">
                  Preview
                </span>
              )}
            </div>
            <p className="mt-0.5 truncate text-[13px] text-muted">
              {app.domain ?? "Private network"}
            </p>
          </div>
        </div>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted group-hover:text-fg mt-1" />
      </div>
      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-rule text-[12px] text-muted">
        <AppStatus status={app.status} />
        <div className="flex items-center gap-2.5 tabular-nums">
          {app.detectedRuntime && <span>{app.detectedRuntime}</span>}
          <span>{app.memoryLimitMb} MB</span>
          {expiryLabel && <span className="text-warn">{expiryLabel}</span>}
        </div>
      </div>
    </button>
  );
});
