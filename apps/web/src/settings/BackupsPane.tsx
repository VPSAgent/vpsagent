import { useState } from "react";
import { Download, Loader2 } from "../components/Icons";
import { Notice } from "../components/Notice";
import { buttonPrimary } from "../components/PageHeader";
import { ScheduledBackupsPanel } from "../components/ScheduledBackupsPanel";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import { useMainApi } from "../server/ServersProvider";
import { CardButtons, SettingsCard } from "./SettingsCard";
import type { PaneProps } from "./types";

export function BackupsPane({ setError, setNotice }: PaneProps) {
  const { server } = useServerScope();
  return (
    <div className="space-y-5">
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
    <SettingsCard
      title="Download a backup now"
      description="One file with VPSAgent’s own data and the web addresses and settings of your apps."
    >
      <label className="flex w-fit cursor-pointer items-center gap-2.5 text-[14px] text-fg-2">
        <input
          type="checkbox"
          checked={includeBackupAppData}
          onChange={(e) => setIncludeBackupAppData(e.target.checked)}
          className="tick"
        />
        Also include the files and databases of my apps
      </label>
      <Notice tone="plain">
        <strong className="font-medium text-fg">Passwords and keys are not in this file.</strong> To
        move to a new server you also need the file{" "}
        <code className="font-mono wrap-anywhere">/var/lib/vpsagent/.env</code> from this one. Keep a
        copy somewhere safe, apart from the backup.
      </Notice>
      <CardButtons>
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
          {backupDownloading ? "Preparing…" : "Download"}
        </button>
      </CardButtons>
    </SettingsCard>
  );
}
