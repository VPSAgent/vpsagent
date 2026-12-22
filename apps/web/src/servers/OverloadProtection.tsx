import { useEffect, useState } from "react";
import type { CapacityAdmissionStatusResponse } from "../api";
import { buttonSecondary } from "../components/PageHeader";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import type { PaneProps } from "../settings/types";
import { Badge } from "./Badge";
import { useOwnerCheck } from "./useOwnerCheck";

/** Keeps two heavy jobs from overloading this server at the same time. */
export function OverloadProtection({ setError, setNotice }: PaneProps) {
  const { api, reachable } = useServerScope();
  const owner = useOwnerCheck();
  const [status, setStatus] = useState<CapacityAdmissionStatusResponse | null>(null);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);

  const loaded = status !== null;
  useEffect(() => {
    if (!reachable || loaded) return;
    let cancelled = false;
    api
      .getAdmissionStatus()
      .then((res) => {
        if (!cancelled) setStatus(res);
      })
      .catch(() => {
        // Older servers do not have this setting.
      });
    return () => {
      cancelled = true;
    };
  }, [api, reachable, loaded]);

  if (!status) return null;

  const save = async () => {
    const enforced = !status.enforced;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.setAdmissionEnforced({ enforced, ...owner.proof });
      owner.clear();
      setChanging(false);
      setStatus(await api.getAdmissionStatus({ fresh: true }));
      setNotice(
        enforced ? "Overload protection is on." : "Overload protection is off.",
      );
    } catch (err) {
      setError(errorMessage(err, "Could not change overload protection."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface-panel space-y-4 p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="section-title">Overload protection</h2>
          <p className="mt-1 text-[14px] text-muted">
            Checks for free room before launching, rebuilding or backing up an app, so two heavy
            jobs cannot slow this server down together.
          </p>
        </div>
        <Badge tone={status.enforced ? "ok" : "muted"} label={status.enforced ? "On" : "Off"} />
      </div>
      {changing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          className="space-y-4"
        >
          {owner.fields}
          <div className="flex flex-wrap gap-2.5">
            <button type="submit" disabled={busy || !owner.ready} className={buttonSecondary}>
              {busy ? "Saving…" : status.enforced ? "Turn off now" : "Turn on now"}
            </button>
            <button
              type="button"
              onClick={() => {
                owner.clear();
                setChanging(false);
              }}
              className={buttonSecondary}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button type="button" onClick={() => setChanging(true)} className={buttonSecondary}>
          {status.enforced ? "Turn off" : "Turn on"}
        </button>
      )}
    </section>
  );
}
