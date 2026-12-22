import { useEffect, useRef, useState } from "react";
import type { SystemUpdateStatus } from "../api";
import {
  Check,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Loader2,
  RefreshCw,
} from "../components/Icons";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import type { PaneProps } from "./types";

const RELEASE_UPDATE_STEPS = [
  { key: "downloading", label: "Download release" },
  { key: "verifying", label: "Verify SHA-256" },
  { key: "building", label: "Rebuild VPSAgent" },
  { key: "restarting", label: "Restart & reconnect" },
] as const;

const GIT_UPDATE_STEPS = [
  { key: "fetching", label: "Download code" },
  { key: "syncing", label: "Update config" },
  { key: "building", label: "Rebuild VPSAgent" },
  { key: "restarting", label: "Restart & reconnect" },
] as const;

function getUpdateStepIndex(
  phase: string | null,
  reconnecting: boolean,
  isRelease: boolean,
): number {
  if (reconnecting || phase === "restarting" || phase === "completed") {
    return 3;
  }
  if (isRelease) {
    if (phase === "building") return 2;
    if (phase === "verifying" || phase === "extracting" || phase === "syncing") {
      return 1;
    }
    return 0;
  }
  if (phase === "building") return 2;
  if (phase === "syncing") return 1;
  return 0;
}

function isSafeHttpsUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:";
  } catch {
    return false;
  }
}

export interface UpdateState {
  status: SystemUpdateStatus | null;
  setStatus: (status: SystemUpdateStatus) => void;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

export function UpdatesPane({
  update,
  onUpdated,
  setError,
  setNotice,
}: PaneProps & { update: UpdateState; onUpdated: () => Promise<void> }) {
  const { api, server, reachable } = useServerScope();
  const { isMain, name: serverName } = server;
  const {
    status: updateStatus,
    setStatus,
    loading: updateLoading,
    error: updateLoadError,
    refresh,
  } = update;
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [startingUpdate, setStartingUpdate] = useState(false);
  const [reconnectingUpdate, setReconnectingUpdate] = useState(false);
  const [showUpdateLogs, setShowUpdateLogs] = useState(false);
  const baselineBuildRef = useRef<{
    version: string | null;
    commit: string | null;
  } | null>(null);

  // The first try happens in the background; try again when it did not work.
  const failed = updateStatus === null && updateLoadError !== null;
  const retriedRef = useRef(false);
  useEffect(() => {
    if (!failed || !reachable || retriedRef.current) return;
    retriedRef.current = true;
    void refresh();
  }, [failed, reachable, refresh]);

  useEffect(() => {
    if (updateStatus?.state !== "updating") {
      return;
    }
    let cancelled = false;
    let sawDrop = false;
    let inFlight = false;
    const baseline = baselineBuildRef.current ?? {
      version: updateStatus.currentVersion,
      commit: updateStatus.currentCommit,
    };
    baselineBuildRef.current = baseline;

    const timer = window.setInterval(async () => {
      if (inFlight || cancelled || document.hidden) return;
      inFlight = true;
      try {
        const res = await api.getSystemUpdateStatus();
        if (cancelled) return;
        setReconnectingUpdate(false);
        setStatus(res.status);
        const versionOrCommitChanged =
          (res.status.currentVersion &&
            res.status.currentVersion !== baseline.version) ||
          (res.status.currentCommit &&
            res.status.currentCommit !== baseline.commit);
        if (
          res.status.state === "succeeded" ||
          (sawDrop &&
            res.status.state === "idle" &&
            Boolean(versionOrCommitChanged))
        ) {
          if (isMain) {
            setNotice(
              res.status.message || "VPSAgent updated! Reloading the dashboard...",
            );
            window.setTimeout(() => window.location.reload(), 1800);
          } else {
            setNotice(`VPSAgent on ${serverName} is updated.`);
            void onUpdated();
          }
        } else if (res.status.state === "failed") {
          setError(res.status.error || "VPSAgent update failed.");
        }
      } catch {
        if (!cancelled) {
          sawDrop = true;
          setReconnectingUpdate(true);
        }
      } finally {
        inFlight = false;
      }
    }, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    updateStatus?.state,
    updateStatus?.currentVersion,
    updateStatus?.currentCommit,
    api,
    onUpdated,
    isMain,
    serverName,
    setError,
    setNotice,
    setStatus,
  ]);

  const handleCheckUpdates = async () => {
    setCheckingUpdate(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.checkSystemUpdate();
      setStatus(res.status);
      if (res.status.updateAvailable) {
        setNotice(
          res.status.message ||
            "A new version of VPSAgent is ready to install.",
        );
      } else if (res.status.canUpdate) {
        setNotice(res.status.message || "VPSAgent is already up to date.");
      }
    } catch (err) {
      setError(errorMessage(err, "Could not check for updates."));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleApplyUpdate = async () => {
    setStartingUpdate(true);
    setError(null);
    setNotice(null);
    setShowUpdateLogs(true);
    baselineBuildRef.current = {
      version: updateStatus?.currentVersion ?? null,
      commit: updateStatus?.currentCommit ?? null,
    };
    try {
      const source =
        updateStatus?.updateAvailable &&
        (updateStatus?.updateSource === "release" ||
          updateStatus?.updateSource === "git")
          ? updateStatus.updateSource
          : "auto";
      const res = await api.applySystemUpdate(source);
      setStatus(res.status);
      setNotice(
        "Update started. VPSAgent will rebuild and restart automatically in 1–2 minutes.",
      );
    } catch (err) {
      setError(errorMessage(err, "Could not start VPSAgent update."));
    } finally {
      setStartingUpdate(false);
    }
  };

  const isUpdating = updateStatus?.state === "updating";
  const isReleaseUpdate = updateStatus?.updateSource === "release";
  const updateSteps = isReleaseUpdate
    ? RELEASE_UPDATE_STEPS
    : GIT_UPDATE_STEPS;
  const activeStepIdx = getUpdateStepIndex(
    updateStatus?.phase ?? null,
    reconnectingUpdate,
    isReleaseUpdate,
  );
  const safeReleaseUrl = isSafeHttpsUrl(updateStatus?.latestReleaseUrl)
    ? updateStatus.latestReleaseUrl
    : null;
  const installedVersionLabel = updateStatus?.currentVersion
    ? `v${updateStatus.currentVersion.replace(/^v/i, "")}`
    : updateStatus?.currentReleaseTag || "Unknown";
  const latestReleaseLabel = updateStatus?.latestVersion
    ? `v${updateStatus.latestVersion.replace(/^v/i, "")}`
    : updateStatus?.latestReleaseTag || null;
  const updateButtonLabel = isUpdating
    ? "Updating..."
    : startingUpdate
      ? "Starting..."
      : updateStatus?.updateAvailable &&
          isReleaseUpdate &&
          updateStatus.latestReleaseTag
        ? `Update to ${updateStatus.latestReleaseTag}`
        : updateStatus?.updateAvailable
          ? "Install update"
          : updateStatus?.checkedAt && !updateStatus.updateAvailable
            ? "Rebuild VPSAgent"
            : "Update VPSAgent";
  const isSecondaryRebuild = Boolean(
    updateStatus?.canUpdate &&
      updateStatus.checkedAt &&
      !updateStatus.updateAvailable &&
      !isUpdating,
  );

  return (
    <section className="surface-panel rounded-xl p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-sm font-medium text-fg">
              VPSAgent updates
            </h2>
            {isUpdating && (
              <span className="inline-flex items-center gap-1.5 text-xs text-warn">
                <span className="h-1.5 w-1.5 rounded-full bg-warn animate-pulse" />
                {reconnectingUpdate ? "Restarting..." : "Updating..."}
              </span>
            )}
            {!isUpdating && updateStatus?.updateAvailable && (
              <span className="inline-flex items-center gap-1.5 text-xs text-ok">
                <span className="h-1.5 w-1.5 rounded-full bg-ok" />
                {isReleaseUpdate && updateStatus.latestReleaseTag
                  ? `${updateStatus.latestReleaseTag} ready`
                  : `${updateStatus.commitsBehind} new ${
                      updateStatus.commitsBehind === 1
                        ? "update"
                        : "updates"
                    }`}
              </span>
            )}
            {!isUpdating &&
              updateStatus?.state !== "failed" &&
              updateStatus?.checkedAt &&
              !updateStatus.updateAvailable &&
              updateStatus.canUpdate && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-fill px-2.5 py-0.5 text-[11px] font-medium text-fg-2">
                  Up to date
                </span>
              )}
            {updateStatus?.checksumStatus === "verified" && (
              <span className="inline-flex items-center gap-1 text-xs text-ok">
                SHA-256 verified
              </span>
            )}
            {updateStatus?.checksumStatus !== "verified" &&
              updateStatus?.checksumAvailable && (
                <span className="inline-flex items-center gap-1 text-xs text-info">
                  SHA-256 check included
                </span>
              )}
            {updateStatus?.updateSource === "git" &&
              (updateStatus.releaseStatus === "no_releases" ||
                updateStatus.releaseStatus === "unavailable") && (
                <span className="inline-flex items-center rounded-full border border-line-strong bg-fill px-2.5 py-0.5 text-[11px] font-medium text-muted">
                  Branch fallback
                </span>
              )}
          </div>
          <p className="text-xs text-muted">
            Checks GitHub Releases (or your linked branch if no release
            is published yet) and safely updates VPSAgent without
            touching your apps, secrets, or database.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={
              updateLoading ||
              checkingUpdate ||
              startingUpdate ||
              isUpdating
            }
            onClick={handleCheckUpdates}
            className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-well px-3 py-2 text-xs font-medium text-fg hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${checkingUpdate ? "animate-spin" : ""}`}
            />
            {checkingUpdate ? "Checking..." : "Check for updates"}
          </button>
          <button
            type="button"
            disabled={
              updateLoading ||
              startingUpdate ||
              checkingUpdate ||
              !updateStatus?.canUpdate ||
              isUpdating
            }
            onClick={handleApplyUpdate}
            className={
              isSecondaryRebuild
                ? "btn-press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-3.5 py-2 text-xs font-medium text-fg hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
                : "btn-press inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50 cursor-pointer"
            }
          >
            {updateButtonLabel}
          </button>
        </div>
      </div>

      <div className="surface-well rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-muted">
          <span>
            Installed:{" "}
            <code className="font-mono text-fg">
              {installedVersionLabel}
            </code>
            {updateStatus?.currentCommit && (
              <code className="ml-1.5 font-mono text-subtle">
                ({updateStatus.currentCommit.slice(0, 7)})
              </code>
            )}
            {updateStatus?.installedFrom === "release" && (
              <span className="ml-1.5 text-[11px] text-ok">
                release
              </span>
            )}
          </span>

          <span>
            Latest available:{" "}
            {latestReleaseLabel ? (
              <>
                <code
                  className={`font-mono ${
                    updateStatus?.updateAvailable && isReleaseUpdate
                      ? "text-ok font-medium"
                      : "text-fg"
                  }`}
                >
                  {latestReleaseLabel}
                </code>
                {updateStatus?.latestReleasePrerelease && (
                  <span className="ml-1.5 text-[11px] text-warn">
                    Pre-release
                  </span>
                )}
                {safeReleaseUrl && (
                  <a
                    href={safeReleaseUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="ml-2 inline-flex items-center gap-1 text-[11px] link"
                  >
                    <span>View release</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </>
            ) : updateStatus?.releaseStatus === "no_releases" ? (
              <span className="text-fg-2">
                No GitHub release yet{" "}
                {updateStatus.branch
                  ? `(tracking ${updateStatus.branch})`
                  : ""}
              </span>
            ) : updateStatus?.releaseStatus === "unavailable" ? (
              <span className="text-warn">
                Release check unavailable{" "}
                {updateStatus.branch
                  ? `(tracking ${updateStatus.branch})`
                  : ""}
              </span>
            ) : updateStatus?.updateSource === "git" &&
              updateStatus.updateAvailable &&
              updateStatus.latestCommit ? (
              <code className="font-mono text-fg">
                {updateStatus.commitsBehind} commit
                {updateStatus.commitsBehind === 1 ? "" : "s"} ahead (
                {updateStatus.latestCommit.slice(0, 7)})
              </code>
            ) : (
              <span className="text-subtle">
                Click &ldquo;Check for updates&rdquo;
              </span>
            )}
          </span>

          {updateStatus?.branch && (
            <span>
              Branch:{" "}
              <code className="font-mono text-fg">
                {updateStatus.branch}
              </code>
            </span>
          )}
        </div>
        {updateStatus?.checkedAt && (
          <span className="text-[11px] text-subtle tabular-nums">
            Last checked{" "}
            {new Date(updateStatus.checkedAt).toLocaleString()}
          </span>
        )}
      </div>

      {!isUpdating &&
        updateStatus?.updateAvailable &&
        isReleaseUpdate && (
          <div className="rounded-lg border border-line bg-surface-2 px-4 py-3 text-xs text-fg-2 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="font-medium text-fg">
                  {updateStatus.latestReleaseName ||
                    updateStatus.latestReleaseTag ||
                    "New release available"}
                </span>
                {updateStatus.latestReleasePublishedAt && (
                  <span className="ml-2 text-[11px] text-muted">
                    Published{" "}
                    {new Date(
                      updateStatus.latestReleasePublishedAt,
                    ).toLocaleDateString()}
                  </span>
                )}
              </div>
              {safeReleaseUrl && (
                <a
                  href={safeReleaseUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-medium link"
                >
                  <span>Release notes on GitHub</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
            {updateStatus.latestReleaseNotes && (
              <p className="whitespace-pre-line text-[11px] text-fg-2 leading-relaxed max-h-28 overflow-y-auto">
                {updateStatus.latestReleaseNotes}
              </p>
            )}
            <p className="text-[11px] text-muted">
              {updateStatus.checksumAvailable
                ? "Includes a SHA-256 checksum that VPSAgent verifies automatically before rebuilding."
                : "Downloads directly from GitHub Releases without touching your apps, secrets, or database."}
            </p>
          </div>
        )}

      {!isUpdating &&
        updateStatus?.updateAvailable &&
        !isReleaseUpdate &&
        updateStatus.latestCommitSubject && (
          <div className="rounded-lg border border-line bg-surface-2 px-4 py-3 text-xs text-fg-2">
            <span className="font-medium">Latest change: </span>
            {updateStatus.latestCommitSubject}
            {updateStatus.latestCommit && (
              <code className="ml-2 font-mono text-fg">
                ({updateStatus.latestCommit.slice(0, 7)})
              </code>
            )}
          </div>
        )}

      {!isUpdating && updateStatus?.releaseNote && (
        <p className="text-xs text-muted">
          {updateStatus.releaseNote}
        </p>
      )}

      {isUpdating && (
        <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3.5 text-xs text-warn space-y-3">
          <div>
            <span className="font-medium">
              {reconnectingUpdate
                ? "Restarting VPSAgent: "
                : "Update in progress: "}
            </span>
            {reconnectingUpdate
              ? "Reconnecting to your server automatically. This page will reload as soon as it is back."
              : updateStatus?.message ||
                "Downloading and rebuilding VPSAgent..."}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {updateSteps.map((step, idx) => {
              const done = idx < activeStepIdx;
              const current = idx === activeStepIdx;
              return (
                <div
                  key={step.key}
                  className={`rounded-md border px-2.5 py-1.5 text-[11px] flex items-center gap-1.5 ${
                    done
                      ? "border-line-strong bg-fill text-fg"
                      : current
                        ? "border-warn-line bg-warn-soft text-warn font-medium"
                        : "border-line bg-well text-muted"
                  }`}
                >
                  {done ? (
                    <Check className="h-3 w-3 text-ok shrink-0" />
                  ) : current ? (
                    <Loader2 className="h-3 w-3 text-warn animate-spin shrink-0" />
                  ) : (
                    <span className="h-1.5 w-1.5 rounded-full bg-fill shrink-0" />
                  )}
                  <span className="truncate">{step.label}</span>
                </div>
              );
            })}
          </div>
          <p className="text-[11px] text-warn">
            Your apps, secrets, database, and login stay untouched while
            VPSAgent restarts.
          </p>
        </div>
      )}

      {updateStatus?.state === "failed" && updateStatus.error && (
        <div className="rounded-lg border border-bad-line bg-bad-soft px-4 py-3 text-xs text-bad">
          <span className="font-medium">Last update failed: </span>
          {updateStatus.error}
        </div>
      )}

      {!updateLoading &&
        updateStatus &&
        !updateStatus.canUpdate &&
        updateStatus.unavailableReason && (
          <p className="text-xs text-muted">
            {updateStatus.unavailableReason}
          </p>
        )}

      {!updateLoading && !updateStatus && updateLoadError && (
        <p className="text-xs text-warn">
          Could not check update availability: {updateLoadError}
        </p>
      )}

      {updateStatus && updateStatus.logs.length > 0 && (
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => setShowUpdateLogs((prev) => !prev)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted hover:text-fg cursor-pointer"
          >
            {showUpdateLogs ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
            {showUpdateLogs ? "Hide update log" : "View update log"}
          </button>
          {showUpdateLogs && (
            <pre className="surface-well max-h-56 overflow-auto rounded-lg p-3 text-[11px] font-mono text-fg-2 leading-relaxed">
              {updateStatus.logs.join("\n")}
            </pre>
          )}
        </div>
      )}
    </section>
  );
}
