import { memo } from "react";
import type { AppRecord } from "../api";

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
