import { Check, Copy } from "./Icons";
import { buttonPrimary, buttonSecondary } from "./PageHeader";
import { useCopy } from "./useCopy";

/** Text to use somewhere else, with one clear button to copy it. */
export function CopyBox({
  text,
  label = "Copy",
  primary = false,
}: {
  text: string;
  label?: string;
  primary?: boolean;
}) {
  const { copiedId, copy } = useCopy();
  const copied = copiedId === "text";
  return (
    <div className="space-y-2.5">
      <pre className="surface-well max-h-40 overflow-y-auto rounded-[8px] px-3.5 py-3 font-mono text-[13px] leading-relaxed text-fg whitespace-pre-wrap break-all">
        {text}
      </pre>
      <button
        type="button"
        onClick={() => void copy("text", text)}
        className={primary ? buttonPrimary : buttonSecondary}
      >
        {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        <span aria-live="polite">{copied ? "Copied" : label}</span>
      </button>
    </div>
  );
}
