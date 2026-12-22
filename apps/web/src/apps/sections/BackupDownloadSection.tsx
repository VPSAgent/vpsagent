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
        `Downloaded ${res.filename} (${(res.sizeBytes / 1024).toFixed(1)} KB, secrets excluded).`,
      );
    } catch (err) {
      setError(errorMessage(err, "Could not download app backup."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface-panel rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 className="text-sm font-medium text-fg">
          App backup
        </h2>
        <p className="text-xs text-muted mt-0.5">
          Downloads your app&rsquo;s{" "}
          <code className="font-mono">/app/data</code> files, compose config, and a safe Postgres dump if running. Secret variables (
          <code className="font-mono">.env</code>) are excluded for safety.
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
          ? "Preparing..."
          : "Download backup"}
      </button>
    </section>
  );
}
