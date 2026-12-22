import { useState } from "react";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import type { GitCredentialRecord } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { Check, ExternalLink, Loader2, Lock } from "../components/Icons";
import { errorMessage, serverErrorMessage } from "../errors";
import type { DashboardServer } from "../server/server-list";
import { useServerScope } from "../server/ServerScope";
import { useMainApi, useServers } from "../server/ServersProvider";
import type { PaneProps } from "./types";
import { formatFullTime } from "../format";

export function GithubPane({
  gitCredentials,
  onRefresh,
  setError,
  setNotice,
}: PaneProps & {
  gitCredentials: GitCredentialRecord[];
  onRefresh: () => Promise<void>;
}) {
  const { api, server } = useServerScope();
  const others = useServers().servers.filter((s) => !s.isMain && s.managed);
  const confirm = useConfirm();
  const [githubToken, setGithubToken] = useState("");
  const [githubLabel, setGithubLabel] = useState("");
  const [githubBusy, setGithubBusy] = useState(false);
  const [testingCredId, setTestingCredId] = useState<string | null>(null);

  const handleAddGithubToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!githubToken.trim()) return;
    setGithubBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createGitCredential({
        label: githubLabel.trim() || undefined,
        token: githubToken.trim(),
      });
      setGithubToken("");
      setGithubLabel("");
      const baseMsg = `Connected ${res.accountLogin ? `@${res.accountLogin}` : "GitHub"} (${res.accessibleRepoCount} ${res.accessibleRepoCount === 1 ? "repo" : "repos"} visible).`;
      setNotice(res.warning ? `${baseMsg} ${res.warning}` : baseMsg);
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not verify or save GitHub token."));
    } finally {
      setGithubBusy(false);
    }
  };

  const handleTestGithubCred = async (id: string) => {
    setTestingCredId(id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.testGitCredential(id);
      const baseMsg = `GitHub token verified${res.accountLogin ? ` for @${res.accountLogin}` : ""}: ${res.accessibleRepoCount} ${res.accessibleRepoCount === 1 ? "repo" : "repos"} accessible.`;
      setNotice(res.warning ? `${baseMsg} ${res.warning}` : baseMsg);
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "GitHub token check failed."));
    } finally {
      setTestingCredId(null);
    }
  };

  const handleSetDefaultGithubCred = async (id: string) => {
    setGithubBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.setDefaultGitCredential(id);
      setNotice(`Set "${res.credential.label}" as the default GitHub token.`);
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not update default GitHub token."));
    } finally {
      setGithubBusy(false);
    }
  };

  const handleDeleteGithubCred = async (id: string, label: string) => {
    const ok = await confirm({
      title: `Remove GitHub token "${label}"?`,
      message:
        "Apps already built stay running, but future rebuilds of private repos using this token will need another token.",
      confirmLabel: "Remove token",
      danger: true,
    });
    if (!ok) return;
    setGithubBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.deleteGitCredential(id);
      setNotice(`Removed GitHub token "${label}".`);
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not remove GitHub token."));
    } finally {
      setGithubBusy(false);
    }
  };

  return (
    <section
      className="surface-panel p-5 sm:p-6 space-y-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="section-title">
              Private GitHub repositories
            </h2>
            {gitCredentials.length > 0 ? (
              <span className="inline-flex items-center gap-1.5 text-[13px] text-ok">
                <span className="h-1.5 w-1.5 rounded-full bg-ok" />
                Connected ({gitCredentials.length})
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-fill px-2.5 py-0.5 text-[12px] font-medium text-muted">
                Not connected
              </span>
            )}
          </div>
          <p className="text-[13px] text-muted leading-relaxed">
            Connect a read-only GitHub token so you and your AI can browse and
            deploy your private projects. A token is a
            password for apps. It is stored locked, never shown again and never sent to an AI.
          </p>
        </div>
        <a
          href="https://github.com/settings/personal-access-tokens/new"
          target="_blank"
          rel="noreferrer"
          className={`${buttonSecondary} shrink-0`}
        >
          <span>Create token on GitHub</span>
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      </div>

      <div className="surface-well rounded-lg px-4 py-3 text-[13px] text-fg-2 space-y-1">
        <p className="font-medium text-fg">
          On GitHub, in 3 steps:
        </p>
        <ol className="list-decimal list-inside space-y-0.5 text-muted">
          <li>
            Choose <strong className="text-fg">Only select repositories</strong> (or All repositories).
          </li>
          <li>
            Under <strong className="text-fg">Repository permissions</strong>, set{" "}
            <strong className="text-fg">Contents</strong> to{" "}
            <strong className="text-fg">Read-only</strong> (GitHub adds “Metadata” itself).
          </li>
          <li>
            Click <strong className="text-fg">Generate token</strong>, copy it, and paste it below.
          </li>
        </ol>
      </div>

      <form
        onSubmit={handleAddGithubToken}
        className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-end"
      >
        <div className="lg:col-span-5">
          <label className="field-label">
            GitHub personal access token
          </label>
          <input
            type="password"
            value={githubToken}
            onChange={(e) => setGithubToken(e.target.value)}
            placeholder="github_pat_... or ghp_..."
            required
            autoComplete="off"
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm font-mono"
          />
        </div>
        <div className="lg:col-span-4">
          <label className="field-label">
            Name (optional)
          </label>
          <input
            type="text"
            value={githubLabel}
            onChange={(e) => setGithubLabel(e.target.value)}
            placeholder="My GitHub"
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
          />
        </div>
        <div className="lg:col-span-3">
          <button
            type="submit"
            disabled={githubBusy || !githubToken.trim()}
            className={`${buttonPrimary} min-h-[42px] w-full`}
          >
            {githubBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Lock className="h-3.5 w-3.5" />
            )}
            {githubBusy ? "Verifying..." : "Verify & connect"}
          </button>
        </div>
      </form>

      {gitCredentials.length > 0 && (
        <div className="divide-y divide-line rounded-lg border border-line bg-canvas">
          {gitCredentials.map((cred) => (
            <div
              key={cred.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-fg">
                    {cred.label}
                  </span>
                  {cred.accountLogin && (
                    <span className="text-[13px] font-mono text-info">
                      @{cred.accountLogin}
                    </span>
                  )}
                  {cred.isDefault && (
                    <span className="inline-flex items-center gap-1 text-[13px] text-ok">
                      Default
                    </span>
                  )}
                </div>
                <p className="text-[13px] font-mono text-subtle tabular-nums">
                  {cred.tokenHint} &middot;{" "}
                  {cred.lastUsedAt
                    ? `Last used ${formatFullTime(cred.lastUsedAt)}`
                    : `Added ${new Date(cred.createdAt).toLocaleDateString()}`}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={githubBusy || testingCredId === cred.id}
                  onClick={() => void handleTestGithubCred(cred.id)}
                  className={buttonSecondary}
                >
                  {testingCredId === cred.id ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Check className="h-3 w-3 text-ok" />
                  )}
                  Test
                </button>
                {!cred.isDefault && (
                  <button
                    type="button"
                    disabled={githubBusy}
                    onClick={() => void handleSetDefaultGithubCred(cred.id)}
                    className={buttonSecondary}
                  >
                    Set default
                  </button>
                )}
                <button
                  type="button"
                  disabled={githubBusy}
                  onClick={() =>
                    void handleDeleteGithubCred(cred.id, cred.label)
                  }
                  className={`${buttonGhost} hover:text-bad`}
                >
                  Remove
                </button>
              </div>
              {server.isMain && others.length > 0 && (
                <ShareCredential credential={cred} servers={others} setError={setError} setNotice={setNotice} />
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** Gives another server its own copy, so it can open the same private projects. */
function ShareCredential({
  credential,
  servers,
  setError,
  setNotice,
}: PaneProps & { credential: GitCredentialRecord; servers: DashboardServer[] }) {
  const api = useMainApi();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedTo, setCopiedTo] = useState<ReadonlySet<string>>(new Set());

  const share = async (server: DashboardServer) => {
    setBusyId(server.id);
    setError(null);
    try {
      await api.shareGitCredential(server.id, credential.id);
      setCopiedTo((prev) => new Set(prev).add(server.id));
      setNotice(`${server.name} can use “${credential.label}” now.`);
    } catch (err) {
      setError(serverErrorMessage(err, "Could not copy the GitHub access."));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex basis-full flex-wrap items-center gap-2 border-t border-rule pt-3">
      <span className="text-[13px] text-muted">Also use on:</span>
      {servers.map((server) => {
        const copied = copiedTo.has(server.id);
        const away = server.connection !== "connected";
        return (
          <button
            key={server.id}
            type="button"
            disabled={busyId !== null || copied || away}
            title={away ? `${server.name} is not reachable` : undefined}
            aria-label={`Also use ${credential.label} on ${server.name}`}
            onClick={() => void share(server)}
            className={buttonSecondary}
          >
            {copied && <Check className="h-3.5 w-3.5 text-ok" />}
            {server.name}
          </button>
        );
      })}
    </div>
  );
}
