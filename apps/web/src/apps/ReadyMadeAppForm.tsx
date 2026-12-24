import { type ReactNode, useEffect, useState } from "react";
import { ApiHttpError, type AppRecord, type DeploymentRecord } from "../api";
import { LoadFailed } from "../components/LoadFailed";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { errorMessage } from "../errors";
import { useServerScope } from "../server/ServerScope";
import { pickUnusedSlug } from "./app-slugs";
import {
  EMPTY_DRAFT,
  type ReadyMadeApp,
  type ReadyMadeDraft,
  describeNeeds,
  readDraft,
} from "./ready-made";

/** "New app", third choice: pick a well-known app from a short list. */
export function ReadyMadeAppForm({
  header,
  draft,
  setDraft,
  apps,
  appsBaseDomain,
  onClose,
  onLaunched,
  setError,
  setNotice,
}: {
  header: ReactNode;
  /** Kept by the form around this one, so switching the source loses nothing. */
  draft: ReadyMadeDraft;
  setDraft: (draft: ReadyMadeDraft) => void;
  apps: AppRecord[];
  appsBaseDomain: string | null;
  onClose: () => void;
  onLaunched: (deployment: DeploymentRecord | null) => void;
  setError: (message: string | null) => void;
  setNotice: (message: string | null) => void;
}) {
  const { api, server } = useServerScope();
  const [shelf, setShelf] = useState<ReadyMadeApp[] | null>(null);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [launching, setLaunching] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoadProblem(null);
    api
      .listReadyMadeApps(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setShelf(list);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLoadProblem(
          err instanceof ApiHttpError && err.status === 404
            ? `${server.name} runs an older VPSAgent without ready-made apps. Update VPSAgent on that server first, under Settings, then Updates.`
            : errorMessage(err, "Could not load the ready-made apps."),
        );
      });
    return () => controller.abort();
  }, [api, server.name, attempt]);

  const selected = shelf?.find((item) => item.id === draft.template) ?? null;
  const mustStartPrivate = selected?.startsPrivate === true;

  const change = (fields: Partial<ReadyMadeDraft>) => setDraft({ ...draft, ...fields });
  const choose = (app: ReadyMadeApp) =>
    change({
      template: app.id,
      ...(draft.typed.name ? {} : { name: app.name }),
      ...(draft.typed.slug ? {} : { slug: pickUnusedSlug(app.id, null, apps) }),
      ...(app.startsPrivate ? { noDomain: true, domain: "" } : { noDomain: false }),
    });

  const launch = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const read = readDraft(draft, appsBaseDomain);
    if ("problem" in read) {
      setError(read.problem);
      return;
    }
    setLaunching(true);
    try {
      const { deployment } = await api.launchReadyMadeApp(read.launch);
      setDraft(EMPTY_DRAFT);
      onLaunched(deployment ?? null);
    } catch (err) {
      setError(errorMessage(err, "Could not launch app."));
    } finally {
      setLaunching(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void launch(e)}
      className="surface-panel max-w-[860px] space-y-6 p-5 sm:p-6"
    >
      {header}
      <div id="app-source" role="tabpanel" aria-label="Where the app comes from" className="space-y-4">
        <p className="text-[14px] text-muted">
          Well-known open-source apps, already set up safely. Passwords are made up for you, and
          the data stays on your server.
        </p>
        {loadProblem ? (
          <LoadFailed onRetry={() => setAttempt((n) => n + 1)}>{loadProblem}</LoadFailed>
        ) : !shelf ? (
          <div aria-busy="true" aria-label="Loading" className="h-52 rounded-[10px] skeleton-bar" />
        ) : (
          <fieldset className="grid gap-3 md:grid-cols-2">
            <legend className="sr-only">Which app?</legend>
            {shelf.map((app) => (
              <label key={app.id} className="choice-card">
                <input
                  type="radio"
                  name="ready-made-app"
                  value={app.id}
                  checked={draft.template === app.id}
                  onChange={() => choose(app)}
                  required
                />
                <span className="min-w-0">
                  <span className="block text-[15px] font-medium text-fg">{app.name}</span>
                  <span className="mt-0.5 block text-[14px] text-fg-2">{app.summary}</span>
                  <span className="mt-1.5 block text-[13px] text-muted">
                    {describeNeeds(app)} Version {app.version}, licence {app.licence}.{" "}
                    <a href={app.homepage} target="_blank" rel="noreferrer" className="link">
                      Website
                    </a>
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div>
          <label htmlFor="ready-made-name" className="field-label">
            Name
          </label>
          <input
            id="ready-made-name"
            type="text"
            value={draft.name}
            onChange={(e) =>
              change({ name: e.target.value, typed: { ...draft.typed, name: true } })
            }
            maxLength={100}
            required
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
          />
        </div>
        <div>
          <label htmlFor="ready-made-slug" className="field-label">
            Short name (small letters and hyphens)
          </label>
          <input
            id="ready-made-slug"
            type="text"
            value={draft.slug}
            onChange={(e) =>
              change({ slug: e.target.value, typed: { ...draft.typed, slug: true } })
            }
            required
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm font-mono"
          />
        </div>
        <div className="md:col-span-2">
          <label htmlFor="ready-made-address" className="field-label">
            Web address{" "}
            {appsBaseDomain && !draft.noDomain && (
              <span className="text-ok">
                (auto: {draft.slug || "your-app"}.{appsBaseDomain})
              </span>
            )}
          </label>
          <input
            id="ready-made-address"
            type="text"
            value={mustStartPrivate ? "" : draft.domain}
            disabled={draft.noDomain || mustStartPrivate}
            onChange={(e) => change({ domain: e.target.value })}
            placeholder={
              mustStartPrivate
                ? "Connect on the Address page after install"
                : appsBaseDomain
                  ? `${draft.slug || "my-app"}.${appsBaseDomain}`
                  : "app.yourdomain.com"
            }
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm disabled:opacity-45"
          />
          {mustStartPrivate ? (
            <p className="mt-2 text-[13px] text-muted">
              Starts private so nobody else can claim the admin account while it installs. Connect a
              web address on its Address page when you are ready to open it right away.
            </p>
          ) : (
            <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-[13px] text-muted">
              <input
                type="checkbox"
                checked={draft.noDomain}
                onChange={(e) => change({ noDomain: e.target.checked })}
                className="tick"
              />
              Give it an address later. Until then nobody can open it.
            </label>
          )}
        </div>
      </div>

      <div className="flex justify-end gap-2.5 pt-1">
        <button type="button" onClick={onClose} className={buttonSecondary}>
          Cancel
        </button>
        <button type="submit" disabled={launching || !shelf} className={buttonPrimary}>
          {launching ? "Starting…" : "Launch app"}
        </button>
      </div>
    </form>
  );
}
