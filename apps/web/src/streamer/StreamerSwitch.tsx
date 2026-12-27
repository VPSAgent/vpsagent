import { useState } from "react";
import { Eye, EyeOff } from "../components/Icons";
import { isStreamerMode, switchStreamerMode } from "./mode";

/** Turns streamer mode on or off from every page. `className` is the look of a menu line. */
export function StreamerSwitch({ className }: { className: string }) {
  const on = isStreamerMode();
  const [failed, setFailed] = useState(false);
  const Icon = on ? EyeOff : Eye;
  return (
    <>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        title="Hides private data, for a stream or screenshot"
        onClick={() => setFailed(!switchStreamerMode(!on))}
        className={`${className} cursor-pointer hover:bg-surface-2 ${
          on ? "bg-warn-soft text-warn" : "text-fg-2 hover:text-fg"
        }`}
      >
        <Icon
          className={`h-[18px] w-[18px] shrink-0 ${on ? "text-warn" : "text-muted"}`}
          strokeWidth={1.75}
        />
        <span className="flex-1 truncate">Streamer mode</span>
        <span
          aria-hidden="true"
          className={`flex h-[18px] w-[32px] shrink-0 items-center rounded-full px-[3px] ${
            on ? "justify-end bg-warn" : "bg-line-strong"
          }`}
        >
          <span className={`h-3 w-3 rounded-full ${on ? "bg-on-warn" : "bg-fg-2"}`} />
        </span>
      </button>
      {failed && (
        <p role="alert" className="px-3 pb-1 text-[13px] text-bad">
          This browser blocks saving it
        </p>
      )}
    </>
  );
}

/** Next to a button that needs something read first, which streamer mode hides. */
export function StreamerBlock({ children }: { children: string }) {
  if (!isStreamerMode()) return null;
  return (
    <p className="rounded-[8px] border border-warn-line bg-warn-soft px-3.5 py-2.5 text-[13px] text-warn">
      {children}
    </p>
  );
}
