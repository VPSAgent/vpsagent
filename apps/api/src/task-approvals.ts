import {
  type ApprovalExecutionReview,
  describeScheduleInZone,
  redactSecrets,
  redactStructuredValue,
} from "@vpsagent/shared";
import {
  SaveTaskPayloadSchema,
  TaskActionPayloadSchema,
  describeTaskTiming,
  minutesText,
} from "./app-tasks.js";

/** What the main server accepts as a label from a managed one. */
const MAX_LABEL_CHARS = 200;

/** The short, redacted details of a request to add or change a task. */
export function buildTaskApprovalPreview(raw: Record<string, unknown>): Record<string, unknown> {
  const { slug, taskId, task, changes, previousCommand } = SaveTaskPayloadSchema.parse(raw);
  return redactStructuredValue({
    slug,
    task: task.name,
    ...(taskId ? { changes: changes.join(", ") } : {}),
    schedule: describeScheduleInZone(task.schedule, task.timeZone),
    timeLimit: minutesText(task.timeoutSeconds),
    switchedOn: task.enabled ? "yes" : "no",
    command: task.command,
    ...(previousCommand !== undefined ? { previousCommand } : {}),
  }) as Record<string, unknown>;
}

/**
 * The exact command behind a request, for the owner. The label names the
 * schedule too, because a main server from before scheduled tasks shows the
 * label but does not know the field `schedule`.
 */
export function buildTaskReview(
  action: "save_task" | "run_task",
  raw: Record<string, unknown>,
  payloadSha256: string,
): ApprovalExecutionReview | undefined {
  const review = (label: string, text: string, schedule: string): ApprovalExecutionReview => ({
    kind: "app_command",
    label: label.slice(0, MAX_LABEL_CHARS),
    text,
    service: "app",
    schedule,
    containsPossibleSecrets: redactSecrets(text) !== text,
    payloadSha256,
  });
  if (action === "run_task") {
    const payload = TaskActionPayloadSchema.safeParse(raw);
    if (!payload.success) return undefined;
    return review(
      "Exact task command that will run once",
      payload.data.command,
      "Once, as soon as you approve.",
    );
  }
  const payload = SaveTaskPayloadSchema.safeParse(raw);
  if (!payload.success) return undefined;
  const { task } = payload.data;
  return review(
    `Exact command that will run again and again: ${describeScheduleInZone(task.schedule, task.timeZone)}`,
    task.command,
    describeTaskTiming(task, new Date()),
  );
}
