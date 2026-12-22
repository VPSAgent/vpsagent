import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  AppEnvEntry,
  AppEnvRequest,
  DeploymentRecord,
  InspectResult,
  SelfHealingStatus,
} from "../api";
import { errorMessage } from "../errors";
import type { AppSection } from "../server/routes";
import { useServerScope } from "../server/ServerScope";

const FRESH_MS = 4_000;

export interface AppEnvState {
  vars: AppEnvEntry[];
  missingKeys: string[];
  request: AppEnvRequest | null;
}

export function toAppEnv(res: {
  envVars: AppEnvEntry[];
  missingEnvKeys?: string[];
  envRequest?: AppEnvRequest | null;
}): AppEnvState {
  return {
    vars: res.envVars,
    missingKeys: res.missingEnvKeys ?? [],
    request: res.envRequest ?? null,
  };
}

export interface AppSectionData {
  loading: boolean;
  /** True once the open section has something to show. */
  loaded: boolean;
  deployments: DeploymentRecord[];
  logs: string[];
  env: AppEnvState;
  setEnv: Dispatch<SetStateAction<AppEnvState>>;
  /** Settings that only take effect after a rebuild, or null when there are none. */
  envRebuildKeys: string[] | null;
  setEnvRebuildKeys: (keys: string[] | null) => void;
  inspect: InspectResult | null;
  selfHealing: SelfHealingStatus | null;
  setSelfHealing: (status: SelfHealingStatus) => void;
  selfHealingError: string | null;
  /** Loads the open section again, showing the loading state. */
  reload: () => void;
  /** Updates the list of deployments without a loading state. */
  refreshDeployments: () => Promise<void>;
  /** Call after a change, so the next section is loaded again. */
  invalidate: () => void;
}

const NEEDS_DATA: ReadonlySet<AppSection> = new Set<AppSection>([
  "deployments",
  "logs",
  "env",
  "security",
]);

/** Loads what the open section of one app needs. Use with `key={slug}`. */
export function useAppSection({
  slug,
  section,
  onInspectSync,
  setError,
}: {
  slug: string;
  section: AppSection;
  onInspectSync: (inspect: InspectResult) => void;
  setError: (message: string | null) => void;
}): AppSectionData {
  const { api, reachable } = useServerScope();
  const [loadingSection, setLoadingSection] = useState<AppSection | null>(null);
  const [loadedSections, setLoadedSections] = useState<ReadonlySet<AppSection>>(
    () => new Set(),
  );
  const [deployments, setDeployments] = useState<DeploymentRecord[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [env, setEnv] = useState<AppEnvState>({ vars: [], missingKeys: [], request: null });
  const [envRebuildKeys, setEnvRebuildKeys] = useState<string[] | null>(null);
  const [inspect, setInspect] = useState<InspectResult | null>(null);
  const [selfHealing, setSelfHealing] = useState<SelfHealingStatus | null>(null);
  const [selfHealingError, setSelfHealingError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const freshRef = useRef<{ section: AppSection; at: number } | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    abortRef.current = controller;
    freshRef.current = { section, at: Date.now() };
    setLoadingSection(section);
    setError(null);
    try {
      if (section === "deployments") {
        const res = await api.listDeployments(slug, 10, signal);
        setDeployments(res.deployments);
      } else if (section === "logs") {
        setLogs((await api.getAppLogs(slug, 120, signal)).lines);
      } else if (section === "env") {
        setEnv(toAppEnv(await api.getAppEnv(slug, signal)));
      } else if (section === "security") {
        setSelfHealingError(null);
        const [inspected, healing] = await Promise.allSettled([
          api.inspectApp(slug, signal),
          api.getAppSelfHealing(slug, signal),
        ]);
        if (signal.aborted) return;
        if (healing.status === "fulfilled") {
          setSelfHealing(healing.value.selfHealing);
        } else {
          setSelfHealingError(
            errorMessage(healing.reason, "Could not load self-healing settings."),
          );
        }
        if (inspected.status === "rejected") throw inspected.reason;
        setInspect(inspected.value.inspect);
        onInspectSync(inspected.value.inspect);
      }
      setLoadedSections((prev) =>
        prev.has(section) ? prev : new Set(prev).add(section),
      );
    } catch (err) {
      if (signal.aborted) return;
      // Try again the next time the section is opened.
      freshRef.current = null;
      setError(errorMessage(err, "Could not load details."));
    } finally {
      if (abortRef.current === controller) setLoadingSection(null);
    }
  }, [api, onInspectSync, section, setError, slug]);

  useEffect(() => {
    if (!NEEDS_DATA.has(section)) {
      abortRef.current?.abort();
      setLoadingSection(null);
      return;
    }
    if (!reachable) return;
    const fresh = freshRef.current;
    if (fresh?.section === section && Date.now() - fresh.at < FRESH_MS) return;
    void load();
  }, [section, reachable, load]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      // A remount must load again, because the request above was cancelled.
      freshRef.current = null;
    },
    [],
  );

  const refreshDeployments = useCallback(async () => {
    try {
      setDeployments((await api.listDeployments(slug, 10)).deployments);
    } catch {
      // The list simply stays as it was.
    }
  }, [api, slug]);

  const invalidate = useCallback(() => {
    freshRef.current = null;
  }, []);
  const reload = useCallback(() => void load(), [load]);

  return {
    loading: loadingSection === section,
    loaded: !NEEDS_DATA.has(section) || loadedSections.has(section),
    deployments,
    logs,
    env,
    setEnv,
    envRebuildKeys,
    setEnvRebuildKeys,
    inspect,
    selfHealing,
    setSelfHealing,
    selfHealingError,
    reload,
    refreshDeployments,
    invalidate,
  };
}
