import { describe, expect, it } from "vitest";
import {
  assertHttpsForRemoteHost,
  collectScrubbableSecretValues,
  extractBuildTimePublicEnvVars,
  formatEnvFile,
  formatGitTokenHint,
  isBuildTimePublicEnvKey,
  isGithubHttpsRepoUrl,
  isLoopbackHost,
  parseEnvBlock,
  parseGithubRepoOwnerAndName,
  quoteEnvValue,
  redactSecrets,
  redactStructuredValue,
  scrubSecretValuesFromText,
  scrubTokenFromText,
  validateAppSlug,
  validateDomain,
  validateEnvKey,
  validateGitAccessToken,
  validateGitRepoUrl,
  validateTailscaleAuthKey,
} from "./safety.js";

describe("safety validators and secret redaction", () => {
  it("validates app slugs and rejects reserved or unsafe names", () => {
    expect(validateAppSlug("my-app-1")).toBe("my-app-1");
    expect(() => validateAppSlug("core")).toThrow(/Reserved/);
    expect(() => validateAppSlug("vpsagent")).toThrow(/Reserved/);
    expect(() => validateAppSlug("../escape")).toThrow(/Invalid app slug/);
    expect(() => validateAppSlug("UPPER")).toThrow(/Invalid app slug/);
  });

  it("validates domains and blocks injection", () => {
    expect(validateDomain("App.Example.COM")).toBe("app.example.com");
    expect(() => validateDomain("bad domain\n{}")).toThrow(/Invalid domain/);
    expect(() => validateDomain("localhost")).toThrow(/Invalid domain/);
  });

  it("literally quotes .env values so special characters never break", () => {
    expect(validateEnvKey("DATABASE_URL")).toBe("DATABASE_URL");
    expect(() => validateEnvKey("BAD-KEY")).toThrow(/Invalid environment/);

    expect(quoteEnvValue("p@ss$word#123 with spaces")).toBe(
      "'p@ss$word#123 with spaces'",
    );
    expect(quoteEnvValue("it's\nmultiline")).toBe('"it\'s\\nmultiline"');

    const envFile = formatEnvFile({
      Z_VAR: "hello $WORLD #comment",
      A_VAR: "simple",
    });
    expect(envFile).toBe("A_VAR='simple'\nZ_VAR='hello $WORLD #comment'\n");
  });

  it("enforces HTTPS-only for non-loopback hosts", () => {
    expect(isLoopbackHost("localhost:3001")).toBe(true);
    expect(isLoopbackHost("127.0.0.1:3001")).toBe(true);
    expect(isLoopbackHost("[::1]:3001")).toBe(true);
    expect(isLoopbackHost("vps.example.com")).toBe(false);

    expect(() => assertHttpsForRemoteHost("localhost:3001", "http")).not.toThrow();
    expect(() => assertHttpsForRemoteHost("vps.example.com", "https")).not.toThrow();
    expect(() => assertHttpsForRemoteHost("vps.example.com", "http")).toThrow(
      /HTTPS is required/,
    );
  });

  it("DNS-checks Git repo URLs and blocks private/metadata IPs", async () => {
    const publicLookup = async () => [{ address: "140.82.121.4", family: 4 }];
    const privateLookup = async () => [{ address: "10.0.0.5", family: 4 }];
    const metadataLookup = async () => [{ address: "169.254.169.254", family: 4 }];

    await expect(
      validateGitRepoUrl("https://github.com/acme/demo.git", {
        lookupFn: publicLookup,
      }),
    ).resolves.toBe("https://github.com/acme/demo.git");

    await expect(
      validateGitRepoUrl("http://github.com/acme/demo.git", {
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/must use https/);

    await expect(
      validateGitRepoUrl("https://user:pass@github.com/acme/demo.git", {
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/must not embed credentials/);

    await expect(
      validateGitRepoUrl("https://evil.example.com/repo.git", {
        lookupFn: privateLookup,
      }),
    ).rejects.toThrow(/Blocked private network host/);

    await expect(
      validateGitRepoUrl("https://evil.example.com/repo.git", {
        lookupFn: metadataLookup,
      }),
    ).rejects.toThrow(/Blocked cloud metadata host/);
  });

  it("redacts secrets in plain text and structured objects", () => {
    const raw =
      "Authorization: Bearer vpsmcp_supersecret1234567890abcd API_KEY=sk-1234567890abcdef";
    const redacted = redactSecrets(raw);
    expect(redacted).not.toContain("vpsmcp_supersecret1234567890abcd");
    expect(redacted).not.toContain("sk-1234567890abcdef");
    expect(redacted).toContain("[REDACTED]");

    const structured = redactStructuredValue({
      slug: "demo",
      database_url: "postgres://user:secret@db:5432/app",
      nested: {
        token: "vpsmcp_1234567890abcdefghij",
        note: "normal text",
      },
    }) as Record<string, unknown>;
    expect(structured.slug).toBe("demo");
    expect(structured.database_url).toBe("[REDACTED]");
    expect((structured.nested as Record<string, unknown>).token).toBe("[REDACTED]");
    expect((structured.nested as Record<string, unknown>).note).toBe("normal text");

    // URL credential redaction, Git token field redaction, and basic-auth scrubbing
    const rawWithUrlCreds =
      "fatal: unable to access https://x-access-token:mycustomsecret99@github.com/acme/priv.git";
    const scrubbedUrl = redactSecrets(rawWithUrlCreds);
    expect(scrubbedUrl).not.toContain("mycustomsecret99");
    expect(scrubbedUrl).toContain("https://x-access-token:[REDACTED]@github.com");

    const tok = "custom_pat_token_value_123456";
    const b64 = Buffer.from(`x-access-token:${tok}`, "utf8").toString("base64");
    const scrubbedBoth = scrubTokenFromText(
      `Failed with ${tok} and Authorization: Basic ${b64}`,
      tok,
    );
    expect(scrubbedBoth).not.toContain(tok);
    expect(scrubbedBoth).not.toContain(b64);

    const redStruct = redactStructuredValue({
      gitToken: "secret_value_abc",
      github_token: "secret_value_def",
      slug: "ok",
    }) as Record<string, unknown>;
    expect(redStruct.gitToken).toBe("[REDACTED]");
    expect(redStruct.github_token).toBe("[REDACTED]");
    expect(redStruct.slug).toBe("ok");
  });

  it("validates github.com URLs, extracts owner/repo, and validates Git access tokens", () => {
    expect(isGithubHttpsRepoUrl("https://github.com/acme/private-app")).toBe(true);
    expect(isGithubHttpsRepoUrl("https://github.com/acme/private-app.git")).toBe(
      true,
    );
    expect(isGithubHttpsRepoUrl("https://github.com:443/acme/private-app")).toBe(
      true,
    );
    expect(isGithubHttpsRepoUrl("https://gitlab.com/acme/private-app")).toBe(false);
    expect(isGithubHttpsRepoUrl("https://github.com:8443/acme/private-app")).toBe(
      false,
    );
    expect(isGithubHttpsRepoUrl("https://user:pass@github.com/acme/repo")).toBe(
      false,
    );
    expect(isGithubHttpsRepoUrl("http://github.com/acme/repo")).toBe(false);

    expect(parseGithubRepoOwnerAndName("https://github.com/Acme/My-Repo.git")).toEqual({
      owner: "Acme",
      repo: "My-Repo",
    });
    expect(parseGithubRepoOwnerAndName("https://gitlab.com/Acme/My-Repo")).toBeNull();

    expect(validateGitAccessToken("  github_pat_11ABCDEF_1234567890  ")).toBe(
      "github_pat_11ABCDEF_1234567890",
    );
    expect(() => validateGitAccessToken("bad token\nwith newline")).toThrow(
      /Invalid GitHub access token/,
    );
    expect(() => validateGitAccessToken('ghp_abc"quoted')).toThrow(
      /Invalid GitHub access token/,
    );
    expect(() => validateGitAccessToken("short")).toThrow(
      /Invalid GitHub access token/,
    );

    expect(formatGitTokenHint("github_pat_11ABC_9876")).toBe(
      "github_pat_••••9876",
    );
    expect(formatGitTokenHint("ghp_abcdef123456wxyz")).toBe("ghp_••••wxyz");
    expect(formatGitTokenHint("customtokenvalue9999")).toBe("••••9999");
  });

  it("redacts and validates Tailscale auth/API keys without echoing raw keys", () => {
    const authKey = "tskey-auth-kTestAbCd123456-9999";
    const apiKey = "tskey-api-kApiTest123456-8888";
    const redacted = redactSecrets(
      `AUTH=${authKey} API=${apiKey} URL=https://login.tailscale.com/a/abc123`,
    );
    expect(redacted).not.toContain(authKey);
    expect(redacted).not.toContain(apiKey);
    expect(redacted).toContain("https://login.tailscale.com/a/abc123");

    expect(validateTailscaleAuthKey(`  ${authKey}  `)).toBe(authKey);

    const badSamples = [
      "not-a-tailscale-key-secret123",
      "tskey-auth-bad with space",
      "--flag-injection-tskey-auth-12345678",
      "tskey-auth-newline\nvalue1234",
      "tskey-api-wrongprefix12345",
    ];
    for (const sample of badSamples) {
      try {
        validateTailscaleAuthKey(sample);
        expect.unreachable("Expected validateTailscaleAuthKey to throw");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).toMatch(/Invalid Tailscale auth key/);
        expect(msg).not.toContain(sample);
      }
    }
  });

  it("extracts only safe public build-time env vars and parses .env blocks", () => {
    expect(isBuildTimePublicEnvKey("NEXT_PUBLIC_SUPABASE_URL")).toBe(true);
    expect(isBuildTimePublicEnvKey("VITE_API_BASE")).toBe(true);
    expect(isBuildTimePublicEnvKey("SUPABASE_SERVICE_ROLE_KEY")).toBe(false);
    expect(isBuildTimePublicEnvKey("VPSAGENT_SECRET")).toBe(false);

    const extracted = extractBuildTimePublicEnvVars({
      NEXT_PUBLIC_SUPABASE_URL: "https://demo.supabase.co",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-123",
      VITE_APP_NAME: "MyApp",
      SUPABASE_SERVICE_ROLE_KEY: "super-secret",
      DATABASE_URL: "postgres://secret",
    });
    expect(extracted).toEqual({
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-123",
      NEXT_PUBLIC_SUPABASE_URL: "https://demo.supabase.co",
      VITE_APP_NAME: "MyApp",
    });

    expect(() =>
      extractBuildTimePublicEnvVars({
        NEXT_PUBLIC_MULTILINE: "line1\nline2",
      }),
    ).toThrow(/cannot contain newlines/);

    const parsed = parseEnvBlock(
      [
        "# Comment line",
        'export NEXT_PUBLIC_URL="https://example.com?a=1&b=2" # staging',
        "POLAR_SECRET='tok_#123' # keep hash inside quotes",
        "MAIL_FROM='O\\'Brien' # escaped apostrophe",
        "ASSET_DIR='C:\\assets\\'",
        "WIN_COMMENT='C:\\assets\\' # Windows path '",
        'ESCAPED="say \\"hi\\" # kept" # trailing comment',
        "INLINE=hello # trailing comment",
        "BAD_LINE",
      ].join("\n"),
    );
    expect(parsed.vars).toEqual([
      { key: "NEXT_PUBLIC_URL", value: "https://example.com?a=1&b=2" },
      { key: "POLAR_SECRET", value: "tok_#123" },
      { key: "MAIL_FROM", value: "O'Brien" },
      { key: "ASSET_DIR", value: "C:\\assets\\" },
      { key: "WIN_COMMENT", value: "C:\\assets\\" },
      { key: "ESCAPED", value: 'say "hi" # kept' },
      { key: "INLINE", value: "hello" },
    ]);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]?.line).toBe(9);
  });

  it("redacts DB/Redis URLs, Stripe keys, AWS access keys, Slack/Discord webhooks, and JWTs", () => {
    const samples = [
      {
        raw: "DATABASE_URL=postgresql://appuser:fakeDbPass123@postgres:5432/appdb",
        leaked: "fakeDbPass123",
        expectedContains: "postgresql://appuser:[REDACTED]@postgres:5432/appdb",
      },
      {
        raw: "REDIS_URL=redis://:fakeRedisPass99@redis:6379/0",
        leaked: "fakeRedisPass99",
        expectedContains: "redis://:[REDACTED]@redis:6379/0",
      },
      {
        raw: "mongodb+srv://mongo:fakeMongoSecret88@cluster.example.net/db",
        leaked: "fakeMongoSecret88",
        expectedContains: "mongodb+srv://mongo:[REDACTED]@cluster.example.net/db",
      },
      {
        raw: "stripe live sk_live_FakeStripeKey1234567890 test sk_test_FakeStripeTest123456 restricted rk_live_FakeRestricted123456",
        leaked: "FakeStripeKey1234567890",
        expectedContains: "[REDACTED]",
      },
      {
        raw: "aws id AKIAIOSFODNN7EXAMPLE and temp ASIAIOSFODNN7EXAMPLE",
        leaked: "AKIAIOSFODNN7EXAMPLE",
        expectedContains: "[REDACTED]",
      },
      {
        raw: "notify https://hooks.slack.com/services/T00000000/B00000000/FakeSlackToken123456789",
        leaked: "FakeSlackToken123456789",
        expectedContains: "https://hooks.slack.com/services/[REDACTED]",
      },
      {
        raw: "notify https://discord.com/api/webhooks/123456789012345678/FakeDiscordWebhookToken_abc123",
        leaked: "FakeDiscordWebhookToken_abc123",
        expectedContains: "https://discord.com/api/webhooks/[REDACTED]",
      },
      {
        raw: "session=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.FakeJwtSignature123456789",
        leaked: "FakeJwtSignature123456789",
        expectedContains: "[REDACTED]",
      },
    ];

    for (const s of samples) {
      const out = redactSecrets(s.raw);
      expect(out).not.toContain(s.leaked);
      expect(out).toContain(s.expectedContains);
    }

    // Verify all Stripe & AWS variants in the combined lines are gone
    const stripeOut = redactSecrets(samples[3]!.raw);
    expect(stripeOut).not.toContain("FakeStripeTest123456");
    expect(stripeOut).not.toContain("FakeRestricted123456");
    const awsOut = redactSecrets(samples[4]!.raw);
    expect(awsOut).not.toContain("ASIAIOSFODNN7EXAMPLE");

    // Multiline auth headers (no ASCII space or tab) must also be redacted
    const multilineBearer = redactSecrets("Bearer\nSuperSecretTokenValue12345");
    expect(multilineBearer).not.toContain("SuperSecretTokenValue12345");
    expect(multilineBearer).toContain("[REDACTED]");
    const multilineBasic = redactSecrets("Basic\r\ndXNlcjpwYXNzd29yZDEyMw==");
    expect(multilineBasic).not.toContain("dXNlcjpwYXNzd29yZDEyMw==");
    expect(multilineBasic).toContain("[REDACTED]");
  });

  it("scrubs app secret values >= 6 chars plus URL-encoded and companion DB/Redis passwords while preserving short/public values", () => {
    const secrets = collectScrubbableSecretValues([
      { key: "CUSTOM_FIELD", value: "plainOpaqueSecret!@#", isSecret: true },
      { key: "TINY_SECRET", value: "12345", isSecret: true },
      { key: "PUBLIC_NAME", value: "PublicAppValue", isSecret: false },
      { key: "POSTGRES_PASSWORD", value: "pgPass+with/slash", isSecret: true },
      { key: "REDIS_PASSWORD", value: "rdPass&special=1", isSecret: false },
    ]);

    const encodedPg = encodeURIComponent("pgPass+with/slash");
    const encodedRd = encodeURIComponent("rdPass&special=1");
    const rawLine = `custom=plainOpaqueSecret!@# pg=pgPass+with/slash pgEnc=${encodedPg} rdEnc=${encodedRd} tiny=12345 pub=PublicAppValue`;
    const scrubbed = scrubSecretValuesFromText(rawLine, secrets);

    expect(scrubbed).not.toContain("plainOpaqueSecret!@#");
    expect(scrubbed).not.toContain("pgPass+with/slash");
    expect(scrubbed).not.toContain(encodedPg);
    expect(scrubbed).not.toContain(encodedRd);
    // Short (<6 chars) and public non-secret values stay untouched
    expect(scrubbed).toContain("tiny=12345");
    expect(scrubbed).toContain("pub=PublicAppValue");
  });

  it("fast-paths inert numbers, ISO-8601 timestamps, and UUIDs without weakening secret redaction", () => {
    // Inert shapes pass through the fast-path byte-for-byte
    const inertSamples = [
      "123456",
      "3.14159",
      "2026-12-07",
      "2026-12-07T10:00:00Z",
      "2026-12-07T10:00:00.000Z",
      "2026-12-07T10:00:00.123456+02:00",
      "2026-12-07 10:00:00",
      "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
      "6BA7B810-9DAD-11D1-80B4-00C04FD430C8",
    ];
    for (const sample of inertSamples) {
      expect(redactSecrets(sample)).toBe(sample);
    }

    // Secret-bearing inputs still go through the full regex battery
    expect(redactSecrets("api_key=supersecret123")).toContain("[REDACTED]");
    expect(redactSecrets("Bearer SuperSecretTokenValue12345")).toContain(
      "[REDACTED]",
    );
    expect(redactSecrets("ghp_1234567890abcdefgh")).toContain("[REDACTED]");
  });
});
