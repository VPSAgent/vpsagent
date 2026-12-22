import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AppRecord,
  CompanionService,
  DeploymentRecord,
  GitCredentialRecord,
  GitInspectResult,
  GithubRepoSummary,
} from "../api";
import { Loader2, RefreshCw } from "../components/Icons";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { Tabs } from "../components/Tabs";
import { parseEnvBlock } from "../env-utils";
import { errorMessage } from "../errors";
import { ActionGate, useServerScope } from "../server/ServerScope";
import { pickUnusedSlug } from "./app-slugs";
import { GithubAccessOffer } from "./GithubAccessOffer";

interface CreateAppFormProps {
  /** While closed the form shows nothing but keeps what was typed. */
  open: boolean;
  apps: AppRecord[];
  appsBaseDomain: string | null;
  git: {
    credentials: GitCredentialRecord[];
    loaded: boolean;
    refresh: () => Promise<void>;
  };
  onClose: () => void;
  onLaunched: (deployment: DeploymentRecord | null) => void;
  setError: (message: string | null) => void;
  setNotice: (message: string | null) => void;
}

export function CreateAppForm({
  open,
  apps,
  appsBaseDomain,
  git,
  onClose,
  onLaunched,
  setError,
  setNotice,
}: CreateAppFormProps) {
  const { api } = useServerScope();
  const gitCredentials = git.credentials;
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [sourceType, setSourceType] = useState<"git" | "image">("git");
  const [image, setImage] = useState("nginxinc/nginx-unprivileged:alpine");
  const [gitRepoUrl, setGitRepoUrl] = useState("");
  const [gitBranch, setGitBranch] = useState("");
  const [gitCredentialId, setGitCredentialId] = useState("");
  const [githubRepos, setGithubRepos] = useState<GithubRepoSummary[]>([]);
  const [reposHasMore, setReposHasMore] = useState(false);
  const [reposLoading, setReposLoading] = useState(false);
  const [repoFilter, setRepoFilter] = useState("");
  const [reposError, setReposError] = useState<string | null>(null);
  const manualFieldsRef = useRef<Set<string>>(new Set());
  const [dockerfilePath, setDockerfilePath] = useState("auto");
  const [internalPort, setInternalPort] = useState("");
  const [domain, setDomain] = useState("");
  const [noDomain, setNoDomain] = useState(false);
  const [withPostgres, setWithPostgres] = useState(false);
  const [withRedis, setWithRedis] = useState(false);
  const [envText, setEnvText] = useState("");
  const [inspectingGit, setInspectingGit] = useState(false);
  const [gitPreview, setGitPreview] = useState<GitInspectResult | null>(null);
  const [creating, setCreating] = useState(false);
  const reposAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => reposAbortRef.current?.abort(), []);

  useEffect(() => {
    if (open) return;
    setGitCredentialId("");
    setRepoFilter("");
    manualFieldsRef.current.clear();
  }, [open]);

  const loadGithubRepos = useCallback(
    async (queryText?: string) => {
      reposAbortRef.current?.abort();
      if (gitCredentials.length === 0) {
        setGithubRepos([]);
        setReposHasMore(false);
        return;
      }
      const controller = new AbortController();
      reposAbortRef.current = controller;
      setReposLoading(true);
      setReposError(null);
    try {
        const res = await api.listGithubRepos({
          ...(queryText?.trim() ? { query: queryText.trim() } : {}),
          limit: 50,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setGithubRepos(res.repos);
        setReposHasMore(Boolean(res.hasMore));
        if (res.errors.length > 0 && res.repos.length === 0) {
          setReposError(res.errors[0]!.error);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setReposError(errorMessage(err, "Could not load your GitHub repositories."));
      } finally {
        if (reposAbortRef.current === controller) {
          setReposLoading(false);
        }
      }
    },
    [api, gitCredentials.length],
  );

  useEffect(() => {
    if (!open || sourceType !== "git" || gitCredentials.length === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      void loadGithubRepos(repoFilter);
    }, repoFilter.trim() ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [gitCredentials.length, loadGithubRepos, repoFilter, open, sourceType]);

  const resetInferredBuildFields = () => {
    const manual = manualFieldsRef.current;
    if (!manual.has("dockerfile")) setDockerfilePath("auto");
    if (!manual.has("port")) setInternalPort("");
    if (!manual.has("postgres")) setWithPostgres(false);
    if (!manual.has("redis")) setWithRedis(false);
    if (!manual.has("domain")) setDomain("");
  };

  const handleSelectGithubRepo = (repo: GithubRepoSummary) => {
    setGitRepoUrl(repo.htmlUrl);
    setGitPreview(null);
    resetInferredBuildFields();
    const manual = manualFieldsRef.current;
    if (!manual.has("branch")) {
      setGitBranch(repo.defaultBranch ?? "");
    }
    if (!manual.has("slug")) {
      setSlug(pickUnusedSlug(repo.name, repo.owner, apps));
    }
    if (!manual.has("name")) {
      const displayName = repo.name
        .replace(/[-_.]+/g, " ")
        .replace(/\b\w/g, (ch) => ch.toUpperCase())
        .slice(0, 100);
      if (displayName) {
        setName(displayName);
      }
    }
  };

  const handleInspectGit = async () => {
    if (!gitRepoUrl.trim()) {
      setError("Paste an HTTPS GitHub link first.");
      return;
    }
    setInspectingGit(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.inspectGitRepo(
        gitRepoUrl.trim(),
        gitBranch.trim() || null,
        dockerfilePath.trim() || "auto",
        gitCredentialId || null,
      );
      const info = res.inspect;
      setGitPreview(info);
      const manual = manualFieldsRef.current;
      if (!manual.has("name")) setName(info.suggestedName);
      if (!manual.has("slug")) {
        setSlug(pickUnusedSlug(info.suggestedSlug, null, apps));
      }
      if (!manual.has("branch") && info.resolvedBranch) {
        setGitBranch(info.resolvedBranch);
      }
      if (!manual.has("dockerfile")) {
        setDockerfilePath(info.hasDockerfile ? info.dockerfilePath : "auto");
      }
      if (!manual.has("port")) {
        setInternalPort(String(info.suggestedPort));
      }
      if (!manual.has("postgres")) {
        setWithPostgres(info.suggestedCompanions.includes("postgres"));
      }
      if (!manual.has("redis")) {
        setWithRedis(info.suggestedCompanions.includes("redis"));
      }
      setNotice(info.buildPlanSummary);
    } catch (err) {
      setGitPreview(null);
      setError(errorMessage(err, "Could not inspect GitHub repo."));
    } finally {
      setInspectingGit(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setCreating(true);
    try {
      const companions: CompanionService[] = [];
      if (withPostgres) companions.push({ type: "postgres" });
      if (withRedis) companions.push({ type: "redis" });

      const parsedEnvBlock = parseEnvBlock(envText);
      if (parsedEnvBlock.errors.length > 0) {
        throw new Error(parsedEnvBlock.errors[0]!.message);
      }
      const parsedEnv: Record<string, string> = {};
      for (const entry of parsedEnvBlock.vars) {
        parsedEnv[entry.key] = entry.value;
      }

      const parsedPort = internalPort.trim()
        ? Number.parseInt(internalPort, 10)
        : undefined;

      const res = await api.deployApp(
        {
          slug: slug.trim().toLowerCase(),
          name: name.trim(),
          sourceType,
          image: sourceType === "image" ? image.trim() : null,
          gitRepoUrl: sourceType === "git" ? gitRepoUrl.trim() : null,
          gitBranch: sourceType === "git" ? gitBranch.trim() || null : null,
          ...(sourceType === "git" && gitCredentialId
            ? { gitCredentialId }
            : {}),
          dockerfilePath:
            sourceType === "git"
              ? dockerfilePath.trim() || "auto"
              : "Dockerfile",
          ...(noDomain
            ? { noDomain: true, domain: null }
            : domain.trim()
              ? { domain: domain.trim() }
              : {}),
          ...(parsedPort && Number.isFinite(parsedPort)
            ? { internalPort: parsedPort }
            : {}),
          cpuLimit: "0.5",
          memoryLimitMb: 512,
          companions,
          envVars: parsedEnv,
          createOnly: true,
        },
        true,
      );

          setGitPreview(null);
      manualFieldsRef.current.clear();
      setSlug("");
      setName("");
      setGitRepoUrl("");
      setGitBranch("");
      setGitCredentialId("");
      setRepoFilter("");
      setDockerfilePath("auto");
      setInternalPort("");
      setDomain("");
      setNoDomain(false);
      setWithPostgres(false);
      setWithRedis(false);
      setEnvText("");

      onLaunched(res.deployment ?? null);
    } catch (err) {
      setError(errorMessage(err, "Could not launch app."));
    } finally {
      setCreating(false);
    }
  };

  if (!open) return null;

  return (
    <ActionGate>
      <form
        onSubmit={handleCreate}
        className="surface-panel max-w-[860px] space-y-6 p-5 sm:p-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="section-title">Where does the app come from?</h2>
          <Tabs
            label="Where the app comes from"
            tabs={[
              ["git", "GitHub"],
              ["image", "Docker image"],
            ]}
            value={sourceType}
            onChange={setSourceType}
            panelId="app-source"
          />
        </div>

        {sourceType === "git" ? (
          <div
            id="app-source"
            role="tabpanel"
            aria-label="Where the app comes from"
            className="space-y-4"
          >
            {gitCredentials.length > 0 ? (
              <div className="surface-well rounded-lg p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-fg">
                    Your GitHub projects
                  </span>
                  <div className="flex w-full items-center gap-2 sm:w-auto">
                    <input
                      type="text"
                      value={repoFilter}
                      onChange={(e) => setRepoFilter(e.target.value)}
                      placeholder="Search projects"
                      className="field-input w-0 min-w-0 flex-1 rounded-[8px] px-3 py-2 text-[14px] sm:w-52 sm:flex-none"
                    />
                    <button
                      type="button"
                      disabled={reposLoading}
                      onClick={() => void loadGithubRepos(repoFilter)}
                      className={buttonSecondary}
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${reposLoading ? "animate-spin" : ""}`}
                      />
                      Refresh
                    </button>
                  </div>
                </div>

                {reposError && (
                  <p className="text-[13px] text-bad">{reposError}</p>
                )}

                {reposLoading && githubRepos.length === 0 ? (
                  <p className="text-[13px] text-muted">
                    Loading your projects…
                  </p>
                ) : githubRepos.length === 0 ? (
                  <p className="text-[13px] text-muted">
                    {repoFilter.trim()
                      ? reposHasMore
                        ? "No matches in the 500 most recently updated repositories — paste any GitHub URL below to deploy it directly."
                        : "No repositories match that search."
                      : "No projects found with your GitHub token. Check that it may read “Contents”, or paste a link below."}
                  </p>
                ) : (
                  <>
                    <div className="max-h-44 overflow-y-auto divide-y divide-line rounded-md border border-line bg-canvas">
                      {githubRepos.map((repo) => {
                        const selected =
                          gitRepoUrl.trim().replace(/\/+$/, "") ===
                          repo.htmlUrl;
                        return (
                          <button
                            key={`${repo.credentialId}:${repo.fullName}`}
                            type="button"
                            onClick={() => handleSelectGithubRepo(repo)}
                            className={`w-full text-left px-3 py-2 flex items-center justify-between gap-3 text-[13px] cursor-pointer transition-colors ${
                              selected
                                ? "bg-ok-soft text-fg"
                                : "hover:bg-fill text-fg-2"
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-mono font-medium truncate">
                                  {repo.fullName}
                                </span>
                                {repo.private ? (
                                  <span className="inline-flex items-center gap-1 rounded bg-warn-soft px-1.5 py-0.5 text-[12px] font-medium text-warn shrink-0">
                                    Private
                                  </span>
                                ) : (
                                  <span className="rounded bg-fill px-1.5 py-0.5 text-[12px] text-muted shrink-0">
                                    Public
                                  </span>
                                )}
                              </div>
                              {repo.description && (
                                <p className="text-[12px] text-subtle truncate mt-0.5">
                                  {repo.description}
                                </p>
                              )}
                            </div>
                            <div className="text-right shrink-0 text-[12px] text-subtle font-mono">
                              {repo.defaultBranch ?? "main"}
                              {gitCredentials.length > 1 && (
                                <span className="block text-[12px] text-muted font-sans">
                                  {repo.credentialLabel}
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                    {reposHasMore && (
                      <p className="text-[12px] text-muted">
                        {repoFilter.trim()
                          ? `Showing up to ${githubRepos.length} recent matches — refine your search or paste any GitHub URL below if you don't see your repo.`
                          : `Showing the ${githubRepos.length} most recently updated repositories — search above or paste any GitHub URL below.`}
                      </p>
                    )}
                  </>
                )}
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2.5 items-end">
              <div className="flex-1 min-w-[260px]">
                <label className="field-label">
                  Link to the GitHub project
                </label>
                <input
                  type="url"
                  value={gitRepoUrl}
                  onChange={(e) => {
                    setGitRepoUrl(e.target.value);
                    setGitPreview(null);
                    resetInferredBuildFields();
                  }}
                  placeholder="https://github.com/owner/repo"
                  required
                  className="field-input w-full rounded-lg px-3.5 py-2 text-sm font-mono"
                />
              </div>
              <button
                type="button"
                disabled={inspectingGit || !gitRepoUrl.trim()}
                onClick={handleInspectGit}
                className={buttonSecondary}
              >
                {inspectingGit ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : null}
                {inspectingGit ? "Looking…" : "Look and fill in"}
              </button>
            </div>

            {git.loaded && gitCredentials.length === 0 && (
              <GithubAccessOffer
                onCopied={git.refresh}
                setError={setError}
                setNotice={setNotice}
              />
            )}

            {gitCredentials.length > 1 && (
              <div>
                <label className="field-label">
                  GitHub access token
                </label>
                <select
                  value={gitCredentialId}
                  onChange={(e) => setGitCredentialId(e.target.value)}
                  className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
                >
                  <option value="">Auto (public or default token)</option>
                  {gitCredentials.map((cred) => (
                    <option key={cred.id} value={cred.id}>
                      {cred.label}
                      {cred.accountLogin ? ` (@${cred.accountLogin})` : ""}
                      {cred.isDefault ? " — Default" : ""}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {gitPreview && (
              <div className="rounded-lg border border-info-line bg-info-soft p-3.5 space-y-1.5 text-[13px]">
                <div className="flex flex-wrap items-center gap-2 text-info font-medium">
                  <span>{gitPreview.buildPlanSummary}</span>
                </div>
                {gitPreview.envExampleKeys.length > 0 && (
                  <p className="text-fg-2">
                    Detected settings from <code>.env.example</code>:{" "}
                    <span className="font-mono text-warn">
                      {gitPreview.envExampleKeys.map((k) => k.key).join(", ")}
                    </span>{" "}
                    (fill them below or safely later in Hidden Settings).
                  </p>
                )}
                {gitPreview.notes.map((n, i) => (
                  <p key={i} className="text-muted">
                    {n}
                  </p>
                ))}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="field-label">
                  Branch (optional)
                </label>
                <input
                  type="text"
                  value={gitBranch}
                  onChange={(e) => {
                    manualFieldsRef.current.add("branch");
                    setGitBranch(e.target.value);
                  }}
                  placeholder="main"
                  className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
                />
              </div>
              <div>
                <label className="field-label">
                  Dockerfile (“auto” finds it for you)
                </label>
                <input
                  type="text"
                  value={dockerfilePath}
                  onChange={(e) => {
                    manualFieldsRef.current.add("dockerfile");
                    setDockerfilePath(e.target.value);
                  }}
                  placeholder="auto"
                  className="field-input w-full rounded-lg px-3.5 py-2 text-sm font-mono"
                />
              </div>
            </div>
          </div>
        ) : (
          <div
            id="app-source"
            role="tabpanel"
            aria-label="Where the app comes from"
          >
            <label className="field-label">
              Docker image
            </label>
            <input
              type="text"
              value={image}
              onChange={(e) => setImage(e.target.value)}
              placeholder="nginxinc/nginx-unprivileged:alpine"
              required
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm font-mono"
            />
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="field-label">
              Name
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => {
                manualFieldsRef.current.add("name");
                setName(e.target.value);
              }}
              placeholder="My Blog"
              required
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
            />
          </div>
          <div>
            <label className="field-label">
              Short name (small letters and hyphens)
            </label>
            <input
              type="text"
              value={slug}
              onChange={(e) => {
                manualFieldsRef.current.add("slug");
                setSlug(e.target.value);
              }}
              placeholder="my-blog"
              required
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm font-mono"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="field-label">
              Port inside the app{" "}
              {sourceType === "git" && (
                <span className="text-subtle">
                  (optional, found by itself)
                </span>
              )}
            </label>
            <input
              type="number"
              value={internalPort}
              onChange={(e) => {
                manualFieldsRef.current.add("port");
                setInternalPort(e.target.value);
              }}
              placeholder={sourceType === "git" ? "Auto-detect" : "8080"}
              min={1}
              max={65535}
              required={sourceType === "image"}
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm tabular-nums"
            />
          </div>
          <div>
            <label className="field-label">
              Web address{" "}
              {appsBaseDomain && !noDomain && (
                <span className="text-ok">
                  (auto: {slug || "your-app"}.{appsBaseDomain})
                </span>
              )}
            </label>
            <input
              type="text"
              value={domain}
              disabled={noDomain}
              onChange={(e) => {
                manualFieldsRef.current.add("domain");
                setDomain(e.target.value);
              }}
              placeholder={
                appsBaseDomain
                  ? `${slug || "my-app"}.${appsBaseDomain}`
                  : "app.yourdomain.com"
              }
              className="field-input w-full rounded-lg px-3.5 py-2 text-sm disabled:opacity-45"
            />
            {appsBaseDomain && (
              <label className="mt-2 inline-flex items-center gap-2 text-[13px] text-muted cursor-pointer">
                <input
                  type="checkbox"
                  checked={noDomain}
                  onChange={(e) => setNoDomain(e.target.checked)}
                  className="tick"
                />
                No public address
              </label>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-6 pt-1">
          <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer">
            <input
              type="checkbox"
              checked={withPostgres}
              onChange={(e) => {
                manualFieldsRef.current.add("postgres");
                setWithPostgres(e.target.checked);
              }}
              className="tick"
            />
            Add a Postgres database
          </label>
          <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer">
            <input
              type="checkbox"
              checked={withRedis}
              onChange={(e) => {
                manualFieldsRef.current.add("redis");
                setWithRedis(e.target.checked);
              }}
              className="tick"
            />
            Add a Redis cache
          </label>
        </div>

        <div>
          <label className="field-label">
            Settings and secrets (optional, one KEY=VALUE per line)
          </label>
          <textarea
            rows={3}
            value={envText}
            onChange={(e) => setEnvText(e.target.value)}
            placeholder={"NODE_ENV=production\nAPI_SECRET=my-secret-value"}
            className="field-input w-full rounded-lg px-3.5 py-2 text-sm font-mono"
          />
        </div>

        <div className="flex justify-end gap-2.5 pt-1">
          <button
            type="button"
            onClick={onClose}
            className={buttonSecondary}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={creating}
            className={buttonPrimary}
          >
            {creating ? "Starting…" : "Launch app"}
          </button>
        </div>
      </form>
    </ActionGate>
  );
}
