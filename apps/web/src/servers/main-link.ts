import type { FleetMemberLinkSafeRecord } from "../api/types";
import type { Tone } from "./server-facts";

/** A connection that was ended counts as none. */
export const currentLink = (
  link: FleetMemberLinkSafeRecord | null,
): FleetMemberLinkSafeRecord | null => (link && link.status !== "revoked" ? link : null);

export type MainLinkKind = "waiting" | "blocked" | "managed" | "watch-only";

export function mainLinkKind(link: FleetMemberLinkSafeRecord): MainLinkKind {
  if (link.status === "pending_confirmation") return "waiting";
  if (link.status !== "active") return "blocked";
  return link.managementMode === "managed" ? "managed" : "watch-only";
}

export const MAIN_LINK_STATES: Record<MainLinkKind, { label: string; tone: Tone }> = {
  waiting: { label: "Not finished yet", tone: "warn" },
  blocked: { label: "Blocked", tone: "bad" },
  managed: { label: "Managed", tone: "ok" },
  "watch-only": { label: "Watch only", tone: "muted" },
};
