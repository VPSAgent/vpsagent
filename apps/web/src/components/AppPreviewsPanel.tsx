import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Loader2 } from "./Icons";
import type { AppRecord } from "../api";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";
import { useConfirm } from "./ConfirmDialog";
import { AppStatus } from "./AppStatus";
import { buttonPrimary, buttonSecondary } from "./PageHeader";

interface AppPreviewsPanelProps {
  parentApp: AppRecord;
  appsBaseDomain: string | null;
  onRefreshApps: () => Promise<void>;
  onOpenApp: (slug: string, domain: string | null) => void;
  onMessage?: (msg: string) => void;
  onError?: (err: string) => void;
}

function formatTimeRemaining(iso: string | null | undefined): string {
  if (!iso) return "No expiry";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return "Unknown";
  if (ms <= 0) return "Expired (cleaning up soon)";
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes < 60) return `Expires in ${totalMinutes}m`;
  const hours = Math.ceil(totalMinutes / 60);
  if (hours < 24) return `Expires in ${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0
    ? `Expires in ${days}d ${remHours}h`
    : `Expires in ${days}d`;
}

export function AppPreviewsPanel({
  parentApp,
  appsBaseDomain,
  onRefreshApps,
  onOpenApp,
  onMessage,
  onError,
}: AppPreviewsPanelProps) {
  const api = useApi();
  const confirm = useConfirm();
  const [previews, setPreviews] = useState<AppRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [busySlug, setBusySlug] = useState<string | null>(null);

  const [branch, setBranch] = useState("");
  const [ttlHours, setTtlHours] = useState(24);
  const [customDomain, setCustomDomain] = useState("");
  const [copyEnv, setCopyEnv] = useState(true);

  const loadPreviews = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listAppPreviews(parentApp.slug);
      setPreviews(res.previews);
    } catch (err) {
      onError?.(errorMessage(err, "Could not load previews."));
    } finally {
      setLoading(false);
    }
  }, [api, parentApp.slug, onError]);

  useEffect(() => {
    void loadPreviews();
  }, [loadPreviews]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!branch.trim()) return;
    setCreating(true);
    try {
      const res = await api.createAppPreview(parentApp.slug, {
        branch: branch.trim(),
        ttlHours,
        ...(customDomain.trim() ? { domain: customDomain.trim() } : {}),
        copyEnv,
      });
      setBranch("");
      setCustomDomain("");
      await Promise.all([loadPreviews(), onRefreshApps()]);
      onMessage?.(
        res.app.domain
          ? `Preview ready at https://${res.app.domain}`
          : `Preview "${res.app.slug}" created.`,
      );
    } catch (err) {
      onError?.(errorMessage(err, "Could not create preview."));
    } finally {
      setCreating(false);
    }
  };

  const handleExtend = async (slug: string) => {
    setBusySlug(slug);
    try {
      await api.extendPreview(slug, 24);
      await Promise.all([loadPreviews(), onRefreshApps()]);
      onMessage?.(`Extended preview "${slug}" by 24 hours.`);
    } catch (err) {
      onError?.(errorMessage(err, "Could not extend preview."));
    } finally {
      setBusySlug(null);
    }
  };

  const handlePromote = async (preview: AppRecord) => {
    const ok = await confirm({
      title: `Make "${preview.previewBranch}" the live version?`,
      message: `This puts the branch live in "${parentApp.name}" and rebuilds the app.`,
      confirmLabel: "Promote & rebuild",
    });
    if (!ok) return;
    setBusySlug(preview.slug);
    try {
      await api.promotePreview(preview.slug, false);
      await Promise.all([loadPreviews(), onRefreshApps()]);
      onMessage?.(
        `Promoted "${preview.previewBranch}" to "${parentApp.name}" and rebuilt live app.`,
      );
    } catch (err) {
      onError?.(errorMessage(err, "Could not promote preview."));
    } finally {
      setBusySlug(null);
    }
  };

  const handleDelete = async (slug: string) => {
    const ok = await confirm({
      title: `Delete the temporary preview "${slug}"?`,
      confirmLabel: "Delete preview",
      danger: true,
    });
    if (!ok) return;
    setBusySlug(slug);
    try {
      await api.deleteApp(slug);
      await Promise.all([loadPreviews(), onRefreshApps()]);
      onMessage?.(`Deleted preview "${slug}".`);
    } catch (err) {
      onError?.(errorMessage(err, "Could not delete preview."));
    } finally {
      setBusySlug(null);
    }
  };

  return (
    <div className="space-y-6">
      <form
        onSubmit={(e) => void handleCreate(e)}
        className="surface-panel rounded-xl p-5 space-y-4"
      >
        <div>
          <h3 className="text-sm font-medium text-fg">
            Create temporary preview link
          </h3>
          <p className="text-xs text-muted mt-1">
            Launch an isolated test copy of <span className="font-medium text-fg">{parentApp.name}</span> from any Git branch. It gets its own fresh database (never touching live data) and deletes itself automatically when the timer runs out.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="block text-xs font-medium text-muted mb-1">
              Git branch
            </label>
            <input
              type="text"
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              placeholder="feat/new-design"
              required
              className="field-input w-full rounded-lg px-3 py-2 text-sm font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-muted mb-1">
              Auto-delete after
            </label>
            <select
              value={ttlHours}
              onChange={(e) => setTtlHours(Number(e.target.value))}
              className="field-input w-full rounded-lg px-3 py-2 text-sm"
            >
              <option value={12}>12 hours</option>
              <option value={24}>24 hours (default)</option>
              <option value={72}>3 days</option>
              <option value={168}>7 days (max)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-muted mb-1">
              Preview domain (optional)
            </label>
            <input
              type="text"
              value={customDomain}
              onChange={(e) => setCustomDomain(e.target.value)}
              placeholder={
                appsBaseDomain
                  ? `Auto: <preview>.${appsBaseDomain}`
                  : "preview.yourdomain.com"
              }
              className="field-input w-full rounded-lg px-3 py-2 text-sm"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="inline-flex items-center gap-2 text-xs text-muted cursor-pointer">
            <input
              type="checkbox"
              checked={copyEnv}
              onChange={(e) => setCopyEnv(e.target.checked)}
              className="rounded border-line-strong bg-canvas accent-fg"
            />
            Copy non-database environment variables from {parentApp.slug}
          </label>
          <button type="submit" disabled={creating} className={buttonPrimary}>
            {creating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : null}
            {creating ? "Building preview..." : "Create preview"}
          </button>
        </div>
      </form>

      <div className="space-y-3">
        <h3 className="text-xs font-medium uppercase tracking-wider text-muted">
          Active previews ({previews.length})
        </h3>
        {loading ? (
          <div className="rounded-lg border border-line bg-surface p-6 text-xs text-muted flex items-center gap-2">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Loading previews...
          </div>
        ) : previews.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line bg-surface/50 p-6 text-xs text-muted">
            No active previews for this app yet. Create one above or ask your AI agent to spin up a preview for a branch.
          </div>
        ) : (
          <div className="space-y-2.5">
            {previews.map((preview) => {
              const busy = busySlug === preview.slug;
              return (
                <div
                  key={preview.slug}
                  className="rounded-lg border border-line bg-surface px-4 py-3.5 flex flex-wrap items-center justify-between gap-4"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => onOpenApp(preview.slug, preview.domain)}
                        className="text-sm font-medium text-fg hover:underline cursor-pointer"
                      >
                        {preview.previewBranch ?? preview.gitBranch ?? preview.slug}
                      </button>
                      <AppStatus status={preview.status} />
                      <span className="text-[11px] text-muted">
                        {formatTimeRemaining(preview.previewExpiresAt)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
                      {preview.domain ? (
                        <a
                          href={`https://${preview.domain}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 hover:text-fg hover:underline"
                        >
                          https://{preview.domain}
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      ) : (
                        <span className="text-subtle">No public domain</span>
                      )}
                      <span className="font-mono text-[11px] text-subtle">
                        {preview.slug}
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleExtend(preview.slug)}
                      className={buttonSecondary}
                    >
                      +24h
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handlePromote(preview)}
                      className={buttonPrimary}
                    >
                      Promote to live
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDelete(preview.slug)}
                      className="btn-press rounded-md px-2.5 py-1.5 text-xs text-muted hover:text-bad hover:bg-bad-soft disabled:opacity-50 cursor-pointer"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
