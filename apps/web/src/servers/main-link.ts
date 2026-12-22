import type { FleetMemberLinkSafeRecord } from "../api/types";
import type { Tone } from "./server-facts";

/** A connection that was ended counts as none. */
export const currentLink = (
  link: FleetMemberLinkSafeRecord | null,
): FleetMemberLinkSafeRecord | null => (link && link.status !== "revoked" ? link : null);

/** The time to compare the codes is over, so there is nothing to continue any more. */
export const isJoinOver = (link: FleetMemberLinkSafeRecord, nowMs: number): boolean =>
  link.status === "pending_confirmation" &&
  Boolean(link.joinExpiresAt) &&
  Date.parse(link.joinExpiresAt!) <= nowMs;

/** The connection to show in the menu: one that exists, or that can still be made. */
export function linkForMenu(
  link: FleetMemberLinkSafeRecord | null,
  nowMs: number,
): FleetMemberLinkSafeRecord | null {
  const current = currentLink(link);
  return current && !isJoinOver(current, nowMs) ? current : null;
}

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
