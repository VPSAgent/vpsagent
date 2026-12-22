import { useCallback } from "react";
import { useConfirm } from "../components/ConfirmDialog";
import { useServers } from "../server/ServersProvider";
import { afterCutOff, describeCutOff, findCutOff, type CutOff } from "./address-change";

/** Warns before the address goes away that managed servers use to reach this one. */
export function useAddressGuard() {
  const { servers, overview } = useServers();
  const confirm = useConfirm();
  const hubOrigin = overview?.hubOrigin ?? null;

  const check = useCallback(
    (oldHost: string | null, newHost: string | null) =>
      findCutOff({ oldHost, newHost, hubOrigin, servers }),
    [hubOrigin, servers],
  );
  const accept = useCallback(
    (cutOff: CutOff, confirmLabel: string) =>
      confirm({
        title:
          cutOff.names.length === 1
            ? "Cut off 1 server?"
            : `Cut off ${cutOff.certain ? "" : "up to "}${cutOff.names.length} servers?`,
        message: `${describeCutOff(cutOff)}\n\n${afterCutOff(cutOff)}\n\nEasier: cancel, disconnect under “Servers” first, and change the address after that.`,
        confirmLabel,
        danger: true,
      }),
    [confirm],
  );
  return { check, accept };
}
