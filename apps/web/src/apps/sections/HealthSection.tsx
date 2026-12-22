import { useState } from "react";
import type { AppRecord } from "../../api";
import { Loader2, RefreshCw } from "../../components/Icons";
import { buttonPrimary, buttonSecondary } from "../../components/PageHeader";
import { errorMessage } from "../../errors";
import { formatRelativeTime } from "../../format";
import { formatSafetyCheckHealth, type HealthBadge } from "../../health-display";
import { useApi } from "../../server/ServerScope";
import type { SectionProps } from "../types";
import type { AppSectionData } from "../useAppSection";

const TONE_CLASS: Partial<Record<HealthBadge["tone"], string>> = {
  healthy: "text-ok",
  unhealthy: "text-bad",
  warning: "text-warn",
};

function HealthTile({ label, badge }: { label: string; badge: HealthBadge }) {
  return (
    <div className="rounded-lg border border-line bg-canvas px-3.5 py-2.5">
      <p className="text-[12px] text-subtle">{label}</p>
      <p
        className={`mt-0.5 font-mono font-medium ${TONE_CLASS[badge.tone] ?? "text-fg"}`}
      >
        {badge.label}
      </p>
    </div>
  );
}

export function HealthSection({
  app,
  data,
  setError,
  setNotice,
}: Omit<SectionProps, "onRefresh"> & { app: AppRecord; data: AppSectionData }) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const { inspect: inspectData, selfHealing, selfHealingError } = data;
  const health = inspectData ? formatSafetyCheckHealth(inspectData) : null;

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.setAppSelfHealing(app.slug, enabled);
      data.setSelfHealing(res.selfHealing);
      setNotice(
        enabled
          ? `Self-healing enabled for "${app.slug}". VPSAgent will restart it automatically if health checks fail.`
          : `Self-healing turned off for "${app.slug}".`,
      );
    } catch (err) {
      setError(errorMessage(err, "Could not update self-healing."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-[13px]">
      {inspectData && health ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-4">
            <span
              className={`inline-flex items-center gap-1.5 font-medium ${
                inspectData.lockedApartmentCompliant
                  ? "text-ok"
                  : "text-bad"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  inspectData.lockedApartmentCompliant
                    ? "bg-ok"
                    : "bg-bad"
                }`}
              />
              {inspectData.lockedApartmentCompliant
                ? "Isolation verified"
                : "Safety warning: check config"}
            </span>
            <span className="text-muted tabular-nums">
              Containers: {inspectData.containers.length}{" "}
              &middot; Overall status:{" "}
              <span
                className={
                  inspectData.status === "running"
                    ? "text-ok font-medium"
                    : inspectData.status === "error"
                      ? "text-bad font-medium"
                      : "text-fg font-medium"
                }
              >
                {inspectData.status}
              </span>
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
            <HealthTile label="Docker liveness" badge={health.dockerLiveness} />
            <HealthTile label="Monitored HTTP health" badge={health.monitoredHttp} />
            <HealthTile label="Live HTTP probe" badge={health.liveHttpProbe} />
          </div>
        </div>
      ) : (
        <p className="text-muted">
          No container inspection data available.
        </p>
      )}
      <div className="rounded-xl border border-line bg-canvas p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1 min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13px] font-semibold text-fg">
              Automatic self-healing
            </h3>
            <span
              className={`inline-flex items-center rounded-md px-2 py-0.5 text-[12px] font-medium ${
                selfHealing?.enabled
                  ? "bg-ok-soft text-ok"
                  : selfHealingError && !selfHealing
                    ? "bg-bad-soft text-bad"
                    : "bg-surface-2 text-muted"
              }`}
            >
              {selfHealing
                ? selfHealing.enabled
                  ? "Active"
                  : "Off"
                : selfHealingError
                  ? "Unavailable"
                  : "Loading…"}
            </span>
          </div>
          <p className="text-[13px] text-muted">
            Automatically restarts this app if its Docker or HTTP health check fails (up to{" "}
            {selfHealing?.maxAttempts ?? 3} tries per hour, with a{" "}
            {selfHealing?.cooldownMinutes ?? 5}-minute pause between restarts, and sends you an alert).
          </p>
          {selfHealingError && (
            <p className="text-[12px] text-bad">
              {selfHealingError}
            </p>
          )}
          {selfHealing && (
            <p className="text-[12px] text-subtle tabular-nums">
              Restarts this hour: {selfHealing.attempts} of {selfHealing.maxAttempts}
              {selfHealing.lastAttemptAt
                ? ` · Last attempt ${formatRelativeTime(selfHealing.lastAttemptAt)}`
                : ""}
              {selfHealing.nextAttemptAt
                ? ` · Paused until ${new Date(selfHealing.nextAttemptAt).toLocaleTimeString()}`
                : ""}
            </p>
          )}
        </div>
        {selfHealingError && !selfHealing ? (
          <button
            type="button"
            onClick={data.reload}
            className={buttonSecondary}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        ) : (
        <button
          type="button"
          disabled={busy || !selfHealing}
          onClick={() =>
            void toggle(!(selfHealing?.enabled ?? false))
          }
          className={
            selfHealing?.enabled ? buttonSecondary : buttonPrimary
          }
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
          {selfHealing?.enabled
            ? "Turn off"
            : "Enable self-healing"}
        </button>
        )}
      </div>
    </div>
  );
}
