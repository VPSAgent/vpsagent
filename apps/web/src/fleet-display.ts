/**
 * Pure safety and wording helpers for lists of servers.
 */

export type FleetOperationalState =
  | "active"
  | "paused"
  | "quarantined"
  | "offline"
  | "stale"
  | "metrics_unavailable"
  | "rebooting"
  | "recovering"
  | "self_updating";

export type FleetServerArch = "amd64" | "arm64" | "unknown";

/**
 * Validates that an "Open server" URL is a safe, exact `https://` origin with no
 * embedded credentials, paths, query strings, fragments, or unsafe schemes.
 */
function isSafeExternalDashboardOrigin(
  rawOrigin: string | null | undefined,
): rawOrigin is string {
  if (!rawOrigin || typeof rawOrigin !== "string") return false;
  const trimmed = rawOrigin.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    return false;
  }
  return parsed.origin === trimmed.replace(/\/+$/, "");
}

/**
 * Returns the sanitized `https://` origin for `<a href="..." target="_blank" rel="noopener noreferrer">`,
 * or `null` if the value is not a verified origin.
 */
export function getVerifiedOpenServerUrl(
  rawOrigin: string | null | undefined,
): string | null {
  if (!isSafeExternalDashboardOrigin(rawOrigin)) return null;
  return rawOrigin.trim().replace(/\/+$/, "");
}

export function formatLastContactAge(ageSeconds: number | null | undefined): string {
  if (ageSeconds === null || ageSeconds === undefined || !Number.isFinite(ageSeconds)) {
    return "Never";
  }
  const secs = Math.max(0, Math.round(ageSeconds));
  if (secs < 5) return "just now";
  if (secs < 60) return `${secs} seconds ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

/**
 * Requires the owner to type the exact named server before enabling Disconnect.
 */
export function matchesDisconnectConfirmation(
  typedValue: string,
  expectedServerLabel: string,
): boolean {
  const expected = expectedServerLabel.trim();
  if (!expected) return false;
  return typedValue.trim() === expected;
}
