import type { Tone } from "./server-facts";

const TONES: Record<Tone, { box: string; dot: string }> = {
  ok: { box: "bg-ok-soft text-ok", dot: "bg-ok" },
  warn: { box: "bg-warn-soft text-warn", dot: "bg-warn" },
  bad: { box: "bg-bad-soft text-bad", dot: "bg-bad" },
  muted: { box: "bg-surface-2 text-fg-2", dot: "bg-muted" },
};

export function Badge({ tone, label }: { tone: Tone; label: string }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-[6px] px-2 py-0.5 text-[12px] font-medium whitespace-nowrap ${TONES[tone].box}`}
    >
      <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${TONES[tone].dot}`} />
      {label}
    </span>
  );
}
