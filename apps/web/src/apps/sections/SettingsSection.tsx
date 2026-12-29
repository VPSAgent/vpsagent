import { useEffect, useState } from "react";
import type {
  AppRecord,
  CompanionService,
  GitCredentialRecord,
  HostGpuSupport,
} from "../../api";
import { Loader2 } from "../../components/Icons";
import { buttonPrimary, buttonSecondary } from "../../components/PageHeader";
import { errorMessage } from "../../errors";
import { useApi } from "../../server/ServerScope";
import { gpuControlState } from "../gpu";
import { isReadyMade } from "../ready-made";
import type { SectionProps } from "../types";

function toForm(app: AppRecord) {
  return {
    name: app.name,
    cpuLimit: app.cpuLimit,
    memoryMb: String(app.memoryLimitMb),
    port: String(app.internalPort),
    probeHttp: app.probeHttp ?? true,
    probePath: app.probePath ?? "/",
    image: app.image ?? "",
    branch: app.gitBranch ?? "",
    dockerfile: app.dockerfilePath || "auto",
    gitCredentialId: app.gitCredentialId ?? "",
    postgres: app.companions.some((c) => c.type === "postgres"),
    redis: app.companions.some((c) => c.type === "redis"),
    gpu: Boolean(app.runtimeOptions?.gpu),
  };
}

type SettingsForm = ReturnType<typeof toForm>;

export function SettingsSection({
  app,
  gpu,
  gitCredentials,
  busy,
  onRebuild,
  onRefresh,
  setError,
  setNotice,
}: SectionProps & {
  app: AppRecord;
  gpu?: HostGpuSupport | null;
  gitCredentials: GitCredentialRecord[];
  busy: boolean;
  onRebuild: () => Promise<void>;
}) {
  const api = useApi();
  const [form, setForm] = useState<SettingsForm>(() => toForm(app));
  const [saving, setSaving] = useState(false);
  // Version, port and database belong to the ready-made app; the server refuses changes.
  const fixed = isReadyMade(app);
  const currentGpu = Boolean(app.runtimeOptions?.gpu);
  const [gpuEdited, setGpuEdited] = useState(false);
  const gpuState = gpuControlState(gpu, currentGpu);
  const [needsRebuildBanner, setNeedsRebuildBanner] = useState(false);
  const change = (fields: Partial<SettingsForm>) =>
    setForm((prev) => ({ ...prev, ...fields }));

  useEffect(() => {
    if (!gpuEdited) {
      setForm((prev) => (prev.gpu === currentGpu ? prev : { ...prev, gpu: currentGpu }));
    }
  }, [currentGpu, gpuEdited]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedMem = Number.parseInt(form.memoryMb, 10);
    const parsedPort = Number.parseInt(form.port, 10);
    if (!Number.isFinite(parsedMem) || parsedMem < 64) {
      setError("Memory limit must be at least 64 MB.");
      return;
    }
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError("Port inside the app must be between 1 and 65535.");
      return;
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    setNeedsRebuildBanner(false);
    try {
      const companions: CompanionService[] = [];
      if (form.postgres) {
        companions.push(
          app.companions.find((c) => c.type === "postgres") ?? {
            type: "postgres",
          },
        );
      }
      if (form.redis) {
        companions.push(
          app.companions.find((c) => c.type === "redis") ?? { type: "redis" },
        );
      }

      const res = await api.updateAppSettings(app.slug, {
        name: form.name.trim() || app.name,
        cpuLimit: form.cpuLimit.trim(),
        memoryLimitMb: parsedMem,
        internalPort: parsedPort,
        probeHttp: form.probeHttp,
        probePath: form.probePath.trim() || "/",
        companions,
        ...(gpuEdited && form.gpu !== currentGpu ? { gpu: form.gpu } : {}),
        ...(app.sourceType === "image"
          ? { image: form.image.trim() }
          : {
              gitBranch: form.branch.trim() || null,
              dockerfilePath: form.dockerfile.trim() || "auto",
              gitCredentialId: form.gitCredentialId || null,
            }),
      });
      setForm(toForm(res.app));
      setGpuEdited(false);
      setNeedsRebuildBanner(res.needsRebuild);
      setNotice(
        res.needsRebuild && res.needsStart
          ? "Saved. Click Rebuild to use the new settings, or Start to run the app as it was built before."
          : res.needsRebuild
            ? "Saved. Click Rebuild to use the new settings."
            : res.needsStart
              ? "Saved. The app is not running; click Start to use the new settings."
              : "Saved.",
      );
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not save app settings."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {needsRebuildBanner && (
        <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-[13px] text-warn flex flex-wrap items-center justify-between gap-3">
          <span>
            Saved. Build the app again to use the new settings.
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setNeedsRebuildBanner(false);
              void onRebuild();
            }}
            className={buttonSecondary}
          >
            Rebuild now
          </button>
        </div>
      )}

      <form
        onSubmit={(e) => void save(e)}
        className="surface-panel p-5 sm:p-6 space-y-4"
      >
        <div>
          <h2 className="section-title">
            App settings
          </h2>
          <p className="text-[13px] text-muted mt-0.5">
            Change how much the app may use, or add a database. Its data and passwords stay.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="app-display-name" className="field-label">
              Display name
            </label>
            <input id="app-display-name"
              type="text"
              value={form.name}
              onChange={(e) => change({ name: e.target.value })}
              required
              className="field-input w-full rounded-lg px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label htmlFor="app-port-inside-the" className="field-label">
              Port inside the app
            </label>
            <input id="app-port-inside-the"
              type="number"
              min={1}
              max={65535}
              value={form.port}
              disabled={fixed}
              onChange={(e) => change({ port: e.target.value })}
              required
              className="field-input w-full rounded-lg px-3 py-2 text-sm tabular-nums disabled:opacity-45"
            />
          </div>
          <div>
            <label htmlFor="app-processor-limit-one" className="field-label">
              Processor limit (1 = one full core)
            </label>
            <input id="app-processor-limit-one"
              type="text"
              value={form.cpuLimit}
              onChange={(e) => change({ cpuLimit: e.target.value })}
              placeholder="0.5"
              required
              className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
            />
          </div>
          <div>
            <label htmlFor="app-memory-limit-mb" className="field-label">
              Memory limit (MB)
            </label>
            <input id="app-memory-limit-mb"
              type="number"
              min={64}
              max={131072}
              value={form.memoryMb}
              onChange={(e) => change({ memoryMb: e.target.value })}
              required
              className="field-input w-full rounded-lg px-3 py-2 text-sm tabular-nums"
            />
          </div>
        </div>

        {app.sourceType === "git" ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="app-branch-on-github" className="field-label">
                Branch on GitHub
              </label>
              <input id="app-branch-on-github"
                type="text"
                value={form.branch}
                onChange={(e) => change({ branch: e.target.value })}
                placeholder="main"
                className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
              />
            </div>
            <div>
              <label htmlFor="app-dockerfile-the-build" className="field-label">
                Dockerfile, the build recipe (“auto” finds it)
              </label>
              <input id="app-dockerfile-the-build"
                type="text"
                value={form.dockerfile}
                onChange={(e) => change({ dockerfile: e.target.value })}
                placeholder="auto"
                className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
              />
            </div>
            {gitCredentials.length > 0 && (
              <div className="sm:col-span-2">
                <label htmlFor="app-github-token" className="field-label">
                  GitHub token
                </label>
                <select id="app-github-token"
                  value={form.gitCredentialId}
                  onChange={(e) =>
                    change({ gitCredentialId: e.target.value })
                  }
                  className="field-input w-full rounded-lg px-3 py-2 text-sm"
                >
                  <option value="">
                    Choose automatically
                  </option>
                  {gitCredentials.map((cred) => (
                    <option key={cred.id} value={cred.id}>
                      {cred.label}
                      {cred.accountLogin
                        ? ` (@${cred.accountLogin})`
                        : ""}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        ) : fixed ? (
          <p className="text-[13px] text-muted">
            The version, port and database of a ready-made app are fixed. You find updates
            under “First steps”.
          </p>
        ) : (
          <div>
            <label htmlFor="app-docker-image" className="field-label">
              Docker image
            </label>
            <input id="app-docker-image"
              type="text"
              value={form.image}
              onChange={(e) => change({ image: e.target.value })}
              required
              className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
            />
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-end">
          <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer py-2">
            <input
              type="checkbox"
              checked={form.probeHttp}
              onChange={(e) => change({ probeHttp: e.target.checked })}
              className="tick"
            />
            Check regularly that the app answers
          </label>
          <div>
            <label htmlFor="app-page-to-check" className="field-label">
              Page to check
            </label>
            <input id="app-page-to-check"
              type="text"
              value={form.probePath}
              disabled={!form.probeHttp}
              onChange={(e) => change({ probePath: e.target.value })}
              placeholder="/"
              className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono disabled:opacity-45"
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-6 pt-1">
          <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer">
            <input
              type="checkbox"
              checked={form.postgres}
              disabled={fixed}
              onChange={(e) => change({ postgres: e.target.checked })}
              className="tick"
            />
            Database (Postgres)
          </label>
          <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer">
            <input
              type="checkbox"
              checked={form.redis}
              disabled={fixed}
              onChange={(e) => change({ redis: e.target.checked })}
              className="tick"
            />
            Fast temporary storage (Redis)
          </label>
        </div>

        {gpuState.kind === "ready" && (
          <div className="rounded-lg border border-line bg-canvas px-4 py-3 space-y-1">
            <label className="inline-flex items-center gap-2 text-sm text-fg cursor-pointer">
              <input
                type="checkbox"
                checked={form.gpu}
                onChange={(e) => {
                  setGpuEdited(true);
                  change({ gpu: e.target.checked });
                }}
                className="tick"
              />
              Use the server’s NVIDIA graphics card ({gpuState.label})
            </label>
            <p className="text-[12px] text-muted pl-6">
              Gives this app CUDA compute, nvidia-smi, and hardware video encoding (NVENC)
              while keeping all container locks. Saving restarts the app if it is running.
            </p>
          </div>
        )}

        {gpuState.kind === "enabled-unavailable" && (
          <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 space-y-1">
            <label className="inline-flex items-center gap-2 text-sm text-fg cursor-pointer">
              <input
                type="checkbox"
                checked={form.gpu}
                onChange={(e) => {
                  setGpuEdited(true);
                  change({ gpu: e.target.checked });
                }}
                className="tick"
              />
              Use the server’s NVIDIA graphics card (GPU)
            </label>
            <p className="text-[12px] text-warn pl-6">{gpuState.reason}</p>
          </div>
        )}

        {gpuState.kind === "needs-toolkit" && (
          <p className="text-[12px] text-muted">{gpuState.reason}</p>
        )}

        <div className="flex justify-end pt-1">
          <button
            type="submit"
            disabled={saving}
            className={buttonPrimary}
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : null}
            {saving ? "Saving…" : "Save settings"}
          </button>
        </div>
      </form>
    </>
  );
}
