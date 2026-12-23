import { useRef, useState } from "react";
import type { AppRecord, ExtraDomain } from "../../api";
import { Plus, X } from "../../components/Icons";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../../components/PageHeader";
import { TextField } from "../../components/TextField";
import { errorMessage } from "../../errors";
import { useApi } from "../../server/ServerScope";
import { MAX_EXTRA_ADDRESSES, readAddressForm } from "../addresses";
import type { SectionProps } from "../types";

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
          ? `Saved: ${saved.domain}${more > 0 ? ` and ${more} more` : ""}. The secure connection (HTTPS) is set up by itself.`
          : `${app.slug} has no public address any more.`,
      );
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "The address could not be saved."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        void save(false);
      }}
    >
      <TextField
        label={canHaveMore ? "Main web address" : "Public web address"}
        value={domain}
        onChange={setDomain}
        placeholder="yourdomain.com"
        autoCapitalize="none"
        spellCheck={false}
      />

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

      <p className="text-[13px] text-muted">
        Every address must point to this server. Where you bought the domain, add a DNS record of type A
        (an entry that points a name to a server) with this server’s IP address, one for each address.
        The secure connection (HTTPS) is then set up by itself.
      </p>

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
      </div>
    </form>
  );
}
