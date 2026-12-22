import { Suspense, useState, type ReactNode } from "react";
import {
  Bell,
  DatabaseBackup,
  Github,
  Globe,
  KeyRound,
  RefreshCw,
  Settings2,
  UserRound,
  type IconComponent,
} from "../components/Icons";
import { formatRoute, type SettingsSection } from "../server/routes";

const SECTIONS: Record<SettingsSection, { label: string; icon: IconComponent }> = {
  general: { label: "General", icon: Settings2 },
  account: { label: "Account", icon: UserRound },
  access: { label: "Access keys", icon: KeyRound },
  network: { label: "Network", icon: Globe },
  github: { label: "GitHub", icon: Github },
  alerts: { label: "Alerts", icon: Bell },
  backups: { label: "Backups", icon: DatabaseBackup },
  updates: { label: "Updates", icon: RefreshCw },
};

/** The list of settings next to the open one. */
export function SettingsLayout({
  scope,
  sections,
  current,
  marked,
  render,
  footer,
}: {
  scope: string;
  sections: readonly SettingsSection[];
  current: SettingsSection;
  /** Gets a small mark: something new is there. */
  marked?: SettingsSection | null;
  render: (section: SettingsSection) => ReactNode;
  footer?: ReactNode;
}) {
  // Sections stay in the page once opened, so typed text and running work survive.
  const [opened, setOpened] = useState<ReadonlySet<SettingsSection>>(() => new Set([current]));
  if (!opened.has(current)) setOpened(new Set(opened).add(current));

  return (
    <div className="grid grid-cols-1 items-start gap-6 md:grid-cols-[196px_minmax(0,1fr)]">
      <nav
        aria-label="Settings"
        className="grid grid-cols-2 content-start gap-1.5 sm:grid-cols-3 md:grid-cols-1"
      >
        {sections.map((id) => {
          const { label, icon: Icon } = SECTIONS[id];
          const active = current === id;
          return (
            <a
              key={id}
              href={formatRoute(
                id === "access"
                  ? { scope, page: "access" }
                  : { scope, page: "keys", settings: id },
              )}
              aria-current={active ? "page" : undefined}
              className={`btn-press flex min-h-[44px] items-center gap-2.5 rounded-[7px] px-3 text-[14px] font-medium ${
                active ? "nav-item-active" : "text-fg-2 hover:bg-surface-2 hover:text-fg"
              }`}
            >
              <Icon
                className={`h-[17px] w-[17px] shrink-0 ${active ? "text-cpu" : "text-muted"}`}
              />
              <span className="truncate">{label}</span>
              {marked === id && (
                <span className="ml-auto h-2 w-2 shrink-0 rounded-full bg-cpu">
                  <span className="sr-only">An update is available</span>
                </span>
              )}
            </a>
          );
        })}
      </nav>

      <div className="min-w-0 space-y-5">
        {[...opened].map((id) => (
          <div key={id} hidden={id !== current} className="grid grid-cols-1 gap-5">
            <Suspense
              fallback={<div aria-busy="true" className="h-52 rounded-[12px] skeleton-bar" />}
            >
              {render(id)}
            </Suspense>
          </div>
        ))}
        {footer && <p className="text-[14px] text-muted">{footer}</p>}
      </div>
    </div>
  );
}
