import { memo } from "react";

const TILES: ReadonlyArray<readonly [bg: string, fg: string, path: string]> = [
  [
    "#36251c",
    "#ffa263",
    "M4 2h3v2h2V2h3v3h2v6h-2v2H9v2H7v-2H4v-2H2V5h2zM5 7v2h2V7zm4 0v2h2V7z",
  ],
  [
    "#1b2c42",
    "#81baff",
    "M8 1l7 4-7 4-7-4zM1 8l2-1 5 3 5-3 2 1-7 4zM1 11l2-1 5 3 5-3 2 1-7 4z",
  ],
  [
    "#322332",
    "#eda5da",
    "M6 2h4v1h2v2h2v9h-2v-2h-2v2H6v-2H4v2H2V5h2V3h2zM5 6v3h2V6zm4 0v3h2V6z",
  ],
  [
    "#1b322c",
    "#7ae3bf",
    "M7 1h2v5h2V4h3v3h-3v2h3v3h-3v-2H9v5H7v-5H5v2H2V9h3V7H2V4h3v2h2z",
  ],
  [
    "#2d2b24",
    "#f2d77d",
    "M2 3h12v3H2zm0 5h8v2H2zm0 4h6v2H2z",
  ],
];

function hashSlug(slug: string): number {
  let hash = 0;
  for (let i = 0; i < slug.length; i++) {
    hash = (hash * 31 + slug.charCodeAt(i)) >>> 0;
  }
  return hash;
}

/** Deterministic geometric tile icon for an app, keyed by slug. */
export const AppIcon = memo(function AppIcon({
  slug,
  size = "md",
  className = "",
}: {
  slug: string;
  size?: "xs" | "sm" | "md" | "lg" | "xl";
  className?: string;
}) {
  const tile = TILES[hashSlug(slug) % TILES.length]!;
  const [bg, fg, path] = tile;

  const sizeClass =
    size === "xs"
      ? "w-5 h-5 rounded-[5px]"
      : size === "sm"
        ? "w-8 h-8 rounded-[8px]"
        : size === "lg"
          ? "w-[42px] h-[42px] rounded-[9px]"
          : size === "xl"
            ? "w-[52px] h-[52px] rounded-[12px]"
            : "w-9 h-9 rounded-[9px]";

  return (
    <svg
      viewBox="-4 -4 24 24"
      style={{ backgroundColor: bg }}
      className={`shrink-0 ${sizeClass} ${className}`}
      aria-hidden="true"
    >
      <path d={path} fill={fg} fillRule="evenodd" />
    </svg>
  );
});
