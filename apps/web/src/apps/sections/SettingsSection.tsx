import { useState } from "react";
import type { AppRecord, CompanionService, GitCredentialRecord } from "../../api";
import { Loader2 } from "../../components/Icons";
import { buttonPrimary } from "../../components/PageHeader";
import { errorMessage } from "../../errors";
import { useApi } from "../../server/ServerScope";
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
  };
}

type SettingsForm = ReturnType<typeof toForm>;

export function SettingsSection({
  app,
  gitCredentials,
  busy,
  onRebuild,
  onRefresh,
  setError,
  setNotice,
}: SectionProps & {
  app: AppRecord;
  gitCredentials: GitCredentialRecord[];
  busy: boolean;
  onRebuild: () => Promise<void>;
}) {
  const api = useApi();
  const [form, setForm] = useState<SettingsForm>(() => toForm(app));
  const [saving, setSaving] = useState(false);
  const [needsRebuildBanner, setNeedsRebuildBanner] = useState(false);
  const change = (fields: Partial<SettingsForm>) =>
    setForm((prev) => ({ ...prev, ...fields }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedMem = Number.parseInt(form.memoryMb, 10);
    const parsedPort = Number.parseInt(form.port, 10);
    if (!Number.isFinite(parsedMem) || parsedMem < 64) {
      setError("Memory limit must be at least 64 MB.");
      return;
    }
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError("Internal port must be between 1 and 65535.");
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
        ...(app.sourceType === "image"
          ? { image: form.image.trim() }
          : {
              gitBranch: form.branch.trim() || null,
              dockerfilePath: form.dockerfile.trim() || "auto",
              gitCredentialId: form.gitCredentialId || null,
            }),
      });
      setForm(toForm(res.app));
      setNeedsRebuildBanner(res.needsRebuild);
      setNotice(
        res.needsRebuild && res.needsStart
          ? `Saved settings for "${res.app.name}". Click Rebuild to apply your new Git branch or Dockerfile, or Start to launch with the updated settings.`
          : res.needsRebuild
            ? `Saved settings for "${res.app.name}". Click Rebuild to apply your new Git branch or Dockerfile.`
            : res.needsStart
              ? `Saved settings for "${res.app.name}". Your app is currently not running — click Start to apply the updated settings.`
              : `Saved settings for "${res.app.name}".`,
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
        <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-xs text-warn flex flex-wrap items-center justify-between gap-3">
          <span>
            Settings saved. Your Git branch, Dockerfile, or token changed — rebuild to apply it to the running app.
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setNeedsRebuildBanner(false);
              void onRebuild();
            }}
            className="btn-press rounded-md bg-warn px-3 py-1.5 text-xs font-medium text-on-warn hover:opacity-90 cursor-pointer"
          >
            Rebuild now
          </button>
        </div>
      )}

      <form
        onSubmit={(e) => void save(e)}
        className="surface-panel rounded-xl p-5 space-y-4"
      >
        <div>
          <h2 className="text-sm font-medium text-fg">
            App settings
          </h2>
          <p className="text-xs text-muted mt-0.5">
            Resize CPU/RAM, update the port or health check, or attach Postgres/Redis without losing existing data or passwords.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Display name
            </label>
            <input
              type="text"
              value={form.name}
              onChange={(e) => change({ name: e.target.value })}
              required
              className="field-input w-full rounded-lg px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Internal port
            </label>
            <input
              type="number"
              min={1}
              max={65535}
              value={form.port}
              onChange={(e) => change({ port: e.target.value })}
              required
              className="field-input w-full rounded-lg px-3 py-2 text-sm tabular-nums"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              CPU limit (cores)
            </label>
            <input
              type="text"
              value={form.cpuLimit}
              onChange={(e) => change({ cpuLimit: e.target.value })}
              placeholder="0.5"
              required
              className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Memory limit (MB)
            </label>
            <input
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
              <label className="block text-xs font-medium text-muted mb-1.5">
                Git branch
              </label>
              <input
                type="text"
                value={form.branch}
                onChange={(e) => change({ branch: e.target.value })}
                placeholder="main"
                className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-muted mb-1.5">
                Dockerfile path
              </label>
              <input
                type="text"
                value={form.dockerfile}
                onChange={(e) => change({ dockerfile: e.target.value })}
                placeholder="auto"
                className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
              />
            </div>
            {gitCredentials.length > 0 && (
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-muted mb-1.5">
                  GitHub access token
                </label>
                <select
                  value={form.gitCredentialId}
                  onChange={(e) =>
                    change({ gitCredentialId: e.target.value })
                  }
                  className="field-input w-full rounded-lg px-3 py-2 text-sm"
                >
                  <option value="">
                    Auto (public or default token)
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
        ) : (
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Docker image
            </label>
            <input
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
              className="rounded border-line-strong bg-canvas accent-fg"
            />
            Enable HTTP health check
          </label>
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Health check path
            </label>
            <input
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
              onChange={(e) => change({ postgres: e.target.checked })}
              className="rounded border-line-strong bg-canvas accent-fg"
            />
            Private Postgres database
          </label>
          <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer">
            <input
              type="checkbox"
              checked={form.redis}
              onChange={(e) => change({ redis: e.target.checked })}
              className="rounded border-line-strong bg-canvas accent-fg"
            />
            Private Redis cache
          </label>
        </div>

        <div className="flex justify-end pt-1">
          <button
            type="submit"
            disabled={saving}
            className={buttonPrimary}
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : null}
            {saving ? "Saving..." : "Save settings"}
          </button>
        </div>
      </form>
    </>
  );
}
