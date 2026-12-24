import { useState } from "react";
import { Eye, EyeOff } from "../components/Icons";
import { isStreamerMode, switchStreamerMode } from "./mode";

/** Turns streamer mode on or off from every page. */
export function StreamerSwitch() {
  const on = isStreamerMode();
  const [failed, setFailed] = useState(false);
  const Icon = on ? EyeOff : Eye;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => setFailed(!switchStreamerMode(!on))}
      className={`btn-press flex w-full items-center gap-3 rounded-[7px] border px-3 py-2 text-left leading-[1.45] cursor-pointer ${
        on ? "border-warn-line bg-warn-soft" : "border-transparent hover:bg-surface-2"
      }`}
    >
      <Icon className={`h-[18px] w-[18px] shrink-0 ${on ? "text-warn" : "text-muted"}`} strokeWidth={1.75} />
      <span className="min-w-0">
        <span className="block text-[14px] font-medium text-fg">Streamer mode</span>
        <span className={`block text-[13px] ${failed ? "text-bad" : "text-muted"}`}>
          {failed
            ? "This browser blocks saving it"
            : on
              ? "On: names are made up"
              : "Hides private data"}
        </span>
      </span>
    </button>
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
