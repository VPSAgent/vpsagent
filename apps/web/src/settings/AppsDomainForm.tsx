import { useState } from "react";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";
import type { PaneProps } from "./types";

/** The web address new apps on this server get by default. */
export function AppsDomainForm({
  savedDomain,
  publicIp,
  onRefresh,
  setError,
  setNotice,
}: PaneProps & {
  savedDomain: string | null;
  publicIp: string | null;
  onRefresh: () => Promise<void>;
}) {
  const api = useApi();
  const [appsBaseDomain, setAppsBaseDomain] = useState(savedDomain ?? "");
  const [busy, setBusy] = useState(false);

  const handleUpdateAppsBaseDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await api.updateAppsBaseDomain(appsBaseDomain.trim() || null);
      setNotice(
        appsBaseDomain.trim()
          ? `Default app addresses enabled for *.${appsBaseDomain.trim()}.`
          : "Cleared default apps base domain.",
      );
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not save default apps base domain."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3.5">
      <div>
        <h3 className="text-sm font-medium text-fg">
          Default web address for new apps (optional)
        </h3>
        <p className="text-xs text-muted mt-1 leading-relaxed">
          Set a base domain once so every new app automatically gets{" "}
          <code className="text-fg">
            https://app-name.{appsBaseDomain || "yourdomain.com"}
          </code>{" "}
          with automatic HTTPS. Add one wildcard DNS{" "}
          <code className="text-fg">A</code> record:{" "}
          <code className="text-fg">
            *.{appsBaseDomain || "yourdomain.com"}
          </code>{" "}
          &rarr;{" "}
          <code className="text-fg">
            {publicIp || "YOUR_SERVER_IP"}
          </code>
          .
        </p>
      </div>
      <form
        onSubmit={handleUpdateAppsBaseDomain}
        className="grid grid-cols-1 md:grid-cols-3 gap-3.5 items-end"
      >
        <div className="md:col-span-2">
          <label className="block text-xs font-medium text-muted mb-1.5">
            Default apps base domain
          </label>
          <input
            type="text"
            value={appsBaseDomain}
            onChange={(e) => setAppsBaseDomain(e.target.value)}
            placeholder="apps.yourdomain.com (leave empty to disable)"
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
          />
        </div>
        <button
          type="submit"
          disabled={busy}
          className="btn-press rounded-lg bg-primary px-4 py-2 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50 cursor-pointer"
        >
          Save default domain
        </button>
      </form>
    </div>
  );
}
