import { useState } from "react";
import type { AppRecord } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { CopyBox } from "../components/CopyBox";
import { LoadFailed } from "../components/LoadFailed";
import { Notice } from "../components/Notice";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import { DEFAULT_VISITOR, PASSWORD_LENGTH, suggestPassword } from "./app-password";
import type { SectionProps } from "./types";
import type { AppAccessState } from "./useAppAccess";

/** Lets the owner ask visitors for a password before they see anything of the app. */
export function AppPasswordSection({
  app,
  access: { access, problem, reload },
  onRefresh,
  setError,
  setNotice,
}: SectionProps & { app: AppRecord; access: AppAccessState }) {
  const { api, nav } = useServerScope();
  const confirm = useConfirm();
  /** What is being typed, or null while the form is closed. */
  const [form, setForm] = useState<{ user: string; password: string } | null>(null);
  /** Shown once after saving. It only lives on this page. */
  const [toShare, setToShare] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const change = async (fallback: string, task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await task();
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      setBusy(false);
    }
    // Also after an error: part of the change may have happened.
    reload();
    await onRefresh();
  };

  const save = (login: { user: string; password: string }) =>
    change("The password could not be saved.", async () => {
      const { app: saved } = await api.setAppPassword(app.slug, login);
      setForm(null);
      setToShare(
        [
          ...(saved.domain ? [`https://${saved.domain}`] : []),
          `User name: ${login.user.trim()}`,
          `Password: ${login.password}`,
        ].join("\n"),
      );
      setNotice(`Saved. Visitors of ${app.slug} now need the password.`);
    });

  const turnOff = async () => {
    const ok = await confirm({
      title: `Open "${app.name}" to everyone?`,
      message:
        "Anyone who knows the address can then use the app without a password. This also counts for its previews.",
      confirmLabel: "Turn off password",
      danger: true,
    });
    if (!ok) return;
    await change("The password could not be turned off.", async () => {
      await api.removeAppPassword(app.slug);
      setForm(null);
      setToShare(null);
      setNotice(`${app.slug} is open to everyone again.`);
    });
  };

  const openForm = () => {
    setToShare(null);
    setForm({ user: access?.password.user ?? DEFAULT_VISITOR, password: "" });
  };

  const renderBody = () => {
    if (app.passwordProtected === undefined) {
      return (
        <p className="text-[13px] text-muted">
          Update VPSAgent on this server to protect an app with a password.
        </p>
      );
    }
    if (problem) return <LoadFailed onRetry={reload}>{problem}</LoadFailed>;
    if (!access) return <div className="h-10 w-full rounded-lg skeleton-bar" aria-busy="true" />;

    const { state, user, fromApp } = access.password;
    if (state === "unavailable") {
      return (
        <p className="text-[13px] text-muted">
          VPSAgent on this server must finish its update before an app can have a password. See
          Settings → Updates.
        </p>
      );
    }
    if (fromApp) {
      return (
        <div className="space-y-3 text-[13px] text-muted">
          <p>This preview always asks for the same password as its main app.</p>
          <button
            type="button"
            onClick={() => nav.openApp(fromApp, "domain")}
            className={buttonSecondary}
          >
            Open the main app
          </button>
        </div>
      );
    }
    if (form) return renderForm(form);

    return (
      <div className="space-y-3.5">
        {state === "off" && (
          <p className="text-[13px] text-muted">
            Anyone who knows the address can open this app. With a password, visitors must sign in
            before they see anything, on every address of the app and on its previews.
          </p>
        )}
        {state === "on" && (
          <p className="text-[13px] text-muted">
            Visitors sign in with the user name{" "}
            <strong className="font-medium text-fg break-all">{user}</strong> and the password you
            chose. The password is not kept anywhere where it can be read again. If it is lost, set
            a new one.
          </p>
        )}
        {state === "missing" && (
          <Notice tone="bad" size="sm">
            This server no longer has the password of this app, for example after a restore. The app
            is not published again until you set a new password, or turn the password off and make
            the app public.
          </Notice>
        )}
        {toShare && (
          <div className="space-y-2.5">
            <p className="text-[13px] text-warn">
              Save this now or send it to your visitors. It is shown only once.
            </p>
            <CopyBox text={toShare} />
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={openForm} className={buttonSecondary}>
            {state === "off" ? "Turn on password" : "Set a new password"}
          </button>
          {state !== "off" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void turnOff()}
              className={`${buttonGhost} hover:text-bad`}
            >
              Turn off
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderForm = (login: { user: string; password: string }) => (
    <form
      className="space-y-4"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        void save(login);
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="User name"
          value={login.user}
          onChange={(user) => setForm({ ...login, user })}
          required
          maxLength={64}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        <TextField
          label="Password"
          hint={`At least ${PASSWORD_LENGTH.min} characters, without accents.`}
          value={login.password}
          onChange={(password) => setForm({ ...login, password })}
          required
          minLength={PASSWORD_LENGTH.min}
          maxLength={PASSWORD_LENGTH.max}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          mono
        />
      </div>
      <button
        type="button"
        onClick={() => setForm({ ...login, password: suggestPassword() })}
        className={buttonSecondary}
      >
        Suggest a password
      </button>
      <div className="space-y-2 text-[13px] text-muted">
        <p>
          <strong className="font-medium text-fg">What visitors see:</strong> the browser opens a
          small window that asks for the user name and the password. After that, the app works as
          usual until the browser is closed.
        </p>
        <p>
          <strong className="font-medium text-fg">What stops working:</strong> everything that
          opens this app without a person at a browser. That includes phone apps, payment services
          and other websites that send it messages (webhooks). Apps that use the “Authorization”
          header (a sign-in hidden in each request) for their own sign-in do not work with this
          password either.
        </p>
        <p>
          Nothing stops strangers from trying many passwords, so use a long one that you use
          nowhere else.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={buttonPrimary}>
          {access?.password.state === "on" ? "Save new password" : "Turn on password"}
        </button>
        <button type="button" disabled={busy} onClick={() => setForm(null)} className={buttonGhost}>
          Cancel
        </button>
      </div>
    </form>
  );

  const confirmedState = !problem ? access?.password.state : undefined;
  const showBadge =
    app.passwordProtected !== undefined &&
    (confirmedState === "on" || confirmedState === "off");
  const isOn = confirmedState === "on";
  return (
    <section className="space-y-3 border-t border-line pt-6">
      <div className="flex items-center gap-2">
        <h2 className="section-title">Password for visitors</h2>
        {showBadge && (
          <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[12px] font-medium ${
              isOn ? "bg-ok-soft text-ok" : "bg-fill text-muted"
            }`}
          >
            {isOn ? "On" : "Off"}
          </span>
        )}
      </div>
      {renderBody()}
    </section>
  );
}
