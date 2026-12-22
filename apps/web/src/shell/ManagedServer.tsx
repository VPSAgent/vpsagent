import { Logo } from "../brand/Logo";
import { ExternalLink } from "../components/Icons";
import { buttonPrimary } from "../components/PageHeader";
import { getVerifiedOpenServerUrl } from "../fleet-display";

/** First page of a server that is managed from another one, before signing in. */
export function ManagedServerPage({
  origin,
  onEmergencyAccess,
}: {
  origin: string;
  onEmergencyAccess: () => void;
}) {
  const url = getVerifiedOpenServerUrl(origin);
  return (
    <main className="min-h-screen flex items-center justify-center p-6 bg-canvas">
      <div className="surface-panel w-full max-w-md rounded-lg p-8 space-y-6">
        <Logo markSize={48} textClassName="text-[32px]" className="gap-3.5" />
        <div className="space-y-2">
          <h1 className="text-[17px] font-semibold text-fg">
            This server is managed from{" "}
            <span className="break-words">{url ? new URL(url).host : "another server"}</span>
          </h1>
          <p className="text-[13px] text-muted leading-relaxed">
            Open your main dashboard to see its apps, approve requests and change settings.
          </p>
        </div>
        {url && (
          <a href={url} className={`${buttonPrimary} w-full min-h-[42px]`}>
            Open main dashboard
          </a>
        )}
        <div className="border-t border-line pt-4 text-[12px] text-muted">
          Main dashboard not working?{" "}
          <button
            type="button"
            onClick={onEmergencyAccess}
            className="link py-1 cursor-pointer"
          >
            Emergency access
          </button>
        </div>
      </div>
    </main>
  );
}

/** Always visible while signed in directly on a managed server. */
export function ManagedServerBanner({ origin }: { origin: string }) {
  const url = getVerifiedOpenServerUrl(origin);
  return (
    <div
      role="status"
      className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 rounded-[10px] border border-info-line bg-info-soft px-4 py-2.5 text-[13px] text-fg"
    >
      <span className="min-w-0 break-words">
        This server is managed from {url ? new URL(url).host : "another server"}. You are
        signed in directly on it.
      </span>
      {url && (
        <a href={url} className="link inline-flex items-center gap-1.5 font-medium">
          Open main dashboard
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      )}
    </div>
  );
}
