import { useCallback, useEffect, useState } from "react";
import {
  ApiHttpError,
  isMcpTokenActive,
  type AppRecord,
  type McpConnectionTestResult,
  type McpTokenScope,
  type McpTokenTtlHours,
} from "../api";
import { LogoMark } from "../brand/Logo";
import { Bot, Check, Copy } from "../components/Icons";
import { Notice } from "../components/Notice";
import { buttonSecondary } from "../components/PageHeader";
import { useCopy } from "../components/useCopy";
import { useSession } from "../data/SessionProvider";
import { errorMessage } from "../errors";
import { MAIN_SERVER_ID } from "../server/routes";
import { useMainApi, useServers } from "../server/ServersProvider";
import { PageFallback } from "../shell/PageFallback";

const ENABLE_HOST_ADMIN_CMD =
  "sudo python3 /var/lib/vpsagent/runtime-bridge.py --set-host-admin on && sudo systemctl restart vpsagent-runtime";

const SCOPE_LABELS: Record<
  McpTokenScope,
  { title: string; desc: string; dot: string; text: string }
> = {
  "read-only": {
    title: "Read only",
    desc: "Check server health, inspect GitHub repos, and read logs. Can never change or delete anything.",
    dot: "bg-muted",
    text: "text-fg-2",
  },
  "approval-required": {
    title: "Ask first",
    desc: "Check health and logs, and queue every deploy or change for your Approve click.",
    dot: "bg-warn",
    text: "text-warn",
  },
  "safe-auto-deploy": {
    title: "Deploy freely",
    desc: "Launch, rebuild, restart, and update apps right away, while always asking your approval before deleting an app.",
    dot: "bg-info",
    text: "text-info",
  },
  "auto-approve": {
    title: "Trusted",
    desc: "Launch, update, and delete isolated apps right away. Host-level commands, files, and services still ask for your Approve click.",
    dot: "bg-ok",
    text: "text-ok",
  },
  "host-admin": {
    title: "Full admin (root)",
    desc: "Full hands-free VPS administration: runs shell commands directly on the server as root, edits allowed files, and manages system services without waiting for approval.",
    dot: "bg-bad",
    text: "text-bad",
  },
};

/** AI access keys. They always belong to the main server. */
export function AccessTab() {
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

  if (loaded) return <AccessKeysPage />;
  if (!error) return <PageFallback />;
  return (
    <div className="space-y-3">
      <Notice tone="bad">{error}</Notice>
      <button type="button" onClick={() => void load()} className={buttonSecondary}>
        Try again
      </button>
    </div>
  );
}

function AccessKeysPage() {
  const api = useMainApi();
  const { session, refreshSession, keys } = useSession();
  const { getLastKnown } = useServers();
  const { tokens, snippets, serverTimeOffsetMs, hostAdminEnabled } = keys;
  const { setup } = session;
  const { copiedId, copy } = useCopy();
  const [apps, setApps] = useState<AppRecord[]>(
    () => getLastKnown(MAIN_SERVER_ID).apps ?? [],
  );
  const [name, setName] = useState("");
  const [scope, setScope] = useState<McpTokenScope>("safe-auto-deploy");
  const [ttlHours, setTtlHours] = useState<McpTokenTtlHours>(null);

  useEffect(() => {
    if (!hostAdminEnabled && scope === "host-admin") {
      setScope("safe-auto-deploy");
    }
  }, [hostAdminEnabled, scope]);
  const [restrictApps, setRestrictApps] = useState(false);
  const [selectedSlugs, setSelectedSlugs] = useState<string[]>([]);
  const [customSlugsText, setCustomSlugsText] = useState("");
  const [newCreatedToken, setNewCreatedToken] = useState<{
    id: string;
    expiresAt: string | null;
    rawToken: string;
  } | null>(null);
  const [activeClient, setActiveClient] = useState<
    "claudeCode" | "t3AndAgy" | "cursor" | "codex" | "genericHttp" | "curlTest"
  >("claudeCode");
  const [endpointSource, setEndpointSource] = useState<
    "auto" | "domain" | "tailscale"
  >("auto");
  const [testResult, setTestResult] = useState<McpConnectionTestResult | null>(
    null,
  );
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .listApps()
      .then((res) => {
        if (!cancelled) setApps(res.apps);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api]);

  const onRefresh = async () => {
    await Promise.allSettled([refreshSession(), keys.refresh()]);
  };

  const toggleAllowedSlug = (slug: string) => {
    setSelectedSlugs((prev) =>
      prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug],
    );
  };

  const handleCreateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const extraSlugs = customSlugsText
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const allowedSlugs = restrictApps
        ? Array.from(new Set([...selectedSlugs, ...extraSlugs]))
        : [];
      if (restrictApps && allowedSlugs.length === 0) {
        setError(
          "Pick at least one app or enter an app short ID when app lock is turned on.",
        );
        return;
      }
      const res = await api.createToken(name.trim(), scope, allowedSlugs, ttlHours);
      setNewCreatedToken({ id: res.token.id, expiresAt: res.token.expiresAt, rawToken: res.rawToken });
      setName("");
      setRestrictApps(false);
      setSelectedSlugs([]);
      setCustomSlugsText("");
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not create key."));
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (id: string) => {
    setError(null);
    try {
      await api.revokeToken(id);
      if (newCreatedToken?.id === id) {
        setNewCreatedToken(null);
      }
      setNotice("Access key revoked.");
      await onRefresh();
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 404) {
        await onRefresh();
      }
      setError(errorMessage(err, "Could not revoke pass."));
    }
  };

  const handleCheckGatewayStatus = async () => {
    setTesting(true);
    setError(null);
    try {
      const res = await api.testMcpConnection();
      setTestResult(res);
    } catch (err) {
      setError(errorMessage(err, "Couldn’t check the AI connection."));
    } finally {
      setTesting(false);
    }
  };

  const newRawToken = newCreatedToken?.expiresAt && Date.parse(newCreatedToken.expiresAt) <= Date.now()
    ? null
    : newCreatedToken?.rawToken ?? null;
  const selectedSnippetEndpoint =
    endpointSource === "tailscale" && snippets?.tailscale?.httpsReady
      ? snippets.tailscale
      : endpointSource === "domain" && snippets?.customDomain?.httpsReady
        ? snippets.customDomain
        : null;
  const activeSnippetVariant = selectedSnippetEndpoint?.snippets ?? snippets;
  const rawActiveSnippet = activeSnippetVariant
    ? activeSnippetVariant[activeClient]
    : "";
  const placeholder =
    activeSnippetVariant?.tokenPlaceholder ||
    snippets?.tokenPlaceholder ||
    "vpsmcp_YOUR_TOKEN_HERE";
  const activeSnippet =
    newRawToken && rawActiveSnippet
      ? rawActiveSnippet.split(placeholder).join(newRawToken)
      : rawActiveSnippet;
  const activeMcpUrl = selectedSnippetEndpoint?.url ?? snippets?.mcpUrl ?? "";
  const hasBothRemoteEndpoints = Boolean(
    snippets?.customDomain?.httpsReady && snippets?.tailscale?.httpsReady,
  );
  const customDomainReady = Boolean(
    setup.domain && setup.httpsActive && setup.tlsStatus === "active",
  );
  const tailscaleReady = Boolean(snippets?.tailscale?.httpsReady);
  const gatewayOnline = customDomainReady || tailscaleReady;

  return (
    <div className="space-y-5">
      <Notice tone="bad">{error}</Notice>
      <Notice tone="ok">{notice}</Notice>
      {/* MCP Gateway Hero Card */}
      <section className="surface-panel p-5 sm:p-6 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-[17px] font-semibold tracking-[-0.025em] text-fg">
              MCP gateway
            </h2>
            <span
              className={`inline-flex items-center gap-1.5 rounded-[6px] px-2.5 py-[3px] text-[13px] font-medium ${
                gatewayOnline
                  ? "bg-ok-soft text-cpu"
                  : "bg-surface-2 text-muted"
              }`}
            >
              <span
                className={`h-[7px] w-[7px] rounded-full ${
                  gatewayOnline ? "bg-cpu" : "bg-muted"
                }`}
              />
              {gatewayOnline ? "Online" : "Setup needed"}
            </span>
          </div>
          <p className="mt-1.5 font-mono text-[13px] text-muted break-all">
            {activeMcpUrl || "Connect a domain or Tailscale in Network settings"}
          </p>
        </div>
        <div
          className="hidden sm:flex items-center gap-3 w-[160px] text-cpu shrink-0"
          aria-hidden="true"
        >
          <Bot className="h-8 w-8 shrink-0" />
          <span className="relative flex-1 border-t-2 border-dotted border-[#5f8a79]">
            <span className="absolute left-[46%] -top-[5px] h-2 w-2 rounded-full bg-cpu" />
          </span>
          <LogoMark size={30} className="text-cpu shrink-0" />
        </div>
      </section>
      {snippets && (
        <section className="surface-panel rounded-xl p-6 space-y-4">
          {!snippets.httpsReady ? (
            <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-xs text-warn flex flex-wrap items-center justify-between gap-2">
              <span>
                {setup.domain
                  ? `HTTPS certificate for ${setup.domain} is currently ${setup.tlsStatus}${setup.tlsError ? `: ${setup.tlsError}` : ""}. Remote HTTPS MCP will be advertised once TLS succeeds — or enable Tailscale private HTTPS below with no domain needed.`
                  : "No verified HTTPS address yet. Connect a domain or enable Tailscale private HTTPS below (no domain needed)."}
              </span>
              {setup.domain && (
                <button
                  type="button"
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await api.recheckTls();
                      await onRefresh();
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="btn-press rounded-lg bg-warn px-3 py-1 text-xs font-medium text-on-warn hover:opacity-90 cursor-pointer"
                >
                  Re-check HTTPS
                </button>
              )}
            </div>
          ) : (
            setup.domain &&
            !customDomainReady &&
            tailscaleReady && (
              <div className="rounded-lg border border-line bg-well px-4 py-2.5 text-xs text-fg-2 flex flex-wrap items-center justify-between gap-2">
                <span>
                  Tailscale private HTTPS is active. Your custom domain{" "}
                  <code className="text-warn">{setup.domain}</code> is
                  still{" "}
                  <strong className="font-medium text-warn">
                    {setup.tlsStatus}
                  </strong>
                  .
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await api.recheckTls();
                      await onRefresh();
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="btn-press rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-fg hover:bg-surface-2 cursor-pointer"
                >
                  Re-check HTTPS
                </button>
              </div>
            )
          )}

          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-sm font-medium text-fg">
                  Connect your AI tool
                </h2>
                {tailscaleReady && (
                  <span className="inline-flex items-center gap-1.5 text-xs text-ok">
                    <span className="h-1.5 w-1.5 rounded-full bg-ok" />
                    {customDomainReady
                      ? "Custom domain + Tailscale HTTPS"
                      : "Tailscale private HTTPS"}
                  </span>
                )}
                {newRawToken && (
                  <span className="text-xs font-medium text-ok">
                    New key auto-filled
                  </span>
                )}
              </div>

              {hasBothRemoteEndpoints && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <span className="text-[11px] text-muted">
                    Snippet address:
                  </span>
                  <div className="inline-flex rounded-md border border-line bg-well p-0.5 gap-0.5">
                    <button
                      type="button"
                      onClick={() => setEndpointSource("domain")}
                      className={`btn-press rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
                        (endpointSource === "auto"
                          ? snippets.primarySource !== "tailscale"
                          : endpointSource === "domain")
                          ? "bg-fill text-fg"
                          : "text-muted hover:text-fg"
                      }`}
                    >
                      Custom domain
                    </button>
                    <button
                      type="button"
                      onClick={() => setEndpointSource("tailscale")}
                      className={`btn-press rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
                        (endpointSource === "auto"
                          ? snippets.primarySource === "tailscale"
                          : endpointSource === "tailscale")
                          ? "bg-fill text-fg"
                          : "text-muted hover:text-fg"
                      }`}
                    >
                      Tailscale (private)
                    </button>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2.5 text-xs text-muted">
                {snippets.customDomain && snippets.tailscale ? (
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="inline-flex items-center gap-1.5">
                      <span>Custom domain:</span>
                      <code className="text-fg">
                        {snippets.customDomain.url}
                      </code>
                      <button
                        type="button"
                        onClick={() =>
                          copy(
                            "mcp-url-domain",
                            snippets.customDomain!.url,
                          )
                        }
                        className="inline-flex items-center text-muted hover:text-fg cursor-pointer"
                        title="Copy custom domain MCP URL"
                      >
                        {copiedId === "mcp-url-domain" ? (
                          <Check className="h-3 w-3 text-ok" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span>Tailscale:</span>
                      <code className="text-fg">
                        {snippets.tailscale.url}
                      </code>
                      <button
                        type="button"
                        onClick={() =>
                          copy(
                            "mcp-url-tailscale",
                            snippets.tailscale!.url,
                          )
                        }
                        className="inline-flex items-center text-muted hover:text-fg cursor-pointer"
                        title="Copy Tailscale MCP URL"
                      >
                        {copiedId === "mcp-url-tailscale" ? (
                          <Check className="h-3 w-3 text-ok" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    </span>
                  </div>
                ) : (
                  <span className="inline-flex items-center gap-1.5">
                    <span>Address:</span>
                    <code className="text-fg">{activeMcpUrl}</code>
                    <button
                      type="button"
                      onClick={() => copy("mcp-url-primary", activeMcpUrl)}
                      className="inline-flex items-center text-muted hover:text-fg cursor-pointer"
                      title="Copy MCP URL"
                    >
                      {copiedId === "mcp-url-primary" ? (
                        <Check className="h-3 w-3 text-ok" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </span>
                )}
                <button
                  type="button"
                  disabled={testing}
                  onClick={handleCheckGatewayStatus}
                  className="btn-press inline-flex items-center gap-1 rounded-md border border-line-strong bg-well px-2 py-0.5 text-[11px] font-medium text-fg hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
                >
                  {testing ? "Checking..." : "Check gateway"}
                </button>
              </div>
            </div>
            <div
              role="tablist"
              aria-label="AI client snippets"
              className="inline-flex flex-wrap rounded-lg border border-line bg-well p-1 gap-0.5"
              onKeyDown={(e) => {
                if (
                  e.key !== "ArrowLeft" &&
                  e.key !== "ArrowRight" &&
                  e.key !== "Home" &&
                  e.key !== "End"
                ) {
                  return;
                }
                e.preventDefault();
                const order = [
                  "claudeCode",
                  "t3AndAgy",
                  "cursor",
                  "codex",
                  "genericHttp",
                  "curlTest",
                ] as const;
                const idx = order.indexOf(activeClient);
                const next =
                  e.key === "Home"
                    ? order[0]
                    : e.key === "End"
                      ? order[order.length - 1]!
                      : e.key === "ArrowRight"
                        ? order[(idx + 1) % order.length]!
                        : order[(idx - 1 + order.length) % order.length]!;
                setActiveClient(next);
                document.getElementById(`mcp-client-tab-${next}`)?.focus();
              }}
            >
              {(
                [
                  ["claudeCode", "Claude Code"],
                  ["t3AndAgy", "T3 / AGY"],
                  ["cursor", "Cursor"],
                  ["codex", "Codex"],
                  ["genericHttp", "HTTP"],
                  ["curlTest", "Curl"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  id={`mcp-client-tab-${id}`}
                  role="tab"
                  aria-selected={activeClient === id}
                  aria-controls="mcp-client-snippet-panel"
                  tabIndex={activeClient === id ? 0 : -1}
                  type="button"
                  onClick={() => setActiveClient(id)}
                  className={`btn-press rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                    activeClient === id
                      ? "bg-fill text-fg"
                      : "text-muted hover:text-fg"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {testResult && (
            <div
              className={`rounded-lg border px-4 py-3 text-xs ${
                testResult.ok
                  ? "border-line-strong bg-fill text-fg"
                  : "border-warn-line bg-warn-soft text-warn"
              }`}
            >
              <span className="font-medium">
                {testResult.ok ? "Gateway healthy: " : "Attention: "}
              </span>
              {testResult.message}
            </div>
          )}

          <div
            id="mcp-client-snippet-panel"
            role="tabpanel"
            aria-labelledby={`mcp-client-tab-${activeClient}`}
            className="relative"
          >
            <pre className="surface-well rounded-lg p-4 pr-24 text-xs font-mono text-fg whitespace-pre-wrap break-all leading-relaxed">
              {activeSnippet}
            </pre>
            <button
              type="button"
              onClick={() => copy("snippet", activeSnippet)}
              className="btn-press absolute top-3 right-3 inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-surface-2 px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface-2 cursor-pointer"
            >
              {copiedId === "snippet" ? (
                <Check className="h-3.5 w-3.5 text-ok" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copiedId === "snippet" ? "Copied" : "Copy"}
            </button>
          </div>
        </section>
      )}
      <section className="surface-panel rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-line flex items-center justify-between">
          <h2 className="text-sm font-medium text-fg">
            Access keys
            <span className="ml-2 text-xs font-normal text-muted tabular-nums">
              ({tokens.length})
            </span>
          </h2>
        </div>

        {tokens.length === 0 ? (
          <p className="p-6 text-sm text-muted">
            No access keys yet. Create one below to connect your AI
            coding assistant.
          </p>
        ) : (
          <div className="divide-y divide-line">
            {tokens.map((tok) => {
              const info = SCOPE_LABELS[tok.scope];
              const active = isMcpTokenActive(tok, serverTimeOffsetMs);
              return (
                <div
                  key={tok.id}
                  className="row-interactive flex flex-wrap items-center justify-between gap-4 px-6 py-4"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span
                        className={`text-sm font-medium break-all ${
                          !active
                            ? "line-through text-subtle"
                            : "text-fg"
                        }`}
                      >
                        {tok.name}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1.5 text-xs font-medium ${info.text}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${info.dot}`} />
                        {info.title}
                      </span>
                      {tok.allowedSlugs.length > 0 && (
                        <span className="inline-flex items-center gap-1 text-xs font-mono text-info">
                          {tok.allowedSlugs.join(", ")}
                        </span>
                      )}
                      {active &&
                        tok.scope === "host-admin" &&
                        !hostAdminEnabled && (
                          <span className="text-xs text-warn">
                            App actions only (host admin is off)
                          </span>
                        )}
                      {!active && (
                        <span className="text-xs text-bad">{tok.revokedAt ? "Turned off" : "Expired"}</span>
                      )}
                    </div>
                    <p className="text-xs font-mono text-subtle tabular-nums">
                      {tok.tokenPrefix}•••••••• &middot;{" "}
                      {tok.lastUsedAt
                        ? `Last used ${new Date(tok.lastUsedAt).toLocaleString()}`
                        : "Never used yet"}
                    </p>
                    {!tok.revokedAt && (
                      <p className="text-xs text-muted tabular-nums">
                        {tok.expiresAt
                          ? `${active ? "Expires" : "Expired"} ${new Date(tok.expiresAt).toLocaleString()}`
                          : "Never expires"}
                      </p>
                    )}
                  </div>
                  {active && (
                    <button
                      type="button"
                      onClick={() => handleRevoke(tok.id)}
                      className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-line-strong px-3 py-1.5 text-xs font-medium text-muted hover:text-bad hover:border-bad-line cursor-pointer"
                    >
                      Turn off
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
      <section className="surface-panel rounded-xl p-6 space-y-5">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-medium text-fg">
            New access key
          </h2>
        </div>

        <form onSubmit={handleCreateToken} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-muted mb-1.5">
                Name
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Claude Code on MacBook"
                required
                className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
              />
            </div>
            <label className="block">
              <span className="block text-xs font-medium text-muted mb-1.5">
                Expires after
              </span>
              <select
                value={ttlHours ?? ""}
                onChange={(event) => setTtlHours(
                  event.target.value ? Number(event.target.value) as McpTokenTtlHours : null,
                )}
                className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
              >
                <option value="">Never</option>
                <option value="1">1 hour</option>
                <option value="24">1 day</option>
                <option value="168">1 week</option>
              </select>
            </label>
            <div className="md:col-span-2 min-w-0">
              <label className="block text-xs font-medium text-muted mb-1.5">
                Permission level
              </label>
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as McpTokenScope)}
                className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
              >
                <option value="safe-auto-deploy">
                  Deploy freely — asks before deleting (recommended)
                </option>
                <option value="approval-required">
                  Ask first — every change needs your approval
                </option>
                <option value="read-only">Read only — can’t change anything</option>
                <option value="auto-approve">
                  Trusted — apps freely, server commands ask
                </option>
                <option value="host-admin" disabled={!hostAdminEnabled}>
                  {hostAdminEnabled
                    ? "Full admin — unrestricted root access"
                    : "Full admin — unavailable (host administration is off)"}
                </option>
              </select>
            </div>
          </div>

          <p className="text-xs text-muted">{SCOPE_LABELS[scope].desc}</p>
          {!hostAdminEnabled && (
            <div className="surface-well rounded-lg px-4 py-3 text-xs text-muted space-y-2">
              <p className="text-fg font-medium">
                Host administration is off by default on this server
              </p>
              <p className="leading-relaxed">
                AI keys can deploy and manage apps safely, while{" "}
                <strong className="font-medium text-fg">
                  Full admin (root)
                </strong>{" "}
                keys and server-wide host actions (shell commands, writing
                or deleting host files, restarting the VPS, changing system services, and
                Docker clean-up) are blocked. To turn host administration
                on, connect to your server over SSH and run:
              </p>
              <div className="flex items-center gap-2">
                <code className="flex-1 overflow-x-auto rounded-md border border-line bg-canvas px-2.5 py-1.5 font-mono text-[11px] text-fg">
                  {ENABLE_HOST_ADMIN_CMD}
                </code>
                <button
                  type="button"
                  onClick={() =>
                    copy("enable-host-admin-cmd", ENABLE_HOST_ADMIN_CMD)
                  }
                  className="btn-press inline-flex items-center gap-1 rounded-md border border-line-strong bg-surface px-2.5 py-1.5 text-[11px] font-medium text-fg hover:bg-surface-2 cursor-pointer"
                >
                  {copiedId === "enable-host-admin-cmd" ? (
                    <Check className="h-3 w-3 text-ok" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {copiedId === "enable-host-admin-cmd" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          )}
          <div className="surface-well rounded-lg p-4 space-y-3">
            <label className="inline-flex items-center gap-2 text-xs font-medium text-fg cursor-pointer">
              <input
                type="checkbox"
                checked={restrictApps}
                onChange={(e) => setRestrictApps(e.target.checked)}
                className="rounded border-line-strong bg-canvas accent-fg"
              />
              Only allow specific apps (optional)
            </label>

            {restrictApps && (
              <div className="space-y-3 pt-1">
                {apps.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {apps.map((app) => {
                      const checked = selectedSlugs.includes(app.slug);
                      return (
                        <button
                          key={app.slug}
                          type="button"
                          onClick={() => toggleAllowedSlug(app.slug)}
                          className={`btn-press rounded-lg border px-2.5 py-1 text-xs font-mono cursor-pointer ${
                            checked
                              ? "border-info-line bg-info-soft text-info"
                              : "border-line-strong bg-surface text-muted hover:text-fg"
                          }`}
                        >
                          {checked ? "✓ " : "+ "}
                          {app.slug}
                        </button>
                      );
                    })}
                  </div>
                )}
                <div>
                  <label className="block text-xs text-muted mb-1.5">
                    Or type allowed app short IDs separated by commas
                  </label>
                  <input
                    type="text"
                    value={customSlugsText}
                    onChange={(e) => setCustomSlugsText(e.target.value)}
                    placeholder="my-blog, landing-page"
                    className="field-input w-full rounded-lg px-3 py-1.5 text-xs font-mono"
                  />
                </div>
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={busy}
            className="btn-press inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50 cursor-pointer"
          >
            Create key
          </button>
        </form>

        {newRawToken && (
          <div className="rounded-xl border border-line bg-surface-2 p-4 space-y-2">
            <p className="text-xs font-medium text-ok">
              Copy this key now. For your safety it will never be shown again:
            </p>
            <p className="text-xs text-muted">
              {newCreatedToken?.expiresAt
                ? `Expires ${new Date(newCreatedToken.expiresAt).toLocaleString()}. Pending requests will be cancelled then.`
                : "This key stays active until you turn it off."}
            </p>
            <div className="flex items-center gap-2">
              <code className="surface-well flex-1 overflow-x-auto rounded-lg px-3 py-2 text-xs font-mono text-fg">
                {newRawToken}
              </code>
              <button
                type="button"
                onClick={() => copy("new-token", newRawToken)}
                className="btn-press inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-on-primary hover:bg-primary-hover cursor-pointer"
              >
                {copiedId === "new-token" ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copiedId === "new-token" ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
