import type { AddressStatus } from "./address-checks";

const TONES: Record<AddressStatus["tone"], { dot: string; text: string }> = {
  ok: { dot: "bg-ok", text: "text-ok" },
  warn: { dot: "bg-warn", text: "text-warn" },
  bad: { dot: "bg-bad", text: "text-bad" },
  muted: { dot: "bg-muted", text: "text-fg-2" },
};

/** Whether one saved web address works, in a word and a sentence. */
export function AddressState({
  status,
  checking,
}: {
  status: AddressStatus | undefined;
  checking: boolean;
}) {
  if (!status && !checking) return null;
  const tone = TONES[status?.tone ?? "muted"];
  return (
    <p className="flex items-start gap-2 text-[13px] leading-relaxed" aria-live="polite">
      <span
        className={`mt-[7px] h-[7px] w-[7px] shrink-0 rounded-full ${tone.dot} ${
          status ? "" : "animate-pulse"
        }`}
      />
      <span className="min-w-0 break-words text-muted">
        <strong className={`font-medium ${tone.text}`}>{status?.label ?? "Checking…"}</strong>
        {status?.message && <> · {status.message}</>}
      </span>
    </p>
  );
}
