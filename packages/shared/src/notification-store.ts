import {
  type EarlyWarningSwitches,
  type EarlyWarningSwitchesInput,
  earlyWarningSwitches,
} from "./early-warnings.js";
import type { SecretCipher } from "./git-credential-store.js";
import { redactSecrets } from "./safety.js";
import {
  type NotificationChannel,
  NotificationChannelSchema,
  type NotificationRuntimeConfig,
  type NotificationSettings,
  NotificationSettingsSchema,
} from "./types.js";

export interface SettingsAccessor {
  get: <T = unknown>(key: string) => T | null;
  set: (key: string, value: unknown) => void;
}

export class NotificationStore {
  constructor(
    private readonly cipher: SecretCipher,
    private readonly settings: SettingsAccessor,
  ) {}

  private readStored(): EarlyWarningSwitches & {
    enabled: boolean;
    channel: NotificationChannel;
    webhookUrlEnc: string | null;
    webhookHint: string | null;
    telegramBotTokenEnc: string | null;
    telegramHint: string | null;
    telegramChatId: string | null;
    notifyOnApproval: boolean;
    notifyOnAppDown: boolean;
    notifyOnDeployFailure: boolean;
    notifyOnTaskFailure: boolean;
    notifyOnSignIn: boolean;
    lastSentAt: string | null;
    lastError: string | null;
  } {
    const raw = this.settings.get<Record<string, unknown>>("notification_settings");
    if (!raw || typeof raw !== "object") {
      return {
        enabled: false,
        channel: "none",
        webhookUrlEnc: null,
        webhookHint: null,
        telegramBotTokenEnc: null,
        telegramHint: null,
        telegramChatId: null,
        notifyOnApproval: true,
        notifyOnAppDown: true,
        notifyOnDeployFailure: true,
        notifyOnTaskFailure: true,
        notifyOnSignIn: true,
        ...earlyWarningSwitches({}),
        lastSentAt: null,
        lastError: null,
      };
    }
    const channelParsed = NotificationChannelSchema.safeParse(raw.channel);
    return {
      enabled: Boolean(raw.enabled),
      channel: channelParsed.success ? channelParsed.data : "none",
      webhookUrlEnc:
        typeof raw.webhookUrlEnc === "string" ? raw.webhookUrlEnc : null,
      webhookHint: typeof raw.webhookHint === "string" ? raw.webhookHint : null,
      telegramBotTokenEnc:
        typeof raw.telegramBotTokenEnc === "string"
          ? raw.telegramBotTokenEnc
          : null,
      telegramHint:
        typeof raw.telegramHint === "string" ? raw.telegramHint : null,
      telegramChatId:
        typeof raw.telegramChatId === "string" ? raw.telegramChatId : null,
      notifyOnApproval:
        typeof raw.notifyOnApproval === "boolean" ? raw.notifyOnApproval : true,
      notifyOnAppDown:
        typeof raw.notifyOnAppDown === "boolean" ? raw.notifyOnAppDown : true,
      notifyOnDeployFailure:
        typeof raw.notifyOnDeployFailure === "boolean"
          ? raw.notifyOnDeployFailure
          : true,
      notifyOnTaskFailure:
        typeof raw.notifyOnTaskFailure === "boolean"
          ? raw.notifyOnTaskFailure
          : true,
      notifyOnSignIn:
        typeof raw.notifyOnSignIn === "boolean" ? raw.notifyOnSignIn : true,
      ...earlyWarningSwitches(raw),
      lastSentAt: typeof raw.lastSentAt === "string" ? raw.lastSentAt : null,
      lastError: typeof raw.lastError === "string" ? raw.lastError : null,
    };
  }

  private formatWebhookHint(url: string): string {
    try {
      const u = new URL(url);
      const tail = u.pathname.replace(/\/+$/, "").slice(-4);
      return `${u.origin}/...••••${tail || ""}`;
    } catch {
      return "https://...••••";
    }
  }

  private formatTelegramTokenHint(token: string): string {
    const last4 = token.trim().slice(-4);
    return `bot••••${last4}`;
  }

  getSettings(): NotificationSettings {
    const stored = this.readStored();
    const isTelegram = stored.channel === "telegram";
    const isWebhook =
      stored.channel === "discord" ||
      stored.channel === "slack" ||
      stored.channel === "webhook";
    const hasTargetSecret = isTelegram
      ? Boolean(stored.telegramBotTokenEnc && stored.telegramChatId)
      : isWebhook
        ? Boolean(stored.webhookUrlEnc)
        : false;
    const targetHint = isTelegram
      ? stored.telegramHint
      : isWebhook
        ? stored.webhookHint
        : null;
    return NotificationSettingsSchema.parse({
      enabled: stored.enabled,
      channel: stored.channel,
      hasTargetSecret,
      targetHint,
      telegramChatId: stored.telegramChatId,
      notifyOnApproval: stored.notifyOnApproval,
      notifyOnAppDown: stored.notifyOnAppDown,
      notifyOnDeployFailure: stored.notifyOnDeployFailure,
      notifyOnTaskFailure: stored.notifyOnTaskFailure,
      notifyOnSignIn: stored.notifyOnSignIn,
      ...earlyWarningSwitches({ ...stored }),
      lastSentAt: stored.lastSentAt,
      lastError: stored.lastError,
    });
  }

  /** Internal runtime helper: decrypts webhook URL or Telegram bot token for outbound delivery. */
  getConfigForRuntime(): NotificationRuntimeConfig {
    const stored = this.readStored();
    return {
      enabled: stored.enabled,
      channel: stored.channel,
      webhookUrl: stored.webhookUrlEnc
        ? this.cipher.decrypt(stored.webhookUrlEnc)
        : null,
      telegramBotToken: stored.telegramBotTokenEnc
        ? this.cipher.decrypt(stored.telegramBotTokenEnc)
        : null,
      telegramChatId: stored.telegramChatId,
      notifyOnApproval: stored.notifyOnApproval,
      notifyOnAppDown: stored.notifyOnAppDown,
      notifyOnDeployFailure: stored.notifyOnDeployFailure,
      notifyOnTaskFailure: stored.notifyOnTaskFailure,
      notifyOnSignIn: stored.notifyOnSignIn,
      ...earlyWarningSwitches({ ...stored }),
    };
  }

  updateSettings(
    input: {
      enabled?: boolean;
      channel?: NotificationChannel;
      webhookUrl?: string | null;
      telegramBotToken?: string | null;
      telegramChatId?: string | null;
      notifyOnApproval?: boolean;
      notifyOnAppDown?: boolean;
      notifyOnDeployFailure?: boolean;
      notifyOnTaskFailure?: boolean;
      notifyOnSignIn?: boolean;
    } & EarlyWarningSwitchesInput,
  ): NotificationSettings {
    const current = this.readStored();
    const nextChannel = input.channel ?? current.channel;
    const nextEnabled =
      nextChannel === "none" ? false : (input.enabled ?? current.enabled);

    let nextWebhookUrlEnc = current.webhookUrlEnc;
    let nextWebhookHint = current.webhookHint;
    if (input.webhookUrl !== undefined) {
      const cleaned = input.webhookUrl?.trim() ?? "";
      if (!cleaned) {
        nextWebhookUrlEnc = null;
        nextWebhookHint = null;
      } else {
        nextWebhookUrlEnc = this.cipher.encrypt(cleaned);
        nextWebhookHint = this.formatWebhookHint(cleaned);
      }
    }

    let nextTelegramBotTokenEnc = current.telegramBotTokenEnc;
    let nextTelegramHint = current.telegramHint;
    if (input.telegramBotToken !== undefined) {
      const cleaned = input.telegramBotToken?.trim() ?? "";
      if (!cleaned) {
        nextTelegramBotTokenEnc = null;
        nextTelegramHint = null;
      } else {
        nextTelegramBotTokenEnc = this.cipher.encrypt(cleaned);
        nextTelegramHint = this.formatTelegramTokenHint(cleaned);
      }
    }

    const nextTelegramChatId =
      input.telegramChatId === undefined
        ? current.telegramChatId
        : input.telegramChatId?.trim() || null;

    this.settings.set("notification_settings", {
      enabled: nextEnabled,
      channel: nextChannel,
      webhookUrlEnc: nextWebhookUrlEnc,
      webhookHint: nextWebhookHint,
      telegramBotTokenEnc: nextTelegramBotTokenEnc,
      telegramHint: nextTelegramHint,
      telegramChatId: nextTelegramChatId,
      notifyOnApproval: input.notifyOnApproval ?? current.notifyOnApproval,
      notifyOnAppDown: input.notifyOnAppDown ?? current.notifyOnAppDown,
      notifyOnDeployFailure:
        input.notifyOnDeployFailure ?? current.notifyOnDeployFailure,
      notifyOnTaskFailure:
        input.notifyOnTaskFailure ?? current.notifyOnTaskFailure,
      notifyOnSignIn: input.notifyOnSignIn ?? current.notifyOnSignIn,
      ...earlyWarningSwitches({ ...input }, current),
      lastSentAt: current.lastSentAt,
      lastError: null,
    });
    return this.getSettings();
  }

  recordDelivery(ok: boolean, error?: string | null): void {
    const current = this.readStored();
    const now = new Date().toISOString();
    this.settings.set("notification_settings", {
      ...current,
      lastSentAt: ok ? now : current.lastSentAt,
      lastError: ok
        ? null
        : error
          ? redactSecrets(error).slice(0, 300)
          : "Notification delivery failed.",
    });
  }
}
