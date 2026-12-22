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
        <p className="text-[13px] text-muted">
          A backup of the whole server can only be downloaded from the main server for now.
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
        `Downloaded ${res.filename} (${(res.sizeBytes / 1024).toFixed(1)} KB, without passwords and keys).`,
      );
    } catch (err) {
      setError(errorMessage(err, "Could not download server backup."));
    } finally {
      setBackupDownloading(false);
    }
  };

  return (
      <section className="surface-panel p-5 sm:p-6 space-y-5">
    <div>
      <h2 className="section-title">Download a backup of this server</h2>
      <p className="text-[13px] text-muted mt-1">
        One file with VPSAgent’s own data, the web addresses and settings of your apps and, if you like, the apps’ files and databases.
      </p>
    </div>

    <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-[13px] text-warn space-y-1">
      <p className="font-medium">Passwords and keys are left out on purpose</p>
      <p>
        If you ever move to a new server, you also need the file{" "}
        <code className="font-mono">/var/lib/vpsagent/.env</code> from this one. Without it, saved
        passwords and keys cannot be opened. Keep a copy somewhere safe, apart from this backup.
      </p>
    </div>

    <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer">
      <input
        type="checkbox"
        checked={includeBackupAppData}
        onChange={(e) => setIncludeBackupAppData(e.target.checked)}
        className="tick"
      />
      Include the files and databases of my apps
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
          ? "Preparing…"
          : "Download backup"}
      </button>
    </div>
    </section>
  );
}
