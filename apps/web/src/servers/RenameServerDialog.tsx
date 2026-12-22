import { useState } from "react";
import type { FleetServerOverviewEntry } from "../api";
import { Dialog } from "../components/Dialog";
import { Notice } from "../components/Notice";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { serverErrorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";

export function RenameServerDialog({
  entry,
  watchOnly,
  onClose,
  onSaved,
}: {
  entry: FleetServerOverviewEntry;
  /** Its own dashboard is still needed then, so its address can be changed too. */
  watchOnly: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const api = useMainApi();
  const [name, setName] = useState(entry.label);
  const [address, setAddress] = useState(entry.dashboardOrigin ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.updateFleetMember(entry.serverId, {
        label: name.trim(),
        ...(watchOnly && address.trim() ? { dashboardOrigin: address.trim() } : {}),
      });
      onClose();
      await onSaved();
    } catch (err) {
      setError(serverErrorMessage(err, "Could not save the name."));
      setBusy(false);
    }
  };

  return (
    <Dialog title={`Rename ${entry.label}`} onClose={onClose} onSubmit={() => void save()}>
      <TextField
        label="Name"
        hint="Only for you. Nothing changes on the server itself."
        autoFocus
        required
        maxLength={64}
        value={name}
        onChange={setName}
      />
      {watchOnly && (
        <TextField
          label="Address of its own dashboard"
          type="url"
          placeholder="https://…"
          value={address}
          onChange={setAddress}
        />
      )}
      <Notice tone="bad">{error}</Notice>
      <div className="dialog-buttons">
        <button type="button" onClick={onClose} className={buttonSecondary}>
          Cancel
        </button>
        <button type="submit" disabled={busy || !name.trim()} className={buttonPrimary}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </Dialog>
  );
}
