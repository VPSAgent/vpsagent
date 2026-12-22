/**
 * Pure display, safety and sorting helpers for the Servers page. Zero DOM dependencies so every invariant is unit-tested directly
 * under `node --test`.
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

export interface FleetServerDisplayItem {
  serverId: string;
  label: string;
  dashboardOrigin: string | null;
  isLocal: boolean;
  operationalState: FleetOperationalState;
  quarantineReason: string | null;
  arch: FleetServerArch;
  lastContactAgeSeconds: number | null;
  pressureWarnings: string[];
}

export type FleetBadgeTone = "ok" | "warn" | "bad" | "muted";

export interface FleetBadge {
  label: string;
  tone: FleetBadgeTone;
}

const PRESSURE_BADGE_MAP: Readonly<Record<string, string>> = {
  swap_warning: "Using disk swap",
  cpu_steal_warning: "Host CPU throttling",
  disk_iowait_warning: "Slow disk wait",
  memory_pressure_warning: "Memory pressure",
  io_pressure_warning: "Disk I/O pressure",
};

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

function problemSortRank(server: FleetServerDisplayItem): number {
  switch (server.operationalState) {
    case "quarantined":
      return 0;
    case "offline":
      return 1;
    case "stale":
      return 2;
    case "metrics_unavailable":
      return 3;
    case "rebooting":
    case "recovering":
    case "self_updating":
      return 4;
    case "paused":
      return 5;
    case "active":
      return server.pressureWarnings.length > 0 ? 6 : 7;
  }
}

/**
 * Sorts servers with problems first (quarantined, offline, stale, missing metrics,
 * maintenance, paused, pressure warnings, then quiet healthy servers).
 */
export function sortFleetServersProblemsFirst<T extends FleetServerDisplayItem>(
  servers: readonly T[],
): T[] {
  return [...servers].sort((a, b) => {
    const rankDiff = problemSortRank(a) - problemSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    const labelDiff = a.label.localeCompare(b.label);
    if (labelDiff !== 0) return labelDiff;
    return a.serverId < b.serverId ? -1 : a.serverId > b.serverId ? 1 : 0;
  });
}

/**
 * Maps server operational state to a plain-English status badge.
 * Never turns missing, stale, offline, or quarantined data into a green check.
 */
export function getServerHealthBadge(
  server: Pick<FleetServerDisplayItem, "operationalState" | "pressureWarnings">,
): FleetBadge {
  switch (server.operationalState) {
    case "quarantined":
      return { label: "Quarantined", tone: "bad" };
    case "offline":
      return { label: "Offline", tone: "bad" };
    case "stale":
      return { label: "Stale", tone: "warn" };
    case "metrics_unavailable":
      return { label: "Metrics unavailable", tone: "warn" };
    case "rebooting":
      return { label: "Rebooting", tone: "warn" };
    case "recovering":
      return { label: "Recovering", tone: "warn" };
    case "self_updating":
      return { label: "Updating", tone: "warn" };
    case "paused":
      return { label: "Paused", tone: "muted" };
    case "active":
      return server.pressureWarnings.length > 0
        ? { label: "Under pressure", tone: "warn" }
        : { label: "Healthy", tone: "ok" };
  }
}

export function getPressureBadges(warningCodes: readonly string[]): FleetBadge[] {
  const seen = new Set<string>();
  const out: FleetBadge[] = [];
  for (const code of warningCodes) {
    if (seen.has(code)) continue;
    seen.add(code);
    const label = PRESSURE_BADGE_MAP[code];
    if (label) {
      out.push({ label, tone: "warn" });
    }
  }
  return out;
}

export function formatLastContactAge(ageSeconds: number | null | undefined): string {
  if (ageSeconds === null || ageSeconds === undefined || !Number.isFinite(ageSeconds)) {
    return "No check-in yet";
  }
  const secs = Math.max(0, Math.round(ageSeconds));
  if (secs < 5) return "Just now";
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ago`;
}

export function formatMbRoom(mb: number | null | undefined): string {
  if (mb === null || mb === undefined || !Number.isFinite(mb)) return "—";
  if (mb >= 1024) {
    const gb = mb / 1024;
    const formatted =
      gb >= 10 ? gb.toFixed(1).replace(/\.0$/, "") : gb.toFixed(2).replace(/\.?0+$/, "");
    return `${formatted} GiB`;
  }
  return `${Math.round(mb)} MiB`;
}

export function formatMcpuRoom(mcpu: number | null | undefined): string {
  if (mcpu === null || mcpu === undefined || !Number.isFinite(mcpu)) return "—";
  const cores = mcpu / 1000;
  return `${Number.isInteger(cores) ? cores : cores.toFixed(2).replace(/0$/, "")} CPU`;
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
