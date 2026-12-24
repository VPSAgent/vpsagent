import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RotateCcw, X } from "./Icons";
import {
  ApiHttpError,
  type BackupJob,
  type BigBackupSizeResponse,
  type RecoveryPointRecord,
} from "../api";
import { errorMessage } from "../errors";
import { formatFullTime } from "../format";
import { LoadFailed } from "./LoadFailed";
import { formatRoute } from "../server/routes";
import { useServerScope } from "../server/ServerScope";
import { useConfirm } from "./ConfirmDialog";
import { buttonPrimary, buttonSecondary } from "./PageHeader";

const JOB_POLL_MS = 1_200;

interface AppRecoveryPanelProps {
  slug: string;
  appStatus: string;
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
  onRestored: () => Promise<void>;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function phaseLabel(job: BackupJob): string {
  switch (job.phase) {
    case "starting":
      return job.kind === "restore" ? "Checking free disk space…" : "Preparing backup…";
    case "database":
      return "Copying database…";
    case "uploading":
      return "Encrypting and uploading backup…";
    case "checking":
      return "Checking the saved copy…";
    case "cleaning":
      return "Tidying up old copies…";
    case "downloading":
      return "Downloading and checking backup…";
    case "swapping":
      return "Putting restored files in place (cannot cancel now)…";
    case "finished":
      return "Done";
  }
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
  const [includeWorkspace, setIncludeWorkspace] = useState(false);
  const [savingWorkspacePref, setSavingWorkspacePref] = useState(false);
  const [bigSupported, setBigSupported] = useState(false);
  const [sizeInfo, setSizeInfo] = useState<BigBackupSizeResponse | null>(null);
  const [sizeLoading, setSizeLoading] = useState(false);
  const [activeJob, setActiveJob] = useState<BackupJob | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [creating, setCreating] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const panelSignal = useRef<AbortSignal | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const jobRunning = activeJob?.status === "running";
  const busy =
    creating ||
    checkingId !== null ||
    restoringId !== null ||
    deletingId !== null ||
    jobRunning;

  const refreshList = useCallback(
    async (signal?: AbortSignal) => {
      const res = await api.listAppRecoveryPoints(slug, signal);
      if (signal?.aborted) return;
      setPoints(res.recoveryPoints);
      setConfigured(res.storageConfigured);
      if (typeof res.includeWorkspace === "boolean") {
        setIncludeWorkspace(res.includeWorkspace);
      }
      if (typeof res.bigBackupsSupported === "boolean") {
        setBigSupported(res.bigBackupsSupported);
      }
      if (res.activeJob && res.activeJob.status === "running") {
        setActiveJob(res.activeJob);
      }
    },
    [api, slug],
  );

  useEffect(() => {
    const controller = new AbortController();
    panelSignal.current = controller.signal;
    setLoading(true);
    setLoadFailed(false);
    void refreshList(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted) setLoadFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [refreshList, retry]);

  // Fetch size estimate for apps on servers with storage configured.
  useEffect(() => {
    if (!configured || loading) return;
    const controller = new AbortController();
    setSizeLoading(true);
    void api
      .getAppBackupSize(slug, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setSizeInfo(res);
      })
      .catch(() => {
        // Older API versions may not have /backup-size; stay quiet.
      })
      .finally(() => {
        if (!controller.signal.aborted) setSizeLoading(false);
      });
    return () => controller.abort();
  }, [api, slug, configured, loading, retry]);

  // Poll an active async backup/check/restore job until it finishes.
  // It rests while the tab is hidden and looks right away when it is shown again.
  const runningJobId = activeJob?.status === "running" ? activeJob.id : null;
  const kind = activeJob?.kind;
  useEffect(() => {
    if (runningJobId === null) return;
    let stopped = false;
    let inFlight = false;
    let timer: number | null = null;
    const poll = () => {
      if (inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      void api
        .getAppBackupJob(slug, runningJobId)
        .then(async ({ job }) => {
          if (stopped) return;
          setActiveJob(job);
          if (job.status !== "running") {
            setCancelling(false);
            await refreshList().catch(() => {});
            if (job.status === "succeeded") {
              onError(null);
              onNotice(
                job.message ||
                  (kind === "restore"
                    ? `Restored "${slug}" and verified it is running.`
                    : kind === "check"
                      ? `The backup of ${slug} works. Nothing was restored.`
                      : `Saved and checked a recovery point of ${slug}.`),
              );
              if (kind === "restore") {
                await onRestored();
              }
            } else if (job.status === "cancelled") {
              onNotice(job.message || "Cancelled.");
            } else {
              onError(job.message || `Could not complete ${kind}.`);
            }
          }
        })
        .catch(async (err: unknown) => {
          if (stopped) return;
          if (err instanceof ApiHttpError && err.status === 404) {
            setActiveJob(null);
            setCancelling(false);
            await refreshList().catch(() => {});
            onError(
              `The previous ${kind} was interrupted (VPSAgent may have restarted). Check your recovery points below and try again if needed.`,
            );
          }
          // Other errors (network hiccup, 502) retry on the next tick.
        })
        .finally(() => {
          inFlight = false;
        });
    };
    const stop = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
    };
    const follow = () => {
      stop();
      if (document.visibilityState !== "hidden") timer = window.setInterval(poll, JOB_POLL_MS);
    };
    const onVisibilityChange = () => {
      follow();
      poll();
    };
    follow();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stopped = true;
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [runningJobId, kind, api, slug, refreshList, onError, onNotice, onRestored]);

  const handleToggleWorkspace = async (checked: boolean) => {
    setIncludeWorkspace(checked);
    setSavingWorkspacePref(true);
    try {
      await api.updateAppBackupSettings(slug, checked);
    } catch (err) {
      setIncludeWorkspace(!checked);
      onError(errorMessage(err, "Could not save backup folder choice."));
    } finally {
      setSavingWorkspacePref(false);
    }
  };

  const handleCancelJob = async () => {
    if (!activeJob || activeJob.status !== "running" || !activeJob.canCancel) return;
    setCancelling(true);
    try {
      const { job } = await api.cancelAppBackupJob(slug, activeJob.id);
      setActiveJob(job);
    } catch (err) {
      setCancelling(false);
      onError(errorMessage(err, "Could not cancel."));
    }
  };

  const handleCreate = async () => {
    setCreating(true);
    onError(null);
    onNotice(null);
    try {
      const res = await api.createAppRecoveryPoint(slug, {
        ...(bigSupported ? { includeWorkspace, async: true } : {}),
      });
      if (res.job) {
        setActiveJob(res.job);
      } else if (res.recoveryPoint && res.recoveryPoints) {
        setPoints(res.recoveryPoints);
        onNotice(
          `Saved and checked a recovery point of ${slug} (${formatBytes(res.recoveryPoint.sizeBytes)}).`,
        );
      }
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
      const res = await api.verifyAppRecoveryPoint(slug, rp.id, {
        ...(bigSupported ? { async: true } : {}),
      });
      if (signal?.aborted) return;
      if (res.job) {
        setActiveJob(res.job);
      } else if (res.recoveryPoint) {
        setPoints((current) =>
          current.map((p) => (p.id === rp.id ? res.recoveryPoint! : p)),
        );
        if (res.verified) {
          const hasUnsettledDb =
            (res.recoveryPoint.details?.unsettledDatabases?.length ?? 0) > 0;
          onNotice(
            hasUnsettledDb
              ? `The backup file of ${slug} from ${formatFullTime(rp.createdAt)} is intact, but a SQLite database kept changing while it was copied — keep a clean backup too. Nothing was restored.`
              : `The backup of ${slug} from ${formatFullTime(rp.createdAt)} works. Nothing was restored.`,
          );
        } else {
          onError(
            `This backup of ${slug} could not be checked. Test the storage connection and make sure the backup password is the original one.`,
          );
        }
      }
    } catch (err) {
      if (signal?.aborted) return;
      onError(errorMessage(err, "Could not check recovery point."));
    } finally {
      setCheckingId(null);
    }
  };

  const handleRestore = async (rp: RecoveryPointRecord) => {
    const includesWorkspace = rp.details?.folders.includes("workspace") ?? false;
    const ok = await confirm({
      title: `Restore "${slug}" to the backup from ${formatFullTime(rp.createdAt)}?`,
      message: `The app will pause briefly while its files${includesWorkspace ? " (including /workspace)" : ""}${rp.includesPostgres ? " and database" : ""} are restored. If anything fails, VPSAgent automatically puts the current version back.`,
      confirmLabel: "Restore",
      danger: true,
    });
    if (!ok) return;
    const signal = panelSignal.current;
    setRestoringId(rp.id);
    onError(null);
    onNotice(null);
    try {
      const res = await api.restoreAppRecoveryPoint(slug, rp.id, {
        ...(rp.details?.format === 3 ? { async: true } : {}),
      });
      if (signal?.aborted) return;
      if (res.job) {
        setActiveJob(res.job);
      } else if (res.recoveryPoint) {
        setPoints((current) =>
          current.map((p) => (p.id === rp.id ? res.recoveryPoint! : p)),
        );
        onNotice(
          `Restored "${slug}" to ${formatFullTime(rp.createdAt)} and verified it is running.`,
        );
        await onRestored();
      }
    } catch (err) {
      if (signal?.aborted) return;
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

  const measured = sizeInfo?.supported ? sizeInfo.size : null;
  const dataBytes = measured?.folders.data?.bytes ?? 0;
  const workspaceBytes = measured?.folders.workspace?.bytes ?? 0;
  const hasWorkspaceFolder = Boolean(measured?.folders.workspace);
  const dbBytes = measured?.databaseBytes ?? 0;
  const estimatedBytes =
    dataBytes + (includeWorkspace && hasWorkspaceFolder ? workspaceBytes : 0) + dbBytes;
  const overLimit =
    sizeInfo?.supported === true && estimatedBytes > sizeInfo.maxBytes;

  const progressPct =
    activeJob &&
    activeJob.status === "running" &&
    activeJob.totalBytes &&
    activeJob.totalBytes > 0
      ? Math.min(100, Math.round((activeJob.doneBytes / activeJob.totalBytes) * 100))
      : null;

  return (
    <section className="surface-panel p-5 sm:p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="section-title">Recovery points</h2>
          <p className="text-[13px] text-muted mt-0.5">
            A recovery point is a saved copy of this app. “Check” makes sure it can be opened, without stopping the app. “Restore” puts the app’s files and database back to that moment.
          </p>
        </div>
        {configured && (
          <button
            type="button"
            disabled={
              busy ||
              overLimit ||
              appStatus === "building" ||
              appStatus === "provisioning"
            }
            onClick={() => void handleCreate()}
            className={buttonPrimary}
          >
            {creating || (jobRunning && activeJob?.kind === "backup") ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCcw className="h-3.5 w-3.5" />
            )}
            {creating || (jobRunning && activeJob?.kind === "backup")
              ? "Saving…"
              : "Save one now"}
          </button>
        )}
      </div>

      {/* Size estimate & /workspace choice */}
      {configured && !loading && (
        <div className="rounded-lg border border-line bg-canvas px-3.5 py-3 text-[13px] space-y-2">
          {sizeLoading && !sizeInfo ? (
            <p className="text-muted">Checking how big the next backup will be…</p>
          ) : sizeInfo && !sizeInfo.supported ? (
            <p className="text-muted">{sizeInfo.reason}</p>
          ) : measured ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-fg font-medium tabular-nums">
                  Estimated backup size: {formatBytes(estimatedBytes)}
                  {measured.folders.data && !measured.folders.data.complete
                    ? " (at least)"
                    : ""}
                </span>
                <span className="text-muted tabular-nums">
                  Free disk on server: {formatBytes(measured.freeBytes)}
                </span>
              </div>
              <p className="text-muted tabular-nums">
                App files: {formatBytes(dataBytes)}
                {hasWorkspaceFolder &&
                  ` · /workspace: ${formatBytes(workspaceBytes)}${includeWorkspace ? " (included)" : " (excluded)"}`}
                {measured.hasDatabase &&
                  ` · Database: ${measured.databaseBytes !== null ? formatBytes(measured.databaseBytes) : "size unavailable"}`}
              </p>
              {hasWorkspaceFolder && (
                <label className="inline-flex items-center gap-2 text-fg-2 cursor-pointer pt-0.5">
                  <input
                    type="checkbox"
                    checked={includeWorkspace}
                    disabled={busy || savingWorkspacePref}
                    onChange={(e) => void handleToggleWorkspace(e.target.checked)}
                    className="tick"
                  />
                  <span>
                    Include <code className="font-mono">/workspace</code> folder in manual and daily backups ({formatBytes(workspaceBytes)})
                  </span>
                </label>
              )}
              {overLimit && sizeInfo && (
                <p className="text-bad font-medium">
                  This is larger than the {formatBytes(sizeInfo.maxBytes)} backup limit. Exclude{" "}
                  <code className="font-mono">/workspace</code> or free up space inside the app first.
                </p>
              )}
            </>
          ) : null}
        </div>
      )}

      {/* Live progress for running backup / check / restore */}
      {activeJob && activeJob.status === "running" && (
        <div
          className="rounded-lg border border-line bg-surface-2 px-4 py-3 text-[13px] space-y-2"
          aria-live="polite"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-medium text-fg">
              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
              <span>{phaseLabel(activeJob)}</span>
            </div>
            {activeJob.canCancel && (
              <button
                type="button"
                disabled={cancelling}
                onClick={() => void handleCancelJob()}
                className={buttonSecondary}
              >
                <X className="h-3.5 w-3.5" />
                {cancelling ? "Cancelling…" : "Cancel"}
              </button>
            )}
          </div>
          {progressPct !== null && (
            <div className="space-y-1">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-canvas">
                <div
                  className="h-full bg-ok transition-[width] duration-300"
                  style={{ width: `${Math.max(2, progressPct)}%` }}
                />
              </div>
              <p className="text-[12px] text-muted tabular-nums">
                {formatBytes(activeJob.doneBytes)} of {formatBytes(activeJob.totalBytes!)} ({progressPct}%)
              </p>
            </div>
          )}
          {progressPct === null && activeJob.doneBytes > 0 && (
            <p className="text-[12px] text-muted tabular-nums">
              {formatBytes(activeJob.doneBytes)} processed so far…
            </p>
          )}
        </div>
      )}

      {loading ? (
        <p className="text-[13px] text-muted">Loading recovery points…</p>
      ) : loadFailed ? (
        <LoadFailed onRetry={() => setRetry((n) => n + 1)}>
          Could not load the recovery points.
        </LoadFailed>
      ) : !configured ? (
        <p className="rounded-lg border border-line bg-canvas px-3.5 py-3 text-[13px] text-muted">
          Recovery points need a storage outside this server. Connect one in{" "}
          <a
            href={formatRoute({ scope: server.id, page: "keys", settings: "backups" })}
            className="link"
          >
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
            const sizeLabel = formatBytes(rp.sizeBytes);
            const includesWorkspace = rp.details?.folders.includes("workspace") ?? false;
            const changedCount = rp.details?.changed ?? 0;
            const unsettledDbCount = rp.details?.unsettledDatabases?.length ?? 0;
            const isRestoring =
              restoringId === rp.id ||
              (jobRunning && activeJob?.kind === "restore" && activeJob.pointId === rp.id);
            const isDeleting = deletingId === rp.id;
            const isChecking =
              checkingId === rp.id ||
              (jobRunning && activeJob?.kind === "check" && activeJob.pointId === rp.id);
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
                    {includesWorkspace && (
                      <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[12px] text-fg-2">
                        With /workspace
                      </span>
                    )}
                  </div>
                  <p className="text-[13px] text-muted tabular-nums" aria-live="polite">
                    {sizeLabel} &middot;{" "}
                    {rp.checkedAt && rp.checkResult ? (
                      <span
                        className={
                          rp.checkResult === "verified"
                            ? unsettledDbCount > 0
                              ? "text-warn"
                              : "text-ok"
                            : "text-bad"
                        }
                      >
                        {rp.checkResult === "verified"
                          ? unsettledDbCount > 0
                            ? "Archive intact · database changed during backup"
                            : "Checked, works"
                          : "Check failed"}{" "}
                        {formatFullTime(rp.checkedAt)}
                      </span>
                    ) : unsettledDbCount > 0 ? (
                      <span className="text-warn">Database changed during backup</span>
                    ) : (
                      "Not checked yet"
                    )}
                  </p>
                  {unsettledDbCount > 0 && (
                    <p className="text-[12px] text-warn">
                      A SQLite database kept changing while it was copied — keep a clean backup too.
                    </p>
                  )}
                  {changedCount > 0 && unsettledDbCount === 0 && (
                    <p className="text-[12px] text-warn">
                      {changedCount} {changedCount === 1 ? "file" : "files"} kept changing while being read.
                    </p>
                  )}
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
