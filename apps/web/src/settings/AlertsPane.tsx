import { useCallback, useEffect, useState } from "react";
import type { NotificationChannel, NotificationSettings } from "../api";
import { Loader2 } from "../components/Icons";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";
import type { PaneProps } from "./types";

export function AlertsPane({ setError, setNotice }: PaneProps) {
  const api = useApi();
  const [alertSettings, setAlertSettings] =
    useState<NotificationSettings | null>(null);
  const [alertEnabled, setAlertEnabled] = useState(false);
  const [alertChannel, setAlertChannel] = useState<NotificationChannel>("none");
  const [alertWebhookUrl, setAlertWebhookUrl] = useState("");
  const [alertTelegramToken, setAlertTelegramToken] = useState("");
  const [alertTelegramChatId, setAlertTelegramChatId] = useState("");
  const [notifyOnApproval, setNotifyOnApproval] = useState(true);
  const [notifyOnAppDown, setNotifyOnAppDown] = useState(true);
  const [notifyOnDeployFailure, setNotifyOnDeployFailure] = useState(true);
  const [alertBusy, setAlertBusy] = useState(false);
  const [alertTesting, setAlertTesting] = useState(false);

  const applyLoadedAlerts = useCallback((settings: NotificationSettings) => {
    setAlertSettings(settings);
    setAlertEnabled(settings.enabled);
    setAlertChannel(settings.channel);
    setAlertTelegramChatId(settings.telegramChatId ?? "");
    setNotifyOnApproval(settings.notifyOnApproval);
    setNotifyOnAppDown(settings.notifyOnAppDown);
    setNotifyOnDeployFailure(settings.notifyOnDeployFailure);
  }, []);

  const loadNotificationSettings = useCallback(async () => {
    try {
      const res = await api.getNotifications();
      applyLoadedAlerts(res.settings);
    } catch {
      // Non-fatal on initial mount
    }
  }, [api, applyLoadedAlerts]);

  useEffect(() => {
    void loadNotificationSettings();
  }, [loadNotificationSettings]);

  const handleSaveAlerts = async (e: React.FormEvent) => {
    e.preventDefault();
    setAlertBusy(true);
    setError(null);
    setNotice(null);
    try {
      const payload: Parameters<typeof api.updateNotifications>[0] = {
        channel: alertChannel,
        enabled: alertChannel === "none" ? false : alertEnabled,
        notifyOnApproval,
        notifyOnAppDown,
        notifyOnDeployFailure,
      };
      if (alertChannel === "telegram") {
        if (alertTelegramToken.trim()) {
          payload.telegramBotToken = alertTelegramToken.trim();
        }
        payload.telegramChatId = alertTelegramChatId.trim() || null;
      } else if (alertChannel !== "none") {
        if (alertWebhookUrl.trim()) {
          payload.webhookUrl = alertWebhookUrl.trim();
        }
      }
      const res = await api.updateNotifications(payload);
      applyLoadedAlerts(res.settings);
      setAlertWebhookUrl("");
      setAlertTelegramToken("");
      setNotice(
        res.settings.enabled
          ? `Saved instant alerts (${res.settings.channel}).`
          : "Saved alert settings (currently paused).",
      );
    } catch (err) {
      setError(errorMessage(err, "Could not save alert settings."));
    } finally {
      setAlertBusy(false);
    }
  };

  const handleTestAlert = async () => {
    setAlertTesting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.testNotification();
      setAlertSettings(res.settings);
      if (res.ok) {
        setNotice("Test alert sent! Check your Discord, Slack, Telegram, or webhook receiver.");
      } else {
        setError(res.error || "Test alert failed.");
      }
    } catch (err) {
      setError(errorMessage(err, "Test alert failed."));
    } finally {
      setAlertTesting(false);
    }
  };

  const hasUnsavedAlertChanges = Boolean(
    alertSettings &&
      (alertEnabled !== alertSettings.enabled ||
        alertChannel !== alertSettings.channel ||
        notifyOnApproval !== alertSettings.notifyOnApproval ||
        notifyOnAppDown !== alertSettings.notifyOnAppDown ||
        notifyOnDeployFailure !== alertSettings.notifyOnDeployFailure ||
        (alertChannel === "telegram" &&
          (alertTelegramChatId.trim() !==
            (alertSettings.telegramChatId ?? "").trim() ||
            alertTelegramToken.trim().length > 0)) ||
        (alertChannel !== "telegram" &&
          alertChannel !== "none" &&
          alertWebhookUrl.trim().length > 0)),
  );
  const savedTargetMatchesChannel = Boolean(
    alertSettings?.hasTargetSecret &&
      alertSettings.channel === alertChannel,
  );
  return (
    <form
      onSubmit={(e) => void handleSaveAlerts(e)}
      className="surface-panel rounded-xl p-6 space-y-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-medium text-fg">
            Instant alerts
          </h2>
          <p className="text-xs text-muted mt-1">
            Get notified immediately when an AI pass asks for your approval, an app goes offline, or a build fails.
          </p>
        </div>
        <label className="inline-flex items-center gap-2 text-xs font-medium text-fg cursor-pointer">
          <input
            type="checkbox"
            checked={alertEnabled && alertChannel !== "none"}
            disabled={alertChannel === "none"}
            onChange={(e) => setAlertEnabled(e.target.checked)}
            className="rounded border-line-strong bg-canvas accent-fg"
          />
          Enable alerts
        </label>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs font-medium text-muted mb-1.5">
            Alert channel
          </label>
          <select
            value={alertChannel}
            onChange={(e) => {
              const next = e.target.value as NotificationChannel;
              setAlertChannel(next);
              if (next !== "none" && !alertEnabled) {
                setAlertEnabled(true);
              }
            }}
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
          >
            <option value="none">Off</option>
            <option value="discord">Discord webhook</option>
            <option value="slack">Slack webhook</option>
            <option value="telegram">Telegram bot</option>
            <option value="webhook">Custom HTTPS webhook</option>
          </select>
        </div>

        {savedTargetMatchesChannel && alertSettings?.targetHint && (
          <div className="surface-well rounded-lg px-3.5 py-2.5 flex items-center justify-between text-xs">
            <span className="text-muted">Saved target:</span>
            <code className="font-mono text-fg">
              {alertSettings.targetHint}
            </code>
          </div>
        )}
      </div>

      {alertChannel === "telegram" ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Telegram bot token (from @BotFather)
            </label>
            <input
              type="password"
              value={alertTelegramToken}
              onChange={(e) => setAlertTelegramToken(e.target.value)}
              placeholder={
                alertSettings?.hasTargetSecret &&
                alertSettings.channel === "telegram"
                  ? "Leave blank to keep saved token"
                  : "123456789:AA..."
              }
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Telegram chat ID
            </label>
            <input
              type="text"
              value={alertTelegramChatId}
              onChange={(e) => setAlertTelegramChatId(e.target.value)}
              placeholder="123456789 or @mychannel"
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm font-mono"
            />
          </div>
        </div>
      ) : alertChannel !== "none" ? (
        <div>
          <label className="block text-xs font-medium text-muted mb-1.5">
            {alertChannel === "discord"
              ? "Discord webhook URL"
              : alertChannel === "slack"
                ? "Slack incoming webhook URL"
                : "Custom HTTPS webhook URL"}
          </label>
          <input
            type="password"
            value={alertWebhookUrl}
            onChange={(e) => setAlertWebhookUrl(e.target.value)}
            placeholder={
              alertSettings?.hasTargetSecret &&
              alertSettings.channel === alertChannel
                ? "Leave blank to keep saved webhook URL"
                : alertChannel === "discord"
                  ? "https://discord.com/api/webhooks/..."
                  : alertChannel === "slack"
                    ? "https://hooks.slack.com/services/..."
                    : "https://your-service.example.com/webhook"
            }
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm font-mono"
          />
          <p className="mt-1.5 text-[11px] text-subtle">
            Encrypted at rest. Payloads automatically scrub secrets before leaving your server.
          </p>
        </div>
      ) : null}

      {alertChannel !== "none" && (
        <div className="space-y-2 pt-1">
          <p className="text-xs font-medium text-muted">
            Send an alert when:
          </p>
          <div className="flex flex-wrap gap-5">
            <label className="inline-flex items-center gap-2 text-xs text-fg-2 cursor-pointer">
              <input
                type="checkbox"
                checked={notifyOnApproval}
                onChange={(e) => setNotifyOnApproval(e.target.checked)}
                className="rounded border-line-strong bg-canvas accent-fg"
              />
              AI asks for approval
            </label>
            <label className="inline-flex items-center gap-2 text-xs text-fg-2 cursor-pointer">
              <input
                type="checkbox"
                checked={notifyOnAppDown}
                onChange={(e) => setNotifyOnAppDown(e.target.checked)}
                className="rounded border-line-strong bg-canvas accent-fg"
              />
              An app goes offline or recovers
            </label>
            <label className="inline-flex items-center gap-2 text-xs text-fg-2 cursor-pointer">
              <input
                type="checkbox"
                checked={notifyOnDeployFailure}
                onChange={(e) =>
                  setNotifyOnDeployFailure(e.target.checked)
                }
                className="rounded border-line-strong bg-canvas accent-fg"
              />
              A build or rollback fails
            </label>
          </div>
        </div>
      )}

      {(alertSettings?.lastSentAt || alertSettings?.lastError) && (
        <div className="surface-well rounded-lg px-3.5 py-2.5 text-xs space-y-1">
          {alertSettings.lastSentAt && (
            <p className="text-fg-2">
              Last alert sent:{" "}
              {new Date(alertSettings.lastSentAt).toLocaleString()}
            </p>
          )}
          {alertSettings.lastError && (
            <p className="text-bad">
              Last delivery error: {alertSettings.lastError}
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
        {savedTargetMatchesChannel && alertChannel !== "none" && (
          <>
            {hasUnsavedAlertChanges && (
              <span className="text-xs text-muted mr-auto">
                Save changes first to test this destination.
              </span>
            )}
            <button
              type="button"
              disabled={
                alertTesting || alertBusy || hasUnsavedAlertChanges
              }
              onClick={() => void handleTestAlert()}
              className={buttonSecondary}
            >
              {alertTesting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : null}
              {alertTesting ? "Sending..." : "Send test alert"}
            </button>
          </>
        )}
        <button
          type="submit"
          disabled={alertBusy}
          className={buttonPrimary}
        >
          {alertBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : null}
          {alertBusy ? "Saving..." : "Save alert settings"}
        </button>
      </div>
    </form>
  );
}
