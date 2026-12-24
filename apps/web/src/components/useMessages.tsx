import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CheckCircle2, ShieldAlert, X } from "./Icons";

const HIDE_AFTER_MS = 8_000;

/**
 * The one way to say "that worked" or "that failed" after an action. The message floats
 * above the page, so it is seen wherever you scrolled to and nothing moves.
 * Errors stay until closed; good news goes away by itself.
 */
export function useMessages() {
  const [error, setError] = useState<ReactNode>(null);
  const [notice, setNotice] = useState<ReactNode>(null);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), HIDE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const view = (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-40 grid justify-items-center gap-2 sm:left-auto sm:right-6 sm:bottom-6 sm:w-[400px] sm:justify-items-stretch">
      <div role="alert" className="contents">
        {error && <Message tone="bad" text={error} onClose={() => setError(null)} />}
      </div>
      <div role="status" className="contents">
        {notice && <Message tone="ok" text={notice} onClose={() => setNotice(null)} />}
      </div>
    </div>
  );
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- `view` only changes with these two
  return useMemo(() => ({ setError, setNotice, view }), [error, notice]);
}

function Message({
  tone,
  text,
  onClose,
}: {
  tone: "ok" | "bad";
  text: ReactNode;
  onClose: () => void;
}) {
  const Icon = tone === "ok" ? CheckCircle2 : ShieldAlert;
  return (
    <div
      className={`message-in pointer-events-auto flex w-full items-start gap-3 rounded-[10px] border bg-surface-2 py-3 pl-4 pr-2 text-[14px] text-fg shadow-[0_12px_40px_rgba(0,0,0,0.5)] ${
        tone === "ok" ? "border-ok-line" : "border-bad-line"
      }`}
    >
      <Icon className={`mt-0.5 h-[18px] w-[18px] shrink-0 ${tone === "ok" ? "text-ok" : "text-bad"}`} />
      <div className="min-w-0 flex-1 max-h-40 overflow-y-auto break-words">{text}</div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close message"
        className="-my-1.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[7px] text-muted hover:text-fg cursor-pointer"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
