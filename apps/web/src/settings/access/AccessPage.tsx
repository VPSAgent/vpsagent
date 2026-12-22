import { useCallback, useEffect, useState } from "react";
import { LogoMark } from "../../brand/Logo";
import { Bot } from "../../components/Icons";
import { Notice } from "../../components/Notice";
import { buttonSecondary } from "../../components/PageHeader";
import { useMessages } from "../../components/useMessages";
import { useSession } from "../../data/SessionProvider";
import { errorMessage } from "../../errors";
import { Badge } from "../../servers/Badge";
import { hasWebAddress } from "../../servers/web-address";
import { PageFallback } from "../../shell/PageFallback";
import { ConnectAiPanel } from "./ConnectAiPanel";
import { KeyList } from "./KeyList";
import { NewKeyForm, type NewKey } from "./NewKeyForm";

/** AI access keys. They are always made on the main server. */
export function AccessPage() {
  const { refresh, loaded } = useSession().keys;
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      await refresh();
    } catch (err) {
      setError(errorMessage(err, "Could not load the access keys."));
    }
  }, [refresh]);
  useEffect(() => {
    void load();
  }, [load]);

  if (loaded) return <AccessKeys />;
  if (!error) return <PageFallback />;
  return (
    <Notice tone="bad">
      <span className="flex flex-wrap items-center justify-between gap-3">
        {error}
        <button type="button" onClick={() => void load()} className={buttonSecondary}>
          Try again
        </button>
      </span>
    </Notice>
  );
}

function AccessKeys() {
  const { session, keys } = useSession();
  const messages = useMessages();
  const [newKey, setNewKey] = useState<NewKey | null>(null);
  const ready = hasWebAddress(session.setup);
  const visibleKey =
    newKey?.expiresAt && Date.parse(newKey.expiresAt) <= Date.now() ? null : newKey;

  return (
    <div className="space-y-5">
      {messages.view}
      <section className="surface-panel flex flex-wrap items-center justify-between gap-4 p-5 sm:p-6">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="section-title">AI connection</h2>
            <Badge tone={ready ? "ok" : "warn"} label={ready ? "Ready" : "Needs a web address"} />
          </div>
          <p className="mt-1.5 max-w-[60ch] text-[14px] text-muted">
            {ready ? (
              "Give your AI tool a key, and it can look after your apps within the limits you set."
            ) : (
              <>
                Your AI tool can reach this server once it has a secure address.{" "}
                <a href="#keys/network" className="link">
                  Set up the address
                </a>
              </>
            )}
          </p>
        </div>
        <div
          className="hidden w-[160px] shrink-0 items-center gap-3 text-cpu sm:flex"
          aria-hidden="true"
        >
          <Bot className="h-8 w-8 shrink-0" />
          <span className="relative flex-1 border-t-2 border-dotted border-[#5f8a79]">
            <span className="absolute left-[46%] -top-[5px] h-2 w-2 rounded-full bg-cpu" />
          </span>
          <LogoMark size={30} className="shrink-0 text-cpu" />
        </div>
      </section>

      <KeyList
        {...messages}
        onRevoked={(id) => {
          if (newKey?.id === id) setNewKey(null);
        }}
      />
      <NewKeyForm newKey={visibleKey} onCreated={setNewKey} setError={messages.setError} />
      {keys.snippets && (
        <ConnectAiPanel
          snippets={keys.snippets}
          rawKey={visibleKey?.rawToken ?? null}
          setError={messages.setError}
        />
      )}
    </div>
  );
}
