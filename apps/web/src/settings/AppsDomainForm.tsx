import { useState } from "react";
import { DnsRecord } from "../apps/DnsInstructions";
import { buttonPrimary } from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";
import { CardButtons, SettingsCard } from "./SettingsCard";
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
  const typed = appsBaseDomain.trim();
  const changed = typed !== (savedDomain ?? "");

  const handleUpdateAppsBaseDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await api.updateAppsBaseDomain(typed || null);
      setNotice(
        typed
          ? `Saved. New apps get an address like my-app.${typed}.`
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
    <SettingsCard
      title="Addresses for new apps"
      status={savedDomain ? { tone: "ok", label: "On" } : { tone: "muted", label: "Off" }}
      description="Give every new app its own secure address by itself. You need a domain you own. Without one, you choose an address per app."
    >
      <form onSubmit={handleUpdateAppsBaseDomain} className="space-y-5">
        <TextField
          label="Domain for apps"
          hint={
            <>
              An app called “blog” then opens at{" "}
              <span className="text-fg-2 wrap-anywhere">
                https://blog.{typed || "apps.yourdomain.com"}
              </span>
              . Leave empty to turn this off.
            </>
          }
          placeholder="apps.yourdomain.com"
          value={appsBaseDomain}
          onChange={setAppsBaseDomain}
        />
        {typed && (changed || !savedDomain) && (
          <DnsRecord name={`*.${typed}`} serverIp={publicIp} />
        )}
        <CardButtons>
          <button type="submit" disabled={busy || !changed} className={buttonPrimary}>
            {busy ? "Saving…" : "Save"}
          </button>
        </CardButtons>
      </form>
    </SettingsCard>
  );
}
