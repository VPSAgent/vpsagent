import { Suspense, useState, type ReactNode } from "react";
import { LinkTabs } from "../components/LinkTabs";
import { formatRoute, type SettingsSection } from "../server/routes";

/** Access keys have a page of their own in the menu. */
export type SettingsPane = Exclude<SettingsSection, "access">;

const LABELS: Record<SettingsPane, string> = {
  general: "General",
  account: "Account",
  network: "Web address",
  github: "GitHub",
  alerts: "Alerts",
  backups: "Backups",
  updates: "Updates",
};

/** A row of settings, like the one of an app, with the open one below it. */
export function SettingsLayout({
  scope,
  sections,
  current,
  marked,
  nested = false,
  render,
  about,
}: {
  scope: string;
  sections: readonly SettingsPane[];
  current: SettingsPane;
  /** Gets a small mark: something new is there. */
  marked?: SettingsPane | null;
  /** The page already has the tabs of a server above it. */
  nested?: boolean;
  render: (section: SettingsPane) => ReactNode;
  /** With several servers: which ones these settings are for, and where the others are. */
  about?: ReactNode;
}) {
  // Sections stay in the page once opened, so typed text and running work survive.
  const [opened, setOpened] = useState<ReadonlySet<SettingsPane>>(() => new Set([current]));
  if (!opened.has(current)) setOpened(new Set(opened).add(current));

  return (
    <div className="space-y-6">
      <LinkTabs
        label="Settings"
        nested={nested}
        className={nested ? "" : "-mt-3"}
        tabs={sections.map((id) => ({
          id,
          href: formatRoute({ scope, page: "keys", settings: id }),
          label: LABELS[id],
          active: current === id,
          mark: marked === id ? "An update is available" : null,
        }))}
      />

      <div className="min-w-0 max-w-[920px] space-y-5">
        {about && <p className="text-[14px] text-muted">{about}</p>}
        {[...opened].map((id) => (
          <div key={id} hidden={id !== current} className="grid grid-cols-1 gap-5">
            <Suspense
              fallback={<div aria-busy="true" className="h-52 rounded-[12px] skeleton-bar" />}
            >
              {render(id)}
            </Suspense>
          </div>
        ))}
      </div>
    </div>
  );
}
