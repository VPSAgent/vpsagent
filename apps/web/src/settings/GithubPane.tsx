import { useState, type ReactNode } from "react";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import type { GitCredentialRecord } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { Check, ExternalLink, Loader2 } from "../components/Icons";
import { errorMessage, serverErrorMessage } from "../errors";
import type { DashboardServer } from "../server/server-list";
import { useServerScope } from "../server/ServerScope";
import { useMainApi, useServers } from "../server/ServersProvider";
import { TextField } from "../components/TextField";
import { CardButtons, MoreOptions, SettingsCard } from "./SettingsCard";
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
      const baseMsg = `Connected ${res.accountLogin ? `@${res.accountLogin}` : "GitHub"} (${res.accessibleRepoCount} ${res.accessibleRepoCount === 1 ? "project" : "projects"} found).`;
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
      const baseMsg = `The GitHub token works${res.accountLogin ? ` for @${res.accountLogin}` : ""}: ${res.accessibleRepoCount} ${res.accessibleRepoCount === 1 ? "project" : "projects"} can be opened.`;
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
      setNotice(`“${res.credential.label}” is now used first.`);
      await onRefresh();
    } catch (err) {
      setError(errorMessage(err, "Could not change which token is used first."));
    } finally {
      setGithubBusy(false);
    }
  };

  const handleDeleteGithubCred = async (id: string, label: string) => {
    const ok = await confirm({
      title: `Remove GitHub token "${label}"?`,
      message:
        "Apps already built stay running, but new versions of private projects that use it will need another token.",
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

  const connected = gitCredentials.length > 0;
  const addToken = (
    <form onSubmit={handleAddGithubToken}>
      <ol className="space-y-5">
        <Step number={1} title="Create a token on GitHub">
          <p>Sign in to GitHub, give the token any name, and choose:</p>
          <ul className="list-disc space-y-0.5 pl-5">
            <li>
              Repository access: <strong className="font-medium text-fg">Only select repositories</strong>,
              then pick your projects
            </li>
            <li>
              Repository permissions: <strong className="font-medium text-fg">Contents</strong> on{" "}
              <strong className="font-medium text-fg">Read-only</strong>
            </li>
          </ul>
          <a
            href="https://github.com/settings/personal-access-tokens/new"
            target="_blank"
            rel="noreferrer"
            className={buttonSecondary}
          >
            Open GitHub
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </Step>
        <Step number={2} title="Paste it here">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <TextField
              label="GitHub token"
              type="password"
              autoComplete="off"
              value={githubToken}
              onChange={setGithubToken}
              placeholder="github_pat_..."
              required
              mono
            />
            <TextField
              label="Name (optional)"
              value={githubLabel}
              onChange={setGithubLabel}
              placeholder="My GitHub"
            />
          </div>
        </Step>
      </ol>
      <div className="mt-5">
        <CardButtons>
          <button
            type="submit"
            disabled={githubBusy || !githubToken.trim()}
            className={buttonPrimary}
          >
            {githubBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {githubBusy ? "Checking…" : "Connect"}
          </button>
        </CardButtons>
      </div>
    </form>
  );

  return (
    <SettingsCard
      title="Private GitHub projects"
      status={connected ? { tone: "ok", label: "Connected" } : { tone: "muted", label: "Not connected" }}
      description="Only needed to launch projects that are private on GitHub. You give VPSAgent a read-only token (a password for apps). It is stored locked and never shown to an AI."
    >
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
                    <span className="inline-flex items-center gap-1 text-[13px] text-ok"> Used first </span>
                  )}
                </div>
                <p className="text-[13px] font-mono text-subtle tabular-nums">
                  {cred.tokenHint} &middot;{" "}
                  {cred.lastUsedAt
                    ? `Last used ${formatFullTime(cred.lastUsedAt)}`
                    : `Added ${formatFullTime(cred.createdAt)}`}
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
                    Use first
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

      {connected ? <MoreOptions label="Add another token">{addToken}</MoreOptions> : addToken}
    </SettingsCard>
  );
}

function Step({
  number,
  title,
  children,
}: {
  number: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-3.5">
      <span
        aria-hidden="true"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface-2 text-[13px] font-medium text-fg-2"
      >
        {number}
      </span>
      <div className="min-w-0 flex-1 space-y-3 text-[14px] text-muted">
        <h3 className="text-[15px] font-medium text-fg">{title}</h3>
        {children}
      </div>
    </li>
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
