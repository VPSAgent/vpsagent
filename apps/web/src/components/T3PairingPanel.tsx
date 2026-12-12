import { useState } from "react";
import { Loader2 } from "./Icons";
import { api, type AppRecord } from "../api";
import { buttonPrimary, buttonSecondary } from "./PageHeader";

interface T3PairingPanelProps {
  app: AppRecord;
  onError?: (err: string) => void;
  /** Clears an error shown by a previous failed attempt. */
  onClearError?: () => void;
}

/**
 * Owner-only: creates a short-lived T3 Code pairing link inside a t3-code app.
 * The link holds a one-time credential, so it lives only in this component's memory:
 * it is never saved, logged, or sent to AI agents.
 */
export function T3PairingPanel({ app, onError, onClearError }: T3PairingPanelProps) {
  const [ttlMinutes, setTtlMinutes] = useState(15);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{
    pairingUrl: string;
    token: string;
    expiresAt: string;
    expiresInMinutes: number;
  } | null>(null);
  const [copied, setCopied] = useState<"url" | "token" | null>(null);

  const handleCreate = async () => {
    setBusy(true);
    setCopied(null);
    onClearError?.();
    try {
      setResult(await api.createT3PairingLink(app.slug, ttlMinutes));
      onClearError?.();
    } catch (err) {
      setResult(null);
      onError?.(err instanceof Error ? err.message : "Could not create a pairing link.");
    } finally {
      setBusy(false);
    }
  };

  const copy = async (value: string, which: "url" | "token") => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(which);
    } catch {
      setCopied(null);
    }
  };

  return (
    <div className="space-y-6">
      <section className="surface-panel rounded-xl p-5 space-y-4">
        <div>
          <h3 className="text-sm font-medium text-fg">Connect your T3 Code app</h3>
          <p className="text-xs text-muted mt-1">
            Devices signed in to your T3 account reach this server through T3 Connect (your AI
            agent sets that up). For any other device, create a one-time pairing link here. Only
            you see it: it is never saved or shared with AI agents, and it stops working after the
            time you choose.
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-xs font-medium text-muted mb-1" htmlFor="t3-pair-ttl">
              Link works for
            </label>
            <select
              id="t3-pair-ttl"
              value={ttlMinutes}
              onChange={(e) => {
                setTtlMinutes(Number(e.target.value));
                onClearError?.();
              }}
              className="field-input rounded-lg px-3 py-2 text-sm"
            >
              <option value={5}>5 minutes</option>
              <option value={15}>15 minutes (default)</option>
              <option value={30}>30 minutes</option>
              <option value={60}>60 minutes (max)</option>
            </select>
          </div>
          <button
            type="button"
            onClick={() => void handleCreate()}
            disabled={busy || app.status !== "running"}
            className={buttonPrimary}
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Create pairing link
          </button>
        </div>
        {app.status !== "running" && (
          <p className="text-xs text-muted">Start the app first to create a pairing link.</p>
        )}

        {result && (
          <div className="rounded-lg border border-line-strong bg-surface-2 p-4 space-y-3">
            <p className="text-xs text-muted">
              Open this link on the device you want to connect, or paste the code into T3 Code.
              It expires in {result.expiresInMinutes} minutes (at{" "}
              {new Date(result.expiresAt).toLocaleTimeString()}).
            </p>
            {result.pairingUrl && (
              <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded bg-surface px-2 py-1.5 text-xs font-mono">
                  {result.pairingUrl}
                </code>
                <button
                  type="button"
                  onClick={() => void copy(result.pairingUrl!, "url")}
                  className={buttonSecondary}
                >
                  {copied === "url" ? "Copied" : "Copy link"}
                </button>
              </div>
            )}
            {result.token && (
              <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded bg-surface px-2 py-1.5 text-xs font-mono">
                  {result.token}
                </code>
                <button
                  type="button"
                  onClick={() => void copy(result.token!, "token")}
                  className={buttonSecondary}
                >
                  {copied === "token" ? "Copied" : "Copy code"}
                </button>
              </div>
            )}
            <button type="button" onClick={() => setResult(null)} className={buttonSecondary}>
              Hide
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
