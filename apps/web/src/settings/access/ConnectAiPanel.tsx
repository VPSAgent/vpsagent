import { useState } from "react";
import type { McpConnectionTestResult, McpSnippets } from "../../api";
import { CopyBox } from "../../components/CopyBox";
import { Notice } from "../../components/Notice";
import { buttonSecondary } from "../../components/PageHeader";
import { Tabs } from "../../components/Tabs";
import { useSession } from "../../data/SessionProvider";
import { errorMessage } from "../../errors";
import { useMainApi } from "../../server/ServersProvider";

type Client = "claudeCode" | "t3AndAgy" | "cursor" | "codex" | "genericHttp" | "curlTest";
type AddressSource = "domain" | "tailscale";

const CLIENTS: ReadonlyArray<readonly [Client, string]> = [
  ["claudeCode", "Claude Code"],
  ["t3AndAgy", "T3 / AGY"],
  ["cursor", "Cursor"],
  ["codex", "Codex"],
  ["genericHttp", "Other"],
  ["curlTest", "Test"],
];

/** How to give a key to an AI tool. */
export function ConnectAiPanel({
  snippets,
  rawKey,
  setError,
}: {
  snippets: McpSnippets;
  /** A key made a moment ago, filled in for you. */
  rawKey: string | null;
  setError: (message: string | null) => void;
}) {
  const api = useMainApi();
  const { session, refreshSession, keys } = useSession();
  const { setup } = session;
  const [client, setClient] = useState<Client>("claudeCode");
  const [source, setSource] = useState<AddressSource>(
    snippets.primarySource === "tailscale" ? "tailscale" : "domain",
  );
  const [test, setTest] = useState<McpConnectionTestResult | null>(null);
  const [busy, setBusy] = useState<"test" | "https" | null>(null);

  const domainReady = Boolean(snippets.customDomain?.httpsReady);
  const tailscaleReady = Boolean(snippets.tailscale?.httpsReady);
  const bothReady = domainReady && tailscaleReady;
  const endpoint = bothReady
    ? source === "tailscale"
      ? snippets.tailscale
      : snippets.customDomain
    : null;
  const variant = endpoint?.snippets ?? snippets;
  const text = rawKey
    ? variant[client].split(variant.tokenPlaceholder || "vpsmcp_YOUR_TOKEN_HERE").join(rawKey)
    : variant[client];

  const run = async (kind: "test" | "https", fallback: string, task: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    try {
      await task();
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="surface-panel space-y-5 p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="section-title">Connect your AI tool</h2>
          <p className="mt-1 text-[14px] text-muted">
            {rawKey
              ? "Your new key is already filled in."
              : "Choose your tool and replace the placeholder with your key."}
          </p>
        </div>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() =>
            void run("test", "Could not check the AI connection.", async () => {
              setTest(await api.testMcpConnection());
            })
          }
          className={buttonSecondary}
        >
          {busy === "test" ? "Checking…" : "Check connection"}
        </button>
      </div>

      {setup.domain && !domainReady && (
        <Notice tone="warn">
          <span className="flex flex-wrap items-center justify-between gap-3">
            <span className="min-w-0 break-words">
              The secure address {setup.domain} is not ready yet.
              {setup.tlsError ? ` ${setup.tlsError}` : ""}
              {tailscaleReady && " Your private Tailscale address works."}
            </span>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void run("https", "Could not check the address.", async () => {
                  await api.recheckTls();
                  await Promise.allSettled([refreshSession(), keys.refresh()]);
                })
              }
              className={buttonSecondary}
            >
              {busy === "https" ? "Checking…" : "Check again"}
            </button>
          </span>
        </Notice>
      )}
      {test && (
        <Notice tone={test.ok ? "ok" : "warn"}>
          <strong className="font-semibold">{test.ok ? "It works." : "Attention."}</strong>{" "}
          {test.message}
        </Notice>
      )}

      <div className="flex flex-wrap gap-3">
        <Tabs
          label="AI tool"
          tabs={CLIENTS}
          value={client}
          onChange={setClient}
          panelId="ai-instructions"
        />
        {bothReady && (
          <Tabs
            label="Address to use"
            tabs={[
              ["domain", "Own address"],
              ["tailscale", "Private (Tailscale)"],
            ]}
            value={source}
            onChange={setSource}
            panelId="ai-instructions"
          />
        )}
      </div>
      <div id="ai-instructions" role="tabpanel" aria-label="Instructions">
        <CopyBox key={`${client}:${source}`} text={text} />
      </div>
      <p className="text-[13px] text-muted break-all">
        Address: <span className="font-mono text-fg-2">{endpoint?.url ?? snippets.mcpUrl}</span>
      </p>
    </section>
  );
}
