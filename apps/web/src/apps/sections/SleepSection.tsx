import { useEffect, useState } from "react";
import type { AppRecord } from "../../api";
import { Loader2 } from "../../components/Icons";
import { buttonPrimary } from "../../components/PageHeader";
import { errorMessage } from "../../errors";
import { formatRelativeTime } from "../../format";
import { useApi } from "../../server/ServerScope";
import { isAsleep } from "../asleep";
import type { SectionProps } from "../types";
import { SLEEP_CHOICES, SUGGESTED_SLEEP_HOURS } from "../sleep-choices";

/** Lets an app sleep while nobody visits it, and shows how that goes. */
export function SleepSection({
  app,
  onRefresh,
  setError,
  setNotice,
}: SectionProps & { app: AppRecord }) {
  const api = useApi();
  // What the server confirmed, until the list of apps shows it too.
  const [saved, setSaved] = useState<AppRecord["sleep"] | null>(null);
  useEffect(() => setSaved(null), [app.sleep]);
  const sleep = saved ?? app.sleep;
  const current = sleep?.afterHours ?? null;
  const [picked, setPicked] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const value = picked ?? String(current ?? "");
  const chosen = value === "" ? null : Number(value);
  const switches = (chosen === null) !== (current === null);

  const save = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.updateAppSettings(app.slug, { sleepAfterHours: chosen });
      setNotice(
        chosen === null
          ? `${app.name} no longer sleeps.`
          : `Saved. ${app.name} falls asleep after ${labelOf(chosen)} without visitors.`,
      );
      setSaved(res.app.sleep ?? null);
      setPicked(null);
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not change when this app sleeps."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="surface-panel p-5 sm:p-6 space-y-4">
      <div>
        <h2 className="section-title">Sleep when nobody visits</h2>
        <p className="text-[13px] text-muted mt-0.5">
          A sleeping app uses no memory. The next visit wakes it, which usually takes a few seconds.
        </p>
      </div>

      {!sleep ? (
        <p className="text-[13px] text-muted">
          This server needs an update before its apps can sleep.
        </p>
      ) : sleep.cannotSleepBecause && current === null ? (
        <p className="text-[13px] text-muted">{sleep.cannotSleepBecause}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-full sm:w-80">
              <label htmlFor="app-sleep-after" className="field-label">
                Fall asleep after
              </label>
              <select
                id="app-sleep-after"
                value={value}
                disabled={saving}
                aria-describedby="app-sleep-warning"
                onChange={(e) => setPicked(e.target.value)}
                className="field-input w-full rounded-lg px-3 py-2 text-sm"
              >
                <option value="">Never (always on)</option>
                {SLEEP_CHOICES.map(([hours, label]) => (
                  <option key={hours} value={hours}>
                    {label} without visitors
                    {hours === SUGGESTED_SLEEP_HOURS ? " (suggested)" : ""}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              disabled={saving || chosen === current}
              onClick={() => void save()}
              className={buttonPrimary}
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {saving ? "Saving…" : "Save"}
            </button>
          </div>

          {chosen !== null && (
            <p className="text-[13px] text-muted">
              {app.runtimeOptions?.template === "miniflux"
                ? "Miniflux collects no news while it sleeps. It catches up after it wakes, but may miss items that a site only shows for a short time."
                : "Not for apps that work without visitors, such as chat bots, email senders or anything on its own clock: that work stops while the app sleeps. Scheduled tasks you add under Tasks still run."}
            </p>
          )}
          <div id="app-sleep-warning" role="status">
            {switches && (
              <p className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-[13px] text-warn">
                Saving this briefly cuts live connections (such as chats or terminals) of all apps
                on this server. They normally reconnect by themselves. Falling asleep and waking up
                do not do that.
              </p>
            )}
          </div>

          {current !== null && (
            <dl className="grid grid-cols-1 sm:grid-cols-3 gap-px overflow-hidden rounded-lg border border-line bg-line">
              {(
                [
                  [
                    "Now",
                    isAsleep(app)
                      ? `Fell asleep ${formatRelativeTime(sleep.asleepSince!)}`
                      : app.status === "running"
                        ? "Awake"
                        : "Not running",
                  ],
                  [
                    "Last visit",
                    sleep.lastVisitAt ? formatRelativeTime(sleep.lastVisitAt) : "None seen yet",
                  ],
                  [
                    "Woken by visitors in the last 24 hours",
                    sleep.wakesLastDay === 1 ? "1 time" : `${sleep.wakesLastDay} times`,
                  ],
                ] as const
              ).map(([label, text]) => (
                <div key={label} className="bg-surface px-4 py-3 min-w-0">
                  <dt className="text-[13px] text-muted">{label}</dt>
                  <dd className="mt-1 text-sm">{text}</dd>
                </div>
              ))}
            </dl>
          )}
        </>
      )}
    </section>
  );
}

const labelOf = (hours: number) =>
  SLEEP_CHOICES.find(([choice]) => choice === hours)?.[1] ?? `${hours} hours`;
