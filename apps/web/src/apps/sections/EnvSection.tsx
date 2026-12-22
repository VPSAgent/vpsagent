import { Suspense, lazy, useState } from "react";
import type { AppRecord } from "../../api";
import { errorMessage } from "../../errors";
import { useApi } from "../../server/ServerScope";
import type { SectionProps } from "../types";
import { toAppEnv, type AppSectionData } from "../useAppSection";

// Loaded on first use, so the large editor does not slow down opening an app.
const AppEnvPanel = lazy(() =>
  import("../../components/AppEnvPanel").then((m) => ({ default: m.AppEnvPanel })),
);

export function EnvSection({
  app,
  data,
  busy,
  onRebuild,
  setError,
  setNotice,
}: Omit<SectionProps, "onRefresh"> & {
  app: AppRecord;
  data: AppSectionData;
  busy: boolean;
  onRebuild: () => Promise<void>;
}) {
  const api = useApi();
  const [saving, setSaving] = useState(false);

  const handleSaveEnvVars = async (
    vars: Array<{ key: string; value: string; isSecret?: boolean }>,
    options?: { rebuild?: boolean },
  ): Promise<boolean> => {
    if (vars.length === 0) return false;
    setSaving(true);
    setError(null);
    data.invalidate();
    try {
      const res = await api.updateAppEnv(app.slug, vars);
      data.setEnv(toAppEnv(res));
      if (options?.rebuild) {
        data.setEnvRebuildKeys(null);
        setNotice(
          `Saved ${vars.length} setting${vars.length === 1 ? "" : "s"} and started rebuild for ${app.slug}.`,
        );
        await onRebuild();
      } else {
        if (res.needsRebuild) {
          data.setEnvRebuildKeys(res.changedBuildTimeKeys ?? []);
        }
        setNotice(
          vars.length === 1
            ? `Saved setting ${vars[0]!.key}.`
            : `Saved ${vars.length} settings for ${app.slug}.`,
        );
      }
      return true;
    } catch (err) {
      setError(errorMessage(err, "Failed to save settings."));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteEnv = async (key: string) => {
    setSaving(true);
    data.invalidate();
    try {
      const res = await api.deleteAppEnv(app.slug, key);
      data.setEnv(toAppEnv(res));
      if (res.needsRebuild) {
        data.setEnvRebuildKeys(res.changedBuildTimeKeys ?? [key]);
      }
    } catch (err) {
      setError(errorMessage(err, "Failed to delete setting."));
    } finally {
      setSaving(false);
    }
  };

  const handleSetEnvVisibility = async (key: string, isSecret: boolean) => {
    setSaving(true);
    setError(null);
    data.invalidate();
    try {
      const res = await api.setAppEnvVisibility(app.slug, key, isSecret);
      data.setEnv(toAppEnv(res));
      if (res.needsRebuild) {
        data.setEnvRebuildKeys(res.changedBuildTimeKeys ?? [key]);
      }
      setNotice(
        isSecret
          ? `Marked ${key} as secret (excluded from builds).`
          : `Enabled build-time forwarding for ${key}. Rebuild to bake it into your frontend.`,
      );
    } catch (err) {
      setError(errorMessage(err, "Failed to update visibility."));
    } finally {
      setSaving(false);
    }
  };

  const handleDismissEnvRequest = async () => {
    setSaving(true);
    data.invalidate();
    try {
      await api.dismissAppEnvRequest(app.slug);
      data.setEnv((env) => ({ ...env, request: null }));
    } catch (err) {
      setError(errorMessage(err, "Failed to dismiss checklist."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Suspense
      fallback={
        <div className="space-y-2.5" aria-busy="true">
          <div className="h-4 w-48 rounded skeleton-bar" />
          <div className="h-24 w-full rounded-lg skeleton-bar" />
        </div>
      }
    >
      <AppEnvPanel
        app={app}
        envVars={data.env.vars}
        missingEnvKeys={data.env.missingKeys}
        envRequest={data.env.request}
        busy={saving || busy}
        envNeedsRebuild={data.envRebuildKeys !== null}
        changedBuildTimeKeys={data.envRebuildKeys ?? []}
        onSaveVars={handleSaveEnvVars}
        onDeleteVar={handleDeleteEnv}
        onSetVarVisibility={handleSetEnvVisibility}
        onDismissRequest={handleDismissEnvRequest}
        onRebuild={onRebuild}
        onClearRebuildBanner={() => data.setEnvRebuildKeys(null)}
      />
    </Suspense>
  );
}
