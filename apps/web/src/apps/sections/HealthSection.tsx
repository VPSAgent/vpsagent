import { useState } from "react";
import type { AppRecord } from "../../api";
import { Loader2, RefreshCw } from "../../components/Icons";
import { buttonPrimary, buttonSecondary } from "../../components/PageHeader";
import { errorMessage } from "../../errors";
import { formatRelativeTime } from "../../format";
import { formatSafetyCheckHealth, type HealthBadge } from "../../health-display";
import { useApi } from "../../server/ServerScope";
import { isAsleep } from "../asleep";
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
        className={`mt-0.5 font-medium first-letter:uppercase ${TONE_CLASS[badge.tone] ?? "text-fg"}`}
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
          ? `On. ${app.slug} is restarted when it stops answering.`
          : `Off. ${app.slug} is not restarted by itself.`,
      );
    } catch (err) {
      setError(errorMessage(err, "Could not change this."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-[13px]">
      {isAsleep(app) ? (
        <p className="text-muted">
          This app is asleep because nobody visited it. That is fine: the next visit wakes it, and
          its health is checked again then.
        </p>
      ) : inspectData && health ? (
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
                ? "Safely separated from other apps"
                : "Not safely separated. Ask your AI to check this app’s setup."}
            </span>
            <span className="text-muted tabular-nums">
              Running parts: {inspectData.containers.length}{" "}
              &middot; State:{" "}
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
            <HealthTile label="App says it is" badge={health.dockerLiveness} />
            <HealthTile label="Regular check" badge={health.monitoredHttp} />
            <HealthTile label="Check right now" badge={health.liveHttpProbe} />
          </div>
        </div>
      ) : (
        <p className="text-muted">
          Nothing is known about this app’s health yet.
        </p>
      )}
      <div className="rounded-xl border border-line bg-canvas p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1 min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13px] font-semibold text-fg">
              Restart automatically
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
                  ? "On" : "Off"
                : selfHealingError
                  ? "Unavailable"
                  : "Loading…"}
            </span>
          </div>
          <p className="text-[13px] text-muted">
            Restarts this app when it stops answering (up to{" "}
            {selfHealing?.maxAttempts ?? 3} tries per hour, with a{" "}
            {selfHealing?.cooldownMinutes ?? 5}-minute pause between restarts, and sends you an alert if alerts are on).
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
                ? ` · Last restart ${formatRelativeTime(selfHealing.lastAttemptAt)}`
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
            Try again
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
            : "Turn on"}
        </button>
        )}
      </div>
    </div>
  );
}
