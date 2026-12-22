import { lazy } from "react";
import { ALL_SERVERS, type PageId, type Route } from "../server/routes";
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
const loadHome = () => import("../all/HomePage");
const loadOverview = () => import("../components/OverviewTab");
const loadMonitor = () => import("../components/MonitorTab");
const loadAllApps = () => import("../all/AllAppsPage");
const loadApps = () => import("../apps/AppsTab");
const loadServers = () => import("../servers/ServersPage");
const loadAllApprovals = () => import("../approvals/AllApprovalsPage");
const loadApprovals = () => import("../approvals/ApprovalsTab");
const loadChooseActivity = () => import("../all/ChooseActivityPage");
const loadActivity = () => import("../components/ActivityTab");
const loadAccess = () => import("../settings/access/AccessPage");
const loadSharedSettings = () => import("../settings/SharedSettingsPage");
const loadSettings = () => import("../settings/SettingsTab");

export const SetupAndAuth = lazy(() =>
  loadSetupAndAuth().then((m) => ({ default: m.SetupAndAuth })),
);
export const HomePage = lazy(() => loadHome().then((m) => ({ default: m.HomePage })));
export const OverviewTab = lazy(() =>
  loadOverview().then((m) => ({ default: m.OverviewTab })),
);
export const MonitorTab = lazy(() =>
  loadMonitor().then((m) => ({ default: m.MonitorTab })),
);
export const AllAppsPage = lazy(() =>
  loadAllApps().then((m) => ({ default: m.AllAppsPage })),
);
export const ChooseServerPage = lazy(() =>
  import("../all/ChooseServerPage").then((m) => ({ default: m.ChooseServerPage })),
);
export const AppsTab = lazy(() => loadApps().then((m) => ({ default: m.AppsTab })));
export const ServersPage = lazy(() =>
  loadServers().then((m) => ({ default: m.ServersPage })),
);
export const AddServerPage = lazy(() =>
  import("../servers/AddServerPage").then((m) => ({ default: m.AddServerPage })),
);
export const JoinMainServerPage = lazy(() =>
  import("../servers/JoinMainServerPage").then((m) => ({ default: m.JoinMainServerPage })),
);
export const AllApprovalsPage = lazy(() =>
  loadAllApprovals().then((m) => ({ default: m.AllApprovalsPage })),
);
export const ApprovalsTab = lazy(() =>
  loadApprovals().then((m) => ({ default: m.ApprovalsTab })),
);
export const ChooseActivityPage = lazy(() =>
  loadChooseActivity().then((m) => ({ default: m.ChooseActivityPage })),
);
export const ActivityTab = lazy(() =>
  loadActivity().then((m) => ({ default: m.ActivityTab })),
);
export const AccessPage = lazy(() => loadAccess().then((m) => ({ default: m.AccessPage })));
export const SharedSettingsPage = lazy(() =>
  loadSharedSettings().then((m) => ({ default: m.SharedSettingsPage })),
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

/** Pages about one server, and pages that exist only once. */
const PAGES: Record<PageId, PageInfo> = {
  overview: { label: "Overview", icon: LayoutGrid, preload: loadOverview },
  monitor: { label: "Monitor", icon: Activity, preload: loadMonitor },
  apps: { label: "Apps", icon: Boxes, preload: loadApps },
  servers: { label: "Servers", icon: Layers, preload: loadServers },
  approvals: { label: "Approvals", icon: ShieldCheck, preload: loadApprovals },
  access: { label: "Access keys", icon: KeyRound, preload: loadAccess },
  activity: { label: "Activity", icon: History, preload: loadActivity },
  keys: { label: "Settings", icon: Settings2, preload: loadSettings },
};

/** The same pages when they show every server at once. */
const ALL_PAGES: Partial<Record<PageId, PageInfo>> = {
  overview: { label: "Home", icon: LayoutGrid, preload: loadHome },
  apps: { ...PAGES.apps, preload: loadAllApps },
  approvals: { ...PAGES.approvals, preload: loadAllApprovals },
  activity: { ...PAGES.activity, preload: loadChooseActivity },
  keys: { ...PAGES.keys, preload: loadSharedSettings },
};

export function pageInfo(page: PageId, scope: string): PageInfo {
  return (scope === ALL_SERVERS ? ALL_PAGES[page] : undefined) ?? PAGES[page];
}

/** The title at the top of the page. */
export function pageTitle(route: Route): string {
  if (route.serversView === "add") return "Add a server";
  if (route.serversView === "join") return "Connect to a main server";
  if (route.newApp) return "New app";
  return pageInfo(route.page, route.scope).label;
}
