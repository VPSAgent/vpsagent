import { useState } from "react";
import type { GitCredentialRecord } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { Check, ExternalLink, Loader2, Lock } from "../components/Icons";
import { errorMessage } from "../errors";
import { useApi } from "../server/ServerScope";
import type { PaneProps } from "./types";

export function GithubPane({
  gitCredentials,
  onRefresh,
  setError,
  setNotice,
}: PaneProps & {
  gitCredentials: GitCredentialRecord[];
  onRefresh: () => Promise<void>;
}) {
  const api = useApi();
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
      className="surface-panel rounded-xl p-6 space-y-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-sm font-medium text-fg">
              Private GitHub repositories
            </h2>
            {gitCredentials.length > 0 ? (
              <span className="inline-flex items-center gap-1.5 text-xs text-ok">
                <span className="h-1.5 w-1.5 rounded-full bg-ok" />
                Connected ({gitCredentials.length})
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-fill px-2.5 py-0.5 text-[11px] font-medium text-muted">
                Not connected
              </span>
            )}
          </div>
          <p className="text-xs text-muted leading-relaxed">
            Connect a read-only GitHub token so you and your AI can browse and
            deploy private GitHub repos. Your token is encrypted at rest and
            never shown again or sent to AI chats.
          </p>
        </div>
        <a
          href="https://github.com/settings/personal-access-tokens/new"
          target="_blank"
          rel="noreferrer"
          className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-well px-3 py-1.5 text-xs font-medium text-fg hover:bg-surface-2 shrink-0"
        >
          <span>Create token on GitHub</span>
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      </div>

      <div className="surface-well rounded-lg px-4 py-3 text-xs text-fg-2 space-y-1">
        <p className="font-medium text-fg">
          Quick 3-step setup on GitHub (recommended fine-grained token):
        </p>
        <ol className="list-decimal list-inside space-y-0.5 text-muted">
          <li>
            Choose <strong className="text-fg">Only select repositories</strong> (or All repositories).
          </li>
          <li>
            Under <strong className="text-fg">Repository permissions</strong>, set{" "}
            <strong className="text-fg">Contents</strong> to{" "}
            <strong className="text-fg">Read-only</strong> (Metadata is included automatically).
          </li>
          <li>
            Click <strong className="text-fg">Generate token</strong>, copy it, and paste it below.
          </li>
        </ol>
      </div>

      <form
        onSubmit={handleAddGithubToken}
        className="grid grid-cols-1 md:grid-cols-12 gap-3.5 items-end"
      >
        <div className="md:col-span-5">
          <label className="block text-xs font-medium text-muted mb-1.5">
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
        <div className="md:col-span-4">
          <label className="block text-xs font-medium text-muted mb-1.5">
            Label (optional)
          </label>
          <input
            type="text"
            value={githubLabel}
            onChange={(e) => setGithubLabel(e.target.value)}
            placeholder="Personal GitHub or Work Org"
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
          />
        </div>
        <div className="md:col-span-3">
          <button
            type="submit"
            disabled={githubBusy || !githubToken.trim()}
            className="btn-press w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50 cursor-pointer"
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
                    <span className="text-xs font-mono text-info">
                      @{cred.accountLogin}
                    </span>
                  )}
                  {cred.isDefault && (
                    <span className="inline-flex items-center gap-1 text-xs text-ok">
                      Default
                    </span>
                  )}
                </div>
                <p className="text-xs font-mono text-subtle tabular-nums">
                  {cred.tokenHint} &middot;{" "}
                  {cred.lastUsedAt
                    ? `Last used ${new Date(cred.lastUsedAt).toLocaleString()}`
                    : `Added ${new Date(cred.createdAt).toLocaleDateString()}`}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={githubBusy || testingCredId === cred.id}
                  onClick={() => void handleTestGithubCred(cred.id)}
                  className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-fg hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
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
                    className="btn-press rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-xs font-medium text-fg-2 hover:text-fg disabled:opacity-50 cursor-pointer"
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
                  className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong px-2.5 py-1.5 text-xs font-medium text-muted hover:text-bad hover:border-bad-line disabled:opacity-50 cursor-pointer"
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
