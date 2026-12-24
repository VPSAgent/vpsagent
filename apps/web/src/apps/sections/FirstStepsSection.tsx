import { useCallback, useEffect, useState } from "react";
import { ApiHttpError, type AppRecord, type DeploymentRecord } from "../../api";
import { useConfirm } from "../../components/ConfirmDialog";
import { CopyBox } from "../../components/CopyBox";
import { LoadFailed } from "../../components/LoadFailed";
import { buttonPrimary, buttonSecondary } from "../../components/PageHeader";
import { errorMessage } from "../../errors";
import { ActionGate, useServerScope } from "../../server/ServerScope";
import type { FirstSteps } from "../ready-made";
import type { SectionProps } from "../types";

/** What to do after launching a ready-made app, its first password, and its updates. */
export function FirstStepsSection({
  app,
  busy,
  onUpdateStarted,
  setError,
  setNotice,
}: Omit<SectionProps, "onRefresh"> & {
  app: AppRecord;
  busy: boolean;
  onUpdateStarted: (deployment: DeploymentRecord) => void;
}) {
  const { api } = useServerScope();
  const [page, setPage] = useState<FirstSteps | null>(null);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // The steps name the address, and the version changes with an update.
  useEffect(() => {
    const controller = new AbortController();
    setLoadProblem(null);
    api
      .getFirstSteps(app.slug, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setPage(res);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setLoadProblem(errorMessage(err, "Could not load the first steps."));
        }
      });
    return () => controller.abort();
  }, [api, app.slug, app.domain, app.image, app.status, attempt]);

  if (loadProblem) {
    return <LoadFailed onRetry={() => setAttempt((n) => n + 1)}>{loadProblem}</LoadFailed>;
  }
  if (!page) {
    return <div aria-busy="true" aria-label="Loading" className="h-52 rounded-[12px] skeleton-bar" />;
  }
  return (
    <div className="space-y-6">
      <section className="surface-panel space-y-4 p-5 sm:p-6">
        <div>
          <h2 className="section-title">First steps with {page.name}</h2>
          <p className="mt-1 text-[14px] text-muted">
            {page.summary}{" "}
            <a href={page.homepage} target="_blank" rel="noreferrer" className="link">
              Website
            </a>
          </p>
        </div>
        <ol className="space-y-3">
          {page.steps.map((step, index) => (
            <li key={step} className="flex gap-3 text-[15px] leading-relaxed text-fg-2">
              <span
                aria-hidden="true"
                className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-fill text-[13px] font-medium text-fg"
              >
                {index + 1}
              </span>
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <StepText text={step} domain={app.domain} />
              </span>
            </li>
          ))}
        </ol>
        {page.passwordLabel && (
          <FirstPassword slug={app.slug} label={page.passwordLabel} setError={setError} />
        )}
      </section>
      <UpdatePanel
        app={app}
        page={page}
        busy={busy}
        onUpdateStarted={onUpdateStarted}
        setError={setError}
        setNotice={setNotice}
      />
    </div>
  );
}

/** Makes the app's own address in a step clickable. Other links stay plain text. */
function StepText({ text, domain }: { text: string; domain: string | null }) {
  const address = domain && `https://${domain}`;
  if (!address) return text;
  return text.split(new RegExp(`(${address.replaceAll(".", "\\.")}(?:/admin)?)`)).map((part, i) =>
    part.startsWith(address) ? (
      <a key={i} href={part} target="_blank" rel="noreferrer" className="link text-fg">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

/** Shown on request only, and gone again when the page is left. */
function FirstPassword({
  slug,
  label,
  setError,
}: {
  slug: string;
  label: string;
  setError: (message: string | null) => void;
}) {
  const { api, reachable } = useServerScope();
  const [password, setPassword] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const show = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setPassword((await api.showFirstPassword(slug)).password);
    } catch (err) {
      setError(errorMessage(err, "Could not show the password."));
    } finally {
      setLoading(false);
    }
  }, [api, setError, slug]);

  return (
    <div className="space-y-2.5 rounded-lg border border-line-strong bg-surface-2 p-4">
      <h3 className="text-[14px] font-medium text-fg">{label}</h3>
      <p className="text-[13px] text-muted">
        Your server made it up. Only you can see it: it is never shown to an AI.
      </p>
      {password ? (
        <>
          <CopyBox text={password} label="Copy password" />
          <button type="button" onClick={() => setPassword(null)} className={buttonSecondary}>
            Hide
          </button>
        </>
      ) : (
        <button
          type="button"
          disabled={loading || !reachable}
          onClick={() => void show()}
          className={buttonPrimary}
        >
          {loading ? "Loading…" : "Show password"}
        </button>
      )}
    </div>
  );
}

function UpdatePanel({
  app,
  page,
  busy,
  onUpdateStarted,
  setError,
  setNotice,
}: {
  app: AppRecord;
  page: FirstSteps;
  busy: boolean;
  onUpdateStarted: (deployment: DeploymentRecord) => void;
  setError: (message: string | null) => void;
  setNotice: (message: string | null) => void;
}) {
  const { api } = useServerScope();
  const confirm = useConfirm();
  const [saveFirst, setSaveFirst] = useState(true);
  const [step, setStep] = useState<"saving" | "starting" | null>(null);
  const installed = page.installedVersion ?? "an unknown version";
  const big = page.update === "major";

  const update = async () => {
    const ok = await confirm({
      title: `Update ${app.name} to ${page.offeredVersion}?`,
      message: big
        ? `This is a big step from ${installed}. Read what changed on the app's website first. Your data stays, but the new version may convert it so that the old one can no longer read it.`
        : "Your data, settings and passwords stay. The app is away for a moment while it restarts.",
      confirmLabel: "Update",
    });
    if (!ok) return;
    setError(null);
    setNotice(null);
    try {
      if (saveFirst) {
        setStep("saving");
        const started = await api.createAppRecoveryPoint(app.slug, { async: true });
        if (started.job) {
          let current = started.job;
          while (current.status === "running") {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            try {
              const polled = await api.getAppBackupJob(app.slug, current.id);
              current = polled.job;
            } catch (pollErr) {
              if (pollErr instanceof ApiHttpError && pollErr.status === 404) {
                throw new Error(
                  "The backup was interrupted (VPSAgent may have restarted). Check Settings, then Backups, and try again.",
                );
              }
              throw pollErr;
            }
          }
          if (current.status !== "succeeded") {
            throw new Error(current.message || "The backup did not finish.");
          }
        }
      }
    } catch (err) {
      setStep(null);
      setError(
        `Nothing was updated, because no recovery point could be saved: ${errorMessage(
          err,
          "unknown reason.",
        )} You can set up the storage under Settings, then Backups, or untick the box to update without one.`,
      );
      return;
    }
    try {
      setStep("starting");
      const { deployment } = await api.launchReadyMadeApp({
        template: app.runtimeOptions!.template!,
        slug: app.slug,
        ...(big ? { allowMajorUpdate: true } : {}),
      });
      if (deployment) onUpdateStarted(deployment);
    } catch (err) {
      setError(errorMessage(err, "Could not start the update."));
    } finally {
      setStep(null);
    }
  };

  return (
    <section className="surface-panel space-y-3 p-5 sm:p-6">
      <h2 className="section-title">Version</h2>
      {page.update === "none" || page.update === "newer" ? (
        <p className="text-[14px] text-muted">
          {page.update === "none"
            ? `${page.name} ${installed} is the version this VPSAgent offers. Newer ones come with updates of VPSAgent, and are only installed when you say so here.`
            : `This app runs ${page.name} ${installed}, which is newer than the ${page.offeredVersion} this VPSAgent offers. Update VPSAgent to manage its version again.`}
        </p>
      ) : (
        <>
          <p className="text-[14px] text-fg-2">
            {page.name} {page.offeredVersion} is available. This app runs {installed}.
          </p>
          {big && (
            <p className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-[14px] text-warn">
              This is a big step to a new main version. Read what changed on{" "}
              <a href={page.homepage} target="_blank" rel="noreferrer" className="link">
                the app's website
              </a>{" "}
              before you update.
            </p>
          )}
          <ActionGate>
            <label className="flex cursor-pointer items-center gap-2 text-[14px] text-fg-2">
              <input
                type="checkbox"
                checked={saveFirst}
                onChange={(e) => setSaveFirst(e.target.checked)}
                className="tick"
              />
              Save a recovery point first, so you can go back with all your data
            </label>
            <button
              type="button"
              disabled={busy || step !== null || app.status === "building" || app.status === "provisioning"}
              onClick={() => void update()}
              className={`mt-3 ${buttonPrimary}`}
            >
              {step === "saving"
                ? "Saving a recovery point…"
                : step === "starting"
                  ? "Starting…"
                  : `Update to ${page.offeredVersion}`}
            </button>
          </ActionGate>
        </>
      )}
    </section>
  );
}
