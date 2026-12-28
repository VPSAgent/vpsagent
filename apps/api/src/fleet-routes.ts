import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  FleetManagementModeSchema,
  ProposedWorkloadInputSchema,
  type RegistryStore,
  decodeJoinCode,
  encodeJoinCode,
  isTailscaleDomain,
  validateFleetOrigin,
} from "@vpsagent/shared";
import {
  type SessionManager,
  type TransportContextOptions,
  assertSecureTransport,
  getClientKey,
} from "./auth.js";
import { FLEET_PLACEMENT_PAUSED_SETTING } from "./capacity-summary.js";
import { buildActiveDashboardBaseUrl } from "./dashboard-links.js";
import { type FleetService, isFinalJoinError } from "./fleet-service.js";
import { FleetServiceError } from "./fleet-transport.js";
import { SlidingWindowRateLimiter } from "./rate-limiter.js";
import type { RelayClient } from "./relay-client.js";
import type { RelayHub } from "./relay-hub.js";
import type { ServerDirectory } from "./server-directory.js";

const INSTALL_URL =
  "https://raw.githubusercontent.com/VPSAgent/vpsagent/main/bootstrap/install.sh";
const CLAIM_FAILURE_WINDOW_MS = 5 * 60_000;
const MAX_CLAIM_FAILURES = 10;

export type FleetErrorHandler = (c: Context, err: unknown) => Response;
export type StepUpCheck = (
  c: Context,
  params: { passphrase?: string | undefined; totpCode?: string | undefined },
) => Promise<{ ok: true } | { ok: false; status: ContentfulStatusCode; error: string }>;

const StepUpFields = {
  passphrase: z.string().min(1).max(256),
  totpCode: z.string().max(32).optional(),
};
const StepUpBody = z.object(StepUpFields);

export interface FleetRouteDeps {
  store: RegistryStore;
  fleet: FleetService;
  relayHub: RelayHub;
  relayClient: RelayClient;
  directory: ServerDirectory;
  sessions: SessionManager;
  transportOptions: TransportContextOptions;
  requireStepUp: StepUpCheck;
  handleFleetError: FleetErrorHandler;
  appVersion: string | null;
  isHostAdminEnabled: () => Promise<boolean>;
  listLocalApps: () => Promise<object[]>;
  listLocalApprovals: () => { approvals: object[]; pendingApprovals: number };
}

export function registerFleetRoutes(app: Hono, deps: FleetRouteDeps): void {
  const { store, fleet, relayHub, relayClient, directory, handleFleetError } = deps;

  /** Wraps a handler with the shared error mapping. */
  const route =
    (handler: (c: Context) => Response | Promise<Response>) => async (c: Context) => {
      try {
        return await handler(c);
      } catch (err) {
        return handleFleetError(c, err);
      }
    };

  /** Parses the body and confirms the owner's password (and 2FA) before running. */
  const confirmed = <T extends z.infer<typeof StepUpBody>>(
    schema: z.ZodType<T>,
    handler: (c: Context, body: T) => Response | Promise<Response>,
    precheck?: () => void,
  ) =>
    route(async (c) => {
      const body = schema.parse(await c.req.json());
      precheck?.();
      const stepUp = await deps.requireStepUp(c, body);
      if (!stepUp.ok) return c.json({ error: stepUp.error }, stepUp.status);
      return handler(c, body);
    });

  const joinWithCode = async (
    joinCode: string,
    options: { finishByItself?: boolean; replaceActiveLink?: boolean } = {},
  ) => {
    const { link, sasCode } = await fleet.initiatePairingOnMember({
      ...decodeJoinCode(joinCode),
      ...options,
      managementMode: "managed",
    });
    return { checkCode: sasCode, mainServer: link.hubOrigin };
  };

  // --- Signed messages from managed servers (body limit applied in app.ts) ---

  const signedJson = (c: Context, body: string, status = 200) =>
    c.body(body, status as ContentfulStatusCode, { "Content-Type": "application/json" });

  app.post(
    "/api/fleet/ingress/pair-hello",
    route(async (c) =>
      c.json(fleet.handlePairingHelloRaw(await c.req.text(), getClientKey(c, deps.transportOptions))),
    ),
  );
  app.post(
    "/api/fleet/ingress/pair-activate",
    route(async (c) =>
      signedJson(
        c,
        fleet.handlePairingActivateRaw(await c.req.text(), getClientKey(c, deps.transportOptions)),
      ),
    ),
  );
  app.post(
    "/api/fleet/ingress/report",
    route(async (c) => {
      const res = fleet.handleMemberReportRaw(await c.req.text(), getClientKey(c, deps.transportOptions));
      return signedJson(c, res.responseJson, res.status);
    }),
  );
  for (const [path, operation] of [
    ["poll-proposals", "poll_proposals"],
    ["confirm-proposal", "confirm_proposal"],
    ["proposal-status", "proposal_status"],
  ] as const) {
    app.post(
      `/api/fleet/ingress/${path}`,
      route(async (c) => {
        const res = fleet.handleLegacyProposalRaw(operation, await c.req.text(), getClientKey(c, deps.transportOptions));
        return signedJson(c, res.responseJson, res.status);
      }),
    );
  }
  app.post(
    "/api/fleet/ingress/rotate-key",
    route(async (c) => {
      const res = fleet.handleMemberKeyRotationRaw(
        await c.req.text(),
        getClientKey(c, deps.transportOptions),
      );
      return signedJson(c, res.responseJson, res.status);
    }),
  );

  // --- Main server: overview and lists ---

  app.get("/api/fleet/status", (c) => c.json(fleet.getStatusOverview()));

  app.get(
    "/api/fleet/servers",
    route(async (c) => {
      const overview = fleet.listServersOverview();
      const [hostAdminEnabled, relayMeta] = await Promise.all([
        deps.isHostAdminEnabled(),
        Promise.resolve(store.fleet.listMemberRelayMeta()),
      ]);
      return c.json({
        ...overview,
        servers: overview.servers.map((server) => {
          if (server.isLocal) {
            return {
              ...server,
              connection: "connected",
              managed: false,
              appVersion: deps.appVersion,
              hostAdminEnabled,
            };
          }
          const meta = relayMeta.get(server.serverId);
          const managed = Boolean(meta?.relayOpenedAt);
          return {
            ...server,
            connection: !managed
              ? "watch-only"
              : relayHub.isConnected(server.serverId)
                ? "connected"
                : "offline",
            managed,
            appVersion: meta?.relayAppVersion ?? null,
            hostAdminEnabled: managed ? meta!.relayHostAdminEnabled : null,
          };
        }),
      });
    }),
  );

  app.get(
    "/api/fleet/apps",
    route(async (c) => c.json(await directory.listApps(deps.listLocalApps))),
  );
  app.get(
    "/api/fleet/approvals",
    route(async (c) => c.json(await directory.listApprovals(deps.listLocalApprovals))),
  );

  app.post(
    "/api/fleet/recommend",
    route(async (c) =>
      c.json(
        fleet.recommendPlacement(ProposedWorkloadInputSchema.parse(await c.req.json())),
      ),
    ),
  );

  for (const [action, paused] of [
    ["pause", true],
    ["resume", false],
  ] as const) {
    app.post(`/api/fleet/local/${action}`, (c) => {
      store.setSetting(FLEET_PLACEMENT_PAUSED_SETTING, paused);
      return c.json({ paused });
    });
    app.post(
      `/api/fleet/members/:serverId/${action}`,
      route((c) => updateMember(c, { status: paused ? "paused" : "active" })),
    );
  }

  app.patch(
    "/api/fleet/members/:serverId",
    route(async (c) => {
      const body = z
        .object({
          label: z.string().trim().min(1).max(64).optional(),
          dashboardOrigin: z.string().min(8).max(255).optional(),
          allowApprovedPrivateEndpoint: z.boolean().optional(),
        })
        .parse(await c.req.json());
      return updateMember(c, {
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.dashboardOrigin !== undefined
          ? {
              dashboardOrigin: validateFleetOrigin(body.dashboardOrigin, {
                allowTailscaleCgnat: true,
                allowApprovedPrivateEndpoint: body.allowApprovedPrivateEndpoint === true,
              }),
            }
          : {}),
      });
    }),
  );

  app.post(
    "/api/fleet/members/:serverId/revoke",
    confirmed(StepUpBody, (c) =>
      c.json({ member: fleet.revokeMemberOnHub(c.req.param("serverId")!) }),
    ),
  );

  function updateMember(
    c: Context,
    patch: Parameters<RegistryStore["fleet"]["updateMemberOwnerMeta"]>[1],
  ): Response {
    const member = store.fleet.updateMemberOwnerMeta(c.req.param("serverId")!, patch);
    return member
      ? c.json({ member })
      : c.json({ error: "Fleet member not found." }, 404);
  }

  // --- Main server: adding a server ---

  const requireHttpsOrigin = (): string => {
    const origin = buildActiveDashboardBaseUrl(store);
    if (!origin) {
      throw new FleetServiceError(
        409,
        "https_required",
        "Set up a domain or Tailscale for this dashboard first. Other servers need a secure (HTTPS) address to connect to.",
      );
    }
    return origin;
  };

  app.post(
    "/api/fleet/join-codes",
    confirmed(
      z.object({
        label: z.string().trim().min(1).max(64),
        /** The unused or ended request that this one takes the place of. */
        replaces: z.string().min(1).max(64).optional(),
        ...StepUpFields,
      }),
      (c, body) => {
        if (body.replaces) fleet.assertInviteReplaceable(body.replaces);
        fleet.enableHub(requireHttpsOrigin());
        const { invite, inviteCode, hubOrigin } = fleet.createPairingInvite({
          label: body.label,
        });
        // Last, so that the old command keeps working when no new one could be made.
        if (body.replaces) fleet.cancelInvite(body.replaces);
        const joinCode = encodeJoinCode({ hubOrigin, inviteId: invite.id, inviteCode });
        const flags = isTailscaleDomain(new URL(hubOrigin).hostname) ? " --tailscale" : "";
        store.recordAudit({
          actor: "user",
          action: "fleet.join_code_created",
          summary: `Created a join code for server "${invite.label}"`,
          riskLevel: "high",
        });
        return c.json({
          inviteId: invite.id,
          joinCode,
          installCommand: `curl -fsSL ${INSTALL_URL} | sudo bash -s -- --join ${joinCode}${flags}`,
          expiresAt: invite.expiresAt,
        });
      },
      requireHttpsOrigin,
    ),
  );

  app.post(
    "/api/fleet/invites/:id/confirm",
    route((c) => c.json({ member: fleet.confirmPairingOnHub(c.req.param("id")!) })),
  );
  app.delete(
    "/api/fleet/invites/:id",
    route((c) => {
      fleet.cancelInvite(c.req.param("id")!);
      return c.json({ ok: true });
    }),
  );

  // --- Managed server: its own dashboard ---

  app.post(
    "/api/fleet/member/join",
    confirmed(
      z.object({ joinCode: z.string().min(1).max(1024), ...StepUpFields }),
      async (c, body) => {
        const joined = await joinWithCode(body.joinCode);
        store.recordAudit({
          actor: "user",
          action: "fleet.join_started",
          summary: `Asked to be managed by ${joined.mainServer}`,
          riskLevel: "high",
        });
        return c.json(joined);
      },
    ),
  );

  app.post(
    "/api/fleet/member/confirm",
    route(async (c) => {
      const link = await fleet.confirmOrEndPairingOnMember();
      return c.json({ status: link.status, pairingGeneration: link.pairingGeneration });
    }),
  );

  app.post(
    "/api/fleet/member/management",
    confirmed(
      z.object({ mode: FleetManagementModeSchema, ...StepUpFields }),
      (c, { mode }) => {
        // Signed before the switch, because afterwards this server no longer speaks relay.
        if (mode === "monitor") void relayClient.sendEvent({ type: "management_off" });
        const link = fleet.setManagementMode(mode);
        relayClient.sync();
        // The main server can no longer vouch for its AI passes or cancel their requests.
        if (mode === "monitor") store.revokeMirroredPassesExcept([]);
        store.recordAudit({
          actor: "user",
          action: "fleet.management_changed",
          summary:
            mode === "managed"
              ? `Allowed ${link.hubOrigin} to manage this server`
              : `Stopped ${link.hubOrigin} from managing this server`,
          riskLevel: "high",
        });
        return c.json({ mode: link.managementMode });
      },
    ),
  );

  app.post(
    "/api/fleet/member/rotate-key",
    confirmed(StepUpBody, async (c) => {
      const { link } = await fleet.rotateOwnLinkKey();
      return c.json({ status: link.status, pairingGeneration: link.pairingGeneration });
    }),
  );

  app.post(
    "/api/fleet/member/revoke",
    confirmed(StepUpBody, (c) => {
      void relayClient.sendEvent({ type: "management_off" });
      const link = fleet.revokeHubLinkOnMember();
      relayClient.sync();
      return c.json({ status: link?.status ?? "revoked" });
    }),
  );

  // --- Managed server: installer, before anyone has claimed it ---

  const joinLimiter = new SlidingWindowRateLimiter();
  let joinInProgress = false;

  const requireLocal = (c: Context) => {
    let isLocal = false;
    try {
      isLocal = assertSecureTransport(c, deps.transportOptions).isLocalLoopback;
    } catch {
      // handled below
    }
    if (!isLocal || deps.transportOptions.isLocalListener !== true) {
      throw new FleetServiceError(
        403,
        "local_only",
        "Joining from the installer only works on the server itself.",
      );
    }
  };

  /** Local listener + unclaimed + claim token. The token is only compared, never used up. */
  const requireInstaller = (c: Context, claimToken: string) => {
    requireLocal(c);
    if (store.getSetupState().claimed) {
      throw new FleetServiceError(
        409,
        "already_claimed",
        "This server is already set up. Join from its own dashboard instead.",
      );
    }
    const nowMs = fleet.nowMs();
    if (
      joinLimiter.isExceeded(
        "claim-failed",
        MAX_CLAIM_FAILURES,
        CLAIM_FAILURE_WINDOW_MS,
        nowMs,
      ) ||
      !joinLimiter.check("join", 120, 60_000, nowMs)
    ) {
      throw new FleetServiceError(429, "rate_limited", "Too many attempts. Wait a moment.", 30);
    }
    if (!deps.sessions.verifyClaimToken(claimToken)) {
      joinLimiter.record("claim-failed", CLAIM_FAILURE_WINDOW_MS, nowMs);
      throw new FleetServiceError(401, "invalid_claim_token", "Invalid setup token.");
    }
  };

  /** Whether the link works right now. Has no secrets, and also answers on a claimed server. */
  app.get(
    "/api/setup/link",
    route(async (c) => {
      requireLocal(c);
      if (!joinLimiter.check("link", 60, 60_000, fleet.nowMs())) {
        throw new FleetServiceError(429, "rate_limited", "Too many attempts. Wait a moment.", 30);
      }
      if (!fleet.getManagedIdentity()) return c.json({ state: "not_linked" });
      const isLive = await relayClient.confirmConnection();
      return c.json({ state: isLive ? "connected" : "connecting" });
    }),
  );

  const ClaimToken = z.string().min(1).max(256);

  app.post(
    "/api/setup/join",
    route(async (c) => {
      const body = z
        .object({
          claimToken: ClaimToken,
          joinCode: z.string().min(1).max(1024),
          /** Join even if there is an active link, provided that it does not work. */
          replaceLostLink: z.boolean().optional(),
        })
        .strict()
        .parse(await c.req.json());
      requireInstaller(c, body.claimToken);
      if (joinInProgress) {
        throw new FleetServiceError(409, "join_in_progress", "Already joining. Wait a moment.");
      }
      joinInProgress = true;
      try {
        const old = body.replaceLostLink ? fleet.getManagedIdentity()?.link : undefined;
        if (old && (await relayClient.confirmConnection())) {
          throw new FleetServiceError(
            409,
            "link_works",
            `This server is still connected to ${old.hubOrigin}. Disconnect it there first.`,
          );
        }
        const joined = await joinWithCode(body.joinCode, {
          finishByItself: true,
          replaceActiveLink: old !== undefined,
        });
        if (old) {
          store.recordAudit({
            actor: "user",
            action: "fleet.link_replaced",
            summary: `Left ${old.hubOrigin}, which did not answer, to join ${joined.mainServer}`,
            riskLevel: "high",
          });
        }
        return c.json(joined);
      } finally {
        joinInProgress = false;
      }
    }),
  );

  app.post(
    "/api/setup/join/status",
    route(async (c) => {
      const body = z
        .object({ claimToken: ClaimToken })
        .strict()
        .parse(await c.req.json());
      requireInstaller(c, body.claimToken);
      const link = store.fleet.getMemberLink();
      if (link?.status === "pending_confirmation") {
        try {
          await fleet.confirmPairingOnMember();
        } catch (err) {
          return c.json(joinFailure(err));
        }
      } else if (link?.status !== "active") {
        return c.json({
          state: "failed",
          message: "This server has not started joining, or it was disconnected.",
        });
      }
      return c.json({ state: "connected" });
    }),
  );
}

/** Anything that can still work out on its own is "waiting"; only a final refusal is "failed". */
function joinFailure(err: unknown): { state: "waiting" | "failed"; message?: string } {
  if (!(err instanceof FleetServiceError)) {
    return { state: "waiting", message: "Cannot reach the main server yet. Still trying." };
  }
  if (err.code === "awaiting_hub_confirmation") return { state: "waiting" };
  if (!isFinalJoinError(err)) {
    return { state: "waiting", message: "The main server is busy. Still trying." };
  }
  return { state: "failed", message: err.message };
}
