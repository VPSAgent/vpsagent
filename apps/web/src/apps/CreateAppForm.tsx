import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AppRecord,
  CompanionService,
  DeploymentRecord,
  GitCredentialRecord,
  GitInspectResult,
  GithubRepoSummary,
  HostGpuSupport,
} from "../api";
import { Loader2, RefreshCw } from "../components/Icons";
import { buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { Tabs } from "../components/Tabs";
import { parseEnvBlock } from "../env-utils";
import { errorMessage } from "../errors";
import { ActionGate, useServerScope } from "../server/ServerScope";
import { pickUnusedSlug } from "./app-slugs";
import { gpuControlState } from "./gpu";
import { GithubAccessOffer } from "./GithubAccessOffer";
import { EMPTY_DRAFT } from "./ready-made";
import { ReadyMadeAppForm } from "./ReadyMadeAppForm";

interface CreateAppFormProps {
  /** While closed the form shows nothing but keeps what was typed. */
  open: boolean;
  apps: AppRecord[];
  appsBaseDomain: string | null;
  gpu?: HostGpuSupport | null;
  git: {
    credentials: GitCredentialRecord[];
    loaded: boolean;
    refresh: () => Promise<void>;
  };
  onClose: () => void;
  /** `readyMade` apps have something to do for the owner once they run. */
  onLaunched: (deployment: DeploymentRecord | null, readyMade?: boolean) => void;
  setError: (message: string | null) => void;
  setNotice: (message: string | null) => void;
}

export function CreateAppForm({
  open,
  apps,
  appsBaseDomain,
  gpu,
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
  const [readyMade, setReadyMade] = useState(false);
  const [readyMadeDraft, setReadyMadeDraft] = useState(EMPTY_DRAFT);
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
  const [withGpu, setWithGpu] = useState(false);
  const gpuState = gpuControlState(gpu, withGpu);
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
        setReposError(errorMessage(err, "Could not load your GitHub projects."));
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
      setError("Paste a GitHub link first.");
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
      setError(errorMessage(err, "Could not look at the GitHub project."));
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
          ...(withGpu ? { gpu: true } : {}),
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
      setWithGpu(false);
      setEnvText("");

      onLaunched(res.deployment ?? null);
    } catch (err) {
      setError(errorMessage(err, "Could not launch app."));
    } finally {
      setCreating(false);
    }
  };

  if (!open) return null;

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="section-title">Where does the app come from?</h2>
      <Tabs
        label="Where the app comes from"
        tabs={[
          ["git", "GitHub"],
          ["image", "Docker image"],
          ["ready-made", "Ready-made"],
        ]}
        value={readyMade ? "ready-made" : sourceType}
        onChange={(source) => {
          setReadyMade(source === "ready-made");
          if (source !== "ready-made") setSourceType(source);
        }}
        panelId="app-source"
      />
    </div>
  );
  if (readyMade) {
    return (
      <ActionGate>
        <ReadyMadeAppForm
          header={header}
          draft={readyMadeDraft}
          setDraft={setReadyMadeDraft}
          apps={apps}
          appsBaseDomain={appsBaseDomain}
          onClose={onClose}
          onLaunched={(deployment) => onLaunched(deployment, true)}
          setError={setError}
          setNotice={setNotice}
        />
      </ActionGate>
    );
  }

  return (
    <ActionGate>
      <form
        onSubmit={handleCreate}
        className="surface-panel max-w-[860px] space-y-6 p-5 sm:p-6"
      >
        {header}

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
                      aria-label="Search your GitHub projects"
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
                        ? "Not among your 500 newest projects. Paste its link below instead."
                        : "No project matches."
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
                          ? `Showing up to ${githubRepos.length} matches. Not there? Type more, or paste the link below.`
                          : `Showing your ${githubRepos.length} newest projects. Search for others, or paste a link below.`}
                      </p>
                    )}
                  </>
                )}
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2.5 items-end">
              <div className="flex-1 min-w-[260px]">
                <label htmlFor="create-link-to-the" className="field-label">
                  Link to the GitHub project
                </label>
                <input id="create-link-to-the"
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
                <label htmlFor="create-github-token" className="field-label">
                  GitHub token
                </label>
                <select id="create-github-token"
                  value={gitCredentialId}
                  onChange={(e) => setGitCredentialId(e.target.value)}
                  className="field-input w-full rounded-lg px-3.5 py-2 text-sm"
                >
                  <option value="">Choose automatically</option>
                  {gitCredentials.map((cred) => (
                    <option key={cred.id} value={cred.id}>
                      {cred.label}
                      {cred.accountLogin ? ` (@${cred.accountLogin})` : ""}
                      {cred.isDefault ? " (used first)" : ""}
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
                    The project asks for these settings:{" "}
                    <span className="font-mono text-warn">
                      {gitPreview.envExampleKeys.map((k) => k.key).join(", ")}
                    </span>{" "}
                    (fill them in below, or later under “Variables”).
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
                <label htmlFor="create-branch-a-version" className="field-label">
                  Branch, a version line on GitHub (optional)
                </label>
                <input id="create-branch-a-version"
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
                <label htmlFor="create-dockerfile-the-build" className="field-label">
                  Dockerfile, the build recipe (“auto” finds it)
                </label>
                <input id="create-dockerfile-the-build"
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
            <label htmlFor="create-docker-image-a" className="field-label">
              Docker image (for example from hub.docker.com)
            </label>
            <input id="create-docker-image-a"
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
            <label htmlFor="create-name" className="field-label">
              Name
            </label>
            <input id="create-name"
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
            <label htmlFor="create-short-name-small" className="field-label">
              Short name (small letters and hyphens)
            </label>
            <input id="create-short-name-small"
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
            <label htmlFor="create-port-the-number" className="field-label">
              Port, the number the app listens on{" "}
              {sourceType === "git" && (
                <span className="text-subtle">
                  (optional, found by itself)
                </span>
              )}
            </label>
            <input id="create-port-the-number"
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
            <label htmlFor="create-web-address" className="field-label">
              Web address{" "}
              {appsBaseDomain && !noDomain && (
                <span className="text-ok">
                  (auto: {slug || "your-app"}.{appsBaseDomain})
                </span>
              )}
            </label>
            <input id="create-web-address"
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
            Add a database (Postgres)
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
            Add fast temporary storage (Redis)
          </label>
          {gpuState.kind === "ready" && (
            <label className="inline-flex items-center gap-2 text-sm text-fg-2 cursor-pointer">
              <input
                type="checkbox"
                checked={withGpu}
                onChange={(e) => setWithGpu(e.target.checked)}
                className="tick"
              />
              Use the NVIDIA graphics card ({gpuState.label})
            </label>
          )}
        </div>

        {gpuState.kind === "enabled-unavailable" && (
          <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 space-y-1">
            <label className="inline-flex items-center gap-2 text-sm text-fg cursor-pointer">
              <input
                type="checkbox"
                checked={withGpu}
                onChange={(e) => setWithGpu(e.target.checked)}
                className="tick"
              />
              Use the server’s NVIDIA graphics card (GPU)
            </label>
            <p className="text-[12px] text-warn pl-6">{gpuState.reason}</p>
          </div>
        )}

        <div>
          <label htmlFor="create-settings-and-secrets" className="field-label">
            Settings and secrets (optional, one NAME=value per line)
          </label>
          <textarea id="create-settings-and-secrets"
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
