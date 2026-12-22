import type { ResourceDisplayMode } from "../resource-display";

/** How usage is drawn on the Overview page. Saved in this browser, for every server. */
export function ResourceDisplayCard({
  resourceDisplay,
  onResourceDisplayChange,
}: {
  resourceDisplay: ResourceDisplayMode;
  onResourceDisplayChange: (mode: ResourceDisplayMode) => void;
}) {
  return (
    <section className="surface-panel p-5 sm:p-6 space-y-5">
      <div>
        <h2 className="section-title">Overview display</h2>
        <p className="mt-1 text-[14px] text-muted">
          How processor, memory and disk use are drawn on the Overview page. Saved in this
          browser.
        </p>
      </div>

      <fieldset className="space-y-2.5">
        <legend className="block text-[13px] font-medium text-fg-2">
          Resource usage style
        </legend>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {(
            [
              {
                id: "chart",
                title: "Chart",
                desc: "Shows how use changes over time.",
              },
              {
                id: "bar",
                title: "Bars",
                desc: "Shows only what is used now.",
              },
            ] as const
          ).map((option) => {
            return (
              <label key={option.id} className="choice-card">
                <input
                  type="radio"
                  name="resource-display"
                  value={option.id}
                  checked={resourceDisplay === option.id}
                  onChange={() => onResourceDisplayChange(option.id)}
                />
                <span>
                  <span className="block text-[14px] font-medium text-fg">{option.title}</span>
                  <span className="block text-[13px] text-muted">{option.desc}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
    </section>
  );
}
