import { useState } from "react";
import type { AppRecord, DeploymentRecord } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";
import type { SectionProps } from "./types";

export type AppAction = "start" | "stop" | "restart" | "rebuild";

const STATUS_WHILE_WAITING: Record<AppAction, AppRecord["status"]> = {
  start: "provisioning",
  restart: "provisioning",
  stop: "stopped",
  rebuild: "building",
};

/** The buttons at the top of an app's page. */
export function useAppActions({
  onRefresh,
  onAppUpdated,
  onRebuildStarted,
  onDeleted,
  setError,
  setNotice,
}: SectionProps & {
  onAppUpdated: (app: AppRecord) => void;
  onRebuildStarted: (deployment: DeploymentRecord) => void;
  onDeleted: (slug: string) => void;
}) {
  const api = useApi();
  const confirm = useConfirm();
  const [busySlug, setBusySlug] = useState<string | null>(null);

  /** Marks the app as busy, runs the task and shows what went wrong. */
  const run = async (
    slug: string,
    fallback: string,
    task: () => Promise<void>,
  ): Promise<boolean> => {
    setBusySlug(slug);
    setError(null);
    setNotice(null);
    try {
      await task();
      return true;
    } catch (err) {
      setError(errorMessage(err, fallback));
      return false;
    } finally {
      setBusySlug(null);
    }
  };

  const act = (app: AppRecord, action: AppAction) =>
    run(app.slug, `Failed to ${action} app.`, async () => {
      try {
        const res = await api.appAction(app.slug, action, action === "rebuild");
        // Show the new status at once; the refresh below corrects it if needed.
        onAppUpdated(res.app ?? { ...app, status: STATUS_WHILE_WAITING[action] });
        if (action === "rebuild" && res.deployment) {
          setNotice(`Rebuild started in the background for ${app.slug}.`);
          onRebuildStarted(res.deployment);
        } else {
          setNotice(`Completed "${action}" on ${app.slug}.`);
        }
        await onRefresh();
      } catch (err) {
        onAppUpdated(app);
        throw err;
      }
    });

  const remove = async (app: AppRecord) => {
    const ok = await confirm({
      title: `Delete app "${app.slug}" and remove its files?`,
      message: `Backups in all buckets will stay in storage and may still cost money. To restore one, recreate "${app.slug}" and reconnect the original bucket.`,
      confirmLabel: "Delete app",
      danger: true,
    });
    if (!ok) return;
    await run(app.slug, "Failed to delete app.", async () => {
      await api.deleteApp(app.slug);
      onDeleted(app.slug);
      setNotice(`Removed app "${app.slug}".`);
      await onRefresh();
    });
  };

  const rollback = async (app: AppRecord): Promise<boolean> => {
    const target =
      app.sourceType === "git"
        ? app.previousCommitSha
          ? `commit ${app.previousCommitSha.slice(0, 7)}`
          : "the previous working build"
        : app.previousImage || "the previous Docker image";
    const ok = await confirm({
      title: `Roll back "${app.name}" to ${target}?`,
      message: "Your database and secret settings will stay untouched.",
      confirmLabel: "Roll back",
    });
    if (!ok) return false;
    return run(app.slug, "Rollback failed.", async () => {
      await api.rollbackApp(app.slug);
      setNotice(`Rolled back "${app.name}" to ${target}.`);
      await onRefresh();
    });
  };

  const extendPreview = (app: AppRecord) =>
    run(app.slug, "Could not extend preview.", async () => {
      await api.extendPreview(app.slug, 24);
      await onRefresh();
      setNotice(`Extended preview "${app.slug}" by 24 hours.`);
    });

  const promotePreview = async (app: AppRecord) => {
    const ok = await confirm({
      title: `Make "${app.previewBranch}" the live version?`,
      message: `This puts the branch live in "${app.previewOfSlug}" and rebuilds the app.`,
      confirmLabel: "Promote & rebuild",
    });
    if (!ok) return;
    await run(app.slug, "Could not promote preview.", async () => {
      await api.promotePreview(app.slug, false);
      await onRefresh();
      setNotice(
        `Promoted "${app.previewBranch}" to "${app.previewOfSlug}" and rebuilt live app.`,
      );
    });
  };

  return { busySlug, act, remove, rollback, extendPreview, promotePreview };
}

export type AppActions = ReturnType<typeof useAppActions>;
