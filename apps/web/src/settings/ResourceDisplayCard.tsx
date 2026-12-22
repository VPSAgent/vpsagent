import { buttonSecondary } from "../components/PageHeader";
import type { ResourceDisplayMode } from "../resource-display";
import { useServerScope } from "../server/ServerScope";

/** How usage is drawn on the Overview page. Saved in this browser, for every server. */
export function ResourceDisplayCard({
  hostname,
  resourceDisplay,
  onResourceDisplayChange,
}: {
  hostname?: string;
  resourceDisplay: ResourceDisplayMode;
  onResourceDisplayChange: (mode: ResourceDisplayMode) => void;
}) {
  const { nav } = useServerScope();

  return (
    <section className="surface-panel p-5 sm:p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[17px] font-semibold tracking-[-0.025em] text-fg">
            Overview display
          </h2>
          <p className="mt-1 text-[13px] text-muted">
            Choose how server CPU, memory, and disk usage appear on the
            Overview page.
          </p>
        </div>
        {hostname && (
          <button
            type="button"
            onClick={() => nav.go("overview")}
            className={buttonSecondary}
          >
            Overview ({hostname})
          </button>
        )}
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
                desc: "Live interactive area chart tracking usage over time.",
              },
              {
                id: "bar",
                title: "Bars",
                desc: "Compact progress bars showing current usage.",
              },
            ] as const
          ).map((option) => {
            const selected = resourceDisplay === option.id;
            return (
              <label
                key={option.id}
                className={`btn-press block rounded-[9px] border px-4 py-3.5 text-left cursor-pointer has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ram has-[:focus-visible]:outline-offset-2 ${
                  selected
                    ? "border-cpu/60 bg-surface-2 text-fg"
                    : "border-line bg-well text-muted hover:text-fg hover:border-line-strong"
                }`}
              >
                <input
                  type="radio"
                  name="resource-display"
                  value={option.id}
                  checked={selected}
                  onChange={() => onResourceDisplayChange(option.id)}
                  className="sr-only"
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[14px] font-medium text-fg">
                    {option.title}
                  </span>
                  <span
                    className={`h-2 w-2 rounded-full ${
                      selected ? "bg-cpu" : "bg-line-strong"
                    }`}
                  />
                </div>
                <p className="mt-1 text-[13px] text-muted">{option.desc}</p>
              </label>
            );
          })}
        </div>
      </fieldset>
    </section>
  );
}
