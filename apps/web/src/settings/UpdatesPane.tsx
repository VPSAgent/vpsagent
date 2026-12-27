import { useEffect, useRef, useState } from "react";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import type { SystemUpdateStatus } from "../api";
import {
  Check,
  ExternalLink,
  Loader2,
  RefreshCw,
} from "../components/Icons";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import { MoreOptions, SettingsCard } from "./SettingsCard";
import type { PaneProps } from "./types";
import { formatFullTime } from "../format";

const RELEASE_UPDATE_STEPS = [
  { key: "downloading", label: "Download" },
  { key: "verifying", label: "Check the download" },
  { key: "building", label: "Install" },
  { key: "restarting", label: "Restart" },
] as const;

const GIT_UPDATE_STEPS = [
  { key: "fetching", label: "Download" },
  { key: "syncing", label: "Prepare" },
  { key: "building", label: "Install" },
  { key: "restarting", label: "Restart" },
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
              res.status.message || "VPSAgent updated! Reloading the dashboard…",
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
        "The update has started. VPSAgent restarts by itself in 1 to 2 minutes.",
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
  const newest = latestReleaseLabel
    ? `${latestReleaseLabel}${updateStatus?.latestReleasePrerelease ? " (test version)" : ""}`
    : updateStatus?.releaseStatus === "unavailable"
      ? "Could not be checked"
      : updateStatus?.updateSource === "git" && updateStatus.updateAvailable
        ? `${updateStatus.commitsBehind} new ${updateStatus.commitsBehind === 1 ? "change" : "changes"}`
        : updateStatus?.releaseStatus === "no_releases"
          ? "No finished version yet"
          : "Not checked yet";
  const state = !updateStatus
    ? null
    : isUpdating
      ? ({ tone: "warn", label: reconnectingUpdate ? "Restarting…" : "Updating…" } as const)
      : updateStatus.state === "failed"
        ? ({ tone: "bad", label: "Last update failed" } as const)
        : updateStatus.updateAvailable
          ? ({ tone: "warn", label: "Update available" } as const)
          : updateStatus.checkedAt && updateStatus.canUpdate
            ? ({ tone: "ok", label: "Up to date" } as const)
            : null;
  const updateBlocked =
    updateLoading || startingUpdate || checkingUpdate || !updateStatus?.canUpdate || isUpdating;
  const facts: Array<[string, string]> = [
    ["Installed", installedVersionLabel],
    ["Newest", newest],
    ...(updateStatus?.checkedAt
      ? [["Last checked", formatFullTime(updateStatus.checkedAt)] as [string, string]]
      : []),
  ];
  const canReinstall = Boolean(updateStatus?.canUpdate && !updateStatus.updateAvailable);
  const technical = [
    updateStatus?.currentCommit && `Commit ${updateStatus.currentCommit.slice(0, 7)}`,
    updateStatus?.branch && `Branch ${updateStatus.branch}`,
    updateStatus?.checksumStatus === "verified" && "Last download checked",
  ].filter(Boolean);

  return (
    <SettingsCard
      title="VPSAgent updates"
      status={state}
      description="New versions of VPSAgent itself. Your apps, their data and your settings stay as they are."
      action={
        <>
          <button
            type="button"
            disabled={updateLoading || checkingUpdate || startingUpdate || isUpdating}
            onClick={handleCheckUpdates}
            className={updateStatus?.updateAvailable ? buttonGhost : buttonSecondary}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdate ? "animate-spin" : ""}`} />
            {checkingUpdate ? "Checking…" : "Check for updates"}
          </button>
          {(updateStatus?.updateAvailable || isUpdating) && (
            <button
              type="button"
              disabled={updateBlocked}
              onClick={handleApplyUpdate}
              className={buttonPrimary}
            >
              {isUpdating ? "Updating…" : startingUpdate ? "Starting…" : "Update now"}
            </button>
          )}
        </>
      }
    >
      <dl className="flex flex-wrap gap-x-10 gap-y-3 border-t border-line pt-5">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt className="text-[13px] text-muted">{label}</dt>
            <dd className="mt-0.5 text-[15px] font-medium text-fg">{value}</dd>
          </div>
        ))}
      </dl>

      {!isUpdating &&
        updateStatus?.updateAvailable &&
        isReleaseUpdate && (
          <div className="rounded-lg border border-line bg-surface-2 px-4 py-3 text-[13px] text-fg-2 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="font-medium text-fg">
                  {updateStatus.latestReleaseName ||
                    updateStatus.latestReleaseTag ||
                    "New release available"}
                </span>
                {updateStatus.latestReleasePublishedAt && (
                  <span className="ml-2 text-[12px] text-muted">
                    Published{" "}
                    {formatFullTime(updateStatus.latestReleasePublishedAt)}
                  </span>
                )}
              </div>
              {safeReleaseUrl && (
                <a
                  href={safeReleaseUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[12px] font-medium link"
                >
                  <span>What is new (GitHub)</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
            {updateStatus.latestReleaseNotes && (
              <p className="whitespace-pre-line text-[13px] text-fg-2 leading-relaxed max-h-40 overflow-y-auto">
                {updateStatus.latestReleaseNotes}
              </p>
            )}
            <p className="text-[12px] text-muted">
              {updateStatus.checksumAvailable
                ? "The download is checked before it is installed, so a damaged or changed file is refused."
                : "This version comes without a checksum (a fingerprint), so the download cannot be checked."}
            </p>
          </div>
        )}

      {!isUpdating &&
        updateStatus?.updateAvailable &&
        !isReleaseUpdate &&
        updateStatus.latestCommitSubject && (
          <div className="rounded-lg border border-line bg-surface-2 px-4 py-3 text-[13px] text-fg-2">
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
        <p className="text-[13px] text-muted">
          {updateStatus.releaseNote}
        </p>
      )}

      {isUpdating && (
        <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3.5 text-[13px] text-warn space-y-3">
          <div>
            <span className="font-medium">
              {reconnectingUpdate
                ? "Restarting. " : "Updating. "}
            </span>
            {reconnectingUpdate
              ? isMain
                ? "Waiting for your server. This page reloads as soon as it is back."
                : `Waiting for ${serverName}. This page shows the result as soon as it is back.`
              : updateStatus?.message ||
                "Downloading and installing…"}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {updateSteps.map((step, idx) => {
              const done = idx < activeStepIdx;
              const current = idx === activeStepIdx;
              return (
                <div
                  key={step.key}
                  className={`rounded-md border px-2.5 py-1.5 text-[12px] flex items-center gap-1.5 ${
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
          <p className="text-[12px] text-warn">
            Your apps keep running meanwhile.
          </p>
        </div>
      )}

      {updateStatus?.state === "failed" && updateStatus.error && (
        <div className="rounded-lg border border-bad-line bg-bad-soft px-4 py-3 text-[13px] text-bad">
          <span className="font-medium">Last update failed: </span>
          {updateStatus.error}
        </div>
      )}

      {!updateLoading &&
        updateStatus &&
        !updateStatus.canUpdate &&
        updateStatus.unavailableReason && (
          <p className="text-[13px] text-muted">
            {updateStatus.unavailableReason}
          </p>
        )}

      {!updateLoading && !updateStatus && updateLoadError && (
        <p className="text-[13px] text-warn">
          Could not look for updates: {updateLoadError}
        </p>
      )}

      {updateStatus && !isUpdating && (canReinstall || technical.length + updateStatus.logs.length > 0) && (
        <MoreOptions label="More options">
          {technical.length > 0 && (
            <p className="text-[13px] text-muted">{technical.join(" · ")}</p>
          )}
          {canReinstall && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-[14px] text-muted">
                Something does not work well? Install the newest version once more.
              </p>
              <button
                type="button"
                disabled={updateBlocked}
                onClick={handleApplyUpdate}
                className={buttonSecondary}
              >
                {startingUpdate ? "Starting…" : "Install again"}
              </button>
            </div>
          )}
          {updateStatus.logs.length > 0 && (
            <UpdateLog lines={updateStatus.logs} />
          )}
        </MoreOptions>
      )}
      {isUpdating && updateStatus.logs.length > 0 && <UpdateLog lines={updateStatus.logs} />}
    </SettingsCard>
  );
}

function UpdateLog({ lines }: { lines: string[] }) {
  return (
    <div>
      <p className="field-label">Update log</p>
      <pre className="surface-well max-h-56 overflow-auto rounded-lg p-3 font-mono text-[12px] leading-relaxed text-fg-2">
        {lines.join("\n")}
      </pre>
    </div>
  );
}
