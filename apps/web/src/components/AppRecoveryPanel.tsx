import { useEffect, useRef, useState } from "react";
import { Loader2, RotateCcw } from "./Icons";
import type { RecoveryPointRecord } from "../api";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";
import { useConfirm } from "./ConfirmDialog";
import { buttonPrimary, buttonSecondary } from "./PageHeader";

const backupTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatBackupTime(iso: string) {
  return backupTime.format(new Date(iso));
}

interface AppRecoveryPanelProps {
  slug: string;
  appStatus: string;
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
  onRestored: () => Promise<void>;
}

export function AppRecoveryPanel({
  slug,
  appStatus,
  onError,
  onNotice,
  onRestored,
}: AppRecoveryPanelProps) {
  const api = useApi();
  const confirm = useConfirm();
  const [points, setPoints] = useState<RecoveryPointRecord[]>([]);
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [creating, setCreating] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const panelSignal = useRef<AbortSignal | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const busy = creating || checkingId !== null || restoringId !== null || deletingId !== null;

  useEffect(() => {
    const controller = new AbortController();
    panelSignal.current = controller.signal;
    setLoading(true);
    setLoadFailed(false);
    void api
      .listAppRecoveryPoints(slug, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setPoints(res.recoveryPoints);
        setConfigured(res.storageConfigured);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, slug, retry]);

  const handleCreate = async () => {
    setCreating(true);
    onError(null);
    onNotice(null);
    try {
      const res = await api.createAppRecoveryPoint(slug);
      setPoints(res.recoveryPoints);
      onNotice(
        `Saved and verified an encrypted recovery point for "${slug}" (${Math.max(1, Math.round(res.recoveryPoint.sizeBytes / 1024))} KB).`,
      );
    } catch (err) {
      onError(errorMessage(err, "Could not create recovery point."));
    } finally {
      setCreating(false);
    }
  };

  const handleVerify = async (rp: RecoveryPointRecord) => {
    const signal = panelSignal.current;
    setCheckingId(rp.id);
    onError(null);
    onNotice(null);
    try {
      const { verified, recoveryPoint } = await api.verifyAppRecoveryPoint(slug, rp.id);
      if (signal?.aborted) return;
      setPoints((current) => current.map((p) => p.id === rp.id ? recoveryPoint : p));
      if (verified) {
        onNotice(`Verified the backup for "${slug}" from ${formatBackupTime(rp.createdAt)}. No files were restored.`);
      } else {
        onError(`Could not verify this backup for "${slug}". Test the storage connection and check the original passphrase before retrying.`);
      }
    } catch (err) {
      if (signal?.aborted) return;
      onError(errorMessage(err, "Could not check recovery point."));
    } finally {
      setCheckingId(null);
    }
  };

  const handleRestore = async (rp: RecoveryPointRecord) => {
    const ok = await confirm({
      title: `Restore "${slug}" to the backup from ${formatBackupTime(rp.createdAt)}?`,
      message: `The app will pause briefly while its files${rp.includesPostgres ? " and Postgres database" : ""} are restored. If anything fails, VPSAgent automatically puts the current version back.`,
      confirmLabel: "Restore",
      danger: true,
    });
    if (!ok) return;
    const signal = panelSignal.current;
    setRestoringId(rp.id);
    onError(null);
    onNotice(null);
    try {
      const { recoveryPoint } = await api.restoreAppRecoveryPoint(slug, rp.id);
      if (signal?.aborted) return;
      setPoints((current) => current.map((p) => p.id === rp.id ? recoveryPoint : p));
      onNotice(
        `Restored "${slug}" to ${formatBackupTime(rp.createdAt)} and verified it is running.`,
      );
      await onRestored();
    } catch (err) {
      if (signal?.aborted) return;
      // A rejected restore may have updated the stored integrity check.
      setRetry((n) => n + 1);
      onError(errorMessage(err, "Could not restore recovery point."));
    } finally {
      setRestoringId(null);
    }
  };

  const handleDelete = async (rp: RecoveryPointRecord) => {
    const ok = await confirm({
      title: `Delete the recovery point from ${formatBackupTime(rp.createdAt)}?`,
      message: "This removes the encrypted backup from external storage.",
      confirmLabel: "Delete recovery point",
      danger: true,
    });
    if (!ok) return;
    setDeletingId(rp.id);
    onError(null);
    try {
      const res = await api.deleteAppRecoveryPoint(slug, rp.id);
      setPoints(res.recoveryPoints);
      onNotice("Recovery point deleted.");
    } catch (err) {
      onError(errorMessage(err, "Could not delete recovery point."));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <section className="surface-panel p-5 sm:p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="section-title">
            Recovery points &amp; one-click restore
          </h2>
          <p className="text-[13px] text-muted mt-0.5">
            Verify checks the encrypted backup without stopping your app. Restore replaces files and any included Postgres database. To find backups in another bucket, reconnect it in Settings &gt; Backups.
          </p>
        </div>
        {configured && (
          <button
            type="button"
            disabled={
              busy ||
              appStatus === "building" ||
              appStatus === "provisioning"
            }
            onClick={() => void handleCreate()}
            className={buttonPrimary}
          >
            {creating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCcw className="h-3.5 w-3.5" />
            )}
            {creating ? "Saving..." : "Save recovery point"}
          </button>
        )}
      </div>

      {loading ? (
        <p className="text-[13px] text-muted">Loading recovery points...</p>
      ) : loadFailed ? (
        <div className="flex items-center gap-3 text-[13px] text-muted" role="alert">
          Could not load recovery points.
          <button type="button" className={buttonSecondary} onClick={() => setRetry((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : !configured ? (
        <p className="rounded-lg border border-line bg-canvas px-3.5 py-3 text-[13px] text-muted">
          Connect encrypted external storage in{" "}
          <strong className="text-fg">Settings → Backups</strong> to enable automatic daily backups and one-click restore.
        </p>
      ) : points.length === 0 ? (
        <p className="rounded-lg border border-line bg-canvas px-3.5 py-3 text-[13px] text-muted">
          No recovery points in this bucket. Reconnect a previous bucket in Settings or click{" "}
          <strong className="text-fg">Save recovery point</strong> to make a new backup.
        </p>
      ) : (
        <ul className="space-y-2">
          {points.map((rp) => {
            const sizeLabel =
              rp.sizeBytes >= 1024 * 1024
                ? `${(rp.sizeBytes / (1024 * 1024)).toFixed(1)} MB`
                : `${Math.max(1, Math.round(rp.sizeBytes / 1024))} KB`;
            const isRestoring = restoringId === rp.id;
            const isDeleting = deletingId === rp.id;
            const isChecking = checkingId === rp.id;
            return (
              <li
                key={rp.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-canvas px-3.5 py-2.5 text-[13px]"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-fg tabular-nums">
                      {formatBackupTime(rp.createdAt)}
                    </span>
                    <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[12px] text-muted">
                      {rp.trigger === "scheduled" ? "Daily backup" : "Manual"}
                    </span>
                    {rp.includesPostgres && (
                      <span className="rounded bg-ok-soft px-1.5 py-0.5 text-[12px] text-ok">
                        Includes Postgres
                      </span>
                    )}
                  </div>
                  <p className="text-[13px] text-muted tabular-nums" aria-live="polite">
                    {sizeLabel} &middot;{" "}
                    {rp.checkedAt && rp.checkResult ? (
                      <span className={rp.checkResult === "verified" ? "text-ok" : "text-bad"}>
                        {rp.checkResult === "verified" ? "Verified" : "Check failed"}{" "}
                        {formatBackupTime(rp.checkedAt)}
                      </span>
                    ) : "Not checked yet"}
                  </p>
                  {rp.archived && (
                    <p className="text-muted">
                      From a deleted app. A successful check or restore puts this backup back on the cleanup schedule.
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleVerify(rp)}
                    className={buttonSecondary}
                  >
                    {isChecking ? "Checking..." : "Verify"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRestore(rp)}
                    className={buttonSecondary}
                  >
                    {isRestoring ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3.5 w-3.5" />
                    )}
                    {isRestoring ? "Restoring..." : "Restore"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDelete(rp)}
                    className="rounded-lg px-2 py-1.5 text-[13px] text-muted hover:text-bad cursor-pointer disabled:opacity-50"
                  >
                    {isDeleting ? "Removing..." : "Delete"}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
