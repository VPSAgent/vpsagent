import { Check, Copy } from "../components/Icons";
import { buttonGhost } from "../components/PageHeader";
import { useCopy } from "../components/useCopy";

/** What to enter where the domain was bought. `serverIp` is null when it is not known. */
export function DnsInstructions({ serverIp }: { serverIp: string | null }) {
  const { copiedId, copy } = useCopy();
  const copied = copiedId === "ip";
  const https = "The secure connection (HTTPS) is then set up by itself.";
  if (!serverIp) {
    return (
      <p className="text-[13px] text-muted">
        Every address must point to this server. Where you bought the domain, add a DNS record of
        type A (an entry that points a name to a server) with this server’s IP address, one for
        each address. {https}
      </p>
    );
  }
  return (
    <div className="space-y-2.5 text-[13px] text-muted">
      <p>
        Every address must point to this server. Where you bought the domain, add this DNS record
        (an entry that points a name to a server), one for each address. {https}
      </p>
      <dl className="surface-well flex flex-wrap items-center gap-x-6 gap-y-1 rounded-[8px] px-3.5 py-1.5">
        <div className="flex items-center gap-2">
          <dt>Type</dt>
          <dd className="font-mono text-fg">{serverIp.includes(":") ? "AAAA" : "A"}</dd>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <dt>IP address</dt>
          <dd className="min-w-0 font-mono text-fg break-all">{serverIp}</dd>
          <button type="button" onClick={() => void copy("ip", serverIp)} className={buttonGhost}>
            {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </dl>
    </div>
  );
}

/** The one DNS record a domain needs before it is saved. */
export function DnsRecord({ name, serverIp }: { name: string; serverIp: string | null }) {
  const rows = [
    ["Type", serverIp?.includes(":") ? "AAAA" : "A"],
    ["Name", name],
    ["Points to", serverIp ?? "the IP address of this server"],
  ] as const;
  return (
    <div className="surface-well space-y-3 rounded-[10px] p-4 text-[13px]">
      <p className="text-fg-2">
        <strong className="font-semibold text-fg">Before you save:</strong> sign in where you
        bought the domain and add this DNS record (it points the name to this server).
      </p>
      <dl className="grid gap-x-8 gap-y-2 sm:flex sm:flex-wrap">
        {rows.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-muted">{label}</dt>
            <dd className="font-mono text-[14px] text-fg break-all">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
