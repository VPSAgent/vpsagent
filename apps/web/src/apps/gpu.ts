import type { HostGpuSupport } from "../api/types.ts";

/** Short plain-English description of the server's detected NVIDIA GPU(s). */
export function formatGpuDevices(gpu: HostGpuSupport | null | undefined): string {
  const devices = gpu?.devices ?? [];
  if (devices.length === 0) return "NVIDIA GPU";
  const first = devices[0]!;
  const mem =
    typeof first.memoryMb === "number" && first.memoryMb > 0
      ? ` (${Math.round(first.memoryMb / 1024) || 1} GB)`
      : "";
  if (devices.length === 1) return `${first.name}${mem}`;
  return `${devices.length}× ${first.name}${mem}`;
}

export type GpuControlState =
  | { kind: "hidden" }
  | { kind: "ready"; label: string }
  | { kind: "enabled-unavailable"; reason: string }
  | { kind: "needs-toolkit"; reason: string };

/**
 * Decides what the dashboard shows for the per-app GPU setting on a server.
 * On a small VPS with no GPU and the app's setting off, nothing is shown.
 */
export function gpuControlState(
  gpu: HostGpuSupport | null | undefined,
  appGpuEnabled: boolean,
): GpuControlState {
  if (gpu?.available) {
    return { kind: "ready", label: formatGpuDevices(gpu) };
  }
  if (appGpuEnabled) {
    return {
      kind: "enabled-unavailable",
      reason:
        gpu?.reason ??
        "No usable NVIDIA GPU is detected on this server right now. Turn this off if the app cannot start.",
    };
  }
  if (gpu?.driverPresent && !gpu.toolkitConfigured) {
    return {
      kind: "needs-toolkit",
      reason:
        gpu.reason ??
        "An NVIDIA GPU was found on this server, but the NVIDIA Container Toolkit is not configured for Docker yet.",
    };
  }
  return { kind: "hidden" };
}
