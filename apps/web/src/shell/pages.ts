import { lazy } from "react";
import type { PageId } from "../server/routes";
import {
  Activity,
  Boxes,
  History,
  KeyRound,
  Layers,
  LayoutGrid,
  Settings2,
  ShieldCheck,
  type IconComponent,
} from "../components/Icons";

const loadSetupAndAuth = () => import("../components/SetupAndAuth");
const loadOverview = () => import("../components/OverviewTab");
const loadMonitor = () => import("../components/MonitorTab");
const loadApps = () => import("../apps/AppsTab");
const loadServers = () => import("../servers/ServersTab");
const loadApprovals = () => import("../components/ApprovalsTab");
const loadActivity = () => import("../components/ActivityTab");
const loadAccess = () => import("../settings/AccessTab");
const loadSettings = () => import("../settings/SettingsTab");

export const SetupAndAuth = lazy(() =>
  loadSetupAndAuth().then((m) => ({ default: m.SetupAndAuth })),
);
export const OverviewTab = lazy(() =>
  loadOverview().then((m) => ({ default: m.OverviewTab })),
);
export const MonitorTab = lazy(() =>
  loadMonitor().then((m) => ({ default: m.MonitorTab })),
);
export const AppsTab = lazy(() => loadApps().then((m) => ({ default: m.AppsTab })));
export const ServersTab = lazy(() =>
  loadServers().then((m) => ({ default: m.ServersTab })),
);
export const ApprovalsTab = lazy(() =>
  loadApprovals().then((m) => ({ default: m.ApprovalsTab })),
);
export const ActivityTab = lazy(() =>
  loadActivity().then((m) => ({ default: m.ActivityTab })),
);
export const AccessTab = lazy(() =>
  loadAccess().then((m) => ({ default: m.AccessTab })),
);
export const SettingsTab = lazy(() =>
  loadSettings().then((m) => ({ default: m.SettingsTab })),
);

export interface PageInfo {
  label: string;
  icon: IconComponent;
  /** Loads the page's code early, for example when the pointer is over its link. */
  preload: () => Promise<unknown>;
}

export const PAGES: Record<PageId, PageInfo> = {
  overview: { label: "Overview", icon: LayoutGrid, preload: loadOverview },
  monitor: { label: "Monitor", icon: Activity, preload: loadMonitor },
  apps: { label: "Apps", icon: Boxes, preload: loadApps },
  servers: { label: "Servers", icon: Layers, preload: loadServers },
  approvals: { label: "Approvals", icon: ShieldCheck, preload: loadApprovals },
  access: { label: "Access keys", icon: KeyRound, preload: loadAccess },
  activity: { label: "Activity", icon: History, preload: loadActivity },
  keys: { label: "Settings", icon: Settings2, preload: loadSettings },
};

export const PAGE_ORDER: PageId[] = [
  "overview",
  "monitor",
  "apps",
  "servers",
  "approvals",
  "access",
  "activity",
  "keys",
];
