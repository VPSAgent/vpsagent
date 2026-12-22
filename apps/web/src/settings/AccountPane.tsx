import { useState } from "react";
import { useConfirm } from "../components/ConfirmDialog";
import { Check, Copy, Loader2 } from "../components/Icons";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { TwoFactorPanel } from "../components/TwoFactorPanel";
import { useCopy } from "../components/useCopy";
import { useSession } from "../data/SessionProvider";
import { errorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";
import type { PaneProps } from "./types";

const RESET_PASSWORD_CMD =
  "sudo python3 /var/lib/vpsagent/runtime-bridge.py --reset-password";

/** Sign-in settings. They exist on the main server only. */
export function AccountPane({ setError, setNotice }: PaneProps) {
  const api = useMainApi();
  const { reload } = useSession();
  const confirm = useConfirm();
  const { copiedId, copy } = useCopy();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [accountBusy, setAccountBusy] = useState(false);

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8) {
      setError("New password must be at least 8 characters long.");
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setError("New password and confirmation do not match.");
      return;
    }
    setAccountBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.changePassword(currentPassword, newPassword);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
      setNotice(
        "Password updated. All older browser sessions have been signed out.",
      );
    } catch (err) {
      setError(errorMessage(err, "Could not change password."));
    } finally {
      setAccountBusy(false);
    }
  };

  const handleLogoutAll = async () => {
    const ok = await confirm({
      title: "Sign out every device?",
      message:
        "Every browser and device currently logged into this dashboard is signed out, including this tab.",
      confirmLabel: "Sign out all devices",
      danger: true,
    });
    if (!ok) return;
    setAccountBusy(true);
    setError(null);
    try {
      await api.logoutAll(false);
      await reload();
    } catch (err) {
      setError(errorMessage(err, "Could not sign out all devices."));
    } finally {
      setAccountBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <form
        onSubmit={(e) => void handleChangePassword(e)}
        className="surface-panel rounded-xl p-6 space-y-4"
      >
        <div>
          <h2 className="text-sm font-medium text-fg">
            Change login password
          </h2>
          <p className="text-xs text-muted mt-1">
            Updating your password keeps this browser signed in and automatically signs out all older sessions.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Current password
            </label>
            <input
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              required
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              New password (min 8 chars)
            </label>
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              minLength={8}
              required
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Confirm new password
            </label>
            <input
              type="password"
              value={confirmNewPassword}
              onChange={(e) => setConfirmNewPassword(e.target.value)}
              minLength={8}
              required
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
            />
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={accountBusy}
            className={buttonPrimary}
          >
            {accountBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : null}
            Update password
          </button>
        </div>
      </form>

      <TwoFactorPanel
        onMessage={(msg) => {
          setError(null);
          setNotice(msg);
        }}
        onError={(err) => {
          setNotice(null);
          setError(err);
        }}
      />

      <section className="surface-panel rounded-xl p-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-sm font-medium text-fg">
            Active dashboard sessions
          </h2>
          <p className="text-xs text-muted mt-1">
            Immediately sign out every browser and device using this dashboard (including this window).
          </p>
        </div>
        <button
          type="button"
          disabled={accountBusy}
          onClick={() => void handleLogoutAll()}
          className={buttonSecondary}
        >
          Sign out all devices
        </button>
      </section>

      <section className="surface-panel rounded-xl p-6 space-y-3">
        <h2 className="text-sm font-medium text-fg">
          Forgot your password?
        </h2>
        <p className="text-xs text-muted">
          If you ever get locked out, connect to your VPS over SSH and run this recovery command as root/sudo:
        </p>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-canvas px-3.5 py-2.5 text-xs">
          <code className="font-mono text-fg break-all">
            {RESET_PASSWORD_CMD}
          </code>
          <button
            type="button"
            onClick={() =>
              void copy("reset-cmd", RESET_PASSWORD_CMD)
            }
            className={buttonSecondary}
          >
            {copiedId === "reset-cmd" ? (
              <Check className="h-3.5 w-3.5 text-ok" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            Copy
          </button>
        </div>
      </section>
    </div>
  );
}
