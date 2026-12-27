import type { ResourceDisplayMode } from "../resource-display";
import { SettingsCard } from "./SettingsCard";

/** How usage is drawn on the Overview page. Saved in this browser, for every server. */
export function ResourceDisplayCard({
  resourceDisplay,
  onResourceDisplayChange,
}: {
  resourceDisplay: ResourceDisplayMode;
  onResourceDisplayChange: (mode: ResourceDisplayMode) => void;
}) {
  return (
    <SettingsCard
      title="Look of the Overview page"
      description="How processor, memory and disk use are shown. Saved in this browser only."
      action={
        <select
          aria-label="Show use as"
          value={resourceDisplay}
          onChange={(e) => onResourceDisplayChange(e.target.value as ResourceDisplayMode)}
          className="field-input rounded-[8px] px-3.5 py-2 text-[14px]"
        >
          <option value="chart">Chart of the last hours</option>
          <option value="bar">Bars with use right now</option>
        </select>
      }
    />
  );
}
