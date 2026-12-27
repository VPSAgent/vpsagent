import { useState } from "react";
import { DnsRecord } from "../apps/DnsInstructions";
import { Notice } from "../components/Notice";
import { buttonPrimary } from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { useSession } from "../data/SessionProvider";
import { errorMessage } from "../errors";
import { useMainApi } from "../server/ServersProvider";
import { afterCutOff, describeCutOff } from "./address-change";
import { AppsDomainForm } from "./AppsDomainForm";
import { CardButtons, SettingsCard } from "./SettingsCard";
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

  const changed =
    newDomain !== setup.domain || (acmeEmail.trim() || null) !== (setup.acmeEmail || null);
  const secure = setup.httpsActive && setup.tlsStatus === "active";
  /** Saving the same domain again asks for the secure connection once more. */
  const retry = setup.domain !== null && !secure;
  const state = !setup.domain
    ? { tone: "muted" as const, label: "Not set up" }
    : secure
      ? { tone: "ok" as const, label: "Works" }
      : setup.tlsStatus === "failed"
        ? { tone: "bad" as const, label: "Does not work" }
        : { tone: "warn" as const, label: "Not ready yet" };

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
      <SettingsCard
        title="Address of this dashboard"
        status={state}
        description={
          setup.domain ? (
            <>
              This dashboard opens at{" "}
              <a href={`https://${setup.domain}`} className="link wrap-anywhere">
                https://{setup.domain}
              </a>
              .
            </>
          ) : (
            "Open this dashboard at your own domain. No domain? Use the private address with Tailscale below instead."
          )
        }
      >
        {setup.domain && setup.tlsStatus === "failed" && setup.tlsError && (
          <Notice tone="bad">{setup.tlsError}</Notice>
        )}
        <form onSubmit={handleUpdateDomain} className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <TextField
              label="Domain"
              hint="Leave empty to use no domain."
              placeholder="vps.yourdomain.com"
              value={domain}
              onChange={setDomain}
            />
            <TextField
              label="Your email (optional)"
              hint="Only used to warn you when the secure connection has a problem."
              type="email"
              placeholder="you@yourdomain.com"
              value={acmeEmail}
              onChange={setAcmeEmail}
            />
          </div>
          {newDomain && newDomain !== setup.domain && (
            <DnsRecord name={newDomain} serverIp={session.publicIp} />
          )}
          {cutOff && (
            <Notice tone="warn">
              <p className="font-semibold">{describeCutOff(cutOff)}</p>
              <p className="mt-1 text-fg-2">{afterCutOff(cutOff)}</p>
            </Notice>
          )}
          <CardButtons>
            <button type="submit" disabled={busy || (!changed && !retry)} className={buttonPrimary}>
              {busy ? "Saving…" : !changed && retry ? "Try again" : "Save"}
            </button>
          </CardButtons>
        </form>
      </SettingsCard>
      <AppsDomainForm
        savedDomain={setup.appsBaseDomain}
        publicIp={session.publicIp}
        onRefresh={onRefresh}
        setError={setError}
        setNotice={setNotice}
      />
      <TailscaleSection onRefresh={onRefresh} setError={setError} setNotice={setNotice} />
    </>
  );
}
