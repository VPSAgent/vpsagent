import { useEffect, useState } from "react";
import {
  Check,
  Copy,
  Loader2,
  Lock,
  ShieldCheck,
} from "./Icons";
import type { TwoFactorSetupStartResponse, TwoFactorStatus } from "../api";
import { errorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";
import { buttonPrimary, buttonSecondary } from "./PageHeader";
import { useCopy } from "./useCopy";

const DISABLE_2FA_CMD =
  "sudo python3 /var/lib/vpsagent/runtime-bridge.py --disable-2fa";

interface TwoFactorPanelProps {
  onMessage?: (msg: string) => void;
  onError?: (err: string) => void;
  /** Called before a form is sent again, so that an old error does not stay on the screen. */
  onRetry?: () => void;
}

export function TwoFactorPanel({ onMessage, onError, onRetry }: TwoFactorPanelProps) {
  const api = useMainApi();
  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  // Setup flow state
  const [setupData, setSetupData] = useState<TwoFactorSetupStartResponse | null>(
    null,
  );
  const [confirmCode, setConfirmCode] = useState("");
  const [freshRecoveryCodes, setFreshRecoveryCodes] = useState<string[] | null>(
    null,
  );

  // Forms that ask for the password first
  const [mode, setMode] = useState<"idle" | "setup" | "disable" | "regenerate">("idle");
  const [currentPassword, setCurrentPassword] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const { copiedId, copy: copyText } = useCopy();

  const loadStatus = async () => {
    try {
      const res = await api.getTwoFactorStatus();
      setStatus(res.status);
    } catch (err) {
      onError?.(errorMessage(err, "Could not check the second step."));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadStatus();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once, when the panel opens
  }, []);

  const handleStartSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    onRetry?.();
    setBusy(true);
    try {
      const res = await api.startTwoFactorSetup(currentPassword);
      setSetupData(res);
      setMode("idle");
      setCurrentPassword("");
      setConfirmCode("");
      setFreshRecoveryCodes(null);
    } catch (err) {
      onError?.(errorMessage(err, "Could not start the setup."));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.confirmTwoFactorSetup(confirmCode.trim());
      setStatus(res.status);
      setSetupData(null);
      setConfirmCode("");
      setFreshRecoveryCodes(res.recoveryCodes);
      onMessage?.(
        "The second step is on. Save your recovery codes in a safe place.",
      );
    } catch (err) {
      onError?.(errorMessage(err, "Could not verify 6-digit code."));
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.disableTwoFactor(
        currentPassword,
        verifyCode.trim(),
      );
      setStatus(res.status);
      setMode("idle");
      setCurrentPassword("");
      setVerifyCode("");
      setFreshRecoveryCodes(null);
      onMessage?.(
        "The second step is off. All other devices were signed out.",
      );
    } catch (err) {
      onError?.(errorMessage(err, "Could not turn it off."));
    } finally {
      setBusy(false);
    }
  };

  const handleRegenerateCodes = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.regenerateTwoFactorRecoveryCodes(
        currentPassword,
        verifyCode.trim(),
      );
      setStatus(res.status);
      setMode("idle");
      setCurrentPassword("");
      setVerifyCode("");
      setFreshRecoveryCodes(res.recoveryCodes);
      onMessage?.(
        "Here are 8 new recovery codes. The old ones no longer work.",
      );
    } catch (err) {
      onError?.(errorMessage(err, "Could not regenerate recovery codes."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface-panel p-5 sm:p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="section-title">
              Second step when signing in (2FA)
            </h2>
            {!loading && status && (
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-medium ${
                  status.enabled
                    ? "bg-ok-soft text-ok"
                    : "bg-surface-2 text-muted"
                }`}
              >
                {status.enabled ? (
                  <>
                    <ShieldCheck className="h-3 w-3" /> On </>
                ) : (
                  <>
                    <Lock className="h-3 w-3" />
                    Off
                  </>
                )}
              </span>
            )}
          </div>
          <p className="text-[13px] text-muted mt-1">
            Besides your password, you then need a 6-digit code from an app on your phone, such as Google Authenticator, Apple Passwords or 1Password. A stolen password alone is not enough any more.
          </p>
        </div>

        {!loading && status && !status.enabled && !setupData && mode === "idle" && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setMode("setup");
              setCurrentPassword("");
            }}
            className={buttonPrimary}
          >
            Turn on
          </button>
        )}

        {!loading && status?.enabled && mode === "idle" && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setMode("regenerate");
                setCurrentPassword("");
                setVerifyCode("");
              }}
              className={buttonSecondary}
            >
              New recovery codes
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setMode("disable");
                setCurrentPassword("");
                setVerifyCode("");
              }}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-bad/40 px-3.5 py-2 text-[13px] font-medium text-bad hover:bg-bad/10 disabled:opacity-50 cursor-pointer"
            >
              Turn off
            </button>
          </div>
        )}
      </div>

      {status?.enabled && (
        <div className="text-[13px] text-muted">
          Recovery codes left:{" "}
          <span className="font-medium text-fg">
            {status.recoveryCodesRemaining}
          </span>
        </div>
      )}

      {setupData && (
        <div className="rounded-lg border border-line bg-canvas p-4 space-y-4">
          <div className="flex flex-col sm:flex-row items-start gap-5">
            <img
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(setupData.qrSvg)}`}
              alt="QR code for authenticator app"
              className="h-40 w-40 shrink-0 rounded-lg border border-line bg-white p-2"
            />
            <div className="space-y-3 flex-1 min-w-0">
              <div>
                <p className="text-[13px] font-medium text-fg">
                  1. Scan this QR code in your authenticator app
                </p>
                <p className="text-[13px] text-muted mt-0.5">
                  Or type this key into the app:
                </p>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-[13px]">
                <code data-private className="font-mono text-fg break-all">
                  {setupData.formattedSecret}
                </code>
                <button
                  type="button"
                  onClick={() => void copyText("totp-secret", setupData.secret)}
                  className={buttonSecondary}
                >
                  {copiedId === "totp-secret" ? (
                    <Check className="h-3.5 w-3.5 text-ok" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  Copy
                </button>
              </div>

              <form
                onSubmit={(e) => void handleConfirmSetup(e)}
                className="space-y-2.5 pt-1"
              >
                <label htmlFor="twofactor-enter-the-digit" className="block text-[13px] font-medium text-fg">
                  2. Enter the 6-digit code shown in your app to turn on 2FA
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <input id="twofactor-enter-the-digit"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={confirmCode}
                    onChange={(e) => setConfirmCode(e.target.value)}
                    placeholder="123456"
                    required
                    className="field-input w-40 rounded-lg px-3 py-2 text-sm font-mono tracking-widest"
                  />
                  <button
                    type="submit"
                    disabled={busy}
                    className={buttonPrimary}
                  >
                    {busy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : null}
                    Turn on
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setSetupData(null);
                      setConfirmCode("");
                    }}
                    className={buttonSecondary}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {freshRecoveryCodes && freshRecoveryCodes.length > 0 && (
        <div className="rounded-lg border border-warn/40 bg-warn/5 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[13px] font-medium text-fg">
                Save these recovery codes
              </p>
              <p className="text-[13px] text-muted mt-0.5">
                If you lose your phone, each one lets you in once. They are shown only now, so keep them in a safe place.
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                void copyText(
                  "recovery-codes",
                  freshRecoveryCodes.join("\n"),
                )
              }
              className={buttonSecondary}
            >
              {copiedId === "recovery-codes" ? (
                <Check className="h-3.5 w-3.5 text-ok" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              Copy all
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {freshRecoveryCodes.map((code) => (
              <code
                key={code}
                data-private
                className="rounded-md border border-line bg-canvas px-2.5 py-1.5 text-center font-mono text-[13px] text-fg"
              >
                {code}
              </code>
            ))}
          </div>
        </div>
      )}

      {mode !== "idle" && (
        <form
          onSubmit={(e) =>
            void (mode === "setup"
              ? handleStartSetup(e)
              : mode === "disable"
                ? handleDisable(e)
                : handleRegenerateCodes(e))
          }
          className="rounded-lg border border-line bg-canvas p-4 space-y-3"
        >
          <p className="text-[13px] font-medium text-fg">
            {mode === "setup"
              ? "Enter your password to start"
              : mode === "disable"
                ? "Enter your password and a 6-digit code (or a recovery code) to turn it off"
                : "Enter your password and the 6-digit code from your app to get new recovery codes"}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="twofactor-current-password" className="block text-[13px] font-medium text-muted mb-1">
                Current password
              </label>
              <input id="twofactor-current-password"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                required
                className="field-input w-full rounded-lg px-3 py-2 text-sm"
              />
            </div>
            {mode !== "setup" && (
              <div>
                <label htmlFor="twofactor-verify-code" className="block text-[13px] font-medium text-muted mb-1">
                  {mode === "disable"
                    ? "6-digit code or recovery code"
                    : "6-digit code from your app"}
                </label>
                <input id="twofactor-verify-code"
                  type="text"
                  autoComplete="one-time-code"
                  value={verifyCode}
                  onChange={(e) => setVerifyCode(e.target.value)}
                  placeholder={
                    mode === "disable" ? "123456 or ABCD-EFGH" : "123456"
                  }
                  required
                  className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
                />
              </div>
            )}
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setMode("idle");
                setCurrentPassword("");
              }}
              className={buttonSecondary}
            >
              Cancel
            </button>
            <button type="submit" disabled={busy} className={buttonPrimary}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {mode === "setup"
                ? "Continue"
                : mode === "disable"
                  ? "Turn off"
                  : "Get new codes"}
            </button>
          </div>
        </form>
      )}

      {status?.enabled && (
        <div className="pt-2 border-t border-line space-y-2">
          <p className="text-[13px] text-muted">
            Lost your phone and the recovery codes? Run this on your server’s command line (SSH):
          </p>
          <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-canvas px-3.5 py-2 text-[13px]">
            <code className="font-mono text-fg break-all">
              {DISABLE_2FA_CMD}
            </code>
            <button
              type="button"
              onClick={() => void copyText("disable-2fa-cmd", DISABLE_2FA_CMD)}
              className={buttonSecondary}
            >
              {copiedId === "disable-2fa-cmd" ? (
                <Check className="h-3.5 w-3.5 text-ok" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              Copy
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
