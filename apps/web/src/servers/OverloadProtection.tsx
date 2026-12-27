import { useEffect, useState } from "react";
import type { CapacityAdmissionStatusResponse } from "../api";
import { buttonSecondary } from "../components/PageHeader";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import { SettingsCard } from "../settings/SettingsCard";
import type { PaneProps } from "../settings/types";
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
    <SettingsCard
      title="Overload protection"
      status={status.enforced ? { tone: "ok", label: "On" } : { tone: "muted", label: "Off" }}
      description="Checks for free room before an app is launched, rebuilt or backed up, so two heavy jobs cannot slow this server down together. Best left on."
      action={
        !changing && (
          <button type="button" onClick={() => setChanging(true)} className={buttonSecondary}>
            {status.enforced ? "Turn off" : "Turn on"}
          </button>
        )
      }
    >
      {changing && (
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
      )}
    </SettingsCard>
  );
}
