import { useState } from "react";
import type { AppRecord, DeploymentRecord } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";
import { isReadyMade, shortImage } from "./ready-made";
import type { SectionProps } from "./types";

export type AppAction = "start" | "stop" | "restart" | "rebuild";

const STATUS_WHILE_WAITING: Record<AppAction, AppRecord["status"]> = {
  start: "provisioning",
  restart: "provisioning",
  stop: "stopped",
  rebuild: "building",
};

const ACTION_DONE: Record<AppAction, string> = {
  start: "started",
  stop: "stopped",
  restart: "restarted",
  rebuild: "built again",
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
    run(app.slug, `Could not ${action} ${app.slug}.`, async () => {
      try {
        const res = await api.appAction(app.slug, action, action === "rebuild");
        // Show the new status at once; the refresh below corrects it if needed.
        onAppUpdated(res.app ?? { ...app, status: STATUS_WHILE_WAITING[action] });
        if (action === "rebuild" && res.deployment) {
          setNotice(`${app.slug} is being built again. You can follow it here.`);
          onRebuildStarted(res.deployment);
        } else {
          setNotice(`${app.slug}: ${ACTION_DONE[action]}.`);
        }
        await onRefresh();
      } catch (err) {
        onAppUpdated(app);
        // It may have worked although the answer got lost, so look at the real state.
        void onRefresh();
        throw err;
      }
    });

  const remove = async (app: AppRecord) => {
    const ok = await confirm({
      title: `Delete app "${app.slug}" and remove its files?`,
      message: `Backups in your external storage are kept and may still cost money. To use one again, create an app called "${app.slug}" and restore it there.`,
      confirmLabel: "Delete app",
      danger: true,
    });
    if (!ok) return;
    await run(app.slug, "Could not delete the app.", async () => {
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
          ? `the version before (${app.previousCommitSha.slice(0, 7)})`
          : "the version before"
        : app.previousImage
          ? shortImage(app.previousImage)
          : "the version before";
    const ok = await confirm({
      title: `Go back to ${target} of "${app.name}"?`,
      message: isReadyMade(app)
        ? "Your data and passwords stay as they are now. If the newer version already converted the data, the older one may not start: then restore a recovery point under Settings."
        : "Your database and secret settings will stay untouched.",
      confirmLabel: "Go back",
    });
    if (!ok) return false;
    return run(app.slug, "Could not go back.", async () => {
      await api.rollbackApp(app.slug);
      setNotice(`${app.name} is back on ${target}.`);
      await onRefresh();
    });
  };

  const extendPreview = (app: AppRecord) =>
    run(app.slug, "Could not keep it longer.", async () => {
      await api.extendPreview(app.slug, 24);
      await onRefresh();
      setNotice(`Extended preview "${app.slug}" by 24 hours.`);
    });

  const promotePreview = async (app: AppRecord) => {
    const ok = await confirm({
      title: `Make "${app.previewBranch}" the live version?`,
      message: `This puts the branch live in "${app.previewOfSlug}" and rebuilds the app.`,
      confirmLabel: "Make it live",
    });
    if (!ok) return;
    await run(app.slug, "Could not make it live.", async () => {
      await api.promotePreview(app.slug, false);
      await onRefresh();
      setNotice(
        `${app.previewOfSlug} now runs “${app.previewBranch}”.`,
      );
    });
  };

  const followUpdate = (deployment: DeploymentRecord) => {
    setNotice(`${deployment.slug} is being updated. You can follow it here.`);
    onRebuildStarted(deployment);
    void onRefresh();
  };

  return { busySlug, act, remove, rollback, extendPreview, promotePreview, followUpdate };
}

export type AppActions = ReturnType<typeof useAppActions>;
