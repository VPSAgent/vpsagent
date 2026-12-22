import { ALMOST_FULL_PERCENT, type ServerFacts } from "./server-facts";

const METERS = [
  ["Processor", "cpuPercent", "bg-cpu"],
  ["Memory", "memoryPercent", "bg-ram"],
  ["Disk", "diskPercent", "bg-disk"],
] as const;

/** Processor, memory and disk use of one server. `old` greys out last known values. */
export function ServerMeters({ facts, old }: { facts: ServerFacts; old: boolean }) {
  return (
    <dl className="grid grid-cols-3 gap-4">
      {METERS.map(([label, key, color]) => {
        const value = facts[key];
        const full = value !== null && value >= ALMOST_FULL_PERCENT;
        return (
          <div key={key} className="min-w-0">
            <dt className="truncate text-[12px] text-muted">{label}</dt>
            <dd>
              <span
                className={`text-[15px] font-medium tabular-nums ${
                  old ? "text-muted" : full ? "text-bad" : "text-fg"
                }`}
              >
                {value === null ? "–" : `${value}%`}
              </span>
              <span
                aria-hidden="true"
                className={`mt-1.5 block h-1.5 overflow-hidden rounded-full bg-fill ${old ? "opacity-50" : ""}`}
              >
                <span
                  className={`meter-fill block h-full w-full rounded-full ${full ? "bg-bad" : color}`}
                  style={{ transform: `scaleX(${(value ?? 0) / 100})` }}
                />
              </span>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
