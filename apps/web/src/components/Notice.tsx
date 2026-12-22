import type { ReactNode } from "react";

const TONES = {
  bad: "border-bad-line bg-bad-soft text-bad",
  ok: "border-ok-line bg-ok-soft text-fg",
  warn: "border-warn-line bg-warn-soft text-warn",
  plain: "border-line bg-surface-2 text-fg-2",
} as const;

/** The one message box for errors, successes and warnings. Renders nothing when empty. */
export function Notice({
  tone,
  size = "md",
  children,
}: {
  tone: keyof typeof TONES;
  size?: "sm" | "md";
  children: ReactNode;
}) {
  if (!children) return null;
  return (
    <div
      role={tone === "bad" ? "alert" : "status"}
      className={`border break-words ${
        size === "sm"
          ? "rounded-[8px] px-3 py-2 text-[13px]"
          : "rounded-[10px] px-4 py-3 text-sm"
      } ${TONES[tone]}`}
    >
      {children}
    </div>
  );
}
