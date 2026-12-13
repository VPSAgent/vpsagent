import { useEffect, useState } from "react";
import { Loader2, RotateCcw } from "./Icons";
import { api, type RecoveryPointRecord } from "../api";
import { formatFullTime, formatRelativeTime } from "../format";
import { buttonPrimary, buttonSecondary } from "./PageHeader";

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
  const [points, setPoints] = useState<RecoveryPointRecord[]>([]);
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void api
      .listAppRecoveryPoints(slug, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setPoints(res.recoveryPoints);
        setConfigured(res.storageConfigured);
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [slug]);

  const handleCreate = async () => {
    setCreating(true);
    onError(null);
    onNotice(null);
    try {
      const res = await api.createAppRecoveryPoint(slug);
      setPoints(res.recoveryPoints);
      onNotice(
        `Saved encrypted recovery point for "${slug}" (${Math.max(1, Math.round(res.recoveryPoint.sizeBytes / 1024))} KB).`,
      );
    } catch (err) {
      onError(
        err instanceof Error ? err.message : "Could not create recovery point.",
      );
    } finally {
      setCreating(false);
    }
  };

  const handleRestore = async (rp: RecoveryPointRecord) => {
    if (
      !window.confirm(
        `Restore "${slug}" to the backup from ${formatFullTime(rp.createdAt)}?\n\nThe app will pause briefly while its files${rp.includesPostgres ? " and Postgres database" : ""} are restored. If anything fails, VPSAgent automatically puts the current version back.`,
      )
    ) {
      return;
    }
    setRestoringId(rp.id);
    onError(null);
    onNotice(null);
    try {
      await api.restoreAppRecoveryPoint(slug, rp.id);
      onNotice(
        `Restored "${slug}" to ${formatFullTime(rp.createdAt)} and verified it is running.`,
      );
      await onRestored();
    } catch (err) {
      onError(
        err instanceof Error ? err.message : "Could not restore recovery point.",
      );
    } finally {
      setRestoringId(null);
    }
  };

  const handleDelete = async (rp: RecoveryPointRecord) => {
    if (
      !window.confirm(
        `Delete the recovery point from ${formatFullTime(rp.createdAt)}? This removes the encrypted backup from external storage.`,
      )
    ) {
      return;
    }
    setDeletingId(rp.id);
    onError(null);
    try {
      const res = await api.deleteAppRecoveryPoint(slug, rp.id);
      setPoints(res.recoveryPoints);
      onNotice("Recovery point deleted.");
    } catch (err) {
      onError(
        err instanceof Error ? err.message : "Could not delete recovery point.",
      );
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <section className="surface-panel rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-medium text-fg">
            Recovery points &amp; one-click restore
          </h2>
          <p className="text-xs text-muted mt-0.5">
            Restore this app&rsquo;s files and Postgres database to an earlier encrypted snapshot without touching the terminal. If anything fails, VPSAgent automatically puts the current version back.
          </p>
        </div>
        {configured && (
          <button
            type="button"
            disabled={
              creating ||
              restoringId !== null ||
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
        <p className="text-xs text-muted">Loading recovery points...</p>
      ) : !configured ? (
        <p className="rounded-lg border border-line bg-canvas px-3.5 py-3 text-xs text-muted">
          Connect encrypted external storage in{" "}
          <strong className="text-fg">Settings → Backups</strong> to enable automatic daily backups and one-click restore.
        </p>
      ) : points.length === 0 ? (
        <p className="rounded-lg border border-line bg-canvas px-3.5 py-3 text-xs text-muted">
          No recovery points saved for this app yet. Click{" "}
          <strong className="text-fg">Save recovery point</strong> or wait for the next daily backup.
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
            return (
              <li
                key={rp.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-canvas px-3.5 py-2.5 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-fg tabular-nums">
                      {formatFullTime(rp.createdAt)}
                    </span>
                    <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[10px] text-muted">
                      {rp.trigger === "scheduled" ? "Daily backup" : "Manual"}
                    </span>
                    {rp.includesPostgres && (
                      <span className="rounded bg-ok-soft px-1.5 py-0.5 text-[10px] text-ok">
                        Includes Postgres
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-subtle tabular-nums">
                    {sizeLabel} &middot; {formatRelativeTime(rp.createdAt)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={restoringId !== null || isDeleting}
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
                    disabled={restoringId !== null || isDeleting}
                    onClick={() => void handleDelete(rp)}
                    className="rounded-lg px-2 py-1.5 text-xs text-muted hover:text-bad cursor-pointer disabled:opacity-50"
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
