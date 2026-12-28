import {
  buildOtpAuthUri,
  formatTotpSecretForDisplay,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  type RegistryStore,
  renderQrSvg,
  verifyTotpCode,
} from "@vpsagent/shared";
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  assertSecureTransport,
  getClientKey,
  getRequestProtocol,
  type SessionManager,
  type TransportContextOptions,
} from "./auth.js";
import { handleError } from "./route-helpers.js";

const StartTwoFactorSetupInputSchema = z.object({
  currentPassword: z.string().min(1).max(256),
});

const ConfirmTwoFactorSetupInputSchema = z.object({
  code: z.string().trim().min(1).max(32),
});

const DisableTwoFactorInputSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  code: z.string().trim().min(1).max(64),
});

const RegenerateRecoveryCodesInputSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  code: z.string().trim().min(1).max(32),
});

const ChangePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z
    .string()
    .min(8, "New password must be at least 8 characters long.")
    .max(256),
});

const LogoutAllBodySchema = z.object({
  keepCurrent: z.boolean().optional(),
});

export interface AccountRoutesDeps {
  transportOptions: TransportContextOptions;
  assertSameOriginPost: (c: Context) => Response | null;
  signInWork: { claiming: boolean; changingPassword: boolean };
  store: RegistryStore;
  sessions: SessionManager;
  trustProxy: boolean;
}

/** The owner's password, sessions and two-step sign-in. */
export function registerAccountRoutes(
  app: Hono,
  {
    transportOptions,
    assertSameOriginPost,
    signInWork,
    store,
    sessions,
    trustProxy,
  }: AccountRoutesDeps,
): void {
  app.post("/api/auth/change-password", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    let acquiredPwLock = false;
    try {
      const body = ChangePasswordBodySchema.parse(await c.req.json());
      if (signInWork.changingPassword) {
        return c.json(
          { error: "Another password change is already in progress." },
          409,
        );
      }
      signInWork.changingPassword = true;
      acquiredPwLock = true;
      const clientKey = getClientKey(c, transportOptions);
      if (!sessions.tryAcquireLoginSlot(clientKey)) {
        return c.json(
          { error: "Too many wrong passwords. Please wait 5 minutes." },
          429,
        );
      }
      let sessionVersionBefore: number;
      try {
        sessionVersionBefore = store.getSessionVersion();
        if (!(await store.verifyAdminPassphraseAsync(body.currentPassword))) {
          sessions.recordLoginFailure(clientKey);
          return c.json({ error: "Current password is incorrect." }, 401);
        }
      } finally {
        sessions.releaseLoginSlot(clientKey);
      }
      if (
        store.getSessionVersion() !== sessionVersionBefore ||
        !sessions.isAuthenticatedRequest(c)
      ) {
        return c.json({ error: "Authentication required." }, 401);
      }
      await store.setAdminPassphraseAsync(body.newPassword);
      store.bumpSessionVersion();
      const freshToken = sessions.createSessionToken();
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(freshToken, transport.isHttps),
      );
      store.recordAudit({
        actor: "user",
        action: "auth.password_changed",
        summary: "Changed dashboard password and signed out older sessions",
        riskLevel: "high",
      });
      return c.json({ ok: true });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    } finally {
      if (acquiredPwLock) {
        signInWork.changingPassword = false;
      }
    }
  });

  app.post("/api/auth/logout-all", async (c) => {
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      let keepCurrent = false;
      const rawBody = await c.req.text();
      if (rawBody.trim()) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody);
        } catch {
          return c.json({ error: "Invalid JSON body." }, 400);
        }
        keepCurrent = Boolean(LogoutAllBodySchema.parse(parsedJson).keepCurrent);
      }
      store.bumpSessionVersion();
      const isHttps = getRequestProtocol(c, trustProxy) === "https";
      if (keepCurrent) {
        const freshToken = sessions.createSessionToken();
        c.header("Set-Cookie", sessions.buildSetSessionCookie(freshToken, isHttps));
      } else {
        c.header("Set-Cookie", sessions.buildClearSessionCookie(isHttps));
      }
      store.recordAudit({
        actor: "user",
        action: "auth.sessions_revoked",
        summary: keepCurrent
          ? "Signed out all other dashboard sessions"
          : "Signed out all dashboard sessions",
        riskLevel: "high",
      });
      return c.json({ ok: true, signedOutCurrent: !keepCurrent });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.get("/api/auth/2fa/status", (c) => {
    return c.json({ status: store.getTwoFactorStatus() });
  });

  app.post("/api/auth/2fa/setup/start", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (store.getTwoFactorStatus().enabled) {
        return c.json(
          { error: "Two-factor authentication is already enabled." },
          409,
        );
      }
      // Otherwise whoever finds an open browser could add their own phone and lock the owner out.
      const body = StartTwoFactorSetupInputSchema.parse(await c.req.json());
      const clientKey = getClientKey(c, transportOptions);
      if (!sessions.tryAcquireLoginSlot(clientKey)) {
        return c.json(
          { error: "Too many wrong passwords. Please wait 5 minutes." },
          429,
        );
      }
      try {
        if (!(await store.verifyAdminPassphraseAsync(body.currentPassword))) {
          sessions.recordLoginFailure(clientKey);
          return c.json({ error: "Current password is incorrect." }, 401);
        }
      } finally {
        sessions.releaseLoginSlot(clientKey);
      }
      if (!sessions.isAuthenticatedRequest(c)) {
        return c.json({ error: "Authentication required." }, 401);
      }
      const secret = generateTotpSecret(20);
      store.beginTwoFactorSetup(secret);
      const setup = store.getSetupState();
      const accountName =
        setup.domain || setup.tailscaleDomain || "owner";
      const otpauthUri = buildOtpAuthUri({
        secret,
        issuer: "VPSAgent",
        accountName,
      });
      const qrSvg = renderQrSvg(otpauthUri);
      return c.json({
        secret,
        formattedSecret: formatTotpSecretForDisplay(secret),
        otpauthUri,
        qrSvg,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/auth/2fa/setup/confirm", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (store.getTwoFactorStatus().enabled) {
        return c.json(
          { error: "Two-factor authentication is already enabled." },
          409,
        );
      }
      const body = ConfirmTwoFactorSetupInputSchema.parse(await c.req.json());
      const pendingSecret = store.getPendingTwoFactorSecret();
      if (!pendingSecret) {
        return c.json(
          {
            error:
              "Setup session expired or not started. Click Enable 2FA to generate a fresh QR code.",
          },
          409,
        );
      }
      const clientKey = getClientKey(c, transportOptions);
      if (!sessions.tryAcquireLoginSlot(clientKey)) {
        return c.json(
          { error: "Too many wrong codes. Please wait 5 minutes." },
          429,
        );
      }
      let check: ReturnType<typeof verifyTotpCode>;
      try {
        check = verifyTotpCode(pendingSecret, body.code);
        if (!check.valid || check.matchedStep === null) {
          sessions.recordLoginFailure(clientKey);
          return c.json(
            {
              error:
                "That 6-digit code did not match. Check your authenticator app and try again.",
            },
            400,
          );
        }
      } finally {
        sessions.releaseLoginSlot(clientKey);
      }
      const recoveryCodes = generateRecoveryCodes(8);
      const recoveryHashes = recoveryCodes.map((code) =>
        hashRecoveryCode(code),
      );
      const status = store.enableTwoFactor(
        pendingSecret,
        recoveryHashes,
        check.matchedStep,
      );
      store.bumpSessionVersion();
      const freshToken = sessions.createSessionToken();
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(freshToken, transport.isHttps),
      );
      store.recordAudit({
        actor: "user",
        action: "auth.2fa_enabled",
        summary: "Enabled two-factor authentication (TOTP) with 8 recovery codes",
        riskLevel: "high",
      });
      return c.json({ ok: true, recoveryCodes, status });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/auth/2fa/disable", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (!store.getTwoFactorStatus().enabled) {
        return c.json(
          { error: "Two-factor authentication is not enabled." },
          409,
        );
      }
      const body = DisableTwoFactorInputSchema.parse(await c.req.json());
      const clientKey = getClientKey(c, transportOptions);
      if (!sessions.tryAcquireLoginSlot(clientKey)) {
        return c.json(
          { error: "Too many wrong passwords or codes. Please wait 5 minutes." },
          429,
        );
      }
      try {
        if (!(await store.verifyAdminPassphraseAsync(body.currentPassword))) {
          sessions.recordLoginFailure(clientKey);
          return c.json({ error: "Current password is incorrect." }, 401);
        }
        if (!sessions.isAuthenticatedRequest(c)) {
          return c.json({ error: "Authentication required." }, 401);
        }
        const check = store.verifyTwoFactorCode(body.code, {
          allowRecoveryCode: true,
        });
        if (!check.valid) {
          sessions.recordLoginFailure(clientKey);
          return c.json(
            {
              error:
                "Invalid 6-digit code or recovery code. Check your authenticator app and try again.",
            },
            401,
          );
        }
      } finally {
        sessions.releaseLoginSlot(clientKey);
      }
      store.disableTwoFactor();
      store.bumpSessionVersion();
      const freshToken = sessions.createSessionToken();
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(freshToken, transport.isHttps),
      );
      store.recordAudit({
        actor: "user",
        action: "auth.2fa_disabled",
        summary: "Disabled two-factor authentication and signed out older sessions",
        riskLevel: "high",
      });
      return c.json({ ok: true, status: store.getTwoFactorStatus() });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });

  app.post("/api/auth/2fa/recovery-codes/regenerate", async (c) => {
    try {
      assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }
    const csrfBlocked = assertSameOriginPost(c);
    if (csrfBlocked) {
      return csrfBlocked;
    }
    try {
      if (!store.getTwoFactorStatus().enabled) {
        return c.json(
          { error: "Two-factor authentication is not enabled." },
          409,
        );
      }
      const body = RegenerateRecoveryCodesInputSchema.parse(await c.req.json());
      const clientKey = getClientKey(c, transportOptions);
      if (!sessions.tryAcquireLoginSlot(clientKey)) {
        return c.json(
          { error: "Too many wrong passwords or codes. Please wait 5 minutes." },
          429,
        );
      }
      try {
        if (!(await store.verifyAdminPassphraseAsync(body.currentPassword))) {
          sessions.recordLoginFailure(clientKey);
          return c.json({ error: "Current password is incorrect." }, 401);
        }
        if (!sessions.isAuthenticatedRequest(c)) {
          return c.json({ error: "Authentication required." }, 401);
        }
        const check = store.verifyTwoFactorCode(body.code, {
          allowRecoveryCode: false,
        });
        if (!check.valid) {
          sessions.recordLoginFailure(clientKey);
          return c.json(
            {
              error:
                "Invalid 6-digit authenticator code. Enter the current code from your authenticator app.",
            },
            401,
          );
        }
      } finally {
        sessions.releaseLoginSlot(clientKey);
      }
      const recoveryCodes = generateRecoveryCodes(8);
      const recoveryHashes = recoveryCodes.map((code) =>
        hashRecoveryCode(code),
      );
      const status = store.replaceTwoFactorRecoveryCodes(recoveryHashes);
      store.recordAudit({
        actor: "user",
        action: "auth.2fa_recovery_regenerated",
        summary: "Generated 8 new two-factor recovery codes (older codes invalidated)",
        riskLevel: "high",
      });
      return c.json({ ok: true, recoveryCodes, status });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    }
  });
}
