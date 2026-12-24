import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hashMcpToken,
  isSlugAllowedForToken,
  requiresApprovalForScope,
} from "./mcp.js";
import { ApprovalExpiredError, RegistryStore } from "./store.js";

describe("RegistryStore (SQLite WAL)", () => {
  let store: RegistryStore;

  beforeEach(() => {
    store = new RegistryStore(":memory:", {
      encryptionSecret: "test-encryption-secret-32-bytes-long",
    });
  });

  afterEach(() => {
    store.close();
  });

  it("creates, updates, lists, and deletes apps with companions", () => {
    const app = store.upsertApp({
      slug: "blog-api",
      name: "Blog API",
      sourceType: "git",
      image: null,
      gitRepoUrl: "https://github.com/acme/blog-api.git",
      gitBranch: "main",
      dockerfilePath: "Dockerfile",
      domain: "blog.example.com",
      folderPath: "/apps/blog-api",
      internalPort: 3000,
      status: "building",
      cpuLimit: "1.0",
      memoryLimitMb: 512,
      companions: [
        { type: "postgres", version: "16-alpine" },
        { type: "redis", version: "7-alpine" },
      ],
    });

    expect(app.slug).toBe("blog-api");
    expect(app.companions).toHaveLength(2);
    expect(store.listApps()).toHaveLength(1);

    const running = store.updateAppStatus("blog-api", "running");
    expect(running?.status).toBe("running");

    const updatedDomain = store.updateAppDomain("blog-api", "api.example.com");
    expect(updatedDomain?.domain).toBe("api.example.com");

    expect(store.deleteApp("blog-api")).toBe(true);
    expect(store.getApp("blog-api")).toBeNull();
  });

  it("keeps the extra web addresses of an app until its addresses are changed", () => {
    const base = {
      slug: "blog",
      name: "Blog",
      sourceType: "image" as const,
      image: "nginx:alpine",
      gitRepoUrl: null,
      gitBranch: null,
      dockerfilePath: "Dockerfile",
      folderPath: "/apps/blog",
      internalPort: 8080,
      status: "running" as const,
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      companions: [],
    };
    expect(store.upsertApp({ ...base, domain: "blog.com" }).extraDomains).toEqual([]);

    const www = { domain: "www.blog.com", redirect: true };
    const shop = { domain: "shop.blog.com", redirect: false };
    const saved = store.updateAppDomain("blog", "blog.com", [
      { ...www, domain: " WWW.Blog.com " },
      shop,
    ]);
    expect(saved?.extraDomains).toEqual([www, shop]);
    // Rebuilds and settings changes save the whole app again without naming them.
    expect(store.upsertApp({ ...base, domain: "blog.com" }).extraDomains).toEqual([www, shop]);
    expect(store.listApps()[0]?.extraDomains).toEqual([www, shop]);
    // An extra address that becomes the main one is not listed twice.
    expect(store.upsertApp({ ...base, domain: shop.domain }).extraDomains).toEqual([www]);

    expect(() => store.updateAppDomain("blog", null, [www])).toThrow(/main web address is required/);
    expect(() => store.updateAppDomain("blog", "blog.com", [www, www])).toThrow(/Duplicate/);
    expect(() => store.updateAppDomain("blog", "www.blog.com", [www])).toThrow(/Duplicate/);
    expect(() =>
      store.updateAppDomain("blog", "blog.com", [{ domain: "x.com {", redirect: false }]),
    ).toThrow(/Invalid domain/);
    expect(store.getApp("blog")?.extraDomains).toEqual([www]);

    expect(store.updateAppDomain("blog", null)).toMatchObject({ domain: null, extraDomains: [] });
  });

  it("adds extra web addresses to a database from before them, and reads damaged ones as none", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-addresses-"));
    const file = path.join(tmp, "registry.db");
    const edit = (sql: string) => {
      const db = new DatabaseSync(file);
      db.exec(sql);
      db.close();
    };
    const read = () => {
      const opened = new RegistryStore(file);
      const app = opened.getApp("blog");
      opened.close();
      return app;
    };
    try {
      new RegistryStore(file).close();
      edit(`
        ALTER TABLE apps DROP COLUMN extra_domains_json;
        INSERT INTO apps (slug, name, source_type, domain, folder_path, internal_port, status,
          cpu_limit, memory_limit_mb, created_at, updated_at)
        VALUES ('blog', 'Blog', 'image', 'blog.com', '/apps/blog', 80, 'running', '0.5', 256,
          '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      `);
      expect(read()).toMatchObject({ domain: "blog.com", extraDomains: [] });

      // Version 0.2.1 (after going back a version) changes the main address only.
      edit(`UPDATE apps SET domain = 'www.blog.com',
        extra_domains_json = '[{"domain":"www.blog.com","redirect":true}]'`);
      expect(read()?.extraDomains).toEqual([]);
      edit("UPDATE apps SET extra_domains_json = '{broken'");
      expect(read()).toMatchObject({ domain: "www.blog.com", extraDomains: [] });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("upgrades pre-verification backups without losing records on app deletion or restart", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-recovery-"));
    const file = path.join(tmp, "registry.db");
    try {
      const legacy = new DatabaseSync(file, { enableForeignKeyConstraints: false });
      legacy.exec(`
        CREATE TABLE recovery_points (
          id TEXT PRIMARY KEY, slug TEXT REFERENCES apps(slug) ON DELETE CASCADE,
          object_key TEXT, size_bytes INTEGER, plaintext_sha256 TEXT,
          includes_postgres INTEGER, trigger TEXT, created_at TEXT
        );
        CREATE INDEX idx_recovery_points_slug_created ON recovery_points (slug, created_at DESC);
        INSERT INTO recovery_points VALUES ('rp_old', 'notes', 'old.vpb', 20, '${"a".repeat(64)}',
          1, 'manual', '2026-06-02T00:00:00Z');
      `);
      legacy.close();
      const upgraded = new RegistryStore(file);
      try {
        expect(upgraded.getRecoveryPoint("rp_old")).toMatchObject({
          archived: false, checkResult: null, destinationId: null,
        });
        upgraded.upsertApp({
          slug: "notes", name: "Notes", sourceType: "image", image: "nginx:alpine",
          gitRepoUrl: null, gitBranch: null, dockerfilePath: "Dockerfile", domain: null,
          folderPath: "/apps/notes", internalPort: 80, status: "running",
          cpuLimit: "0.5", memoryLimitMb: 256, companions: [],
        });
        upgraded.deleteApp("notes");
      } finally {
        upgraded.close();
      }
      const reopened = new RegistryStore(file);
      try {
        expect(reopened.getRecoveryPoint("rp_old")).toMatchObject({
          archived: true, objectKey: "old.vpb", includesPostgres: true, destinationId: null,
        });
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("evicts the memoized secret scrub cache the moment an app is deleted", () => {
    store.upsertApp({
      slug: "scrub-me",
      name: "Scrub Me",
      sourceType: "image",
      image: "ghcr.io/acme/scrub:latest",
      gitRepoUrl: null,
      gitBranch: null,
      dockerfilePath: "Dockerfile",
      domain: null,
      folderPath: "/apps/scrub-me",
      internalPort: 8080,
      status: "running",
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      companions: [],
    });
    store.setAppEnvVars("scrub-me", [
      { key: "API_SECRET", value: "sk_live_topsecret999" },
    ]);

    // First read populates the memoized (decrypted) secret values.
    const secrets = store.getAppSecretValuesForScrubbing("scrub-me");
    expect(secrets).toContain("sk_live_topsecret999");
    const cache = (
      store as unknown as {
        appSecretScrubCache: Map<string, { fingerprint: string; value: string[] }>;
      }
    ).appSecretScrubCache;
    expect(cache.has("scrub-me")).toBe(true);

    // deleteApp must evict the entry immediately (RAM + secret hygiene).
    expect(store.deleteApp("scrub-me")).toBe(true);
    expect(cache.has("scrub-me")).toBe(false);
    expect(store.getAppSecretValuesForScrubbing("scrub-me")).toEqual([]);
  });

  it("encrypts app .env vars at rest and masks them in list views", () => {
    store.upsertApp({
      slug: "shop",
      name: "Shop",
      sourceType: "image",
      image: "ghcr.io/acme/shop:latest",
      gitRepoUrl: null,
      gitBranch: null,
      dockerfilePath: "Dockerfile",
      domain: null,
      folderPath: "/apps/shop",
      internalPort: 8080,
      status: "running",
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      companions: [],
    });

    const entries = store.setAppEnvVars("shop", [
      { key: "STRIPE_SECRET_KEY", value: "sk_live_verysecret123" },
      { key: "NODE_ENV", value: "production", isSecret: false },
    ]);

    expect(entries).toHaveLength(2);
    const secretEntry = entries.find((e) => e.key === "STRIPE_SECRET_KEY");
    expect(secretEntry?.isSecret).toBe(true);
    expect(secretEntry?.maskedValue).toBe("••••••••");
    expect(secretEntry?.maskedValue).not.toContain("verysecret");

    const runtimeMap = store.getAppEnvMapForRuntime("shop");
    expect(runtimeMap.STRIPE_SECRET_KEY).toBe("sk_live_verysecret123");
    expect(runtimeMap.NODE_ENV).toBe("production");

    expect(store.deleteAppEnvVar("shop", "NODE_ENV")).toBe(true);
    expect(store.listAppEnvVars("shop")).toHaveLength(1);
  });

  it("creates, verifies, and revokes scoped MCP tokens", () => {
    const { record, rawToken } = store.createMcpToken({
      name: "Claude Code",
      scope: "approval-required",
    });

    expect(rawToken.startsWith("vpsmcp_")).toBe(true);
    expect(record.scope).toBe("approval-required");

    const verified = store.verifyMcpToken(rawToken);
    expect(verified?.id).toBe(record.id);
    expect(verified?.lastUsedAt).not.toBeNull();

    expect(store.revokeMcpToken(record.id)).toBe(true);
    expect(store.verifyMcpToken(rawToken)).toBeNull();
  });

  it("blocks read-only tokens from creating mutation approvals and enforces single execution", () => {
    expect(() =>
      store.createApproval({
        action: "deploy_app",
        targetSlug: "demo",
        summary: "Deploy demo",
        payload: { image: "nginx:alpine" },
        requestedBy: "ReadOnlyAgent",
        tokenScope: "read-only",
      }),
    ).toThrow(/Read-only tokens are blocked/);

    const req = store.createApproval({
      action: "deploy_app",
      targetSlug: "demo",
      summary: "Deploy demo with API_KEY=secret123",
      payload: { image: "nginx:alpine", api_key: "secret123" },
      requestedBy: "Cursor",
      tokenScope: "approval-required",
      riskLevel: "medium",
    });

    expect(req.summary).not.toContain("secret123");
    expect(req.payload.api_key).toBe("[REDACTED]");
    expect(req.status).toBe("pending");

    const approved = store.decideApproval(req.id, "approved", "admin", "Looks good");
    expect(approved?.status).toBe("approved");

    const claimedFirst = store.claimApprovalForExecution(req.id, "worker-1");
    expect(claimedFirst).not.toBeNull();
    const claimedSecond = store.claimApprovalForExecution(req.id, "worker-2");
    expect(claimedSecond).toBeNull();

    const completed = store.completeApprovalExecution(
      req.id,
      "executed",
      "Deployed demo successfully",
    );
    expect(completed?.status).toBe("executed");
  });

  it("auto-expires stale pending approvals so they can never be approved later", () => {
    const req = store.createApproval({
      action: "delete_app",
      targetSlug: "demo",
      summary: "Delete demo",
      payload: {},
      executionPayload: { slug: "demo" },
      requestedBy: "Cursor",
      tokenScope: "approval-required",
    });
    expect(req.expiresAt).not.toBeNull();
    expect(new Date(req.expiresAt!).getTime()).toBeGreaterThan(Date.now());

    expect(store.expireStaleApprovals()).toBe(0);
    const later = new Date(Date.now() + 25 * 60 * 60 * 1000);
    expect(store.expireStaleApprovals(later)).toBe(1);

    const expired = store.getApproval(req.id);
    expect(expired?.status).toBe("rejected");
    expect(expired?.decidedBy).toBe("system");
    expect(expired?.expiresAt).toBeNull();
    expect(store.consumeApprovalExecutionPayload(req.id)).toBeNull();
    expect(() => store.decideApproval(req.id, "approved", "admin")).toThrow(
      ApprovalExpiredError,
    );
    expect(store.listApprovals({ status: "pending" })).toHaveLength(0);
  });

  it("redacts secrets in audit logs", () => {
    const ev = store.recordAudit({
      actor: "agent",
      action: "deploy_app",
      targetSlug: "demo",
      summary: "Used token vpsmcp_abcdef1234567890xyz to deploy",
      riskLevel: "medium",
    });

    expect(ev.summary).not.toContain("vpsmcp_abcdef1234567890xyz");
    expect(ev.summary).toContain("[REDACTED]");
    expect(store.listAuditEvents({ query: "deploy" })).toHaveLength(1);
  });

  it("manages 2-step first-boot setup state and hashed admin passphrase", () => {
    expect(store.getSetupState().claimed).toBe(false);

    store.setAdminPassphrase("correct-horse-battery");
    expect(store.verifyAdminPassphrase("correct-horse-battery")).toBe(true);
    expect(store.verifyAdminPassphrase("wrong-passphrase")).toBe(false);

    const updated = store.updateSetupState({
      claimed: true,
      domain: "vps.example.com",
      appsBaseDomain: "apps.example.com",
      acmeEmail: "owner@example.com",
      claimedAt: new Date().toISOString(),
    });
    expect(updated.claimed).toBe(true);
    expect(updated.domain).toBe("vps.example.com");
    expect(updated.appsBaseDomain).toBe("apps.example.com");
  });

  it("supports safe-auto-deploy tokens, per-app allowlists, deployments with redacted logs, and legacy DB migration", () => {
    expect(requiresApprovalForScope("safe-auto-deploy", "deploy_app")).toBe(false);
    expect(requiresApprovalForScope("safe-auto-deploy", "delete_app")).toBe(true);
    expect(requiresApprovalForScope("auto-approve", "delete_app")).toBe(false);

    const { record, rawToken } = store.createMcpToken({
      name: "Scoped Cursor",
      scope: "safe-auto-deploy",
      allowedSlugs: ["my-blog"],
    });
    expect(record.scope).toBe("safe-auto-deploy");
    expect(record.allowedSlugs).toEqual(["my-blog"]);
    expect(isSlugAllowedForToken(record, "my-blog")).toBe(true);
    expect(isSlugAllowedForToken(record, "other-app")).toBe(false);

    const verified = store.verifyMcpToken(rawToken);
    expect(verified?.scope).toBe("safe-auto-deploy");
    expect(verified?.allowedSlugs).toEqual(["my-blog"]);

    const dep = store.createDeployment({
      slug: "my-blog",
      action: "deploy_app",
      actor: "agent",
      actorTokenId: record.id,
      sourceType: "git",
      gitRepoUrl: "https://github.com/acme/my-blog",
      gitBranch: "main",
      domain: "my-blog.apps.example.com",
    });
    expect(dep.status).toBe("queued");

    const failed = store.updateDeployment(dep.id, {
      status: "failed",
      commitSha: "abcdef1234567890",
      detectedRuntime: "nextjs",
      usedAutoDockerfile: true,
      buildLogs: ["Step 1: npm ci", "OPENAI_API_KEY=sk-secret-value-12345678"],
      error: "Build failed with Bearer topsecretbearertoken123",
    })!;
    expect(failed.status).toBe("failed");
    expect(failed.finishedAt).toBeTruthy();
    expect(failed.usedAutoDockerfile).toBe(true);
    expect(failed.buildLogs.join("\n")).not.toContain("sk-secret-value-12345678");
    expect(failed.error).not.toContain("topsecretbearertoken123");
    expect(store.listDeployments({ slug: "my-blog" })).toHaveLength(1);

    // Verify legacy DB without 'safe-auto-deploy' in CHECK constraints migrates cleanly
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-migrate-"));
    const legacyDbPath = path.join(tmpDir, "legacy.db");
    try {
      const legacy = new DatabaseSync(legacyDbPath);
      legacy.exec(`
        CREATE TABLE mcp_tokens (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          scope TEXT NOT NULL CHECK (scope IN ('read-only', 'approval-required', 'auto-approve')),
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_used_at TEXT,
          revoked_at TEXT
        );
        CREATE TABLE approval_requests (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          target_slug TEXT,
          summary TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          requested_by TEXT NOT NULL,
          token_scope TEXT NOT NULL CHECK (token_scope IN ('read-only', 'approval-required', 'auto-approve')),
          status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'failed')),
          risk_level TEXT NOT NULL CHECK (risk_level IN ('low', 'medium', 'high')),
          decided_by TEXT,
          decision_note TEXT,
          result_summary TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT,
          executed_at TEXT,
          execution_owner TEXT
        );
      `);
      legacy.close();

      const upgraded = new RegistryStore(legacyDbPath);
      try {
        const created = upgraded.createMcpToken({
          name: "Upgraded Pass",
          scope: "safe-auto-deploy",
          allowedSlugs: ["demo-app"],
        });
        expect(created.record.scope).toBe("safe-auto-deploy");
        const apr = upgraded.createApproval({
          action: "delete_app",
          targetSlug: "demo-app",
          summary: "Delete demo-app",
          payload: { slug: "demo-app" },
          requestedBy: "Upgraded Pass",
          tokenScope: "safe-auto-deploy",
          riskLevel: "high",
        });
        expect(apr.tokenScope).toBe("safe-auto-deploy");
        const hostAdmin = upgraded.createMcpToken({
          name: "Root Host Pass",
          scope: "host-admin",
        });
        expect(hostAdmin.record.scope).toBe("host-admin");
        expect(upgraded.verifyMcpToken(created.rawToken)?.scope).toBe(
          "safe-auto-deploy",
        );
        expect(upgraded.verifyMcpToken(hostAdmin.rawToken)?.scope).toBe(
          "host-admin",
        );
      } finally {
        upgraded.close();
      }

      // Also verify upgrading a PR #2-format DB that ALREADY has a saved safe-auto-deploy pass + app lock
      const pr2DbPath = path.join(tmpDir, "pr2-registry.db");
      const pr2Db = new DatabaseSync(pr2DbPath);
      const seededRawToken = "vpsmcp_seeded_safe_auto_deploy_token_1234567890";
      const seededHash = hashMcpToken(seededRawToken);
      pr2Db.exec(`
        CREATE TABLE mcp_tokens (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          scope TEXT NOT NULL CHECK (scope IN ('read-only', 'approval-required', 'safe-auto-deploy', 'auto-approve')),
          allowed_slugs_json TEXT NOT NULL DEFAULT '[]',
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_used_at TEXT,
          revoked_at TEXT
        );
        CREATE TABLE approval_requests (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          target_slug TEXT,
          summary TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          requested_by TEXT NOT NULL,
          token_id TEXT,
          token_scope TEXT NOT NULL CHECK (token_scope IN ('read-only', 'approval-required', 'safe-auto-deploy', 'auto-approve')),
          status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'failed')),
          risk_level TEXT NOT NULL CHECK (risk_level IN ('low', 'medium', 'high')),
          decided_by TEXT,
          decision_note TEXT,
          result_summary TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT,
          executed_at TEXT,
          execution_owner TEXT
        );
      `);
      pr2Db
        .prepare(
          `INSERT INTO mcp_tokens (id, name, scope, allowed_slugs_json, token_hash, token_prefix, created_at)
           VALUES ('tok_seeded', 'Existing Safe Deploy', 'safe-auto-deploy', '["demo-app"]', ?, 'vpsmcp_seeded', '2026-11-24T00:00:00.000Z')`,
        )
        .run(seededHash);
      pr2Db.close();

      const migratedPr2 = new RegistryStore(pr2DbPath);
      try {
        const verified = migratedPr2.verifyMcpToken(seededRawToken);
        expect(verified).not.toBeNull();
        expect(verified?.scope).toBe("safe-auto-deploy");
        expect(verified?.allowedSlugs).toEqual(["demo-app"]);
        const listed = migratedPr2.listMcpTokens();
        expect(listed.some((t) => t.id === "tok_seeded")).toBe(true);
        const newHostAdmin = migratedPr2.createMcpToken({
          name: "New Host Admin",
          scope: "host-admin",
        });
        expect(newHostAdmin.record.scope).toBe("host-admin");
      } finally {
        migratedPr2.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("encrypts GitHub credentials at rest, manages defaults, and links/clears app gitCredentialId", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-gitcred-"));
    const dbFile = path.join(tmpDir, "registry.db");
    const credStore = new RegistryStore(dbFile, {
      encryptionSecret: "git-cred-test-encryption-secret-32b",
    });

    try {
      const firstToken = "github_pat_11FIRSTTOKEN_00001111";
      const secondToken = "ghp_SECONDTOKEN_22223333";

      const first = credStore.createGitCredential({
        label: "Personal GitHub",
        token: firstToken,
        accountLogin: "alice",
      });
      expect(first.isDefault).toBe(true);
      expect(first.tokenHint).toBe("github_pat_••••1111");
      expect(first.accountLogin).toBe("alice");

      // Verify raw SQLite row stores AES-256-GCM ciphertext and never plaintext token
      const rawDb = new DatabaseSync(dbFile);
      const rawRow = rawDb
        .prepare("SELECT token_enc FROM git_credentials WHERE id = ?")
        .get(first.id) as { token_enc: string };
      rawDb.close();
      expect(rawRow.token_enc.startsWith("gcm:")).toBe(true);
      expect(rawRow.token_enc).not.toContain(firstToken);

      const second = credStore.createGitCredential({
        label: "Work Org",
        token: secondToken,
        accountLogin: "acme-bot",
      });
      expect(second.isDefault).toBe(false);
      expect(second.tokenHint).toBe("ghp_••••3333");

      // Switch default to second credential
      const promoted = credStore.setDefaultGitCredential(second.id);
      expect(promoted?.isDefault).toBe(true);
      expect(credStore.getDefaultGitCredential()?.id).toBe(second.id);
      expect(credStore.getGitCredential(first.id)?.isDefault).toBe(false);

      // Decrypt secret for runtime bridge & touch lastUsedAt
      const decrypted = credStore.getGitCredentialSecretForRuntime(second.id);
      expect(decrypted?.token).toBe(secondToken);
      credStore.touchGitCredentialLastUsed(second.id);
      expect(credStore.getGitCredential(second.id)?.lastUsedAt).not.toBeNull();

      // Link app to second credential and verify persistence
      const app = credStore.upsertApp({
        slug: "private-api",
        name: "Private API",
        sourceType: "git",
        image: null,
        gitRepoUrl: "https://github.com/acme/private-api",
        gitBranch: "main",
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: "/apps/private-api",
        internalPort: 3000,
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 512,
        companions: [],
        gitCredentialId: second.id,
      });
      expect(app.gitCredentialId).toBe(second.id);

      // Deleting default credential promotes remaining credential and clears app.gitCredentialId
      expect(credStore.deleteGitCredential(second.id)).toBe(true);
      expect(credStore.getApp("private-api")?.gitCredentialId).toBeNull();
      expect(credStore.getDefaultGitCredential()?.id).toBe(first.id);
      expect(credStore.listGitCredentials()).toHaveLength(1);
    } finally {
      credStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports fast count/existence queries, key-only env reads, and SQL-level audit search with LIKE escaping", () => {
    expect(store.countPendingApprovals()).toBe(0);
    expect(store.countActiveMcpTokens()).toBe(0);
    expect(store.hasGitCredentials()).toBe(false);

    const { record: tok } = store.createMcpToken({
      name: "Agent 1",
      scope: "approval-required",
    });
    expect(store.countActiveMcpTokens()).toBe(1);

    const apr = store.createApproval({
      action: "deploy_app",
      targetSlug: "demo",
      summary: "Deploy demo",
      payload: { slug: "demo" },
      requestedBy: "Agent 1",
      tokenScope: "approval-required",
    });
    expect(store.countPendingApprovals()).toBe(1);
    store.decideApproval(apr.id, "rejected", "owner");
    expect(store.countPendingApprovals()).toBe(0);

    store.revokeMcpToken(tok.id);
    expect(store.countActiveMcpTokens()).toBe(0);

    store.upsertApp({
      slug: "fast-app",
      name: "Fast App",
      sourceType: "image",
      image: "nginx:alpine",
      gitRepoUrl: null,
      gitBranch: null,
      dockerfilePath: "Dockerfile",
      domain: null,
      folderPath: "/apps/fast-app",
      internalPort: 8080,
      status: "running",
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      companions: [],
    });
    store.setAppEnvVars("fast-app", [
      { key: "SECRET_TOKEN", value: "top-secret-value", isSecret: true },
      { key: "PUBLIC_FLAG", value: "enabled", isSecret: false },
    ]);
    expect(store.listAppEnvKeys("fast-app")).toEqual([
      "PUBLIC_FLAG",
      "SECRET_TOKEN",
    ]);

    // Verify SQL audit search finds older matching rows even when limit < total rows
    // and properly escapes SQL LIKE wildcards (% and _)
    store.recordAudit({
      actor: "user",
      action: "custom.needle",
      targetSlug: "fast-app",
      summary: "Matched 100%_exact literal needle",
      riskLevel: "low",
    });
    for (let i = 0; i < 5; i++) {
      store.recordAudit({
        actor: "system",
        action: "noise.event",
        targetSlug: "fast-app",
        summary: `Noise entry ${i}`,
        riskLevel: "low",
      });
    }
    const found = store.listAuditEvents({ query: "100%_exact", limit: 2 });
    expect(found).toHaveLength(1);
    expect(found[0]?.action).toBe("custom.needle");
    expect(store.listAuditEvents({ query: "100X_exact", limit: 5 })).toHaveLength(0);
  });

  it("caches setup_state cleanly and stays consistent across separate SQLite connections", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-cache-"));
    const dbFile = path.join(tmpDir, "registry.db");
    const s1 = new RegistryStore(dbFile);
    const s2 = new RegistryStore(dbFile);
    try {
      expect(s1.getSetupState().claimed).toBe(false);
      expect(s2.getSetupState().claimed).toBe(false);

      // Update via s2 and ensure s1 immediately sees the new state via PRAGMA data_version
      s2.updateSetupState({
        claimed: true,
        domain: "panel.example.com",
        claimedAt: new Date().toISOString(),
      });
      const fromS1 = s1.getSetupState();
      expect(fromS1.claimed).toBe(true);
      expect(fromS1.domain).toBe("panel.example.com");

      // Event-driven approval listener fires immediately on decision
      const apr = s1.createApproval({
        action: "restart_app",
        targetSlug: "demo",
        summary: "Restart demo",
        payload: { slug: "demo" },
        requestedBy: "Agent",
        tokenScope: "approval-required",
      });
      const observed: string[] = [];
      const unsubscribe = s1.onApprovalUpdated(apr.id, (updated) => {
        observed.push(updated.status);
      });
      s1.decideApproval(apr.id, "rejected", "owner");
      unsubscribe();
      expect(observed).toEqual(["rejected"]);
    } finally {
      s1.close();
      s2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("migrates legacy deployments CHECK constraint for rollback_app and manages sessions, webhooks, rollback, and encrypted alerts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-alpha2-"));
    const legacyDbFile = path.join(tmpDir, "legacy-deploy.db");
    try {
      const legacy = new DatabaseSync(legacyDbFile);
      legacy.exec(`
        CREATE TABLE deployments (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('deploy_app', 'rebuild_app')),
          status TEXT NOT NULL CHECK (status IN ('queued', 'cloning', 'building', 'starting', 'verifying', 'succeeded', 'failed')),
          actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
          actor_token_id TEXT,
          source_type TEXT NOT NULL CHECK (source_type IN ('image', 'git')),
          git_repo_url TEXT,
          git_branch TEXT,
          commit_sha TEXT,
          detected_runtime TEXT,
          used_auto_dockerfile INTEGER NOT NULL DEFAULT 0,
          domain TEXT,
          phase_detail TEXT,
          build_logs_json TEXT NOT NULL DEFAULT '[]',
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT
        );
        INSERT INTO deployments (
          id, slug, action, status, actor, source_type, created_at, updated_at
        ) VALUES (
          'dep_existing', 'demo', 'deploy_app', 'succeeded', 'user', 'git',
          '2026-11-26T00:00:00.000Z', '2026-11-26T00:00:00.000Z'
        );
      `);
      legacy.close();

      const migrated = new RegistryStore(legacyDbFile, {
        encryptionSecret: "alpha2-store-encryption-secret-32b",
      });
      try {
        expect(migrated.getDeployment("dep_existing")?.action).toBe("deploy_app");
        const rbDep = migrated.createDeployment({
          slug: "demo",
          action: "rollback_app",
          actor: "user",
          sourceType: "git",
        });
        expect(rbDep.action).toBe("rollback_app");

        // Session version starts at 1 and increments atomically
        expect(migrated.getSessionVersion()).toBe(1);
        expect(migrated.bumpSessionVersion()).toBe(2);
        expect(migrated.getSessionVersion()).toBe(2);

        // App webhook + rollback metadata persist across upsertApp
        migrated.upsertApp({
          slug: "git-demo",
          name: "Git Demo",
          sourceType: "git",
          image: "vpsagent-app-git-demo:latest",
          gitRepoUrl: "https://github.com/acme/git-demo",
          gitBranch: "main",
          dockerfilePath: "Dockerfile",
          domain: null,
          folderPath: "/apps/git-demo",
          internalPort: 3000,
          status: "running",
          cpuLimit: "0.5",
          memoryLimitMb: 512,
          companions: [],
        });

        const { app: hooked, rawSecret } = migrated.enableAppWebhook("git-demo");
        expect(hooked.webhookEnabled).toBe(true);
        expect(rawSecret.startsWith("whsec_")).toBe(true);
        expect(migrated.getAppWebhookSecretForRuntime("git-demo")).toBe(rawSecret);

        migrated.updateAppRollbackState("git-demo", {
          previousCommitSha: "1111222233334444",
          rollbackAvailable: true,
        });

        // Ordinary upsertApp preserves webhook secret & rollback metadata
        const reUpserted = migrated.upsertApp({
          slug: "git-demo",
          name: "Git Demo Renamed",
          sourceType: "git",
          image: "vpsagent-app-git-demo:latest",
          gitRepoUrl: "https://github.com/acme/git-demo",
          gitBranch: "main",
          dockerfilePath: "Dockerfile",
          domain: null,
          folderPath: "/apps/git-demo",
          internalPort: 3000,
          status: "running",
          cpuLimit: "1.0",
          memoryLimitMb: 1024,
          companions: [],
        });
        expect(reUpserted.webhookEnabled).toBe(true);
        expect(reUpserted.rollbackAvailable).toBe(true);
        expect(reUpserted.previousCommitSha).toBe("1111222233334444");
        expect(migrated.getAppWebhookSecretForRuntime("git-demo")).toBe(rawSecret);

        const disabled = migrated.disableAppWebhook("git-demo");
        expect(disabled?.webhookEnabled).toBe(false);
        expect(migrated.getAppWebhookSecretForRuntime("git-demo")).toBeNull();

        // Encrypted notification settings mask secrets in public view
        const webhookUrl = "https://discord.com/api/webhooks/12345/super-secret-token";
        const savedAlerts = migrated.updateNotificationSettings({
          enabled: true,
          channel: "discord",
          webhookUrl,
          notifyOnApproval: true,
          notifyOnAppDown: false,
        });
        expect(savedAlerts.enabled).toBe(true);
        expect(savedAlerts.hasTargetSecret).toBe(true);
        expect(savedAlerts.targetHint).not.toContain("super-secret-token");
        expect(JSON.stringify(savedAlerts)).not.toContain("super-secret-token");
        expect(migrated.getNotificationConfigForRuntime().webhookUrl).toBe(
          webhookUrl,
        );

        migrated.recordNotificationDelivery(false, "Failed with Bearer secret999");
        expect(migrated.getNotificationSettings().lastError).not.toContain(
          "secret999",
        );

        // App env checklists: upsert, partial prune, full prune, and public build-time isSecret default
        const req = migrated.upsertAppEnvRequest({
          slug: "git-demo",
          note: "Supabase + Polar",
          keys: [
            { key: "NEXT_PUBLIC_SUPABASE_URL", description: "Project URL" },
            { key: "POLAR_ACCESS_TOKEN", description: "Secret token" },
          ],
          requestedBy: "Claude",
        });
        expect(req.rebuildAfterSave).toBe(true);
        expect(req.keys[0]?.isSecret).toBe(false);
        expect(req.keys[1]?.isSecret).toBe(true);

        const partial = migrated.pruneFulfilledEnvRequestKeys("git-demo", [
          "NEXT_PUBLIC_SUPABASE_URL",
        ]);
        expect(partial?.keys.map((k) => k.key)).toEqual(["POLAR_ACCESS_TOKEN"]);

        const cleared = migrated.pruneFulfilledEnvRequestKeys("git-demo", [
          "POLAR_ACCESS_TOKEN",
        ]);
        expect(cleared).toBeNull();
        expect(migrated.getAppEnvRequest("git-demo")).toBeNull();

        const storedEnv = migrated.setAppEnvVars("git-demo", [
          { key: "NEXT_PUBLIC_SUPABASE_ANON_KEY", value: "public-anon-123" },
          { key: "SUPABASE_SERVICE_ROLE_KEY", value: "secret-role-456" },
        ]);
        const anonEntry = storedEnv.find(
          (e) => e.key === "NEXT_PUBLIC_SUPABASE_ANON_KEY",
        );
        const secretEntry = storedEnv.find(
          (e) => e.key === "SUPABASE_SERVICE_ROLE_KEY",
        );
        expect(anonEntry?.isSecret).toBe(false);
        expect(secretEntry?.isSecret).toBe(true);
      } finally {
        migrated.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists, queries by window, and prunes telemetry samples", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-telemetry-"));
    const dbFile = path.join(tmpDir, "registry.db");
    const store = new RegistryStore(dbFile, {
      encryptionSecret: "telemetry-store-secret-32-bytes!",
    });
    try {
      const base = {
        cpuUserPercent: 22.5,
        cpuSystemPercent: 4.5,
        cpuIowaitPercent: 1.5,
        cpuStealPercent: 0.5,
        load1m: 0.85,
        load5m: 0.72,
        load15m: 0.65,
        memoryUsedMb: 4096,
        memoryTotalMb: 8192,
        memoryPercent: 50,
        swapUsedMb: 128,
        swapTotalMb: 2048,
        swapPercent: 6.3,
        diskUsedGb: 30,
        diskTotalGb: 80,
        diskPercent: 37.5,
        diskReadKbPerSec: 120,
        diskWriteKbPerSec: 340,
        netRxKbPerSec: 88,
        netTxKbPerSec: 94,
        psiCpuSome10: 1.2,
        psiMemorySome10: 0.1,
        psiIoSome10: 0.4,
      };
      store.recordTelemetrySample({
        ...base,
        collectedAt: "2026-12-07T10:00:00.000Z",
        cpuPercent: 29,
      });
      store.recordTelemetrySample({
        ...base,
        collectedAt: "2026-12-07T11:30:00.000Z",
        cpuPercent: 55,
      });
      store.recordTelemetrySample({
        ...base,
        collectedAt: "2026-12-07T12:00:00.000Z",
        cpuPercent: 78,
      });

      const all = store.listTelemetrySamples();
      expect(all.map((s) => s.cpuPercent)).toEqual([29, 55, 78]);

      const recent = store.listTelemetrySamples({
        sinceIso: "2026-12-07T11:00:00.000Z",
      });
      expect(recent.map((s) => s.cpuPercent)).toEqual([55, 78]);

      const pruned = store.pruneTelemetrySamples("2026-12-07T11:00:00.000Z");
      expect(pruned).toBe(1);
      expect(store.listTelemetrySamples()).toHaveLength(2);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("tracks a monotonic telemetry write version for cache invalidation", () => {
    const base = {
      cpuPercent: 12.5,
      load1m: 0.4,
      memoryUsedMb: 1024,
      memoryTotalMb: 2048,
      memoryPercent: 50,
      diskUsedGb: 10,
      diskTotalGb: 40,
      diskPercent: 25,
    };
    const v0 = store.getTelemetryWriteVersion();
    store.recordTelemetrySample({
      ...base,
      collectedAt: "2026-12-07T10:00:00.000Z",
    });
    expect(store.getTelemetryWriteVersion()).toBe(v0 + 1);
    store.recordTelemetrySample({
      ...base,
      collectedAt: "2026-12-07T10:00:01.000Z",
    });
    expect(store.getTelemetryWriteVersion()).toBe(v0 + 2);
    // Pruning rows that exist bumps the version; pruning nothing does not.
    expect(store.pruneTelemetrySamples("2026-12-07T10:00:01.000Z")).toBe(1);
    expect(store.getTelemetryWriteVersion()).toBe(v0 + 3);
    expect(store.pruneTelemetrySamples("2026-12-07T10:00:01.000Z")).toBe(0);
    expect(store.getTelemetryWriteVersion()).toBe(v0 + 3);
  });

  it("memoizes app secret scrub values keyed on env writes so updates invalidate immediately", () => {
    store.upsertApp({
      slug: "scrub-demo",
      name: "Scrub Demo",
      sourceType: "image",
      image: "nginx:1.27",
      gitRepoUrl: null,
      gitBranch: null,
      dockerfilePath: "Dockerfile",
      domain: null,
      folderPath: "/tmp/scrub-demo",
      internalPort: 80,
      status: "stopped",
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      companions: [],
    });
    store.setAppEnvVars("scrub-demo", [
      { key: "API_TOKEN", value: "supersecretvalue1", isSecret: true },
    ]);
    expect(store.getAppSecretValuesForScrubbing("scrub-demo")).toContain(
      "supersecretvalue1",
    );

    // Updating the value invalidates the (COUNT, MAX(updated_at)) memo instantly.
    store.setAppEnvVars("scrub-demo", [
      { key: "API_TOKEN", value: "rotatedsecret22", isSecret: true },
    ]);
    const afterUpdate = store.getAppSecretValuesForScrubbing("scrub-demo");
    expect(afterUpdate).toContain("rotatedsecret22");
    expect(afterUpdate).not.toContain("supersecretvalue1");

    // Deleting the var invalidates instantly too.
    store.deleteAppEnvVar("scrub-demo", "API_TOKEN");
    expect(store.getAppSecretValuesForScrubbing("scrub-demo")).toEqual([]);
  });

  it("invalidates the scrub cache on a same-millisecond secret rotation", () => {
    store.upsertApp({
      slug: "same-ms-rotate",
      name: "Same MS Rotate",
      sourceType: "image",
      image: "nginx:1.27",
      gitRepoUrl: null,
      gitBranch: null,
      dockerfilePath: "Dockerfile",
      domain: null,
      folderPath: "/tmp/same-ms-rotate",
      internalPort: 80,
      status: "stopped",
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      companions: [],
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    try {
      store.setAppEnvVars("same-ms-rotate", [
        { key: "API_TOKEN", value: "oldsecret000000", isSecret: true },
      ]);
      expect(store.getAppSecretValuesForScrubbing("same-ms-rotate")).toContain(
        "oldsecret000000",
      );

      // Rotate within the exact same frozen millisecond: COUNT(*) and
      // MAX(updated_at) are identical, so the fingerprint alone would serve
      // the stale secret. The explicit eviction must prevent that.
      store.setAppEnvVars("same-ms-rotate", [
        { key: "API_TOKEN", value: "newsecret111111", isSecret: true },
      ]);
      const afterRotate = store.getAppSecretValuesForScrubbing("same-ms-rotate");
      expect(afterRotate).toContain("newsecret111111");
      expect(afterRotate).not.toContain("oldsecret000000");

      // Flipping the secret flag (same count, same frozen timestamp) must also
      // evict: the value must drop out of the scrub list when it stops being
      // secret, and return when flipped back.
      expect(
        store.setAppEnvVarSecretFlag("same-ms-rotate", "API_TOKEN", false),
      ).toBe(true);
      expect(store.getAppSecretValuesForScrubbing("same-ms-rotate")).toEqual([]);
      expect(
        store.setAppEnvVarSecretFlag("same-ms-rotate", "API_TOKEN", true),
      ).toBe(true);
      expect(store.getAppSecretValuesForScrubbing("same-ms-rotate")).toContain(
        "newsecret111111",
      );

      // Same-ms delete must evict as well.
      expect(store.deleteAppEnvVar("same-ms-rotate", "API_TOKEN")).toBe(true);
      expect(store.getAppSecretValuesForScrubbing("same-ms-rotate")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("invalidates the scrub cache on an external-connection rotation via data_version", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-scrub-"));
    const dbFile = path.join(tmpDir, "registry.db");
    const s1 = new RegistryStore(dbFile, {
      encryptionSecret: "test-encryption-secret-32-bytes-long",
    });
    const s2 = new RegistryStore(dbFile, {
      encryptionSecret: "test-encryption-secret-32-bytes-long",
    });
    try {
      s1.upsertApp({
        slug: "xconn-rotate",
        name: "XConn Rotate",
        sourceType: "image",
        image: "nginx:1.27",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: null,
        folderPath: "/tmp/xconn-rotate",
        internalPort: 80,
        status: "stopped",
        cpuLimit: "0.5",
        memoryLimitMb: 256,
        companions: [],
      });
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      try {
        s1.setAppEnvVars("xconn-rotate", [
          { key: "API_TOKEN", value: "oldsecret000000", isSecret: true },
        ]);
        // Populate s1's memoized scrub cache.
        expect(s1.getAppSecretValuesForScrubbing("xconn-rotate")).toContain(
          "oldsecret000000",
        );

        // A second connection rotates the secret within the same frozen
        // millisecond: the fingerprint stays identical, but PRAGMA data_version
        // bumps and must invalidate s1's cache on the very next read.
        s2.setAppEnvVars("xconn-rotate", [
          { key: "API_TOKEN", value: "newsecret111111", isSecret: true },
        ]);
        const after = s1.getAppSecretValuesForScrubbing("xconn-rotate");
        expect(after).toContain("newsecret111111");
        expect(after).not.toContain("oldsecret000000");
      } finally {
        vi.useRealTimers();
      }
    } finally {
      s1.close();
      s2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("memoizes session version against data_version and refreshes instantly after bump", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-session-"));
    const dbFile = path.join(tmpDir, "registry.db");
    const s1 = new RegistryStore(dbFile);
    const s2 = new RegistryStore(dbFile);
    try {
      expect(s1.getSessionVersion()).toBe(1);
      expect(s1.bumpSessionVersion()).toBe(2);
      // In-process: memo cleared on bump so logout-all takes effect instantly.
      expect(s1.getSessionVersion()).toBe(2);
      // Cross-connection: PRAGMA data_version invalidates the memo.
      s2.bumpSessionVersion();
      expect(s1.getSessionVersion()).toBe(3);
    } finally {
      s1.close();
      s2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("expires stale approvals through throttled read-only paths once past the TTL", () => {
    const ttlStore = new RegistryStore(":memory:", { approvalTtlMs: 1000 });
    try {
      const approval = ttlStore.createApproval({
        action: "restart_app",
        targetSlug: "demo",
        summary: "Restart demo",
        payload: {},
        requestedBy: "Agent",
        tokenScope: "approval-required",
      });
      expect(ttlStore.getApproval(approval.id)?.status).toBe("pending");
      vi.useFakeTimers();
      try {
        vi.advanceTimersByTime(1500);
        // listApprovals goes through the ~1s throttled expiry check and must
        // still auto-reject the now-stale request.
        const listed = ttlStore.listApprovals();
        expect(listed.find((a) => a.id === approval.id)?.status).toBe(
          "rejected",
        );
        expect(ttlStore.countPendingApprovals()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      ttlStore.close();
    }
  });

  it("retains completed deployments per app without erasing quiet apps or active deployments, and matches mixed-case Unicode audit queries", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-retention-"));
    const dbFile = path.join(tmpDir, "registry.db");
    const store = new RegistryStore(dbFile, {
      encryptionSecret: "retention-store-secret-32-bytes!",
    });
    try {
      const makeApp = (slug: string, name: string) =>
        store.upsertApp({
          slug,
          name,
          sourceType: "image",
          image: "nginx:alpine",
          gitRepoUrl: null,
          gitBranch: null,
          dockerfilePath: "Dockerfile",
          domain: null,
          folderPath: `/apps/${slug}`,
          internalPort: 80,
          status: "running",
          cpuLimit: "0.5",
          memoryLimitMb: 256,
          companions: [],
        });

      makeApp("docs", "Docs");
      makeApp("web", "Web");

      // Quiet app gets one completed deployment
      const docsDep = store.createDeployment({
        slug: "docs",
        action: "deploy_app",
        actor: "user",
        sourceType: "image",
      });
      store.updateDeployment(docsDep.id, { status: "succeeded" });

      // Busy app gets an active deployment plus 55 completed deployments
      const activeWebDep = store.createDeployment({
        slug: "web",
        action: "deploy_app",
        actor: "user",
        sourceType: "image",
      });
      store.updateDeployment(activeWebDep.id, { status: "building" });
      for (let i = 0; i < 55; i += 1) {
        const dep = store.createDeployment({
          slug: "web",
          action: "deploy_app",
          actor: "user",
          sourceType: "image",
        });
        store.updateDeployment(dep.id, { status: "succeeded" });
      }

      // Unrelated app upserts must never delete deployments
      for (let i = 0; i < 30; i += 1) {
        makeApp("docs", `Docs ${i}`);
      }

      // Quiet app still has its deployment intact
      expect(store.getDeployment(docsDep.id)).not.toBeNull();
      expect(store.listDeployments({ slug: "docs", limit: 10 })).toHaveLength(1);

      // Busy app keeps active deployment + capped 50 completed deployments
      expect(store.getDeployment(activeWebDep.id)).not.toBeNull();
      const webDeps = store.listDeployments({ slug: "web", limit: 100 });
      expect(webDeps.filter((d) => d.status === "succeeded")).toHaveLength(50);
      expect(webDeps.some((d) => d.id === activeWebDep.id)).toBe(true);

      // Creating and deleting many unique preview apps bounds orphaned completed deployments
      // while preserving recent failed first-deployment logs (even when started before the pool)
      // and registered apps' history
      makeApp("slow-preview", "Slow Preview");
      const slowFirstDep = store.createDeployment({
        slug: "slow-preview",
        action: "deploy_app",
        actor: "user",
        sourceType: "git",
      });
      store.updateDeployment(slowFirstDep.id, { status: "building" });

      const previewDepIds: string[] = [];
      for (let i = 0; i < 60; i += 1) {
        const slug = `preview-${i}`;
        makeApp(slug, `Preview ${i}`);
        const dep = store.createDeployment({
          slug,
          action: "deploy_app",
          actor: "user",
          sourceType: "image",
        });
        store.updateDeployment(dep.id, {
          status: "succeeded",
          finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        });
        previewDepIds.push(dep.id);
        store.deleteApp(slug);
      }

      // Now the earlier-started slow build fails with a newer finishedAt and its temp app is deleted
      store.updateDeployment(slowFirstDep.id, {
        status: "failed",
        buildLogs: ["error: missing Dockerfile"],
        finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 5, 0)).toISOString(),
      });
      store.deleteApp("slow-preview");

      // Oldest completed orphans were evicted; the newly failed slow build and docs remain readable
      expect(store.getDeployment(previewDepIds[0]!)).toBeNull();
      expect(store.getDeployment(previewDepIds[10]!)).toBeNull();
      expect(store.getDeployment(slowFirstDep.id)?.status).toBe("failed");
      expect(store.getDeployment(slowFirstDep.id)?.buildLogs).toEqual([
        "error: missing Dockerfile",
      ]);
      expect(store.getDeployment(docsDep.id)).not.toBeNull();
      const remainingOrphans = previewDepIds.filter(
        (id) => store.getDeployment(id) !== null,
      );
      // 49 newest preview completions + 1 newly failed slow-preview = 50 total orphaned completed rows
      expect(remainingOrphans).toHaveLength(49);

      // Unicode case-insensitive audit search matches accented app names across all filter branches
      store.recordAudit({
        actor: "user",
        action: "app.deploy",
        targetSlug: "equipe-app",
        summary: "Deployed Équipe portal successfully",
        riskLevel: "low",
      });
      expect(store.listAuditEvents({ query: "Équipe" })).toHaveLength(1);
      expect(store.listAuditEvents({ query: "équipe" })).toHaveLength(1);
      expect(
        store.listAuditEvents({ query: "ÉQUIPE", targetSlug: "equipe-app" }),
      ).toHaveLength(1);
      expect(
        store.listAuditEvents({ query: "équipe", allowedSlugs: ["equipe-app"] }),
      ).toHaveLength(1);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("preserves full audit history and orders equal-timestamp events deterministically newest-first", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-audit-order-"));
    const dbPath = path.join(tmpDir, "registry.db");
    const store = new RegistryStore(dbPath);
    try {
      const first = store.recordAudit({
        actor: "user",
        action: "setup.claimed",
        summary: "Very first audit record stays preserved",
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date());
      for (let i = 0; i < 120; i += 1) {
        store.recordAudit({
          actor: "user",
          action: "app.restart",
          summary: `Event ${i}`,
        });
      }
      const preserved = store.listAuditEvents({
        query: "Very first audit record stays preserved",
      });
      expect(preserved).toHaveLength(1);
      expect(preserved[0]?.id).toBe(first.id);

      // Even with identical millisecond timestamps, listAuditEvents returns newest insertion first
      const newest = store.listAuditEvents({ limit: 5 });
      expect(newest[0]?.summary).toBe("Event 119");
      expect(newest[1]?.summary).toBe("Event 118");
      expect(new Set(newest.map((event) => event.createdAt)).size).toBe(1);
    } finally {
      vi.useRealTimers();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("server access of AI passes", () => {
  it("limits passes from before this setting to the main server", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-pass-access-"));
    const dbPath = path.join(dir, "registry.db");
    try {
      const before = new RegistryStore(dbPath, { encryptionSecret: "a-test-secret" });
      const { rawToken } = before.createMcpToken({
        name: "Old",
        scope: "auto-approve",
        allowedSlugs: ["blog"],
      });
      before.close();
      const db = new DatabaseSync(dbPath);
      db.exec("ALTER TABLE mcp_tokens DROP COLUMN server_access_json");
      db.exec("ALTER TABLE mcp_tokens DROP COLUMN origin");
      db.close();

      const after = new RegistryStore(dbPath, { encryptionSecret: "a-test-secret" });
      expect(after.verifyMcpToken(rawToken)).toMatchObject({
        name: "Old",
        scope: "auto-approve",
        allowedSlugs: ["blog"],
        serverAccess: "main",
      });
      after.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stores passes that do not cover the main server so that 0.1.0 cannot accept them", () => {
    const store = new RegistryStore(":memory:", { encryptionSecret: "a-test-secret" });
    const { db } = store as unknown as { db: DatabaseSync };
    // The lookup of version 0.1.0.
    const oldLookup = (rawToken: string) =>
      db.prepare("SELECT id FROM mcp_tokens WHERE token_hash = ?").get(hashMcpToken(rawToken));
    for (const [serverAccess, isKnownToOld] of [
      ["main", true],
      ["all", true],
      [["main", "srv_london"], true],
      [["srv_london"], false],
      [[], false],
    ] as const) {
      const { record, rawToken } = store.createMcpToken({
        name: "AI",
        scope: "auto-approve",
        serverAccess: typeof serverAccess === "string" ? serverAccess : [...serverAccess],
      });
      expect(oldLookup(rawToken) !== undefined).toBe(isKnownToOld);
      expect(store.verifyMcpToken(rawToken)).toMatchObject({ id: record.id, serverAccess });
      expect(store.verifyMcpToken(`not-main:${rawToken}`)).toBeNull();
    }
    store.close();
  });

  it("ends a mirrored pass at its own expiry time", () => {
    const store = new RegistryStore(":memory:", { encryptionSecret: "a-test-secret" });
    const pass = { id: "tok_1", name: "Main", scope: "read-only" as const, allowedSlugs: [] };
    const { id } = store.upsertMirroredPass({ ...pass, expiresAt: null });
    expect(store.isMcpTokenActive(id)).toBe(true);
    store.upsertMirroredPass({ ...pass, expiresAt: new Date(Date.now() - 1_000).toISOString() });
    expect(store.isMcpTokenActive(id)).toBe(false);
    store.close();
  });
});

describe("management of a linked server", () => {
  it("is not carried over to a pairing that version 0.1.0 made after a rollback", () => {
    const store = new RegistryStore(":memory:", { encryptionSecret: "a-test-secret" });
    const { db } = store as unknown as { db: DatabaseSync };
    const now = new Date().toISOString();
    store.fleet.saveMemberLink({
      hubServerId: "srv_main",
      hubOrigin: "https://main.example.com",
      hubPublicKey: "key",
      pairingGeneration: 1,
      status: "active",
      managementMode: "managed",
      inviteId: null,
      sasCode: null,
      memberNonce: "nonce-1",
      hubNonce: null,
      lastSeq: 0,
      nextAckToken: "token",
      allowPrivateEndpoint: false,
      createdAt: now,
      updatedAt: now,
    });
    const mode = () => store.fleet.getMemberLink()?.managementMode;
    expect(mode()).toBe("managed");
    // A key rotation keeps the pairing.
    store.fleet.advanceMemberLinkAck({ seq: 1, nextAckToken: "next", pairingGeneration: 2 });
    expect(mode()).toBe("managed");

    // Version 0.1.0 writes a new link but knows nothing about management.
    const relink = db.prepare(
      "UPDATE fleet_member_link SET hub_server_id = ?, member_nonce = ?, pairing_generation = 1",
    );
    relink.run("srv_other", "nonce-2");
    expect(mode()).toBe("monitor");
    relink.run("srv_main", "nonce-3");
    expect(mode()).toBe("monitor");
    store.fleet.setMemberManagementMode("managed");
    expect(mode()).toBe("managed");
    store.fleet.setMemberManagementMode("monitor");
    expect(mode()).toBe("monitor");
    store.close();
  });
});

describe("pruneOldHistory", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.parse("2026-12-24T12:00:00.000Z");
  const daysAgo = (days: number) => new Date(now - days * DAY).toISOString();
  let store: RegistryStore;
  let db: DatabaseSync;
  const ids = (table: string) =>
    (db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as Array<{ id: string }>).map((r) => r.id);

  beforeEach(() => {
    store = new RegistryStore(":memory:");
    ({ db } = store as unknown as { db: DatabaseSync });
  });
  afterEach(() => store.close());

  const addApproval = (id: string, status: string, createdAt: string) =>
    db
      .prepare(
        `INSERT INTO approval_requests (id, action, summary, payload_json, requested_by, token_scope, status, risk_level, created_at)
         VALUES (?, 'restart_app', 's', '{}', 'agent', 'approval-required', ?, 'low', ?)`,
      )
      .run(id, status, createdAt);

  it("forgets only decided approvals that are both old and beyond the newest 2,000", () => {
    addApproval("a-old-done", "executed", daysAgo(200));
    addApproval("a-old-pending", "pending", daysAgo(200));
    addApproval("a-old-approved", "approved", daysAgo(200));
    store.pruneOldHistory(now);
    expect(ids("approval_requests")).toHaveLength(3); // few enough to keep them all

    db.exec("BEGIN");
    for (let i = 0; i < 2_000; i += 1) addApproval(`b-${i}`, "executed", daysAgo(1));
    db.exec("COMMIT");
    store.pruneOldHistory(now + DAY / 2); // the same day: nothing happens
    expect(ids("approval_requests")).toContain("a-old-done");
    store.pruneOldHistory(now + DAY);
    const kept = ids("approval_requests");
    expect(kept).not.toContain("a-old-done");
    expect(kept).toEqual(expect.arrayContaining(["a-old-pending", "a-old-approved"]));
    expect(kept).toHaveLength(2_002);
  });

  it("keeps active reservations, unused invite keys and a running backup", () => {
    const hold = db.prepare(
      `INSERT INTO capacity_holds (id, operation_id, action, plan_revision, status, owner_process_id, expires_at, created_at, updated_at)
       VALUES (?, ?, 'deploy', 'r', ?, 'p', ?, ?, ?)`,
    );
    const addHold = (id: string, status: string, at: string) => hold.run(id, id, status, at, at, at);
    addHold("h-recent", "settled", daysAgo(5));
    addHold("h-old", "settled", daysAgo(40));
    addHold("h-running", "dispatched", daysAgo(40));
    addHold("h-uncertain", "uncertain", daysAgo(40));

    const invite = db.prepare(
      `INSERT INTO fleet_invites (id, hub_server_id, label, dashboard_origin, invite_salt, invite_hash, hub_nonce, status, genesis_ack_token, created_at, expires_at)
       VALUES (?, 's', 'l', 'o', 'x', 'x', 'x', ?, ?, ?, ?)`,
    );
    const addInvite = (id: string, status: string, key: string | null, at: string) =>
      invite.run(id, status, key, at, at);
    addInvite("i-old", "expired", null, daysAgo(40));
    addInvite("i-old-key", "consumed", "key", daysAgo(40));
    addInvite("i-recent", "consumed", null, daysAgo(5));

    const run = db.prepare(
      "INSERT INTO backup_runs (id, trigger, status, started_at) VALUES (?, 'scheduled', ?, ?)",
    );
    run.run("r-stuck", "running", daysAgo(900));
    for (let i = 0; i < 505; i += 1) run.run(`r-${i}`, "succeeded", daysAgo(i + 1));

    store.pruneOldHistory(now);
    expect(ids("capacity_holds")).toEqual(["h-recent", "h-running", "h-uncertain"]);
    expect(ids("fleet_invites")).toEqual(["i-old-key", "i-recent"]);
    const runs = ids("backup_runs");
    expect(runs).toHaveLength(501);
    expect(runs).toEqual(expect.arrayContaining(["r-stuck", "r-0", "r-499"]));
    expect(runs).not.toContain("r-500");
  });
});
