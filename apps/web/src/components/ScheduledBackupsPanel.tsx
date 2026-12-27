import { useCallback, useEffect, useState } from "react";
import { DatabaseBackup, Loader2 } from "./Icons";
import type { BackupRunRecord, BackupStorageSettings } from "../api";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";
import { buttonPrimary, buttonSecondary } from "./PageHeader";
import { formatFullTime } from "../format";
import { LoadFailed } from "./LoadFailed";
import { CardButtons, MoreOptions, SettingsCard } from "../settings/SettingsCard";
import { Switch } from "./Switch";
import { TextField } from "./TextField";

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

  const isSetUp = config?.hasSecretAccessKey === true;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    onError(null);
    onNotice(null);
    try {
      const res = await api.updateBackupStorageSettings({
        // Filling in the form for the first time is meant to turn them on.
        enabled: isSetUp ? enabled : true,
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

  const canTest = Boolean(
    endpoint.trim() &&
      bucket.trim() &&
      accessKeyId.trim() &&
      (secretAccessKey.trim() || config.hasSecretAccessKey),
  );

  return (
    <SettingsCard
      title="Daily backups"
      status={
        config.enabled
          ? { tone: "ok", label: "On" }
          : { tone: "muted", label: isSetUp ? "Off" : "Not set up" }
      }
      description={
        config.enabled
          ? `Every day at ${hourLabel(config.scheduleHourUtc)}, a locked copy of every app and its database is saved outside this server.`
          : "Once a day, saves a locked copy of every app and its database outside this server. If the server breaks, you still have your apps."
      }
      action={
        isSetUp && (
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
            {runningNow ? "Backing up…" : "Back up now"}
          </button>
        )
      }
    >
      <form onSubmit={(e) => void handleSave(e)} className="space-y-6">
        {isSetUp && (
          <Switch
            checked={enabled}
            onChange={setEnabled}
            label="Back up every day"
            hint={enabled === config.enabled ? undefined : "Click Save to apply this."}
          />
        )}

        <fieldset className="space-y-4">
          <legend className="text-[15px] font-medium text-fg">Where to save them</legend>
          <p className="text-[14px] text-muted">
            You need online storage of the “S3” kind, for example Cloudflare R2, Backblaze B2 or
            Amazon S3. Create a bucket (a storage folder) and an access key there, then copy the
            details here.
          </p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <TextField
              label="Storage address (endpoint)"
              type="url"
              value={endpoint}
              onChange={setEndpoint}
              placeholder="https://<account>.r2.cloudflarestorage.com"
              required
            />
            <TextField
              label="Bucket name"
              value={bucket}
              onChange={setBucket}
              placeholder="my-vps-backups"
              required
            />
            <TextField
              label="Access key ID"
              autoComplete="off"
              value={accessKeyId}
              onChange={setAccessKeyId}
              placeholder="AKIA..."
              required
              mono
            />
            <TextField
              label="Secret access key"
              type="password"
              autoComplete="off"
              value={secretAccessKey}
              onChange={setSecretAccessKey}
              placeholder={isSetUp ? "Leave empty to keep the saved one" : "Paste it here"}
              required={!isSetUp}
              mono
            />
          </div>
        </fieldset>

        <fieldset className="space-y-4">
          <legend className="mb-4 text-[15px] font-medium text-fg">When, and how many</legend>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="block">
              <span className="field-label">Time of day</span>
              <select
                value={hourUtc}
                onChange={(e) => setHourUtc(Number(e.target.value))}
                className="field-input w-full rounded-[8px] px-3.5 py-2 text-[14px] tabular-nums"
              >
                {Array.from({ length: 24 }, (_, hr) => (
                  <option key={hr} value={hr}>
                    {hourLabel(hr)}
                  </option>
                ))}
              </select>
            </label>
            <TextField
              label="Backups to keep per app"
              hint="From 1 to 30. Older ones are deleted."
              type="number"
              min={1}
              max={30}
              value={retention}
              onChange={(value) => setRetention(Math.max(1, Math.min(30, Number(value) || 7)))}
            />
          </div>
        </fieldset>

        <MoreOptions label="More options">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <TextField
              label="Region"
              hint="Keep “auto”, unless your storage provider names one."
              value={region}
              onChange={setRegion}
              placeholder="auto"
            />
            <TextField
              label="Folder inside the bucket"
              value={prefix}
              onChange={setPrefix}
              placeholder="vpsagent"
            />
          </div>
          <TextField
            label="Password for the backups"
            hint="Older backups only open with the password they were made with, so change it only if you must."
            type="password"
            autoComplete="new-password"
            value={passphrase}
            onChange={setPassphrase}
            placeholder={
              config.hasEncryptionKey
                ? "Leave empty to keep the current one"
                : "Leave empty to create a strong one, or type 12 or more characters"
            }
          />
          <p className="text-[13px] text-muted">
            Each backup is downloaded once to check it. Your storage provider may charge for that.
          </p>
        </MoreOptions>

        <CardButtons>
          <button
            type="button"
            disabled={testing || !canTest}
            onClick={() => void handleTest()}
            className={buttonSecondary}
          >
            {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {testing ? "Testing…" : "Test connection"}
          </button>
          <button type="submit" disabled={saving} className={buttonPrimary}>
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {saving ? "Saving…" : isSetUp ? "Save" : "Turn on daily backups"}
          </button>
        </CardButtons>
      </form>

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
    </SettingsCard>
  );
}
