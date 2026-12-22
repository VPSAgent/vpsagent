import { useState } from "react";
import type { AppRecord } from "../../api";
import { errorMessage } from "../../errors";
import { useApi } from "../../server/ServerScope";
import type { SectionProps } from "../types";

export function DomainSection({ app, onRefresh, setError, setNotice }: SectionProps & { app: AppRecord }) {
  const api = useApi();
  const [domain, setDomain] = useState(app.domain ?? "");
  const [busy, setBusy] = useState(false);

  const save = async (remove: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await api.setAppDomain(app.slug, remove ? null : domain.trim() || null);
      if (remove) setDomain("");
      setNotice(
        remove
          ? `Disconnected domain from ${app.slug}.`
          : `Connected ${domain.trim()} with automatic HTTPS.`,
      );
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Failed to update domain."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="flex-1 min-w-[220px]">
        <label
          htmlFor="app-domain"
          className="block text-xs font-medium text-muted mb-1.5"
        >
          Public web address (automatic HTTPS)
        </label>
        <input
          id="app-domain"
          type="text"
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder="app.yourdomain.com"
          className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
        />
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={() => void save(false)}
        className="btn-press rounded-lg bg-primary px-4 py-2 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50 cursor-pointer"
      >
        Connect domain
      </button>
      {app.domain && (
        <button
          type="button"
        disabled={busy}
          onClick={() => void save(true)}
          className="btn-press rounded-lg border border-line-strong bg-surface px-3.5 py-2 text-xs font-medium text-muted hover:text-fg disabled:opacity-50 cursor-pointer"
        >
          Disconnect
        </button>
      )}
    </div>
  );
}
