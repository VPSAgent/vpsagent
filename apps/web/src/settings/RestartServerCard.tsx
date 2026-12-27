import { useEffect, useRef, useState } from "react";
import { buttonDanger } from "../components/PageHeader";
import { ApiHttpError, type RestartStatus } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { Check, Loader2 } from "../components/Icons";
import { useServerScope } from "../server/ServerScope";
import { SettingsCard } from "./SettingsCard";

export function RestartServerCard({
  hostname,
  hostAdminEnabled,
  onRefresh,
  setError,
}: {
  hostname?: string;
  hostAdminEnabled: boolean;
  onRefresh: () => Promise<void>;
  setError: (message: string | null) => void;
}) {
  const { api, server } = useServerScope();
  const confirm = useConfirm();
  const [restartState, setRestartState] = useState<
    "idle" | "sending" | "scheduled" | "uncertain"
  >("idle");
  const [restartStatus, setRestartStatus] = useState<RestartStatus | null>(null);
  const [restartOfflineSeen, setRestartOfflineSeen] = useState(false);
  const [restartPolling, setRestartPolling] = useState(false);
  const restartActiveIdRef = useRef<string | null>(null);
  const restartPrevIdRef = useRef<string | null>(null);
  const restartAttemptStartedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void api
      .getRestartStatus()
      .then((res) => {
        if (cancelled || restartAttemptStartedRef.current || !res.status) return;
        setRestartStatus(res.status);
        if (res.status.finishedAt === null) {
          restartActiveIdRef.current = res.status.id;
          restartPrevIdRef.current = null;
          setRestartState(res.status.phase === "uncertain" ? "uncertain" : "scheduled");
          setRestartPolling(true);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    if (!restartPolling) return;
    let cancelled = false;
    let timer: number | undefined;
    let uncorrelatedPolls = 0;
    const poll = async () => {
      try {
        const res = await api.getRestartStatus();
        if (cancelled) return;
        const st = res.status;
        const expectedId = restartActiveIdRef.current;
        const prevId = restartPrevIdRef.current;
        const matchesAttempt = Boolean(
          st &&
            (expectedId
              ? st.id === expectedId
              : st.id !== prevId || st.finishedAt === null),
        );
        if (st && matchesAttempt) {
          uncorrelatedPolls = 0;
          restartActiveIdRef.current = st.id;
          setRestartStatus(st);
          if (st.finishedAt !== null) {
            setRestartPolling(false);
            setRestartState("idle");
            restartActiveIdRef.current = null;
            restartPrevIdRef.current = null;
            void onRefresh();
            return;
          }
          setRestartState(st.phase === "uncertain" ? "uncertain" : "scheduled");
        } else {
          uncorrelatedPolls += 1;
          if (uncorrelatedPolls >= 6) {
            setRestartPolling(false);
            setRestartState("idle");
            restartActiveIdRef.current = null;
            setError(
              "Could not confirm a new VPS restart on the server. Check server status before trying again.",
            );
            return;
          }
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiHttpError && err.status === 401) {
          setRestartPolling(false);
          return;
        }
        uncorrelatedPolls = 0;
        setRestartOfflineSeen(true);
      }
      if (!cancelled) {
        timer = window.setTimeout(() => void poll(), 2_500);
      }
    };
    timer = window.setTimeout(() => void poll(), 2_000);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [api, restartPolling, onRefresh, setError]);

  async function handleRestartVps() {
    if (!hostAdminEnabled || restartState !== "idle" || restartPolling) return;
    const ok = await confirm({
      title: `Restart ${hostname || "the entire VPS"} in 10 seconds?`,
      message:
        "All apps, the dashboard and the AI connection stop for a moment. Running jobs may be interrupted.",
      confirmLabel: "Restart now",
      danger: true,
    });
    if (!ok) return;
    setError(null);
    setRestartOfflineSeen(false);
    restartAttemptStartedRef.current = true;
    restartPrevIdRef.current = restartStatus?.id ?? null;
    restartActiveIdRef.current = null;
    setRestartState("sending");
    try {
      const res = await api.restartVps();
      restartActiveIdRef.current = res.restartId;
      restartPrevIdRef.current = null;
      setRestartStatus({
        id: res.restartId,
        requestedAt: new Date().toISOString(),
        bootConfirmedAt: null,
        finishedAt: null,
        phase: "scheduled",
        apps: [],
      });
      setRestartState("scheduled");
      setRestartPolling(true);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        if (err.status === 409 || err.status >= 500) {
          try {
            const latest = await api.getRestartStatus();
            if (latest.status && latest.status.finishedAt === null) {
              restartActiveIdRef.current = latest.status.id;
              restartPrevIdRef.current = null;
              setRestartStatus(latest.status);
              setRestartState(
                latest.status.phase === "uncertain" ? "uncertain" : "scheduled",
              );
              setRestartPolling(true);
              setError(err.message);
              return;
            }
          } catch {
            setRestartState("uncertain");
            setRestartOfflineSeen(true);
            setRestartPolling(true);
            setError(err.message);
            return;
          }
        }
        setRestartState("idle");
        setError(err.message);
      } else {
        setRestartState("uncertain");
        setRestartOfflineSeen(true);
        setRestartPolling(true);
        setError(
          "Connection interrupted while scheduling the restart. Watching for the server to reconnect...",
        );
      }
    }
  }

  return (
    <SettingsCard
      title="Restart server"
      status={hostAdminEnabled ? null : { tone: "muted", label: "Not allowed from here" }}
      description={
        <span role="status">
          {restartPolling
            ? "Restarting your server. This page will reconnect automatically and verify your apps."
            : `Turns the whole server off and on again. All its apps${server.isMain ? ", this dashboard and the AI connection" : ""} are offline for a few minutes.`}
        </span>
      }
      action={
        hostAdminEnabled && (
          <button
            type="button"
            className={buttonDanger}
            disabled={restartState !== "idle" || restartPolling}
            onClick={() => void handleRestartVps()}
          >
            {restartState === "sending"
              ? "Scheduling…"
              : restartPolling
                ? "Restarting…"
                : "Restart server"}
          </button>
        )
      }
    >
      {!hostAdminEnabled && (
        <p className="text-[14px] text-muted">
          {server.isMain ? (
            <>
              For safety, this is switched off. To allow it, open{" "}
              <a href="#access" className="link">
                Access keys
              </a>{" "}
              and read “How to allow Full admin”.
            </>
          ) : (
            "For safety, this is switched off. It can only be switched on over SSH on that server."
          )}
        </p>
      )}
      {restartStatus && (
        <RestartProgress
          status={restartStatus}
          offlineSeen={restartOfflineSeen}
          onDismiss={() => setRestartStatus(null)}
        />
      )}
    </SettingsCard>
  );
}

function RestartProgress({
  status,
  offlineSeen,
  onDismiss,
}: {
  status: RestartStatus;
  offlineSeen: boolean;
  onDismiss: () => void;
}) {
  const isActive = status.finishedAt === null;
  const bootConfirmed = Boolean(status.bootConfirmedAt);
  const wentOffline = offlineSeen || bootConfirmed;
  const totalApps = status.apps.length;
  const recoveredApps = status.apps.filter(
    (a) => a.status === "healthy" || a.status === "running",
  ).length;
  const allHealthy =
    totalApps > 0 &&
    status.apps.every((a) => a.status === "healthy");
  const durationSec =
    status.finishedAt && status.requestedAt
      ? Math.max(
          1,
          Math.round(
            (Date.parse(status.finishedAt) -
              Date.parse(status.requestedAt)) /
              1000,
          ),
        )
      : null;
  const steps = [
    {
      label: "Restart requested",
      done: true,
      active: false,
    },
    {
      label: "Server went offline",
      done: wentOffline,
      active: isActive && !wentOffline,
    },
    {
      label: "Server is back online",
      done: bootConfirmed,
      active: isActive && wentOffline && !bootConfirmed,
    },
    {
      label: "VPSAgent reconnected",
      done: bootConfirmed,
      active: false,
    },
    {
      label:
        totalApps === 0
          ? "No running apps needed recovery"
          : bootConfirmed && recoveredApps === totalApps
            ? allHealthy
              ? `All ${totalApps} ${totalApps === 1 ? "app is" : "apps are"} healthy`
              : `All ${totalApps} ${totalApps === 1 ? "app is" : "apps are"} back online`
            : `Checking previously running apps (${recoveredApps}/${totalApps})`,
      done: bootConfirmed && recoveredApps === totalApps,
      active: isActive && bootConfirmed && recoveredApps < totalApps,
    },
  ];
  return (
    <div className="rounded-lg border border-line bg-canvas p-4 space-y-3" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] font-medium text-fg">
          {isActive
            ? "Restarting your server…"
            : status.phase === "recovered"
              ? durationSec
                ? `Your server successfully restarted in ${durationSec} seconds.`
                : "Your server restarted and recovered."
              : status.phase === "incomplete"
                ? "Your server is back online, but some apps still need attention."
                : "Restart recovery did not confirm a new server boot."}
        </p>
        {!isActive && (
          <button
            type="button"
            onClick={onDismiss}
            className="text-[13px] text-muted hover:text-fg cursor-pointer"
          >
            Dismiss
          </button>
        )}
      </div>
      <ul className="space-y-1.5 text-[13px]">
        {steps.map((step) => (
          <li key={step.label} className="flex items-center gap-2">
            {step.done ? (
              <Check className="h-3.5 w-3.5 text-ok shrink-0" />
            ) : step.active ? (
              <Loader2 className="h-3.5 w-3.5 text-fg animate-spin shrink-0" />
            ) : (
              <span className="inline-block h-3.5 w-3.5 text-center text-subtle shrink-0">
                &middot;
              </span>
            )}
            <span className={step.done ? "text-fg" : step.active ? "text-fg font-medium" : "text-muted"}>
              {step.label}
            </span>
          </li>
        ))}
      </ul>
      {totalApps > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {status.apps.map((a) => {
            const tone =
              a.status === "healthy" || a.status === "running"
                ? "border-ok-line bg-ok-soft text-ok"
                : a.status === "pending"
                  ? "border-line bg-surface-2 text-muted"
                  : "border-bad-line bg-bad-soft text-bad";
            return (
              <span
                key={a.slug}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[12px] font-mono ${tone}`}
              >
                {a.slug}: {a.status}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
