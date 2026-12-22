import type { FleetBadgeTone } from "../fleet-display";

const TONES: Record<FleetBadgeTone, string> = {
  ok: "border-ok-line bg-ok-soft text-ok",
  warn: "border-warn-line bg-warn-soft text-warn",
  bad: "border-bad-line bg-bad-soft text-bad",
  muted: "border-line bg-surface-2 text-muted",
};

export function Badge({ tone, label }: { tone: FleetBadgeTone; label: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-[5px] border px-2 py-0.5 text-[11px] font-medium ${TONES[tone]}`}
    >
      {label}
    </span>
  );
}
