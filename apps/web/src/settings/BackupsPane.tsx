import { useState } from "react";
import { Download, Loader2 } from "../components/Icons";
import { buttonPrimary } from "../components/PageHeader";
import { ScheduledBackupsPanel } from "../components/ScheduledBackupsPanel";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import { useMainApi } from "../server/ServersProvider";
import type { PaneProps } from "./types";

export function BackupsPane({ setError, setNotice }: PaneProps) {
  const { server } = useServerScope();
  return (
    <div className="space-y-6">
      <ScheduledBackupsPanel onError={setError} onNotice={setNotice} />
      {server.isMain ? (
        <SystemBackupCard setError={setError} setNotice={setNotice} />
      ) : (
        <p className="text-xs text-muted">
          Downloading a full server backup is only available on the main server for now.
        </p>
      )}
    </div>
  );
}

function SystemBackupCard({ setError, setNotice }: PaneProps) {
  const api = useMainApi();
  const [includeBackupAppData, setIncludeBackupAppData] = useState(true);
  const [backupDownloading, setBackupDownloading] = useState(false);

  const handleDownloadSystemBackup = async () => {
    setBackupDownloading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.downloadSystemBackup(includeBackupAppData);
      setNotice(
        `Downloaded ${res.filename} (${(res.sizeBytes / 1024).toFixed(1)} KB, secrets excluded).`,
      );
    } catch (err) {
      setError(errorMessage(err, "Could not download server backup."));
    } finally {
      setBackupDownloading(false);
    }
  };

  return (
      <section className="surface-panel rounded-xl p-6 space-y-5">
    <div>
      <h2 className="text-sm font-medium text-fg">Server backup</h2>
      <p className="text-xs text-muted mt-1">
        Download a safe archive of your VPSAgent database, reverse-proxy routes, app blueprints, and optionally all app data + Postgres dumps.
      </p>
    </div>

    <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-xs text-warn space-y-1">
      <p className="font-medium">Secrets are excluded on purpose</p>
      <p>
        For your protection, downloadable backups never include{" "}
        <code className="font-mono">.env</code> files or encryption keys. If you plan to migrate to a brand-new VPS, keep a separate offline copy of{" "}
        <code className="font-mono">/var/lib/vpsagent/.env</code> so your saved variables and tokens can be decrypted.
      </p>
    </div>

    <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer">
      <input
        type="checkbox"
        checked={includeBackupAppData}
        onChange={(e) => setIncludeBackupAppData(e.target.checked)}
        className="rounded border-line-strong bg-canvas accent-fg"
      />
      Include app <code className="font-mono text-xs">/app/data</code>{" "}
      files and live Postgres database dumps
    </label>

    <div className="flex justify-end">
      <button
        type="button"
        disabled={backupDownloading}
        onClick={() => void handleDownloadSystemBackup()}
        className={buttonPrimary}
      >
        {backupDownloading ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Download className="h-3.5 w-3.5" />
        )}
        {backupDownloading
          ? "Building archive..."
          : "Download server backup (.tar.gz)"}
      </button>
    </div>
    </section>
  );
}
