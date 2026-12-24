import { useEffect, useId, useState } from "react";
import { Loader2 } from "../../components/Icons";
import { Notice } from "../../components/Notice";
import { buttonPrimary, buttonSecondary } from "../../components/PageHeader";
import { TextField } from "../../components/TextField";
import { errorMessage } from "../../errors";
import { useApi } from "../../server/ServerScope";
import {
  INTERVALS,
  REPEAT_KINDS,
  type RepeatKind,
  type SchedulePreview,
  type TaskForm as Form,
  TIME_LIMITS,
  WEEKDAYS,
  formFields,
  formSchedule,
  readSchedulePreview,
} from "../tasks";

const CHECK_DELAY_MS = 350;
const selectClass = "field-input w-full rounded-[8px] px-3.5 py-2 text-[14px]";

function timeZones(): string[] {
  try {
    return ["UTC", ...Intl.supportedValuesOf("timeZone")];
  } catch {
    // An older browser: the name can still be typed.
    return ["UTC"];
  }
}

/** Adds or changes one task. The next runs are worked out by the server while you choose. */
export function TaskForm({
  slug,
  title,
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  slug: string;
  title: string;
  initial: Form;
  submitLabel: string;
  onSubmit: (fields: ReturnType<typeof formFields>) => Promise<void>;
  onCancel: () => void;
}) {
  const api = useApi();
  const id = useId();
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<SchedulePreview | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const change = (fields: Partial<Form>) => setForm((prev) => ({ ...prev, ...fields }));

  const wanted = JSON.stringify({ schedule: formSchedule(form), timeZone: form.timeZone.trim() });
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api
        .checkTaskSchedule(slug, JSON.parse(wanted), controller.signal)
        .then((answer) => {
          if (controller.signal.aborted) return;
          setPreview(readSchedulePreview(answer));
          setScheduleError(null);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setPreview(null);
          setScheduleError(errorMessage(err, "This schedule cannot be used."));
        });
    }, CHECK_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [api, slug, wanted]);

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSubmit(formFields(form));
    } catch (err) {
      setError(errorMessage(err, "The task could not be saved."));
      setSaving(false);
    }
  };

  const limits = TIME_LIMITS.some(([seconds]) => seconds === form.timeoutSeconds)
    ? TIME_LIMITS
    : [...TIME_LIMITS, [form.timeoutSeconds, `${form.timeoutSeconds} seconds`] as const];
  const hasTime = form.repeat === "daily" || form.repeat === "weekly" || form.repeat === "monthly";

  return (
    <form
      aria-label={title}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="surface-panel space-y-5 p-5 sm:p-6"
    >
      <h3 className="text-[17px] font-semibold text-fg">{title}</h3>

      <TextField
        label="Name"
        value={form.name}
        onChange={(name) => change({ name })}
        placeholder="Morning report"
        maxLength={60}
        required
      />

      <label className="block">
        <span className="field-label">Command</span>
        <textarea
          value={form.command}
          onChange={(e) => change({ command: e.target.value })}
          placeholder="npm run send-report"
          rows={3}
          maxLength={8000}
          required
          spellCheck={false}
          autoCapitalize="off"
          className="field-input w-full rounded-[8px] px-3.5 py-2 font-mono text-[14px]"
        />
        <span className="mt-1.5 block text-[13px] text-muted">
          It runs inside this app, with the app’s own Variables. Do not write passwords here.
        </span>
      </label>

      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block min-w-0">
          <span className="field-label">Repeat</span>
          <select
            value={form.repeat}
            onChange={(e) => change({ repeat: e.target.value as RepeatKind })}
            className={selectClass}
          >
            {REPEAT_KINDS.map(([kind, label]) => (
              <option key={kind} value={kind}>
                {label}
              </option>
            ))}
          </select>
        </label>

        {form.repeat === "interval" && (
          <label className="block min-w-0">
            <span className="field-label">How often</span>
            <select
              value={form.interval}
              onChange={(e) => change({ interval: e.target.value })}
              className={selectClass}
            >
              {INTERVALS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        {form.repeat === "monthly" && (
          <label className="block min-w-0">
            <span className="field-label">Day of the month</span>
            <select
              value={form.day}
              onChange={(e) => change({ day: Number(e.target.value) })}
              className={selectClass}
            >
              {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                <option key={day} value={day}>
                  {day > 28 ? `${day} (or the last day)` : day}
                </option>
              ))}
            </select>
          </label>
        )}
        {hasTime && (
          <TextField
            label="Time"
            type="time"
            value={form.time}
            onChange={(time) => change({ time })}
            required
          />
        )}
        {form.repeat === "cron" && (
          <TextField
            label="Cron expression"
            hint="Five parts: minute, hour, day of the month, month, weekday."
            value={form.cron}
            onChange={(cron) => change({ cron })}
            maxLength={100}
            required
            mono
          />
        )}
      </div>

      {form.repeat === "weekly" && (
        <fieldset>
          <legend className="field-label">Days</legend>
          <div className="flex flex-wrap gap-2">
            {WEEKDAYS.map(([day, label]) => {
              const isOn = form.days.includes(day);
              return (
                <label
                  key={day}
                  className={`btn-press inline-flex min-h-[44px] min-w-[52px] cursor-pointer items-center justify-center rounded-[8px] border px-3 text-[14px] has-focus-visible:outline-2 has-focus-visible:outline-ram ${
                    isOn
                      ? "border-cpu bg-surface-2 font-medium text-fg"
                      : "border-line-strong text-muted hover:text-fg"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={isOn}
                    onChange={() =>
                      change({
                        days: isOn ? form.days.filter((d) => d !== day) : [...form.days, day],
                      })
                    }
                    className="sr-only"
                  />
                  {label}
                </label>
              );
            })}
          </div>
        </fieldset>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Time zone"
          list={`${id}-zones`}
          value={form.timeZone}
          onChange={(timeZone) => change({ timeZone })}
          maxLength={64}
          required
        />
        <datalist id={`${id}-zones`}>
          {timeZones().map((zone) => (
            <option key={zone} value={zone} />
          ))}
        </datalist>
        <label className="block min-w-0">
          <span className="field-label">Stop it if it takes longer than</span>
          <select
            value={form.timeoutSeconds}
            onChange={(e) => change({ timeoutSeconds: Number(e.target.value) })}
            className={selectClass}
          >
            {limits.map(([seconds, label]) => (
              <option key={seconds} value={seconds}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div aria-live="polite" className="min-h-[72px]">
        {scheduleError ? (
          <Notice tone="warn" size="sm">
            {scheduleError}
          </Notice>
        ) : preview ? (
          <Notice tone="plain" size="sm">
            <p className="font-medium text-fg">{preview.scheduleText}</p>
            <p className="mt-0.5">Next runs: {preview.nextRuns.join(" · ")}</p>
          </Notice>
        ) : null}
      </div>

      {error && <Notice tone="bad">{error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2.5">
        <button type="button" onClick={onCancel} className={buttonSecondary}>
          Cancel
        </button>
        <button type="submit" disabled={saving || Boolean(scheduleError)} className={buttonPrimary}>
          {saving && <Loader2 className="h-4 w-4 animate-spin" />}
          {submitLabel}
        </button>
      </div>
    </form>
  );
}
