import { useState } from "react";
import { buttonPrimary } from "../components/PageHeader";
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
          ? `Saved. New apps get an address like my-app.${appsBaseDomain.trim()}.`
          : "Saved. New apps get no address by themselves.",
      );
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not save the web address."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3.5">
      <div>
        <h3 className="section-title">
          Web addresses for new apps (optional)
        </h3>
        <p className="text-[13px] text-muted mt-1 leading-relaxed">
          Enter a domain you own, and every new app gets its own secure address:{" "}
          <code className="text-fg">
            https://app-name.{appsBaseDomain || "yourdomain.com"}
          </code>
          . For this, sign in where you bought the domain and add one DNS record (an entry that
          points a name to a server) of type <code className="text-fg">A</code>:{" "}
          <code className="text-fg">
            *.{appsBaseDomain || "yourdomain.com"}
          </code>{" "}
          &rarr;{" "}
          <code className="text-fg">
            {publicIp || "the IP address of this server"}
          </code>
          .
        </p>
      </div>
      <form
        onSubmit={handleUpdateAppsBaseDomain}
        className="grid grid-cols-1 md:grid-cols-3 gap-3.5 items-end"
      >
        <div className="md:col-span-2">
          <label htmlFor="apps-domain" className="field-label">
            Domain for apps
          </label>
          <input id="apps-domain"
            type="text"
            value={appsBaseDomain}
            onChange={(e) => setAppsBaseDomain(e.target.value)}
            placeholder="apps.yourdomain.com (empty: off)"
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
          />
        </div>
        <button
          type="submit"
          disabled={busy}
          className={`${buttonPrimary} min-h-[42px] md:justify-self-start md:px-6`}
        >
          Save
        </button>
      </form>
    </div>
  );
}
