import { useCallback, useEffect, useState } from "react";
import { Check, DatabaseBackup, Loader2 } from "./Icons";
import {
  api,
  type BackupRunRecord,
  type BackupStorageSettings,
} from "../api";
import { buttonPrimary, buttonSecondary } from "./PageHeader";

interface ScheduledBackupsPanelProps {
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
}

export function ScheduledBackupsPanel({
  onError,
  onNotice,
}: ScheduledBackupsPanelProps) {
  const [config, setConfig] = useState<BackupStorageSettings | null>(null);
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
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [applySettings]);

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
          ? `Automatic daily backups saved! Apps will back up every day at ${String(res.settings.scheduleHourUtc).padStart(2, "0")}:00 UTC.`
          : "External backup storage settings saved.",
      );
    } catch (err) {
      onError(
        err instanceof Error ? err.message : "Could not save backup settings.",
      );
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
        "Connection verified! VPSAgent can write and clean up encrypted backups in your bucket.",
      );
    } catch (err) {
      onError(
        err instanceof Error
          ? err.message
          : "Could not connect to external backup storage.",
      );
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
      onError(err instanceof Error ? err.message : "Backup run failed.");
    } finally {
      setRunningNow(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSave(e)}
      className="surface-panel rounded-xl p-6 space-y-5"
    >
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-medium text-fg">
            Automatic daily backups
          </h2>
          <span
            className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-medium ${
              config?.enabled
                ? "bg-ok-soft text-ok"
                : "bg-surface-2 text-muted"
            }`}
          >
            {config?.enabled
              ? `Daily at ${String(config.scheduleHourUtc).padStart(2, "0")}:00 UTC`
              : config?.hasSecretAccessKey
                ? "Connected (paused)"
                : "Not configured"}
          </span>
        </div>
        <p className="text-xs text-muted mt-1">
          Automatically back up every app and its Postgres database once a day to Cloudflare R2, AWS S3, Backblaze B2, or any S3-compatible bucket. Backups are encrypted on your server before upload and enable one-click restore on each app&rsquo;s Settings tab.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <label className="block">
          <span className="block text-xs font-medium text-muted mb-1.5">
            Storage endpoint URL (HTTPS)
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
          <span className="block text-xs font-medium text-muted mb-1.5">
            Bucket name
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
          <span className="block text-xs font-medium text-muted mb-1.5">
            Region
          </span>
          <input
            type="text"
            value={region}
            onChange={(e) => setRegion(e.target.value)}
            placeholder="auto"
            className="field-input w-full rounded-lg px-3 py-2 text-sm"
          />
        </label>
        <label className="block">
          <span className="block text-xs font-medium text-muted mb-1.5">
            Folder prefix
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
          <span className="block text-xs font-medium text-muted mb-1.5">
            Access Key ID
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
          <span className="block text-xs font-medium text-muted mb-1.5">
            Secret Access Key
          </span>
          <input
            type="password"
            value={secretAccessKey}
            onChange={(e) => setSecretAccessKey(e.target.value)}
            placeholder={
              config?.hasSecretAccessKey
                ? "Saved — enter a new key to replace"
                : "Paste your secret access key"
            }
            className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
          />
        </label>
        <label className="block">
          <span className="block text-xs font-medium text-muted mb-1.5">
            Daily run time (UTC)
          </span>
          <select
            value={hourUtc}
            onChange={(e) => setHourUtc(Number(e.target.value))}
            className="field-input w-full rounded-lg px-3 py-2 text-sm tabular-nums"
          >
            {Array.from({ length: 24 }, (_, hr) => (
              <option key={hr} value={hr}>
                {String(hr).padStart(2, "0")}:00 UTC
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="block text-xs font-medium text-muted mb-1.5">
            Keep last backups per app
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
        <span className="block text-xs font-medium text-muted mb-1.5">
          Backup encryption passphrase (optional)
        </span>
        <input
          type="password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          placeholder={
            config?.hasEncryptionKey
              ? "Encryption key active — leave blank to keep existing key"
              : "Leave blank to auto-generate a strong key, or enter 12+ characters"
          }
          className="field-input w-full rounded-lg px-3 py-2 text-sm"
        />
        <span className="mt-1 block text-[11px] text-subtle">
          Backups are encrypted with AES-256-GCM before leaving your VPS. Changing the key only affects new backups.
        </span>
      </label>

      <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          className="rounded border-line-strong bg-canvas accent-fg"
        />
        Enable automatic daily backups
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
            {testing ? "Testing..." : "Test connection"}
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
              {runningNow ? "Backing up apps..." : "Back up all apps now"}
            </button>
          )}
        </div>
        <button type="submit" disabled={saving} className={buttonPrimary}>
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {saving ? "Saving..." : "Save backup settings"}
        </button>
      </div>

      {runs.length > 0 && (
        <div className="border-t border-line pt-4 space-y-2">
          <h3 className="text-xs font-medium text-fg">Recent backup runs</h3>
          <ul className="space-y-1.5 text-xs">
            {runs.slice(0, 5).map((run) => (
              <li
                key={run.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-3 py-2"
              >
                <div className="min-w-0 flex items-center gap-2">
                  <span
                    className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      run.status === "succeeded"
                        ? "bg-ok-soft text-ok"
                        : run.status === "partial"
                          ? "bg-warn-soft text-warn"
                          : run.status === "failed"
                            ? "bg-bad-soft text-bad"
                            : "bg-surface-2 text-muted"
                    }`}
                  >
                    {run.status}
                  </span>
                  <span className="text-fg truncate">
                    {run.summary ||
                      `${run.appsSucceeded}/${run.appsAttempted} apps backed up`}
                  </span>
                </div>
                <span className="text-[11px] text-subtle tabular-nums shrink-0">
                  {new Date(run.startedAt).toLocaleString()} ({run.trigger})
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </form>
  );
}
