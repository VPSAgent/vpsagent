import { memo } from "react";
import type { AppRecord } from "../api";
import { isAsleep } from "../apps/asleep";

const STATUS: Record<
  AppRecord["status"] | "asleep",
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
  asleep: {
    label: "Asleep",
    textClass: "text-fg-2",
    dotClass: "border-[1.5px] border-cpu",
  },
  error: {
    label: "Error",
    textClass: "text-bad font-medium",
    dotClass: "bg-bad",
  },
};

export const AppStatus = memo(function AppStatus({
  app,
}: {
  app: Pick<AppRecord, "status" | "sleep">;
}) {
  const s = STATUS[isAsleep(app) ? "asleep" : app.status] ?? STATUS.stopped;
  return (
    <span
      title={isAsleep(app) ? "No visitors for a while. The next visit wakes it." : undefined}
      className={`inline-flex items-center gap-[7px] text-[13px] whitespace-nowrap ${s.textClass}`}
    >
      <span
        className={`inline-block h-[7px] w-[7px] rounded-full shrink-0 ${s.dotClass}`}
      />
      {s.label}
    </span>
  );
});
