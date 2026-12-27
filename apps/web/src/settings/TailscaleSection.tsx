import { useCallback, useEffect, useState } from "react";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import type { TailscaleStatus } from "../api";
import { Check, Copy, ExternalLink, RefreshCw } from "../components/Icons";
import { CopyBox } from "../components/CopyBox";
import { useCopy } from "../components/useCopy";
import { useSession } from "../data/SessionProvider";
import { errorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";
import { describeTailscaleConflict, TAILSCALE_INSTALL_CMD } from "../tailscale-conflict";
import { MoreOptions, SettingsCard } from "./SettingsCard";
import type { PaneProps } from "./types";
import { useAddressGuard } from "./useAddressGuard";

export function TailscaleSection({
  onRefresh,
  setError,
  setNotice,
}: PaneProps & { onRefresh: () => Promise<void> }) {
  const api = useMainApi();
  const { setup } = useSession().session;
  const { check, accept } = useAddressGuard();
  const { copiedId, copy } = useCopy();
  const [tailscaleStatus, setTailscaleStatus] =
    useState<TailscaleStatus | null>(null);
  const [tailscaleBridgeSupported, setTailscaleBridgeSupported] =
    useState(true);
  const [tailscaleLoading, setTailscaleLoading] = useState(true);
  const [tailscaleBusy, setTailscaleBusy] = useState(false);
  const [tailscaleLoginUrl, setTailscaleLoginUrl] = useState<string | null>(
    null,
  );
  const [tailscaleAuthKey, setTailscaleAuthKey] = useState("");

  const loadTailscaleStatus = useCallback(async () => {
    setTailscaleLoading(true);
    try {
      const res = await api.getTailscaleStatus();
      setTailscaleStatus(res.status);
      setTailscaleBridgeSupported(res.bridgeSupported);
      if (res.status.loginUrl) {
        setTailscaleLoginUrl(res.status.loginUrl);
      } else if (res.status.connected) {
        setTailscaleLoginUrl(null);
      }
    } catch (err) {
      setError(errorMessage(err, "Could not check Tailscale status on this server."));
    } finally {
      setTailscaleLoading(false);
    }
  }, [api, setError]);

  useEffect(() => {
    void loadTailscaleStatus();
  }, [loadTailscaleStatus]);

  const handleTailscaleConnect = async (mode: "login" | "authkey") => {
    setTailscaleBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.connectTailscale(
        mode === "authkey"
          ? { mode: "authkey", authKey: tailscaleAuthKey.trim() }
          : { mode: "login" },
      );
      setTailscaleStatus(res.status);
      setTailscaleLoginUrl(res.loginUrl ?? res.status.loginUrl);
      if (mode === "authkey") {
        setTailscaleAuthKey("");
      }
      if (res.status.connected) {
        setNotice(
          `Connected Tailscale (${res.status.dnsName || res.status.tailscaleIp || "tailnet"}).`,
        );
      } else if (res.loginUrl || res.status.loginUrl) {
        setNotice(
          "Tailscale sign-in link ready. Open it in your browser, approve this server, then click “Check again”.",
        );
      }
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not connect Tailscale."));
    } finally {
      setTailscaleBusy(false);
    }
  };

  const handleToggleTailscaleServe = async (enabled: boolean, force = false) => {
    const cutOff = enabled
      ? null
      : check(setup.tailscaleDomain ?? tailscaleStatus?.dnsName ?? null, null);
    if (cutOff && !(await accept(cutOff, "Turn it off anyway"))) return;
    setTailscaleBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.setTailscaleServe(enabled, force);
      setTailscaleStatus(res.status);
      setNotice(
        enabled
          ? `The private address is on: ${res.status.serveUrl || "see below"}`
          : cutOff
            ? "The private address is off. Now disconnect your other servers and add them again."
            : "The private address is off.",
      );
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not change the private address."));
      void loadTailscaleStatus();
    } finally {
      setTailscaleBusy(false);
    }
  };

  const tailscaleConflict = tailscaleStatus
    ? describeTailscaleConflict(tailscaleStatus)
    : null;

  const state = !tailscaleStatus
    ? tailscaleLoading
      ? ({ tone: "muted", label: "Checking…" } as const)
      : null
    : tailscaleStatus.serveEnabled
      ? ({ tone: "ok", label: "On" } as const)
      : tailscaleStatus.connected
        ? ({ tone: "muted", label: "Off" } as const)
        : tailscaleStatus.backendState === "needs_login" ||
            tailscaleStatus.backendState === "needs_machine_auth"
          ? ({ tone: "warn", label: "Sign-in needed" } as const)
          : ({ tone: "muted", label: tailscaleStatus.installed ? "Stopped" : "Not set up" } as const);

  return (
    <SettingsCard
      title="Private address with Tailscale"
      status={state}
      description="Tailscale is a free service that connects your own devices privately. Only they can then open this dashboard, and you do not need a domain."
      action={
        <>
          <button
            type="button"
            disabled={tailscaleLoading || tailscaleBusy}
            onClick={() =>
              void Promise.all([loadTailscaleStatus(), onRefresh()])
            }
            className={buttonGhost}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${tailscaleLoading ? "animate-spin" : ""}`}
            />
            Check again
          </button>
          {tailscaleBridgeSupported &&
            tailscaleStatus?.connected &&
            (tailscaleStatus.serveEnabled ? (
              <button
                type="button"
                disabled={tailscaleBusy}
                onClick={() => void handleToggleTailscaleServe(false)}
                className={`${buttonGhost} hover:text-bad`}
              >
                {tailscaleBusy ? "Updating…" : "Turn off"}
              </button>
            ) : !tailscaleStatus.serveConflict ? (
              <button
                type="button"
                disabled={tailscaleBusy || !tailscaleStatus.dnsName}
                onClick={() => void handleToggleTailscaleServe(true, false)}
                className={buttonPrimary}
              >
                {tailscaleBusy ? "Turning on…" : "Turn on"}
              </button>
            ) : null)}
          {tailscaleBridgeSupported &&
            tailscaleStatus?.installed &&
            !tailscaleStatus.connected && (
              <button
                type="button"
                disabled={tailscaleBusy}
                onClick={() => void handleTailscaleConnect("login")}
                className={buttonPrimary}
              >
                {tailscaleBusy ? "Starting…" : "Sign in to Tailscale"}
              </button>
            )}
        </>
      }
    >
      {!tailscaleBridgeSupported ? (
        <p className="text-[13px] text-muted">
          {tailscaleStatus?.detail ||
            "Update VPSAgent on this server first, then Tailscale can be set up here."}
        </p>
      ) : tailscaleStatus && !tailscaleStatus.installed ? (
        <div className="space-y-3 text-[14px] text-fg-2">
          <p>
            To set it up, run this on your server’s command line (SSH). Then click{" "}
            <strong className="font-medium text-fg">Check again</strong>.
          </p>
          <CopyBox text={TAILSCALE_INSTALL_CMD} label="Copy command" />
        </div>
      ) : tailscaleStatus?.installed && !tailscaleStatus.connected ? (
        <div className="space-y-3">
          {tailscaleLoginUrl && (
            <div className="rounded-lg border border-line bg-surface-2 p-4 text-[13px] space-y-2.5">
              <p className="font-medium text-ok">
                Open this Tailscale link to sign in and approve your server,
                then click “Check again” above:
              </p>
              <a
                href={tailscaleLoginUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 font-medium text-on-primary hover:bg-primary-hover"
              >
                <span>Open Tailscale sign-in</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          )}
          {tailscaleStatus.backendState === "needs_machine_auth" && (
            <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-[13px] text-warn">
              This server is waiting for device approval in your{" "}
              <a
                href="https://login.tailscale.com/admin/machines"
                target="_blank"
                rel="noreferrer"
                className="underline font-medium text-warn"
              >
                Tailscale Machines page
              </a>
              .
            </div>
          )}
          {tailscaleStatus.detail && (
            <p className="text-[13px] text-muted">{tailscaleStatus.detail}</p>
          )}
          <MoreOptions label="For experts: connect with a Tailscale key">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleTailscaleConnect("authkey");
                }}
                className="flex flex-wrap items-center gap-2.5"
              >
                <input
                  type="password"
                  aria-label="Tailscale auth key"
                  value={tailscaleAuthKey}
                  onChange={(e) => setTailscaleAuthKey(e.target.value)}
                  placeholder="tskey-auth-..."
                  autoComplete="off"
                  required
                  className="field-input flex-1 min-w-[220px] rounded-lg px-3.5 py-2 text-sm font-mono"
                />
                <button
                  type="submit"
                  disabled={tailscaleBusy || !tailscaleAuthKey.trim()}
                  className={buttonPrimary}
                >
                  {tailscaleBusy ? "Connecting…" : "Connect with key"}
                </button>
              </form>
          </MoreOptions>
        </div>
      ) : tailscaleStatus?.connected ? (
        <div className="space-y-3.5">
          <div className="surface-well rounded-lg p-4 grid grid-cols-1 md:grid-cols-2 gap-4 text-[13px]">
            <div className="space-y-1">
              <span className="text-muted">Address inside Tailscale (IP)</span>
              <div className="flex items-center gap-2">
                <code className="font-mono text-sm text-fg">
                  {tailscaleStatus.tailscaleIp || "Unavailable"}
                </code>
                {tailscaleStatus.tailscaleIp && (
                  <button
                    type="button"
                    onClick={() =>
                      copy("ts-ip", tailscaleStatus.tailscaleIp!)
                    }
                    className="text-muted hover:text-fg cursor-pointer"
                    aria-label="Copy the IP address"
                  >
                    {copiedId === "ts-ip" ? (
                      <Check className="h-3.5 w-3.5 text-ok" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-1">
              <span className="text-muted">
                Name inside Tailscale
                {tailscaleStatus.tailnetName
                  ? ` (${tailscaleStatus.tailnetName})`
                  : ""}
              </span>
              <div className="flex items-center gap-2">
                <code className="font-mono text-sm text-fg break-all">
                  {tailscaleStatus.dnsName || "Not enabled yet"}
                </code>
                {tailscaleStatus.dnsName && (
                  <button
                    type="button"
                    onClick={() =>
                      copy("ts-dns", tailscaleStatus.dnsName!)
                    }
                    className="text-muted hover:text-fg cursor-pointer shrink-0"
                    aria-label="Copy the name"
                  >
                    {copiedId === "ts-dns" ? (
                      <Check className="h-3.5 w-3.5 text-ok" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}
              </div>
            </div>

            {tailscaleStatus.serveEnabled && tailscaleStatus.serveUrl && (
              <>
                <div className="space-y-1 pt-2 border-t border-line">
                  <span className="text-muted">
                    Private address of this dashboard
                  </span>
                  <div className="flex items-center gap-2">
                    <a
                      href={tailscaleStatus.serveUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 font-mono link break-all"
                    >
                      <span>{tailscaleStatus.serveUrl}</span>
                      <ExternalLink className="h-3 w-3 shrink-0" />
                    </a>
                    <button
                      type="button"
                      onClick={() =>
                        copy("ts-dash-url", tailscaleStatus.serveUrl!)
                      }
                      className="text-muted hover:text-fg cursor-pointer shrink-0"
                      aria-label="Copy the private address of this dashboard"
                    >
                      {copiedId === "ts-dash-url" ? (
                        <Check className="h-3.5 w-3.5 text-ok" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                {tailscaleStatus.mcpUrl && (
                  <div className="space-y-1 pt-2 border-t border-line">
                    <span className="text-muted">
                      Private address for your AI
                    </span>
                    <div className="flex items-center gap-2">
                      <code className="font-mono text-fg break-all">
                        {tailscaleStatus.mcpUrl}
                      </code>
                      <button
                        type="button"
                        onClick={() =>
                          copy("ts-mcp-url", tailscaleStatus.mcpUrl!)
                        }
                        className="text-muted hover:text-fg cursor-pointer shrink-0"
                        aria-label="Copy the private address for your AI"
                      >
                        {copiedId === "ts-mcp-url" ? (
                          <Check className="h-3.5 w-3.5 text-ok" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {(!tailscaleStatus.magicDnsEnabled ||
            !tailscaleStatus.httpsCertsAvailable) && (
            <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-[13px] text-warn">
              First turn on <strong className="font-medium">MagicDNS</strong> (names for your devices) and{" "}
              <strong className="font-medium">HTTPS Certificates</strong> in{" "}
              <a
                href="https://login.tailscale.com/admin/dns"
                target="_blank"
                rel="noreferrer"
                className="underline font-medium text-warn"
              >
                Tailscale DNS settings
              </a>
              , then click{" "}
              <strong className="font-medium">Turn on</strong>.
            </div>
          )}

          {tailscaleConflict && tailscaleStatus && (
            <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-[13px] text-warn space-y-3">
              <p>{tailscaleConflict.headline}</p>
              <ul className="space-y-2">
                {tailscaleConflict.effects.map((effect) => (
                  <li
                    key={`${effect.kind}:${effect.routes}`}
                    className="rounded-md border border-warn-line bg-well px-3 py-2 space-y-0.5"
                  >
                    <div className="font-medium text-warn">
                      {effect.label}
                    </div>
                    <div className="font-mono text-[12px] text-warn break-all">
                      {effect.routes}
                    </div>
                    <div className="text-[12px] text-warn">
                      {effect.explanation}
                    </div>
                  </li>
                ))}
              </ul>
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={tailscaleBusy || !tailscaleStatus.dnsName}
                  onClick={() => void handleToggleTailscaleServe(true, true)}
                  className={buttonSecondary}
                >
                  {tailscaleBusy
                    ? "Updating…"
                    : tailscaleConflict.confirmButtonLabel}
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </SettingsCard>
  );
}
