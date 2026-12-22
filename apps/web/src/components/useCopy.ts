import { useCallback, useEffect, useRef, useState } from "react";

/** Copies text and remembers for a moment which button was used, to show "Copied". */
export function useCopy(): {
  copiedId: string | null;
  copy: (id: string, text: string) => Promise<void>;
} {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const copy = useCallback(async (id: string, text: string) => {
    window.clearTimeout(timerRef.current);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
    } catch {
      setCopiedId(null);
      return;
    }
    timerRef.current = window.setTimeout(() => setCopiedId(null), 2000);
  }, []);

  return { copiedId, copy };
}
