import type { RegistryStore } from "@vpsagent/shared";
import type { Hono } from "hono";
import { z } from "zod";
import type { VpsAgentAppOptions } from "./app.js";
import {
  assertSecureTransport,
  getClientKey,
  getRequestProtocol,
  isGenuineLocalLoopback,
  type SessionManager,
  type TransportContextOptions,
} from "./auth.js";
import type { FleetService } from "./fleet-service.js";
import { handleError } from "./route-helpers.js";
import type { SignInAlerts } from "./sign-in-alerts.js";

const ClaimInputSchema = z.object({
  claimToken: z.string().min(1),
  passphrase: z
    .string()
    .min(8, "Password must be at least 8 characters long.")
    .max(256),
});

const LoginInputSchema = z.object({
  passphrase: z.string().min(1).max(256),
});

const VerifyTwoFactorLoginInputSchema = z.object({
  challengeToken: z.string().min(1).max(1024),
  code: z.string().trim().min(1).max(64),
});

export interface SessionRoutesDeps {
  store: RegistryStore;
  sessions: SessionManager;
  signInAlerts: SignInAlerts;
  fleetService: FleetService;
  options: Pick<VpsAgentAppOptions, "publicIp">;
  transportOptions: TransportContextOptions;
  signInWork: { claiming: boolean; changingPassword: boolean };
  trustProxy: boolean;
}

/** First-boot setup, sign-in and sign-out. Public, so each route checks what it needs itself. */
export function registerSessionRoutes(
  app: Hono,
  {
    store,
    sessions,
    signInAlerts,
    fleetService,
    options,
    transportOptions,
    signInWork,
    trustProxy,
  }: SessionRoutesDeps,
): void {
  app.get("/api/auth/session", (c) => {
    const setup = store.getSetupState();
    const authenticated = sessions.isAuthenticatedRequest(c);
    const managed = fleetService.getManagedIdentity();
    const exposeDetails = authenticated || !setup.claimed;
    const safeSetup = exposeDetails
      ? setup
      : {
          ...setup,
          domain: null,
          appsBaseDomain: null,
          acmeEmail: null,
          tlsError: null,
          claimedAt: null,
          tailscaleDomain: null,
          tailscaleServeEnabled: false,
        };
    return c.json({
      claimed: setup.claimed,
      authenticated,
      setup: safeSetup,
      publicIp: exposeDetails ? (options.publicIp ?? null) : null,
      managedBy:
        managed && (authenticated || isGenuineLocalLoopback(c, transportOptions))
          ? { origin: managed.link.hubOrigin }
          : null,
      ...(authenticated ? { twoFactor: store.getTwoFactorStatus() } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // 2-Step First-Boot Setup + Login / Logout (HTTPS or genuine local loopback)
  // ---------------------------------------------------------------------------

  app.post("/api/setup/claim", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }

    if (store.getSetupState().claimed || signInWork.claiming) {
      return c.json(
        { error: "This VPSAgent server has already been claimed." },
        409,
      );
    }
    let acquiredClaimLock = false;
    try {
      const body = ClaimInputSchema.parse(await c.req.json());
      if (store.getSetupState().claimed || signInWork.claiming) {
        return c.json(
          { error: "This VPSAgent server has already been claimed." },
          409,
        );
      }
      if (!sessions.verifyClaimToken(body.claimToken)) {
        return c.json(
          {
            error:
              "Invalid setup link token. Check the link printed by the installer.",
          },
          401,
        );
      }
      signInWork.claiming = true;
      acquiredClaimLock = true;
      await store.setAdminPassphraseAsync(body.passphrase);
      sessions.clearStoredClaimToken();
      const setup = store.updateSetupState({
        claimed: true,
        claimedAt: new Date().toISOString(),
      });
      store.recordAudit({
        actor: "user",
        action: "setup.claimed",
        summary: "Server claimed and owner login password set",
        riskLevel: "high",
      });

      const token = sessions.createSessionToken();
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(token, transport.isHttps),
      );
      return c.json({ ok: true, setup });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    } finally {
      if (acquiredClaimLock) {
        signInWork.claiming = false;
      }
    }
  });

  app.post("/api/auth/login", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }

    if (!store.getSetupState().claimed) {
      return c.json(
        { error: "Complete first-time setup before logging in." },
        409,
      );
    }
    const clientKey = getClientKey(c, transportOptions);
    if (!sessions.tryAcquireLoginSlot(clientKey)) {
      return c.json(
        { error: "Too many failed login attempts. Please wait 5 minutes." },
        429,
      );
    }
    try {
      const body = LoginInputSchema.parse(await c.req.json());
      const sessionVersionBefore = store.getSessionVersion();
      if (!(await store.verifyAdminPassphraseAsync(body.passphrase))) {
        sessions.recordLoginFailure(clientKey);
        signInAlerts.failed("password", clientKey);
        return c.json({ error: "Incorrect password." }, 401);
      }
      if (store.getSessionVersion() !== sessionVersionBefore) {
        return c.json(
          { error: "Password or session state changed. Please sign in again." },
          401,
        );
      }
      if (store.getTwoFactorStatus().enabled) {
        const challengeToken =
          sessions.createTwoFactorChallengeToken(sessionVersionBefore);
        return c.json({
          ok: true,
          requiresTwoFactor: true,
          challengeToken,
        });
      }
      sessions.clearLoginFailures(clientKey);
      const token = sessions.createSessionToken(sessionVersionBefore);
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(token, transport.isHttps),
      );
      signInAlerts.signedIn(c, clientKey);
      return c.json({ ok: true, setup: store.getSetupState() });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    } finally {
      sessions.releaseLoginSlot(clientKey);
    }
  });

  app.post("/api/auth/login/verify-2fa", async (c) => {
    let transport: { isHttps: boolean; isLocalLoopback: boolean };
    try {
      transport = assertSecureTransport(c, transportOptions);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "HTTPS required." },
        403,
      );
    }

    if (!store.getSetupState().claimed) {
      return c.json(
        { error: "Complete first-time setup before logging in." },
        409,
      );
    }
    const clientKey = getClientKey(c, transportOptions);
    if (!sessions.tryAcquireLoginSlot(clientKey)) {
      return c.json(
        { error: "Too many failed login attempts. Please wait 5 minutes." },
        429,
      );
    }
    try {
      const body = VerifyTwoFactorLoginInputSchema.parse(await c.req.json());
      const challenge = sessions.verifyTwoFactorChallengeToken(
        body.challengeToken,
      );
      if (!challenge.valid) {
        sessions.recordLoginFailure(clientKey);
        return c.json(
          {
            error:
              "Your two-factor verification session expired. Please enter your password again.",
          },
          401,
        );
      }
      if (!store.getTwoFactorStatus().enabled) {
        return c.json(
          {
            error:
              "Two-factor authentication is no longer enabled. Please sign in again.",
          },
          409,
        );
      }

      const check = store.verifyTwoFactorCode(body.code, {
        allowRecoveryCode: true,
      });
      if (!check.valid) {
        sessions.recordLoginFailure(clientKey);
        signInAlerts.failed("code", clientKey);
        store.recordAudit({
          actor: "user",
          action: "auth.2fa_failed",
          summary: "Failed two-factor authentication login attempt",
          riskLevel: "medium",
        });
        return c.json(
          {
            error:
              "Invalid 6-digit code or recovery code. Check your authenticator app and try again.",
          },
          401,
        );
      }

      sessions.clearLoginFailures(clientKey);
      const token = sessions.createSessionToken(challenge.sessionVersion);
      c.header(
        "Set-Cookie",
        sessions.buildSetSessionCookie(token, transport.isHttps),
      );
      if (check.usedRecoveryCode) {
        store.recordAudit({
          actor: "user",
          action: "auth.2fa_recovery_used",
          summary: `Signed in using a one-time recovery code (${check.recoveryCodesRemaining} remaining)`,
          riskLevel: "high",
        });
      }
      signInAlerts.signedIn(
        c,
        clientKey,
        check.usedRecoveryCode ? check.recoveryCodesRemaining : undefined,
      );
      return c.json({
        ok: true,
        setup: store.getSetupState(),
        usedRecoveryCode: check.usedRecoveryCode,
        recoveryCodesRemaining: check.recoveryCodesRemaining,
      });
    } catch (err) {
      const { status, error } = handleError(err);
      return c.json({ error }, status);
    } finally {
      sessions.releaseLoginSlot(clientKey);
    }
  });

  app.post("/api/auth/logout", (c) => {
    const isSecure = getRequestProtocol(c, trustProxy) === "https";
    try {
      sessions.signOut(c);
    } catch (err) {
      console.error("[vpsagent-api] Sign-out could not be saved:", err);
      return c.json({ error: "Could not sign you out. Try again in a moment." }, 500);
    }
    c.header("Set-Cookie", sessions.buildClearSessionCookie(isSecure));
    return c.json({ ok: true });
  });
}
