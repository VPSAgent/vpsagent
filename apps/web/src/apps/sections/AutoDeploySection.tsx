import { useState } from "react";
import type { AppRecord } from "../../api";
import { useConfirm } from "../../components/ConfirmDialog";
import { Check, Copy } from "../../components/Icons";
import { buttonSecondary } from "../../components/PageHeader";
import { useCopy } from "../../components/useCopy";
import { errorMessage } from "../../errors";
import { formatFullTime } from "../../format";
import { useApi } from "../../server/ServerScope";
import type { SectionProps } from "../types";

export interface WebhookSecret {
  webhookUrl: string;
  rawSecret: string;
  branch: string;
  publicDomainReady: boolean;
}

export function AutoDeploySection({
  app,
  secret,
  onSecret,
  onRefresh,
  setError,
  setNotice,
}: SectionProps & {
  app: AppRecord;
  /** Shown once by the server, so the app page keeps it while you look around. */
  secret: WebhookSecret | null;
  onSecret: (secret: WebhookSecret | null) => void;
}) {
  const api = useApi();
  const confirm = useConfirm();
  const { copiedId, copy } = useCopy();
  const [busy, setBusy] = useState(false);

  const handleEnableWebhook = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.enableAppWebhook(app.slug);
      onSecret({
        webhookUrl: res.webhookUrl,
        rawSecret: res.rawSecret,
        branch: res.branch,
        publicDomainReady: res.publicDomainReady,
      });
      setNotice(
        `GitHub auto-deploy webhook ready for "${app.slug}". Copy the secret below into GitHub — it is only shown once.`,
      );
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not enable auto-deploy."));
    } finally {
      setBusy(false);
    }
  };

  const handleDisableWebhook = async () => {
    const ok = await confirm({
      title: `Turn off automatic deploys for "${app.slug}"?`,
      message: "Pushing to GitHub will no longer update this app.",
      confirmLabel: "Turn off",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api.disableAppWebhook(app.slug);
      onSecret(null);
      setNotice(`Disabled GitHub push auto-deploy for "${app.slug}".`);
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not disable auto-deploy."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface-panel rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-medium text-fg">
              Auto-deploy on GitHub push
            </h2>
            <span
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${
                app.webhookEnabled
                  ? "bg-ok-soft text-ok"
                  : "bg-fill text-muted"
              }`}
            >
              {app.webhookEnabled ? "Enabled" : "Off"}
            </span>
          </div>
          <p className="text-xs text-muted mt-0.5">
            Automatically rebuild and restart this app whenever you push to{" "}
            <code className="font-mono text-fg-2">
              {app.gitBranch || "the default branch"}
            </code>
            .
            {app.webhookLastTriggeredAt
              ? ` Last triggered ${formatFullTime(app.webhookLastTriggeredAt)}.`
              : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleEnableWebhook()}
            className={buttonSecondary}
          >
            {app.webhookEnabled
              ? "Rotate webhook secret"
              : "Enable auto-deploy"}
          </button>
          {app.webhookEnabled && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void handleDisableWebhook()
              }
              className="btn-press rounded-md px-3 py-2 text-xs text-muted hover:text-bad hover:bg-bad-soft cursor-pointer"
            >
              Disable
            </button>
          )}
        </div>
      </div>

      {secret && (
        <div className="surface-well rounded-lg p-4 space-y-3 text-xs">
          {!secret.publicDomainReady && (
            <p className="text-warn">
              Note: GitHub needs a public HTTPS domain on your VPSAgent dashboard (not Tailscale-only) to send webhooks.
            </p>
          )}
          <p className="text-fg-2">
            In GitHub, open your repository{" "}
            <strong>Settings → Webhooks → Add webhook</strong>, choose{" "}
            <code className="font-mono">application/json</code>, select{" "}
            <strong>Just the push event</strong>, and paste:
          </p>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 rounded-md border border-line bg-canvas px-3 py-2">
              <div className="min-w-0">
                <span className="text-[11px] text-subtle block">
                  Payload URL
                </span>
                <code className="font-mono text-fg break-all">
                  {secret.webhookUrl}
                </code>
              </div>
              <button
                type="button"
                onClick={() =>
                  void copy("url", secret.webhookUrl)
                }
                className={buttonSecondary}
              >
                {copiedId === "url" ? (
                  <Check className="h-3.5 w-3.5 text-ok" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                Copy
              </button>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-md border border-line bg-canvas px-3 py-2">
              <div className="min-w-0">
                <span className="text-[11px] text-subtle block">
                  Webhook Secret (shown once)
                </span>
                <code className="font-mono text-fg break-all">
                  {secret.rawSecret}
                </code>
              </div>
              <button
                type="button"
                onClick={() =>
                  void copy("secret", secret.rawSecret)
                }
                className={buttonSecondary}
              >
                {copiedId === "secret" ? (
                  <Check className="h-3.5 w-3.5 text-ok" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                Copy
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
