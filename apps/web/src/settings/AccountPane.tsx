import { useState } from "react";
import { CopyBox } from "../components/CopyBox";
import { useConfirm } from "../components/ConfirmDialog";
import { Loader2 } from "../components/Icons";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { TwoFactorPanel } from "../components/TwoFactorPanel";
import { useSession } from "../data/SessionProvider";
import { errorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";
import { CardButtons, SettingsCard } from "./SettingsCard";
import type { PaneProps } from "./types";

const RESET_PASSWORD_CMD =
  "sudo python3 /var/lib/vpsagent/runtime-bridge.py --reset-password";

/** Sign-in settings. They exist on the main server only. */
export function AccountPane({ setError, setNotice }: PaneProps) {
  const api = useMainApi();
  const { reload } = useSession();
  const confirm = useConfirm();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [accountBusy, setAccountBusy] = useState(false);

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8) {
      setError("The new password needs at least 8 characters.");
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setError("The two new passwords are not the same.");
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
        "Password changed. All other devices were signed out.",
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
        "Every browser and device is signed out, including this one.",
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
    <div className="space-y-5">
      <SettingsCard
        title="Change your password"
        description="You stay signed in here. Every other browser and device is signed out."
      >
        <form onSubmit={(e) => void handleChangePassword(e)} className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <TextField
              label="Current password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={setCurrentPassword}
              required
            />
            <TextField
              label="New password"
              hint="8 characters or more."
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={setNewPassword}
              minLength={8}
              required
            />
            <TextField
              label="New password again"
              type="password"
              autoComplete="new-password"
              value={confirmNewPassword}
              onChange={setConfirmNewPassword}
              minLength={8}
              required
            />
          </div>
          <CardButtons>
            <button
              type="submit"
              disabled={accountBusy || !currentPassword || !newPassword || !confirmNewPassword}
              className={buttonPrimary}
            >
              {accountBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Change password
            </button>
          </CardButtons>
        </form>
      </SettingsCard>

      <TwoFactorPanel
        onMessage={(msg) => {
          setError(null);
          setNotice(msg);
        }}
        onError={(err) => {
          setNotice(null);
          setError(err);
        }}
        onRetry={() => setError(null)}
      />

      <SettingsCard
        title="Signed-in devices"
        description="Lost a device, or signed in somewhere you do not trust? Sign out everywhere at once, including here."
        action={
          <button
            type="button"
            disabled={accountBusy}
            onClick={() => void handleLogoutAll()}
            className={buttonSecondary}
          >
            Sign out all devices
          </button>
        }
      />

      <SettingsCard
        title="If you forget your password"
        description="Run this on your server’s command line (SSH, or the console on your hosting provider’s website). It lets you choose a new one."
      >
        <CopyBox text={RESET_PASSWORD_CMD} label="Copy command" />
      </SettingsCard>
    </div>
  );
}
