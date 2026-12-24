import {
  type AppTask,
  type AppTaskRun,
  type RegistryStore,
  describeScheduleInZone,
  scrubSecretValuesFromText,
} from "@vpsagent/shared";
import type { NotificationService } from "./notifications.js";

/** A task that keeps going wrong and right again tells the owner at most this often. */
const REPEAT_AFTER_MS = 60 * 60_000;
/** After an alert could not be delivered. */
const RETRY_AFTER_MS = 10 * 60_000;

/**
 * One message when a task starts to fail and one when it works again, however
 * often it runs in between. An alert counts as told only once it was delivered.
 */
export class TaskAlerts {
  private readonly sending = new Set<string>();
  private readonly retryAt = new Map<string, number>();

  constructor(
    private readonly store: RegistryStore,
    private readonly notifier: Pick<NotificationService, "sendMessage"> | undefined,
    private readonly now: () => number,
  ) {}

  async afterRun(task: AppTask, run: AppTaskRun): Promise<void> {
    if (!this.notifier || this.sending.has(task.id)) return;
    const { told, toldAt } = this.store.tasks.alertState(task.id);
    const now = this.now();
    const isFailure = run.status === "failed" && !told;
    const isRecovery = run.status === "succeeded" && told;
    if (!isFailure && !isRecovery) return;
    if (isFailure && toldAt !== null && now - toldAt < REPEAT_AFTER_MS) return;
    if ((this.retryAt.get(task.id) ?? 0) > now) return;

    this.sending.add(task.id);
    try {
      const secrets = this.store.getAppSecretValuesForScrubbing(task.slug);
      const safeName = scrubSecretValuesFromText(task.name, secrets);
      const safeDetail = scrubSecretValuesFromText(run.detail ?? "", secrets);
      const result = await this.notifier.sendMessage({
        kind: isFailure ? "task_failed" : "task_recovered",
        title: isFailure
          ? `VPSAgent: Task "${safeName}" failed`
          : `VPSAgent: Task "${safeName}" works again`,
        body: isFailure
          ? `A scheduled task of the app "${task.slug}" failed. ${safeDetail}\nSchedule: ${describeScheduleInZone(task.schedule, task.timeZone)}.\nYou will hear about this task again when it works, not for every failed run.`
          : `The scheduled task of the app "${task.slug}" finished without a problem again.`,
        slug: task.slug,
        linkPath: `/#/apps/${encodeURIComponent(task.slug)}/tasks`,
      });
      if (result.ok) {
        this.store.tasks.setAlertState(task.id, {
          told: isFailure,
          toldAt: isFailure ? now : toldAt,
        });
        this.retryAt.delete(task.id);
      } else if (isRecovery && result.isMuted) {
        // Alerts were switched off in the meantime: nothing is owed any more.
        this.store.tasks.setAlertState(task.id, { told: false, toldAt });
      } else if (!result.isMuted) {
        this.retryAt.set(task.id, now + RETRY_AFTER_MS);
      }
    } finally {
      this.sending.delete(task.id);
    }
  }
}
