import { useEffect, useRef, useState } from "react";
import { Loader2, RotateCcw } from "./Icons";
import type { RecoveryPointRecord } from "../api";
import { errorMessage } from "../errors";
import { formatFullTime } from "../format";
import { LoadFailed } from "./LoadFailed";
import { formatRoute } from "../server/routes";
import { useServerScope } from "../server/ServerScope";
import { useConfirm } from "./ConfirmDialog";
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
  const { api, server } = useServerScope();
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
        `Saved and checked a recovery point of ${slug} (${Math.max(1, Math.round(res.recoveryPoint.sizeBytes / 1024))} KB).`,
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
        onNotice(`The backup of ${slug} from ${formatFullTime(rp.createdAt)} works. Nothing was restored.`);
      } else {
        onError(`This backup of ${slug} could not be checked. Test the storage connection and make sure the backup password is the original one.`);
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
      title: `Restore "${slug}" to the backup from ${formatFullTime(rp.createdAt)}?`,
      message: `The app will pause briefly while its files${rp.includesPostgres ? " and database" : ""} are restored. If anything fails, VPSAgent automatically puts the current version back.`,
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
        `Restored "${slug}" to ${formatFullTime(rp.createdAt)} and verified it is running.`,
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
      title: `Delete the recovery point from ${formatFullTime(rp.createdAt)}?`,
      message: "This deletes the saved copy from your storage.",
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
            Recovery points
          </h2>
          <p className="text-[13px] text-muted mt-0.5">
            A recovery point is a saved copy of this app. “Check” makes sure it can be opened, without stopping the app. “Restore” puts the app’s files and database back to that moment.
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
            {creating ? "Saving…" : "Save one now"}
          </button>
        )}
      </div>

      {loading ? (
        <p className="text-[13px] text-muted">Loading recovery points…</p>
      ) : loadFailed ? (
        <LoadFailed onRetry={() => setRetry((n) => n + 1)}>Could not load the recovery points.</LoadFailed>
      ) : !configured ? (
        <p className="rounded-lg border border-line bg-canvas px-3.5 py-3 text-[13px] text-muted">
          Recovery points need a storage outside this server. Connect one in{" "}
          <a href={formatRoute({ scope: server.id, page: "keys", settings: "backups" })} className="link">
            Settings, Backups
          </a>
          .
        </p>
      ) : points.length === 0 ? (
        <p className="rounded-lg border border-line bg-canvas px-3.5 py-3 text-[13px] text-muted">
          No recovery points in the connected storage yet. Older ones may be in a storage you used before.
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
                      {formatFullTime(rp.createdAt)}
                    </span>
                    <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[12px] text-muted">
                      {rp.trigger === "scheduled" ? "Daily backup" : "Manual"}
                    </span>
                    {rp.includesPostgres && (
                      <span className="rounded bg-ok-soft px-1.5 py-0.5 text-[12px] text-ok">
                        With database
                      </span>
                    )}
                  </div>
                  <p className="text-[13px] text-muted tabular-nums" aria-live="polite">
                    {sizeLabel} &middot;{" "}
                    {rp.checkedAt && rp.checkResult ? (
                      <span className={rp.checkResult === "verified" ? "text-ok" : "text-bad"}>
                        {rp.checkResult === "verified" ? "Checked, works" : "Check failed"}{" "}
                        {formatFullTime(rp.checkedAt)}
                      </span>
                    ) : "Not checked yet"}
                  </p>
                  {rp.archived && (
                    <p className="text-muted">
                      From a deleted app. It is kept until you check or restore it; after that, old copies are cleaned up as usual.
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
                    {isChecking ? "Checking…" : "Check"}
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
                    {isRestoring ? "Restoring…" : "Restore"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDelete(rp)}
                    className="rounded-lg px-2 py-1.5 text-[13px] text-muted hover:text-bad cursor-pointer disabled:opacity-50"
                  >
                    {isDeleting ? "Removing…" : "Delete"}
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
