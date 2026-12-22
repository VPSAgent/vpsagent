/** Plain words for failures whose own message is written for developers. */
const BY_CODE: Record<string, string> = {
  awaiting_hub_confirmation:
    "The main server has not confirmed yet. Choose “Codes match” there first, then try again.",
  invite_expired: "This code has expired or was cancelled. Create a new one on the main server.",
  invite_unavailable: "This code was already used. Create a new one on the main server.",
  invite_not_found: "This was already cancelled, or the server is already connected.",
  invite_in_use: "The new server just used the command. Compare the codes now.",
  invite_locked: "Too many wrong tries. Create a new code on the main server.",
  sas_mismatch:
    "The check codes do not match, so nothing was connected. Create a new code and try again.",
  already_paired: "This server already has a main server. Disconnect it first.",
  link_not_active: "This server is not connected to a main server.",
  repair_required: "The connection was lost for good. Connect this server again.",
  member_key_missing: "The connection was lost for good. Connect this server again.",
  no_pending_pairing: "There is nothing to confirm on this server.",
  clock_skew_exceeded: "The clocks of the two servers differ too much. Check their time.",
};

/** Words that only developers of VPSAgent know. */
const JARGON = /\b(fleet|hub|members?|pairing|paired|invites?|relay|placements?)\b/i;

/** The message to show for a failed action, or `fallback` when there is none. */
export function errorMessage(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && BY_CODE[code]) return BY_CODE[code];
  if (err instanceof TypeError && /fetch|network|load failed/i.test(err.message)) {
    return "Could not reach the dashboard. Check your internet connection and try again.";
  }
  return err.message;
}

/** The same for adding, joining and changing servers, where internal words can slip in. */
export function serverErrorMessage(err: unknown, fallback: string): string {
  const message = errorMessage(err, fallback);
  return JARGON.test(message) ? fallback : message;
}
