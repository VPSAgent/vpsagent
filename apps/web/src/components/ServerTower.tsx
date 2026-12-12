import { memo, useId } from "react";

/**
 * Isometric 3-tier server tower illustration with glowing status LEDs
 * and the VPSAgent pixel "V" mark on top.
 */
export const ServerTower = memo(function ServerTower({
  className = "w-20 h-20 sm:w-24 sm:h-24 shrink-0 overflow-visible",
}: {
  className?: string;
}) {
  const uid = useId().replace(/:/g, "");
  const lidId = `tower-lid-${uid}`;
  const frontId = `tower-front-${uid}`;
  const dotsId = `tower-dots-${uid}`;
  const fadeId = `tower-fade-${uid}`;
  const haloId = `tower-halo-${uid}`;
  const ventsId = `tower-vents-${uid}`;
  const rackId = `tower-rack-${uid}`;

  return (
    <svg viewBox="0 0 100 100" className={className} aria-hidden="true">
      <defs>
        <linearGradient id={lidId} x2="0.6" y2="1">
          <stop stopColor="#8c959e" />
          <stop offset="1" stopColor="#333940" />
        </linearGradient>
        <linearGradient id={frontId}>
          <stop stopColor="#343a40" />
          <stop offset="1" stopColor="#23262a" />
        </linearGradient>
        <pattern id={dotsId} width="8" height="8" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="0.85" fill="#707984" />
        </pattern>
        <radialGradient id={fadeId}>
          <stop offset="0.35" stopColor="white" />
          <stop offset="1" stopColor="black" />
        </radialGradient>
        <mask
          id={haloId}
          maskUnits="userSpaceOnUse"
          x="-40"
          y="-16"
          width="180"
          height="136"
        >
          <ellipse cx="50" cy="52" rx="91" ry="68" fill={`url(#${fadeId})`} />
        </mask>
        <pattern
          id={ventsId}
          width="4"
          height="10"
          patternUnits="userSpaceOnUse"
        >
          <path d="M1 2v6" stroke="#080a0c" strokeWidth="2" />
        </pattern>
        <g id={rackId} strokeLinejoin="round">
          <path
            d="m9 22 41-20 41 20v14L50 56 9 36Z"
            fill="#191c20"
            stroke="#626b74"
          />
          <path
            d="M9 22 50 42v14L9 36Z"
            fill={`url(#${frontId})`}
            stroke="#767e85"
          />
          <path
            d="m9 22 41-20 41 20-41 20Z"
            fill={`url(#${lidId})`}
            stroke="#a2abb3"
          />
          <g transform="translate(13 28) skewY(26)">
            <rect width="20" height="6" rx="1" fill="#101215" />
            <path d="M2 3h15" stroke="#6c8383" strokeWidth="1.5" />
            <path d="M25 3h3m2 0h3" stroke="#79ffca" strokeWidth="3.5" />
          </g>
          <rect
            x="0"
            y="0"
            width="30"
            height="10"
            transform="translate(56 41) skewY(-26)"
            fill={`url(#${ventsId})`}
          />
        </g>
      </defs>

      <rect
        x="-40"
        y="-16"
        width="180"
        height="136"
        fill={`url(#${dotsId})`}
        mask={`url(#${haloId})`}
        opacity="0.65"
      />
      <path
        d="m2 70 48 24 48-24"
        fill="none"
        stroke="#4e766a"
        strokeDasharray="2 3"
      />
      <use href={`#${rackId}`} y="40" />
      <use href={`#${rackId}`} y="21" />
      <use href={`#${rackId}`} y="2" />
      <g
        transform="translate(49 13) matrix(1 0.5 -1 0.5 0 0) scale(1.538)"
        fill="#e0e6e9"
      >
        <path d="M0 0h4v3h1v3h1v2h1v2h1v3H5v-3H4V8H3V6H2V4H1V1H0zM12 0h1v1h-1zM9 1h1v1H9zm2 0h1v1h-1zM10 2h1v1h-1zM9 3h1v1H9zM8 4h1v1H8zm2 0h1v1h-1zM7 5h1v1H7zm2 0h1v1H9zM8 6h1v1H8zM7 7h3v1H7zM8 8h1v1H8zM6 9h3v1H6zM8 10h1v1H8z" />
      </g>
    </svg>
  );
});
