import { useState } from "react";
import { buttonPrimary, buttonSecondary } from "../../components/PageHeader";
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
          className="field-label"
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
        className={buttonPrimary}
      >
        Connect domain
      </button>
      {app.domain && (
        <button
          type="button"
        disabled={busy}
          onClick={() => void save(true)}
          className={buttonSecondary}
        >
          Disconnect
        </button>
      )}
    </div>
  );
}
