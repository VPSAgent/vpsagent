import { useState } from "react";
import type { NotificationChannel, NotificationSettings } from "../api";
import { Loader2 } from "../components/Icons";
import { LoadFailed } from "../components/LoadFailed";
import { Notice } from "../components/Notice";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { useAlertSettings } from "../data/AllServersProvider";
import { errorMessage } from "../errors";
import { formatFullTime } from "../format";
import { useMainApi, useServers } from "../server/ServersProvider";
import { alertState } from "./alert-state";
import type { PaneProps } from "./types";

const CHANNELS: Record<NotificationChannel, string> = {
  none: "Nowhere (off)",
  discord: "Discord",
  slack: "Slack",
  telegram: "Telegram",
  webhook: "Another service (webhook)",
};

const LINK_FIELDS: Partial<
  Record<NotificationChannel, { label: string; hint: string; placeholder: string }>
> = {
  discord: {
    label: "Discord webhook link",
    hint: "A private link that posts into one channel. In Discord: channel settings → Integrations → Webhooks → New webhook → Copy webhook URL.",
    placeholder: "https://discord.com/api/webhooks/…",
  },
  slack: {
    label: "Slack webhook link",
    hint: "A private link that posts into one channel. Create it at api.slack.com under “Incoming webhooks”.",
    placeholder: "https://hooks.slack.com/services/…",
  },
  webhook: {
    label: "Webhook link",
    hint: "The https:// address of a service that accepts messages.",
    placeholder: "https://your-service.example.com/webhook",
  },
};

export function AlertsPane(props: PaneProps) {
  const { settings, error, refresh } = useAlertSettings(true);
  if (settings) return <AlertsForm settings={settings} {...props} />;
  if (error) return <LoadFailed onRetry={() => void refresh()}>{error}</LoadFailed>;
  return <div aria-busy="true" aria-label="Loading" className="h-52 rounded-[12px] skeleton-bar" />;
}

const toForm = (s: NotificationSettings) => ({
  enabled: s.enabled,
  channel: s.channel,
  link: "",
  telegramToken: "",
  telegramChatId: s.telegramChatId ?? "",
  notifyOnApproval: s.notifyOnApproval,
  notifyOnAppDown: s.notifyOnAppDown,
  notifyOnDeployFailure: s.notifyOnDeployFailure,
  notifyOnTaskFailure: s.notifyOnTaskFailure,
  notifyOnSignIn: s.notifyOnSignIn,
});

function AlertsForm({
  settings,
  setError,
  setNotice,
}: PaneProps & { settings: NotificationSettings }) {
  const api = useMainApi();
  const { several, servers } = useServers();
  const { show } = useAlertSettings(false);
  const [form, setForm] = useState(() => toForm(settings));
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const change = (fields: Partial<typeof form>) => setForm((prev) => ({ ...prev, ...fields }));
  const { channel } = form;

  const isChanged = JSON.stringify(form) !== JSON.stringify(toForm(settings));
  const isSaved = settings.hasTargetSecret && settings.channel === channel;
  const keepHint = isSaved ? "Leave empty to keep the saved one" : undefined;
  const state = alertState(settings);
  const watchesOthers = servers.some((s) => !s.isMain && s.managed);

  const run = async (kind: "save" | "test", fallback: string, task: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    setNotice(null);
    try {
      await task();
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      setBusy(null);
    }
  };

  const save = () =>
    run("save", "Could not save the alert settings.", async () => {
      const token = form.telegramToken.trim();
      const link = form.link.trim();
      const res = await api.updateNotifications({
        channel,
        enabled: channel !== "none" && form.enabled,
        notifyOnApproval: form.notifyOnApproval,
        notifyOnAppDown: form.notifyOnAppDown,
        notifyOnDeployFailure: form.notifyOnDeployFailure,
        notifyOnTaskFailure: form.notifyOnTaskFailure,
        notifyOnSignIn: form.notifyOnSignIn,
        ...(channel === "telegram"
          ? {
              ...(token ? { telegramBotToken: token } : {}),
              telegramChatId: form.telegramChatId.trim() || null,
            }
          : channel !== "none" && link
            ? { webhookUrl: link }
            : {}),
      });
      show(res.settings);
      setForm(toForm(res.settings));
      setNotice(
        res.settings.enabled
          ? `Saved. Alerts go to ${CHANNELS[res.settings.channel]}. Send a test to be sure.`
          : "Saved. Alerts are off.",
      );
    });

  const sendTest = () =>
    run("test", "The test alert could not be sent.", async () => {
      const res = await api.testNotification();
      show(res.settings);
      if (res.ok) setNotice(`Test alert sent. Look in ${CHANNELS[res.settings.channel]}.`);
      else setError(res.error || "The test alert could not be sent.");
    });

  const linkField = LINK_FIELDS[channel];
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      className="surface-panel space-y-5 p-5 sm:p-6"
    >
      <div>
        <h2 className="section-title">Alerts</h2>
        <p className="mt-1 text-[14px] text-muted">
          Get a message when your AI asks for approval, an app goes down, a build fails or someone signs in.
          {several && " Alerts from all your servers arrive here."}
        </p>
      </div>

      {state === "off" && (
        <Notice tone={watchesOthers ? "warn" : "plain"}>
          {watchesOthers
            ? "Alerts are not set up, so nobody is told when a server or app has trouble. Choose where they should go, save, and send a test."
            : "Alerts are off, so you are not told when an app has trouble."}
        </Notice>
      )}
      {state === "failing" && (
        <Notice tone="bad">
          The last alert could not be delivered: {settings.lastError}
        </Notice>
      )}

      <label className="block sm:max-w-[320px]">
        <span className="field-label">Send alerts to</span>
        <select
          value={channel}
          onChange={(e) => {
            const next = e.target.value as NotificationChannel;
            change({ channel: next, enabled: next !== "none", link: "" });
          }}
          className="field-input w-full rounded-[8px] px-3.5 py-2 text-[14px]"
        >
          {Object.entries(CHANNELS).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>

      {channel === "telegram" && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <TextField
            label="Telegram bot token"
            hint="The bot’s password. @BotFather gives it to you when you create a bot."
            type="password"
            autoComplete="off"
            value={form.telegramToken}
            onChange={(telegramToken) => change({ telegramToken })}
            placeholder={keepHint ?? "123456789:AA…"}
            required={!isSaved}
            mono
          />
          <TextField
            label="Telegram chat ID"
            hint="The number of your chat, or the @name of a channel."
            value={form.telegramChatId}
            onChange={(telegramChatId) => change({ telegramChatId })}
            placeholder="123456789 or @mychannel"
            required
            mono
          />
        </div>
      )}
      {linkField && (
        <TextField
          key={channel}
          label={linkField.label}
          hint={linkField.hint}
          type="password"
          autoComplete="off"
          value={form.link}
          onChange={(link) => change({ link })}
          placeholder={keepHint ?? linkField.placeholder}
          required={!isSaved}
          mono
        />
      )}
      {isSaved && settings.targetHint && (
        <p className="text-[13px] text-muted">
          Saved: <span className="font-mono text-fg-2 wrap-anywhere">{settings.targetHint}</span>
        </p>
      )}

      {channel !== "none" && (
        <fieldset className="space-y-1">
          <legend className="field-label">Send an alert when</legend>
          <Choice
            label="My AI asks for approval"
            checked={form.notifyOnApproval}
            onChange={(notifyOnApproval) => change({ notifyOnApproval })}
          />
          <Choice
            label={several ? "A server or app goes down, or is back" : "An app goes down, or is back"}
            checked={form.notifyOnAppDown}
            onChange={(notifyOnAppDown) => change({ notifyOnAppDown })}
          />
          <Choice
            label="A new version of an app fails"
            checked={form.notifyOnDeployFailure}
            onChange={(notifyOnDeployFailure) => change({ notifyOnDeployFailure })}
          />
          <Choice
            label="A scheduled task starts to fail, or works again"
            checked={form.notifyOnTaskFailure}
            onChange={(notifyOnTaskFailure) => change({ notifyOnTaskFailure })}
          />
          <Choice
            label="Someone signs in to the dashboard, or keeps failing to"
            checked={form.notifyOnSignIn}
            onChange={(notifyOnSignIn) => change({ notifyOnSignIn })}
          />
        </fieldset>
      )}
      {channel !== "none" && (
        <Choice
          label="Alerts are on"
          checked={form.enabled}
          onChange={(enabled) => change({ enabled })}
        />
      )}

      {settings.lastSentAt && (
        <p className="text-[13px] text-muted">
          Last alert sent: {formatFullTime(settings.lastSentAt)}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2.5">
        {isSaved && isChanged && (
          <span className="mr-auto text-[13px] text-muted">Save first, then you can send a test.</span>
        )}
        {isSaved && (
          <button
            type="button"
            disabled={busy !== null || isChanged}
            onClick={() => void sendTest()}
            className={buttonSecondary}
          >
            {busy === "test" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {busy === "test" ? "Sending…" : "Send test alert"}
          </button>
        )}
        <button type="submit" disabled={busy !== null || !isChanged} className={buttonPrimary}>
          {busy === "save" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {busy === "save" ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

function Choice({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex min-h-[36px] w-fit cursor-pointer items-center gap-2.5 text-[14px] text-fg-2">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="tick"
      />
      {label}
    </label>
  );
}
