import { z } from "zod";

/** Which switch in Settings → Alerts belongs to each warning that comes before trouble. */
export const EARLY_WARNING_SWITCH = {
  disk_full: "notifyOnDiskFull",
  memory_low: "notifyOnMemoryLow",
  certificate_problem: "notifyOnCertificateProblem",
  update_waiting: "notifyOnUpdateWaiting",
  restart_needed: "notifyOnRestartNeeded",
  server_blocked: "notifyOnServerBlocked",
} as const;

export type EarlyWarningSwitch = (typeof EARLY_WARNING_SWITCH)[keyof typeof EARLY_WARNING_SWITCH];
export type EarlyWarningSwitches = Record<EarlyWarningSwitch, boolean>;

/** Warnings a server finds out about itself. The main server alone notices a blocked server. */
export const OWN_WARNING_KINDS = [
  "disk_full",
  "memory_low",
  "certificate_problem",
  "update_waiting",
  "restart_needed",
] as const;
export type OwnWarningKind = (typeof OWN_WARNING_KINDS)[number];

export const isOwnWarning = (kind: string): kind is OwnWarningKind =>
  (OWN_WARNING_KINDS as readonly string[]).includes(kind);

const isOn = z.boolean().default(true);
export const EarlyWarningSwitchesSchema = z.object({
  notifyOnDiskFull: isOn,
  notifyOnMemoryLow: isOn,
  notifyOnCertificateProblem: isOn,
  notifyOnUpdateWaiting: isOn,
  notifyOnRestartNeeded: isOn,
  notifyOnServerBlocked: isOn,
});

const maybe = z.boolean().optional();
export const EarlyWarningSwitchesInputSchema = z.object({
  notifyOnDiskFull: maybe,
  notifyOnMemoryLow: maybe,
  notifyOnCertificateProblem: maybe,
  notifyOnUpdateWaiting: maybe,
  notifyOnRestartNeeded: maybe,
  notifyOnServerBlocked: maybe,
});
export type EarlyWarningSwitchesInput = z.infer<typeof EarlyWarningSwitchesInputSchema>;

/**
 * Only the switches out of `values`. One that is missing, as in settings saved by an
 * older version, keeps its `current` position, or is on.
 */
export function earlyWarningSwitches(
  values: Readonly<Record<string, unknown>>,
  current?: EarlyWarningSwitches,
): EarlyWarningSwitches {
  const pick = (name: EarlyWarningSwitch) => {
    const value = values[name];
    return typeof value === "boolean" ? value : (current?.[name] ?? true);
  };
  return {
    notifyOnDiskFull: pick("notifyOnDiskFull"),
    notifyOnMemoryLow: pick("notifyOnMemoryLow"),
    notifyOnCertificateProblem: pick("notifyOnCertificateProblem"),
    notifyOnUpdateWaiting: pick("notifyOnUpdateWaiting"),
    notifyOnRestartNeeded: pick("notifyOnRestartNeeded"),
    notifyOnServerBlocked: pick("notifyOnServerBlocked"),
  };
}
