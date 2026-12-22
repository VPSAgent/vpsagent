import { useEffect, useState } from "react";
import type { CapacityAdmissionStatusResponse } from "../api";
import { Notice } from "../components/Notice";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { errorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";
import { Badge } from "./Badge";
import { useOwnerCheck } from "./useOwnerCheck";

/** Keeps two heavy jobs from overloading the main server at the same time. */
export function OverloadProtection({ serverName }: { serverName: string | null }) {
  const api = useMainApi();
  const owner = useOwnerCheck();
  const [status, setStatus] = useState<CapacityAdmissionStatusResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .getAdmissionStatus()
      .then((res) => {
        if (!cancelled) setStatus(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api]);

  if (!status) return null;

  const toggle = async () => {
    const enforced = !status.enforced;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.setAdmissionEnforced({ enforced, ...owner.proof });
      owner.clear();
      setNotice(
        enforced
          ? "Overload protection is on. This server checks free memory, processor and disk before starting new work."
          : "Overload protection is off. New deploys and backups are not held back.",
      );
      setStatus(await api.getAdmissionStatus({ fresh: true }));
    } catch (err) {
      setError(errorMessage(err, "Could not change overload protection."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface-panel p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-64">
          <h3 className="text-sm font-semibold text-fg">
            Overload protection{serverName ? ` on ${serverName}` : ""}
          </h3>
          <p className="text-xs text-muted mt-0.5">
            When on, this server sets room aside before launching apps, rebuilds or
            backups, so two heavy jobs cannot overload it at once.
          </p>
        </div>
        <Badge tone={status.enforced ? "ok" : "muted"} label={status.enforced ? "On" : "Off"} />
      </div>
      <Notice tone="ok" size="sm">{notice}</Notice>
      <Notice tone="bad" size="sm">{error}</Notice>
      {owner.fields}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={busy || !owner.ready}
          onClick={() => void toggle()}
          className={status.enforced ? buttonSecondary : buttonPrimary}
        >
          {busy
            ? "Updating…"
            : status.enforced
              ? "Turn off overload protection"
              : "Turn on overload protection"}
        </button>
        {status.activeHolds.length > 0 && (
          <span className="text-xs text-muted">
            Jobs with room set aside: {status.activeHolds.length}
          </span>
        )}
      </div>
    </section>
  );
}
