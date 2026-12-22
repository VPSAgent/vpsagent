import { useCallback, useEffect, useState } from "react";
import { Check, DatabaseBackup, Loader2 } from "./Icons";
import type { BackupRunRecord, BackupStorageSettings } from "../api";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";
import { buttonPrimary, buttonSecondary } from "./PageHeader";
import { formatFullTime } from "../format";
import { LoadFailed } from "./LoadFailed";

const RUN_STATUS: Record<string, string> = {
  running: "Running",
  succeeded: "Done",
  partial: "Partly done",
  failed: "Failed",
};

/** The server plans in UTC (world time); the owner thinks in their own time. */
function hourLabel(hourUtc: number): string {
  const at = new Date();
  at.setUTCHours(hourUtc, 0, 0, 0);
  const own = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `${own} (${String(hourUtc).padStart(2, "0")}:00 UTC)`;
}

interface ScheduledBackupsPanelProps {
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
}

export function ScheduledBackupsPanel({
  onError,
  onNotice,
}: ScheduledBackupsPanelProps) {
  const api = useApi();
  const [config, setConfig] = useState<BackupStorageSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [runs, setRuns] = useState<BackupRunRecord[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [region, setRegion] = useState("auto");
  const [bucket, setBucket] = useState("");
  const [prefix, setPrefix] = useState("vpsagent");
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secretAccessKey, setSecretAccessKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [hourUtc, setHourUtc] = useState(3);
  const [retention, setRetention] = useState(7);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [runningNow, setRunningNow] = useState(false);

  const applySettings = useCallback(
    (cfg: BackupStorageSettings, nextRuns?: BackupRunRecord[]) => {
      setConfig(cfg);
      setEnabled(cfg.enabled);
      setEndpoint(cfg.endpoint);
      setRegion(cfg.region || "auto");
      setBucket(cfg.bucket);
      setPrefix(cfg.prefix);
      setAccessKeyId(cfg.accessKeyId);
      setHourUtc(cfg.scheduleHourUtc);
      setRetention(cfg.retentionCount);
      if (nextRuns) setRuns(nextRuns);
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    void api
      .getBackupStorageSettings()
      .then((res) => {
        if (!cancelled) applySettings(res.settings, res.runs);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(errorMessage(err, "Could not load the backup settings."));
      });
    return () => {
      cancelled = true;
    };
  }, [api, applySettings, attempt]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    onError(null);
    onNotice(null);
    try {
      const res = await api.updateBackupStorageSettings({
        enabled,
        endpoint: endpoint.trim(),
        region: region.trim() || "auto",
        bucket: bucket.trim(),
        prefix: prefix.trim(),
        accessKeyId: accessKeyId.trim(),
        ...(secretAccessKey.trim()
          ? { secretAccessKey: secretAccessKey.trim() }
          : {}),
        ...(passphrase.trim()
          ? { encryptionPassphrase: passphrase.trim() }
          : {}),
        scheduleHourUtc: hourUtc,
        retentionCount: retention,
      });
      applySettings(res.settings);
      setSecretAccessKey("");
      setPassphrase("");
      onNotice(
        res.settings.enabled
          ? `Saved. Your apps are backed up every day at ${hourLabel(res.settings.scheduleHourUtc)}.`
          : "Saved. Daily backups are off.",
      );
    } catch (err) {
      onError(errorMessage(err, "Could not save backup settings."));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    onError(null);
    onNotice(null);
    try {
      await api.testBackupStorage({
        endpoint: endpoint.trim(),
        region: region.trim() || "auto",
        bucket: bucket.trim(),
        prefix: prefix.trim(),
        accessKeyId: accessKeyId.trim(),
        ...(secretAccessKey.trim()
          ? { secretAccessKey: secretAccessKey.trim() }
          : {}),
      });
      onNotice(
        "The connection works. VPSAgent can save, read and delete files there.",
      );
    } catch (err) {
      onError(errorMessage(err, "Could not connect to the backup storage."));
    } finally {
      setTesting(false);
    }
  };

  const handleRunNow = async () => {
    setRunningNow(true);
    onError(null);
    onNotice(null);
    try {
      const res = await api.runScheduledBackupsNow();
      applySettings(res.settings, res.runs);
      onNotice(res.run.summary || "Backup run finished.");
    } catch (err) {
      onError(errorMessage(err, "Backup run failed."));
    } finally {
      setRunningNow(false);
    }
  };

  // Never show empty fields as if they were the saved settings: saving them would wipe those.
  if (!config) {
    return loadError ? (
      <LoadFailed
        onRetry={() => {
          setLoadError(null);
          setAttempt((n) => n + 1);
        }}
      >
        {loadError}
      </LoadFailed>
    ) : (
      <div aria-busy="true" aria-label="Loading" className="h-52 rounded-[12px] skeleton-bar" />
    );
  }

  return (
    <form
      onSubmit={(e) => void handleSave(e)}
      className="surface-panel p-5 sm:p-6 space-y-5"
    >
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="section-title">
            Daily backups
          </h2>
          <span
            className={`inline-flex items-center rounded-md px-2 py-0.5 text-[12px] font-medium ${
              config?.enabled
                ? "bg-ok-soft text-ok"
                : "bg-surface-2 text-muted"
            }`}
          >
            {config?.enabled
              ? `Every day at ${hourLabel(config.scheduleHourUtc)}`
              : config?.hasSecretAccessKey
                ? "Off (storage is connected)"
                : "Not set up"}
          </span>
        </div>
        <p className="text-[13px] text-muted mt-1">
          Saves a locked copy of every app and its database outside this server, once a day. You need
          online storage of the “S3” kind, for example Cloudflare R2, Backblaze B2 or Amazon S3. Each
          backup is downloaded once to check it, which your storage provider may charge for.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <label className="block">
          <span className="field-label">
            Address of the storage (endpoint)
          </span>
          <input
            type="url"
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
            placeholder="https://<account>.r2.cloudflarestorage.com"
            className="field-input w-full rounded-lg px-3 py-2 text-sm"
          />
        </label>
        <label className="block">
          <span className="field-label">
            Bucket (the storage folder you created there)
          </span>
          <input
            type="text"
            value={bucket}
            onChange={(e) => setBucket(e.target.value)}
            placeholder="my-vps-backups"
            className="field-input w-full rounded-lg px-3 py-2 text-sm"
          />
        </label>
        <label className="block">
          <span className="field-label"> Region (“auto” if you are not sure) </span>
          <input
            type="text"
            value={region}
            onChange={(e) => setRegion(e.target.value)}
            placeholder="auto"
            className="field-input w-full rounded-lg px-3 py-2 text-sm"
          />
        </label>
        <label className="block">
          <span className="field-label">
            Folder inside the bucket
          </span>
          <input
            type="text"
            value={prefix}
            onChange={(e) => setPrefix(e.target.value)}
            placeholder="vpsagent"
            className="field-input w-full rounded-lg px-3 py-2 text-sm"
          />
        </label>
        <label className="block">
          <span className="field-label">
            Access key ID (the user name)
          </span>
          <input
            type="text"
            value={accessKeyId}
            onChange={(e) => setAccessKeyId(e.target.value)}
            placeholder="AKIA..."
            className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
          />
        </label>
        <label className="block">
          <span className="field-label">
            Secret access key (the password)
          </span>
          <input
            type="password"
            value={secretAccessKey}
            onChange={(e) => setSecretAccessKey(e.target.value)}
            placeholder={
              config?.hasSecretAccessKey
                ? "Leave empty to keep the saved one"
                : "Paste your secret access key"
            }
            className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
          />
        </label>
        <label className="block">
          <span className="field-label">
            Time of day
          </span>
          <select
            value={hourUtc}
            onChange={(e) => setHourUtc(Number(e.target.value))}
            className="field-input w-full rounded-lg px-3 py-2 text-sm tabular-nums"
          >
            {Array.from({ length: 24 }, (_, hr) => (
              <option key={hr} value={hr}>
                {hourLabel(hr)}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="field-label">
            How many backups to keep per app
          </span>
          <input
            type="number"
            min={1}
            max={30}
            value={retention}
            onChange={(e) =>
              setRetention(Math.max(1, Math.min(30, Number(e.target.value) || 7)))
            }
            className="field-input w-full rounded-lg px-3 py-2 text-sm tabular-nums"
          />
        </label>
      </div>

      <label className="block">
        <span className="field-label">
          Password for the backups (optional)
        </span>
        <input
          type="password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          placeholder={
            config?.hasEncryptionKey
              ? "Leave empty to keep the current one"
              : "Leave empty to create a strong one, or type 12 or more characters"
          }
          className="field-input w-full rounded-lg px-3 py-2 text-sm"
        />
        <span className="mt-1 block text-[12px] text-subtle">
          Older backups can only be opened with the password they were made with, so change it only if you must.
        </span>
      </label>

      <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          className="tick"
        />
        Back up every day
      </label>

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={testing || !endpoint.trim() || !bucket.trim()}
            onClick={() => void handleTest()}
            className={buttonSecondary}
          >
            {testing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            {testing ? "Testing…" : "Test connection"}
          </button>
          {config?.hasSecretAccessKey && (
            <button
              type="button"
              disabled={runningNow}
              onClick={() => void handleRunNow()}
              className={buttonSecondary}
            >
              {runningNow ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <DatabaseBackup className="h-3.5 w-3.5" />
              )}
              {runningNow ? "Backing up…" : "Back up all apps now"}
            </button>
          )}
        </div>
        <button type="submit" disabled={saving} className={buttonPrimary}>
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {saving ? "Saving…" : "Save backup settings"}
        </button>
      </div>

      {runs.length > 0 && (
        <div className="border-t border-line pt-4 space-y-2">
          <h3 className="text-[13px] font-medium text-fg">Latest backups</h3>
          <ul className="space-y-1.5 text-[13px]">
            {runs.slice(0, 5).map((run) => (
              <li
                key={run.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-3 py-2"
              >
                <div className="min-w-0 flex items-center gap-2">
                  <span
                    className={`inline-flex items-center rounded px-1.5 py-0.5 text-[12px] font-medium ${
                      run.status === "succeeded"
                        ? "bg-ok-soft text-ok"
                        : run.status === "partial"
                          ? "bg-warn-soft text-warn"
                          : run.status === "failed"
                            ? "bg-bad-soft text-bad"
                            : "bg-surface-2 text-muted"
                    }`}
                  >
                    {RUN_STATUS[run.status] ?? run.status}
                  </span>
                  <span className="text-fg truncate">
                    {run.summary ||
                      `${run.appsSucceeded} of ${run.appsAttempted} apps backed up`}
                  </span>
                </div>
                <span className="text-[12px] text-subtle tabular-nums shrink-0">
                  {formatFullTime(run.startedAt)} {run.trigger === "scheduled" ? "(daily)" : "(started by you)"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </form>
  );
}
