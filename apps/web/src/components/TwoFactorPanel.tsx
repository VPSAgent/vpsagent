import { useEffect, useState } from "react";
import {
  Check,
  Copy,
  Loader2,
  Lock,
  ShieldCheck,
} from "./Icons";
import {
  api,
  type TwoFactorSetupStartResponse,
  type TwoFactorStatus,
} from "../api";

const DISABLE_2FA_CMD =
  "sudo python3 /var/lib/vpsagent/runtime-bridge.py --disable-2fa";

interface TwoFactorPanelProps {
  onMessage?: (msg: string) => void;
  onError?: (err: string) => void;
}

export function TwoFactorPanel({ onMessage, onError }: TwoFactorPanelProps) {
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

  // Disable / regenerate forms
  const [mode, setMode] = useState<"idle" | "disable" | "regenerate">("idle");
  const [currentPassword, setCurrentPassword] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const loadStatus = async () => {
    try {
      const res = await api.getTwoFactorStatus();
      setStatus(res.status);
    } catch (err) {
      onError?.(
        err instanceof Error ? err.message : "Could not load 2FA status.",
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const copyText = async (id: string, value: string) => {
    await navigator.clipboard.writeText(value);
    setCopiedId(id);
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 2000);
  };

  const handleStartSetup = async () => {
    setBusy(true);
    try {
      const res = await api.startTwoFactorSetup();
      setSetupData(res);
      setConfirmCode("");
      setFreshRecoveryCodes(null);
    } catch (err) {
      onError?.(
        err instanceof Error ? err.message : "Could not start 2FA setup.",
      );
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
        "Two-factor authentication is now enabled. Save your backup recovery codes somewhere safe.",
      );
    } catch (err) {
      onError?.(
        err instanceof Error ? err.message : "Could not verify 6-digit code.",
      );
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
        "Two-factor authentication disabled and older sessions signed out.",
      );
    } catch (err) {
      onError?.(
        err instanceof Error ? err.message : "Could not disable 2FA.",
      );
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
        "Generated 8 fresh backup recovery codes. Older recovery codes no longer work.",
      );
    } catch (err) {
      onError?.(
        err instanceof Error
          ? err.message
          : "Could not regenerate recovery codes.",
      );
    } finally {
      setBusy(false);
    }
  };

  const buttonPrimary =
    "btn-press inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50 cursor-pointer";
  const buttonSecondary =
    "inline-flex items-center justify-center gap-1.5 rounded-lg border border-line bg-surface-2 px-3.5 py-2 text-xs font-medium text-fg hover:border-line-strong disabled:opacity-50 cursor-pointer";

  return (
    <section className="surface-panel rounded-xl p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-medium text-fg">
              Two-factor authentication (2FA)
            </h2>
            {!loading && status && (
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                  status.enabled
                    ? "bg-ok-soft text-ok"
                    : "bg-surface-2 text-muted"
                }`}
              >
                {status.enabled ? (
                  <>
                    <ShieldCheck className="h-3 w-3" />
                    Enabled
                  </>
                ) : (
                  <>
                    <Lock className="h-3 w-3" />
                    Off
                  </>
                )}
              </span>
            )}
          </div>
          <p className="text-xs text-muted mt-1">
            Require a 6-digit code from an authenticator app (Google Authenticator, Apple Passwords, 1Password) when signing in.
          </p>
        </div>

        {!loading && status && !status.enabled && !setupData && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleStartSetup()}
            className={buttonPrimary}
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Enable 2FA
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
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-bad/40 px-3.5 py-2 text-xs font-medium text-bad hover:bg-bad/10 disabled:opacity-50 cursor-pointer"
            >
              Disable 2FA
            </button>
          </div>
        )}
      </div>

      {status?.enabled && (
        <div className="text-xs text-muted">
          Backup recovery codes remaining:{" "}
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
                <p className="text-xs font-medium text-fg">
                  1. Scan this QR code in your authenticator app
                </p>
                <p className="text-xs text-muted mt-0.5">
                  Or enter this setup key manually:
                </p>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface-1 px-3 py-2 text-xs">
                <code className="font-mono text-fg break-all">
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
                <label className="block text-xs font-medium text-fg">
                  2. Enter the 6-digit code shown in your app to turn on 2FA
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <input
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
                    Verify & enable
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
              <p className="text-xs font-medium text-fg">
                Save your one-time backup recovery codes
              </p>
              <p className="text-xs text-muted mt-0.5">
                These are shown only once. Store them in a password manager in case you lose your phone.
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
                className="rounded-md border border-line bg-canvas px-2.5 py-1.5 text-center font-mono text-xs text-fg"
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
            void (mode === "disable"
              ? handleDisable(e)
              : handleRegenerateCodes(e))
          }
          className="rounded-lg border border-line bg-canvas p-4 space-y-3"
        >
          <p className="text-xs font-medium text-fg">
            {mode === "disable"
              ? "Confirm your password and a 6-digit code (or recovery code) to turn off 2FA"
              : "Confirm your password and current 6-digit authenticator code to generate new recovery codes"}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-muted mb-1">
                Current password
              </label>
              <input
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                required
                className="field-input w-full rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-muted mb-1">
                {mode === "disable"
                  ? "6-digit code or recovery code"
                  : "6-digit authenticator code"}
              </label>
              <input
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
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setMode("idle")}
              className={buttonSecondary}
            >
              Cancel
            </button>
            <button type="submit" disabled={busy} className={buttonPrimary}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {mode === "disable" ? "Disable 2FA" : "Generate new codes"}
            </button>
          </div>
        </form>
      )}

      {status?.enabled && (
        <div className="pt-2 border-t border-line space-y-2">
          <p className="text-xs text-muted">
            Lost your phone and recovery codes? Connect over SSH and run:
          </p>
          <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-canvas px-3.5 py-2 text-xs">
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
