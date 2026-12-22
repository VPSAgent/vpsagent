import { useState } from "react";
import type { FleetServerOverviewEntry } from "../api";
import { Dialog } from "../components/Dialog";
import { Notice } from "../components/Notice";
import { buttonDanger, buttonSecondary } from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { serverErrorMessage } from "../errors";
import { matchesDisconnectConfirmation } from "../fleet-display";
import { useMainApi } from "../server/ServersProvider";
import { useOwnerCheck } from "./useOwnerCheck";

export function DisconnectServerDialog({
  entry,
  onClose,
  onDisconnected,
}: {
  entry: FleetServerOverviewEntry;
  onClose: () => void;
  onDisconnected: () => Promise<void>;
}) {
  const api = useMainApi();
  const owner = useOwnerCheck();
  const [typedName, setTypedName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const disconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.revokeFleetMember(entry.serverId, owner.proof);
      onClose();
      await onDisconnected();
    } catch (err) {
      setError(serverErrorMessage(err, "Could not disconnect the server."));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={`Disconnect ${entry.label}?`}
      onClose={onClose}
      onSubmit={() => void disconnect()}
    >
      <p className="text-[14px] text-fg-2">
        It disappears from this dashboard, and AI access keys stop working on it. Its apps,
        databases, addresses and backups stay as they are.
      </p>
      <TextField
        label={
          <>
            Type <strong className="font-semibold text-fg">{entry.label}</strong> to confirm
          </>
        }
        autoFocus
        autoComplete="off"
        value={typedName}
        onChange={setTypedName}
      />
      {owner.fields}
      <Notice tone="bad">{error}</Notice>
      <div className="dialog-buttons">
        <button type="button" onClick={onClose} className={buttonSecondary}>
          Cancel
        </button>
        <button
          type="submit"
          disabled={
            busy || !owner.ready || !matchesDisconnectConfirmation(typedName, entry.label)
          }
          className={buttonDanger}
        >
          {busy ? "Disconnecting…" : "Disconnect"}
        </button>
      </div>
    </Dialog>
  );
}
