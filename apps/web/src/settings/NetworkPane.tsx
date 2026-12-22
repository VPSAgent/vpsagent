import { useState } from "react";
import { Notice } from "../components/Notice";
import { buttonPrimary } from "../components/PageHeader";
import { useSession } from "../data/SessionProvider";
import { errorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";
import { afterCutOff, describeCutOff } from "./address-change";
import { AppsDomainForm } from "./AppsDomainForm";
import { TailscaleSection } from "./TailscaleSection";
import type { PaneProps } from "./types";
import { useAddressGuard } from "./useAddressGuard";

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

  const { check, accept } = useAddressGuard();
  const newDomain = domain.trim() || null;
  const cutOff = check(setup.domain, newDomain);

  const handleUpdateDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (cutOff && !(await accept(cutOff, newDomain ? "Change it anyway" : "Remove it anyway"))) {
      return;
    }
    setBusy(true);
    try {
      await api.updateSetupDomain(
        newDomain,
        acmeEmail.trim() || null,
      );
      setNotice(
        cutOff ? (
          <>
            Saved. Now disconnect your other servers and add them again.{" "}
            <a href="#servers" className="link font-medium">
              Open Servers
            </a>
          </>
        ) : (
          "Saved."
        ),
      );
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not save the web address."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className="surface-panel p-5 sm:p-6 space-y-6">
        <div className="flex items-center gap-2">
          <h2 className="section-title">
            Web address of this dashboard
          </h2>
        </div>

        <form
          onSubmit={handleUpdateDomain}
          className="grid grid-cols-1 md:grid-cols-3 gap-3.5 items-end"
        >
          <div>
            <label htmlFor="network-domain" className="field-label">
              Domain
            </label>
            <input id="network-domain"
              type="text"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="vps.yourdomain.com"
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
            />
          </div>
          <div>
            <label htmlFor="network-email-for-certificate" className="field-label">
              Email for certificate warnings (optional)
            </label>
            <input id="network-email-for-certificate"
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
            className={`${buttonPrimary} min-h-[42px] md:justify-self-start md:px-6`}
          >
            Save
          </button>
          {cutOff && (
            <div className="md:col-span-3">
              <Notice tone="warn">
                <p className="font-semibold">{describeCutOff(cutOff)}</p>
                <p className="mt-1 text-fg-2">{afterCutOff(cutOff)}</p>
              </Notice>
            </div>
          )}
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
