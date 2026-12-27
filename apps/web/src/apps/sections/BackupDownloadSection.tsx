import { useState } from "react";
import type { AppRecord } from "../../api";
import { Download, Loader2 } from "../../components/Icons";
import { buttonSecondary } from "../../components/PageHeader";
import { errorMessage } from "../../errors";
import { useMainApi } from "../../server/ServersProvider";
import type { SectionProps } from "../types";

/** Only for apps on the main server: files cannot be downloaded from other servers yet. */
export function BackupDownloadSection({
  app,
  setError,
  setNotice,
}: Omit<SectionProps, "onRefresh"> & { app: AppRecord }) {
  const api = useMainApi();
  const [busy, setBusy] = useState(false);

  const download = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.downloadAppBackup(app.slug);
      setNotice(
        `Downloaded ${res.filename} (${(res.sizeBytes / 1024).toFixed(1)} KB, without passwords and keys).`,
      );
    } catch (err) {
      setError(errorMessage(err, "Could not download app backup."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface-panel p-5 sm:p-6 flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 className="section-title">
          Download a backup
        </h2>
        <p className="text-[13px] text-muted mt-0.5">
          One file with the app&rsquo;s own files, its setup and its database. The database is left out if the app is stopped. Passwords and keys are left out. Direct downloads work for apps up to 100 MB; for bigger apps, use Recovery points above.
        </p>
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={() => void download()}
        className={buttonSecondary}
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Download className="h-3.5 w-3.5" />
        )}
        {busy
          ? "Preparing…"
          : "Download backup"}
      </button>
    </section>
  );
}
