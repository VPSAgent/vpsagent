import { useState } from "react";
import { useSession } from "../data/SessionProvider";
import { errorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";
import { AppsDomainForm } from "./AppsDomainForm";
import { TailscaleSection } from "./TailscaleSection";
import type { PaneProps } from "./types";

/** Domains and private access of the main server. */
export function NetworkPane({
  onRefresh,
  setError,
  setNotice,
}: PaneProps & { onRefresh: () => Promise<void> }) {
  const api = useMainApi();
  const { session } = useSession();
  const { setup } = session;
  const [domain, setDomain] = useState(setup.domain ?? "");
  const [acmeEmail, setAcmeEmail] = useState(setup.acmeEmail ?? "");
  const [busy, setBusy] = useState(false);

  const handleUpdateDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await api.updateSetupDomain(
        domain.trim() || null,
        acmeEmail.trim() || null,
      );
      setNotice("Saved dashboard domain settings.");
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not update domain."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className="surface-panel rounded-xl p-6 space-y-6">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-medium text-fg">
            Domains &amp; automatic HTTPS
          </h2>
        </div>

        <form
          onSubmit={handleUpdateDomain}
          className="grid grid-cols-1 md:grid-cols-3 gap-3.5 items-end"
        >
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Dashboard domain name
            </label>
            <input
              type="text"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="vps.yourdomain.com"
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-muted mb-1.5">
              Certificate notice email (optional)
            </label>
            <input
              type="email"
              value={acmeEmail}
              onChange={(e) => setAcmeEmail(e.target.value)}
              placeholder="you@yourdomain.com"
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="btn-press rounded-lg bg-primary px-4 py-2 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50 cursor-pointer"
          >
            Save dashboard domain
          </button>
        </form>

        <div className="border-t border-line pt-5">
          <AppsDomainForm
            savedDomain={setup.appsBaseDomain}
            publicIp={session.publicIp}
            onRefresh={onRefresh}
            setError={setError}
            setNotice={setNotice}
          />
        </div>
      </section>
      <TailscaleSection onRefresh={onRefresh} setError={setError} setNotice={setNotice} />
    </>
  );
}
