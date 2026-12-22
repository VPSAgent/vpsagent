import { useState } from "react";
import type { FleetServerOverviewEntry } from "../api";
import { Notice } from "../components/Notice";
import {
  buttonDanger,
  buttonPrimary,
  buttonSecondary,
} from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { errorMessage } from "../errors";
import { matchesDisconnectConfirmation } from "../fleet-display";
import type { DashboardServer } from "../server/server-list";
import { useMainApi } from "../server/ServersProvider";
import { OpenServerLink } from "./OpenServerLink";
import { useOwnerCheck } from "./useOwnerCheck";

/** Settings for one server in the list. Use with `key={entry.serverId}`. */
export function ServerDetails({
  entry,
  server,
  several,
  onChanged,
  onDisconnected,
}: {
  entry: FleetServerOverviewEntry;
  server: DashboardServer | null;
  several: boolean;
  onChanged: () => Promise<void>;
  onDisconnected: () => void;
}) {
  const api = useMainApi();
  const owner = useOwnerCheck();
  const [name, setName] = useState(entry.label);
  const [address, setAddress] = useState(entry.dashboardOrigin ?? "");
  const [confirmName, setConfirmName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const paused = entry.placementPaused ?? entry.operationalState === "paused";

  const run = async (fallback: string, task: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await task());
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      setBusy(false);
    }
  };

  const togglePause = () =>
    run("Could not change this setting.", async () => {
      if (entry.isLocal) {
        await (paused ? api.resumeLocalPlacements() : api.pauseLocalPlacements());
      } else {
        await (paused
          ? api.resumeFleetMember(entry.serverId)
          : api.pauseFleetMember(entry.serverId));
      }
      await onChanged();
      return paused
        ? `"${entry.label}" can get new apps again.`
        : `"${entry.label}" will not be suggested for new apps. Running apps were not touched.`;
    });

  const save = () =>
    run("Could not save the server details.", async () => {
      await api.updateFleetMember(entry.serverId, {
        label: name.trim(),
        dashboardOrigin: address.trim(),
      });
      await onChanged();
      return "Saved.";
    });

  const disconnect = () =>
    run("Could not disconnect the server.", async () => {
      await api.revokeFleetMember(entry.serverId, owner.proof);
      onDisconnected();
      await onChanged();
      return null;
    });

  return (
    <section aria-label={`Details for ${entry.label}`} className="surface-panel p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-base font-semibold text-fg">{entry.label}</h3>
          <p className="text-xs text-muted font-mono break-all">ID: {entry.serverId}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {several && server && <OpenServerLink server={server} className={buttonPrimary} />}
          {entry.operationalState !== "quarantined" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void togglePause()}
              className={buttonSecondary}
            >
              {paused ? "Allow new apps" : "Pause new apps"}
            </button>
          )}
        </div>
      </div>

      <Notice tone="ok" size="sm">{notice}</Notice>
      <Notice tone="bad" size="sm">{error}</Notice>

      {entry.baselineFit.reasons.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-fg-2">Current notes</p>
          <ul className="list-disc pl-4 space-y-1 text-xs text-muted">
            {entry.baselineFit.reasons.map((reason, idx) => (
              <li key={`${reason.code}-${idx}`}>{reason.message}</li>
            ))}
          </ul>
        </div>
      )}

      {!entry.isLocal && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 pt-4 border-t border-line">
          <div className="space-y-3">
            <p className="text-xs font-semibold text-fg">Name &amp; address</p>
            <TextField label="Server name" value={name} onChange={setName} />
            <TextField
              label="Address of its own dashboard (https://…)"
              type="url"
              mono
              value={address}
              onChange={setAddress}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void save()}
              className={buttonSecondary}
            >
              Save name &amp; address
            </button>
          </div>

          <div className="space-y-3">
            <p className="text-xs font-semibold text-bad">Disconnect server</p>
            <p className="text-xs text-muted">
              Removes it from this dashboard. Apps, databases, domains and backups on that
              server stay as they are.
            </p>
            <TextField
              label={
                <>
                  Type <strong className="text-fg">{entry.label}</strong> to confirm
                </>
              }
              placeholder={entry.label}
              value={confirmName}
              onChange={setConfirmName}
            />
            {owner.fields}
            <button
              type="button"
              disabled={
                busy ||
                !owner.ready ||
                !matchesDisconnectConfirmation(confirmName, entry.label)
              }
              onClick={() => void disconnect()}
              className={buttonDanger}
            >
              Disconnect {entry.label}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
