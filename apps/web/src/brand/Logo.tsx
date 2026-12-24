import { memo } from "react";
import { getDenseMark, getMark } from "./mark";

/** Below this height the gaps in the mesh are narrower than a screen pixel. */
const MESH_FROM_PX = 40;

/**
 * The pixel "V". Inherits colour from `currentColor`. Drawn with smooth edges: with crisp
 * ones, browsers leave out squares smaller than a pixel, and half of the V disappears.
 */
export const LogoMark = memo(function LogoMark({
  size = 20,
  className,
}: {
  /** Rendered height in px. */
  size?: number;
  className?: string;
}) {
  const mark = size < MESH_FROM_PX ? getDenseMark() : getMark(false);
  const solid = mark.rects.filter((r) => r.opacity === 1 && r.h === 1 && r.w > 1);
  const mesh = mark.rects.filter((r) => !solid.includes(r));
  const width = (size * mark.width) / mark.height;
  return (
    <svg
      width={width}
      height={size}
      viewBox={`0 0 ${mark.width} ${mark.height}`}
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      {/* One shape, so no hairlines show between the rows. */}
      <path d={solid.map((r) => `M${r.x} ${r.y}h${r.w}v1h-${r.w}z`).join("")} />
      {mesh.map((r, i) => (
        <rect
          key={i}
          x={r.x}
          y={r.y}
          width={r.w}
          height={r.h}
          fillOpacity={r.opacity < 1 ? r.opacity : undefined}
        />
      ))}
    </svg>
  );
});

/** Mark + "VPSAGENT" set in the brand face. */
export const Logo = memo(function Logo({
  markSize = 18,
  textClassName = "text-[17px]",
  className = "",
}: {
  markSize?: number;
  textClassName?: string;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-2 text-primary ${className}`}
      aria-label="VPSAgent"
      role="img"
    >
      <LogoMark size={markSize} />
      <span aria-hidden="true" className={`font-brand leading-none ${textClassName}`}>
        VPSAGENT
      </span>
    </span>
  );
});
