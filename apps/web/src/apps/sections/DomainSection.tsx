import { useRef, useState } from "react";
import type { AppRecord, ExtraDomain } from "../../api";
import { Plus, RefreshCw, X } from "../../components/Icons";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../../components/PageHeader";
import { TextField } from "../../components/TextField";
import { errorMessage } from "../../errors";
import { useApi } from "../../server/ServerScope";
import { AddressState } from "../AddressState";
import { AppPasswordSection } from "../AppPasswordSection";
import { cleanAddress, MAX_EXTRA_ADDRESSES, readAddressForm } from "../addresses";
import { DnsInstructions } from "../DnsInstructions";
import type { SectionProps } from "../types";
import { useAddressChecks } from "../useAddressChecks";
import { useAppAccess } from "../useAppAccess";

type Row = ExtraDomain & { id: number };

export function DomainSection({ app, onRefresh, setError, setNotice }: SectionProps & { app: AppRecord }) {
  const api = useApi();
  const nextId = useRef(0);
  const toRows = (extras: readonly ExtraDomain[]): Row[] =>
    extras.map((extra) => ({ ...extra, id: nextId.current++ }));
  const [domain, setDomain] = useState(app.domain ?? "");
  const [rows, setRows] = useState(() => toRows(app.extraDomains ?? []));
  const [busy, setBusy] = useState(false);
  // Servers with an older version leave this out and only know one address.
  const canHaveMore = app.extraDomains !== undefined;
  const checks = useAddressChecks(app);
  const access = useAppAccess(app);

  /** Only for addresses that are saved exactly as they are in the form. */
  const renderState = (text: string, isSaved: (address: string) => boolean) => {
    const address = cleanAddress(text);
    return isSaved(address) ? (
      <AddressState status={checks.statuses.get(address)} checking={checks.checking} />
    ) : null;
  };

  const change = (id: number, patch: Partial<ExtraDomain>) =>
    setRows((all) => all.map((row) => (row.id === id ? { ...row, ...patch } : row)));

  const save = async (remove: boolean) => {
    const form = remove ? { domain: null, extraDomains: [] } : readAddressForm(domain, rows);
    if ("problem" in form) {
      setError(form.problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { app: saved } = await api.setAppDomain(
        app.slug,
        form.domain,
        canHaveMore ? form.extraDomains : undefined,
      );
      setDomain(saved.domain ?? "");
      setRows(toRows(saved.extraDomains ?? []));
      const more = saved.extraDomains?.length ?? 0;
      setNotice(
        saved.domain
          ? `Saved: ${saved.domain}${more > 0 ? ` and ${more} more` : ""}. The page now checks whether visitors get through.`
          : `${app.slug} has no public address any more.`,
      );
      checks.checkAfterSave();
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "The address could not be saved."));
    } finally {
      setBusy(false);
    }
  };

  const renderForm = () => (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        void save(false);
      }}
    >
      <div className="space-y-2">
        <TextField
          label={canHaveMore ? "Main web address" : "Public web address"}
          value={domain}
          onChange={setDomain}
          placeholder="yourdomain.com"
          autoCapitalize="none"
          spellCheck={false}
        />
        {renderState(domain, (address) => address === app.domain)}
      </div>

      {canHaveMore ? (
        <fieldset className="space-y-3">
          <legend className="field-label">More addresses for the same app</legend>
          {rows.map((row, index) => (
            <div key={row.id} className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={row.domain}
                onChange={(e) => change(row.id, { domain: e.target.value })}
                placeholder="www.yourdomain.com"
                aria-label={`Extra address ${index + 1}`}
                autoCapitalize="none"
                spellCheck={false}
                className="field-input min-w-0 flex-1 rounded-[8px] px-3.5 py-2 text-[14px] max-sm:basis-full"
              />
              <select
                value={row.redirect ? "forward" : "show"}
                onChange={(e) => change(row.id, { redirect: e.target.value === "forward" })}
                aria-label={`What extra address ${index + 1} does`}
                className="field-input min-w-0 cursor-pointer rounded-[8px] px-3 py-2 text-[14px] max-sm:flex-1"
              >
                <option value="show">Shows the app</option>
                <option value="forward">Forwards to the main address</option>
              </select>
              <button
                type="button"
                onClick={() => setRows((all) => all.filter(({ id }) => id !== row.id))}
                aria-label={`Remove extra address ${index + 1}`}
                title="Remove"
                className={buttonGhost}
              >
                <X className="h-4 w-4" />
              </button>
              <div className="basis-full empty:hidden">
                {renderState(row.domain, (address) =>
                  (app.extraDomains ?? []).some(
                    (extra) => extra.domain === address && extra.redirect === row.redirect,
                  ),
                )}
              </div>
            </div>
          ))}
          {rows.length < MAX_EXTRA_ADDRESSES && (
            <button
              type="button"
              onClick={() => setRows((all) => [...all, ...toRows([{ domain: "", redirect: false }])])}
              className={buttonSecondary}
            >
              <Plus className="h-3.5 w-3.5" />
              Add an address
            </button>
          )}
        </fieldset>
      ) : (
        <p className="text-[13px] text-muted">
          Update VPSAgent on this server to give an app more than one address.
        </p>
      )}

      {checks.problem && <p className="text-[13px] text-warn">{checks.problem}</p>}

      <DnsInstructions serverIp={access.access?.serverIp ?? null} />

      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={buttonPrimary}>
          Save
        </button>
        {app.domain && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void save(true)}
            className={buttonSecondary}
          >
            {(app.extraDomains?.length ?? 0) > 0 ? "Remove all addresses" : "Remove address"}
          </button>
        )}
        {app.domain && app.passwordProtected !== undefined && (
          <button
            type="button"
            disabled={checks.checking}
            onClick={checks.checkAgain}
            className={buttonGhost}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checks.checking ? "animate-spin" : ""}`} />
            {checks.checking ? "Checking…" : "Check again"}
          </button>
        )}
      </div>
    </form>
  );

  return (
    <div className="space-y-8">
      {renderForm()}
      <AppPasswordSection
        app={app}
        access={access}
        onRefresh={onRefresh}
        setError={setError}
        setNotice={setNotice}
      />
    </div>
  );
}
