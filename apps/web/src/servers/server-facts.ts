import type { FleetServerOverviewEntry } from "../api/types";
import type { DashboardServer } from "../server/server-list";

export type Tone = "ok" | "warn" | "bad" | "muted";

/** From here on a server is called "almost full". */
export const ALMOST_FULL_PERCENT = 90;

export interface ServerFacts {
  state: { label: string; tone: Tone };
  cpuPercent: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
  /** What is wrong with its load, in plain words. */
  problems: string[];
  paused: boolean;
}

const LOAD_PROBLEMS: Readonly<Record<string, string>> = {
  swap_warning: "It is short on memory and uses the slower disk instead.",
  cpu_steal_warning: "Your hosting company is slowing down its processor.",
  disk_iowait_warning: "Its disk is slow right now.",
  memory_pressure_warning: "It is short on memory.",
  io_pressure_warning: "Its disk is very busy.",
};

const percent = (used: number, total: number) =>
  total > 0 ? Math.min(100, Math.max(0, Math.round((used / total) * 100))) : null;

function describeState(
  entry: FleetServerOverviewEntry,
  connection: DashboardServer["connection"],
): ServerFacts["state"] {
  const state = entry.operationalState;
  if (state === "quarantined") return { label: "Blocked for safety", tone: "bad" };
  if (connection === "offline") return { label: "Not reachable", tone: "bad" };
  if (connection === "watch-only") {
    if (entry.lastContactAgeSeconds === null) {
      return { label: "Not connected yet", tone: "muted" };
    }
    return state === "offline"
      ? { label: "Not reachable", tone: "bad" }
      : { label: "Watch only", tone: "muted" };
  }
  if (state === "rebooting") return { label: "Restarting", tone: "warn" };
  if (state === "recovering") return { label: "Starting its apps", tone: "warn" };
  if (state === "self_updating") return { label: "Updating", tone: "warn" };
  return { label: "Connected", tone: "ok" };
}

/** One server's state and use, the same way on every page. */
export function describeServer(
  entry: FleetServerOverviewEntry,
  connection: DashboardServer["connection"],
): ServerFacts {
  const { memory, cpu, filesystems = [] } = entry.snapshot;
  // Without a measurement the main server sends placeholders, never real numbers.
  const measured = entry.operationalState !== "metrics_unavailable";
  const disks = filesystems.map((d) => percent(d.totalMb - d.freeMb, d.totalMb) ?? 0);
  const cpuPercent =
    measured && cpu.avgUtilization1mPercent !== null
      ? Math.round(cpu.avgUtilization1mPercent)
      : null;
  const memoryPercent =
    measured && memory.availableMb !== null
      ? percent(memory.totalMb - memory.availableMb, memory.totalMb)
      : null;
  const diskPercent = measured && disks.length > 0 ? Math.max(...disks) : null;

  const problems: string[] = [];
  if (connection !== "offline" && entry.operationalState !== "offline") {
    if ((diskPercent ?? 0) >= ALMOST_FULL_PERCENT) {
      problems.push(`Its disk is almost full (${diskPercent}%).`);
    }
    const memoryFull = (memoryPercent ?? 0) >= ALMOST_FULL_PERCENT;
    if (memoryFull) problems.push(`Its memory is almost full (${memoryPercent}%).`);
    if ((cpuPercent ?? 0) >= ALMOST_FULL_PERCENT) {
      problems.push(`Its processor is very busy (${cpuPercent}%).`);
    }
    for (const code of new Set(entry.pressureWarnings)) {
      const text = LOAD_PROBLEMS[code];
      if (text && !(memoryFull && code === "memory_pressure_warning")) problems.push(text);
    }
  }
  return {
    state: describeState(entry, connection),
    cpuPercent,
    memoryPercent,
    diskPercent,
    problems,
    paused: entry.placementPaused ?? entry.operationalState === "paused",
  };
}

/** Below zero when `a` is older than `b`. Null when one of them is not a version. */
export function compareVersions(
  a: string | null | undefined,
  b: string | null | undefined,
): number | null {
  const parse = (v: string | null | undefined) =>
    v
      ?.trim()
      .match(/^v?(\d+)\.(\d+)\.(\d+)/)
      ?.slice(1)
      .map(Number) ?? null;
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  }
  return 0;
}

/** The newest version among those known, without the leading "v". */
export function newestVersion(versions: ReadonlyArray<string | null | undefined>): string | null {
  let newest: string | null = null;
  for (const version of versions) {
    if (compareVersions(version, version) === null) continue;
    if (newest === null || (compareVersions(version, newest) ?? 0) > 0) newest = version!;
  }
  return newest?.replace(/^v/i, "") ?? null;
}

export function isOlder(version: string | null, newest: string | null): boolean {
  return (compareVersions(version, newest) ?? 0) < 0;
}
