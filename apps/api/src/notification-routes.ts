import {
  EarlyWarningSwitchesInputSchema,
  NotificationChannelSchema,
  type RegistryStore,
} from "@vpsagent/shared";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { assertSecureTransport, type TransportContextOptions } from "./auth.js";
import type { NotificationService } from "./notifications.js";
import { handleError } from "./route-helpers.js";

const UpdateNotificationsBodySchema = z.object({
  enabled: z.boolean().optional(),
  channel: NotificationChannelSchema.optional(),
  webhookUrl: z.string().max(1024).nullable().optional(),
  telegramBotToken: z.string().max(256).nullable().optional(),
  telegramChatId: z.string().max(64).nullable().optional(),
  notifyOnApproval: z.boolean().optional(),
  notifyOnAppDown: z.boolean().optional(),
  notifyOnDeployFailure: z.boolean().optional(),
  notifyOnTaskFailure: z.boolean().optional(),
  notifyOnSignIn: z.boolean().optional(),
  ...EarlyWarningSwitchesInputSchema.shape,
});

export interface NotificationRoutesDeps {
  store: RegistryStore;
  transportOptions: TransportContextOptions;
  assertSameOriginPost: (c: Context) => Response | null;
  notifier: NotificationService;
}

/** Where alerts are sent. */
export function registerNotificationRoutes(
  app: Hono,
  { store, transportOptions, assertSameOriginPost, notifier }: NotificationRoutesDeps,
): void {
  app.get("/api/notifications", (c) => {
    return c.json({ settings: store.getNotificationSettings() });
  });

  app.put("/api/notifications", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      const body = UpdateNotificationsBodySchema.parse(await c.req.json());
      const current = store.getNotificationSettings();
      const targetChannel = body.channel ?? current.channel;
      const isWebhookChannel = (ch: typeof targetChannel) =>
        ch === "discord" || ch === "slack" || ch === "webhook";
      const webhookProviderChanged =
        isWebhookChannel(targetChannel) && targetChannel !== current.channel;
      const normalized = await notifier.validateAndNormalizeTarget({
        channel: targetChannel,
        webhookUrl: body.webhookUrl,
        telegramBotToken: body.telegramBotToken,
        telegramChatId: body.telegramChatId,
      });
      const clearStaleWebhookUrl =
        webhookProviderChanged && normalized.webhookUrl === undefined;

      const willEnable =
        targetChannel === "none" ? false : (body.enabled ?? current.enabled);
      if (willEnable) {
        const runtimeBefore = store.getNotificationConfigForRuntime();
        if (targetChannel === "telegram") {
          const effectiveToken =
            normalized.telegramBotToken !== undefined
              ? normalized.telegramBotToken
              : runtimeBefore.telegramBotToken;
          const effectiveChatId =
            normalized.telegramChatId !== undefined
              ? normalized.telegramChatId
              : runtimeBefore.telegramChatId;
          if (!effectiveToken || !effectiveChatId) {
            return c.json(
              {
                error:
                  "Enter both a Telegram bot token and chat ID before enabling Telegram alerts.",
              },
              400,
            );
          }
        } else {
          const effectiveUrl =
            normalized.webhookUrl !== undefined
              ? normalized.webhookUrl
              : clearStaleWebhookUrl
                ? null
                : runtimeBefore.webhookUrl;
          if (!effectiveUrl) {
            return c.json(
              {
                error: webhookProviderChanged
                  ? "Enter a webhook URL for the selected alert channel before enabling alerts."
                  : "Enter a webhook URL before enabling alerts.",
              },
              400,
            );
          }
        }
      }

      const nextWebhookUrl =
        normalized.webhookUrl !== undefined
          ? normalized.webhookUrl
          : clearStaleWebhookUrl
            ? null
            : undefined;

      const settings = store.updateNotificationSettings({
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.channel !== undefined ? { channel: body.channel } : {}),
        ...(nextWebhookUrl !== undefined ? { webhookUrl: nextWebhookUrl } : {}),
        ...(normalized.telegramBotToken !== undefined
          ? { telegramBotToken: normalized.telegramBotToken }
          : {}),
        ...(normalized.telegramChatId !== undefined
          ? { telegramChatId: normalized.telegramChatId }
          : {}),
        ...(body.notifyOnApproval !== undefined
          ? { notifyOnApproval: body.notifyOnApproval }
          : {}),
        ...(body.notifyOnAppDown !== undefined
          ? { notifyOnAppDown: body.notifyOnAppDown }
          : {}),
        ...(body.notifyOnDeployFailure !== undefined
          ? { notifyOnDeployFailure: body.notifyOnDeployFailure }
          : {}),
        ...(body.notifyOnTaskFailure !== undefined
          ? { notifyOnTaskFailure: body.notifyOnTaskFailure }
          : {}),
        ...(body.notifyOnSignIn !== undefined
          ? { notifyOnSignIn: body.notifyOnSignIn }
          : {}),
        ...EarlyWarningSwitchesInputSchema.parse(body),
      });
      store.recordAudit({
        actor: "user",
        action: "notifications.updated",
        summary: settings.enabled
          ? `Updated instant alerts (${settings.channel})`
          : `Paused instant alerts (channel: ${settings.channel})`,
        riskLevel: "medium",
      });
      return c.json({ settings });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/notifications/test", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    const result = await notifier.sendMessage({
      kind: "test",
      title: "VPSAgent Test Alert",
      body: "Your instant alerts are connected and working.",
    });
    return c.json({
      ok: result.ok,
      error: result.error ?? null,
      settings: store.getNotificationSettings(),
    });
  });
}
