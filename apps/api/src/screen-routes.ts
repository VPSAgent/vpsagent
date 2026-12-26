import {
  RELAY_HEADER,
  RELAY_SCREEN_TICKET,
  RELAY_SCREEN_TICKET_HEADER,
  type RegistryStore,
  RuntimeBridgeError,
  validateAgentScreenId,
  validateAppSlug,
} from "@vpsagent/shared";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AgentScreenViewers } from "./agent-screens.js";
import {
  type SessionManager,
  type TransportContextOptions,
  assertSecureTransport,
  getClientKey,
} from "./auth.js";
import type { FleetErrorHandler } from "./fleet-routes.js";
import type { RelayClient } from "./relay-client.js";
import type { RelayHub } from "./relay-hub.js";
import { getRelayPrincipal } from "./relay-principal.js";
import { handleError } from "./route-helpers.js";
import type { ScreenRelay } from "./screen-relay.js";
import { acceptWebSocket, closeSocket, isWebSocketRequest } from "./web-sockets.js";

const TicketBodySchema = z.object({ ticket: z.string().regex(RELAY_SCREEN_TICKET) }).strict();

export interface ScreenRouteDeps {
  store: RegistryStore;
  sessions: SessionManager;
  viewers: AgentScreenViewers;
  relay: ScreenRelay;
  relayHub: RelayHub;
  relayClient: RelayClient;
  transportOptions: TransportContextOptions;
  /** Null when the request comes from the dashboard's own page. */
  blockOtherSites: (c: Context) => Response | null;
  /** Null when this managed server can be used from here. */
  refuseUnmanaged: (c: Context, serverId: string) => Response | null;
  handleFleetError: FleetErrorHandler;
}

/**
 * Owner-only: agent screens show everything an agent does, and control means typing into it.
 * There is no MCP tool for any of this.
 */
export function registerScreenRoutes(app: Hono, deps: ScreenRouteDeps): void {
  const { sessions, viewers, relay } = deps;

  const fail = (c: Context, err: unknown) => {
    const { status, error } = handleError(err);
    const isAppMissing = err instanceof RuntimeBridgeError && status === 404;
    return c.json({ error, ...(isAppMissing ? { code: "app_not_found" } : {}) }, status);
  };

  app.get("/api/apps/:slug/screens", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      return c.json(await viewers.list(c.req.param("slug")));
    } catch (err) {
      return fail(c, err);
    }
  });

  /**
   * Browsers send the sign-in cookie with a WebSocket from any website and do not ask first, so
   * the page that opens it must be the dashboard itself.
   */
  const refuseSocket = (c: Context): Response | null => {
    if (!isWebSocketRequest(c)) {
      return c.json({ error: "This address only accepts a WebSocket." }, 426);
    }
    try {
      assertSecureTransport(c, deps.transportOptions);
    } catch {
      return c.json({ error: "HTTPS required." }, 403);
    }
    if (!c.req.header("origin")) return c.json({ error: "Origin header is required." }, 403);
    return deps.blockOtherSites(c);
  };

  app.get("/api/apps/:slug/screens/:screenId/live", (c) => {
    const refused = refuseSocket(c);
    if (refused) return refused;
    try {
      const slug = viewers.requireApp(c.req.param("slug"));
      const screenId = validateAgentScreenId(c.req.param("screenId"));
      return acceptWebSocket(c, (socket) => {
        void viewers.show(socket, {
          slug,
          screenId,
          hasAccess: () => sessions.isAuthenticatedRequest(c),
        });
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.get("/api/servers/:serverId/apps/:slug/screens/:screenId/live", (c) => {
    const refused = refuseSocket(c) ?? deps.refuseUnmanaged(c, c.req.param("serverId"));
    if (refused) return refused;
    try {
      const visit = {
        serverId: c.req.param("serverId"),
        slug: validateAppSlug(c.req.param("slug")),
        screenId: validateAgentScreenId(c.req.param("screenId")),
        hasAccess: () => sessions.isAuthenticatedRequest(c),
      };
      return acceptWebSocket(c, (socket) => void relay.show(socket, visit));
    } catch (err) {
      return fail(c, err);
    }
  });

  // On a managed server: its main server asks for a screen. This server calls it back, because
  // it accepts no connections itself.
  app.post("/api/apps/:slug/screens/:screenId/call-back", async (c) => {
    if (!getRelayPrincipal(c)) return c.json({ error: "Only for the main server." }, 403);
    try {
      const slug = viewers.requireApp(c.req.param("slug"));
      const screenId = validateAgentScreenId(c.req.param("screenId"));
      const { ticket } = TicketBodySchema.parse(await c.req.json());
      const link = deps.relayClient.currentLink();
      let socket;
      try {
        socket = await deps.relayClient.openScreen(ticket);
      } catch {
        throw new RuntimeBridgeError(502, "The managed server could not call back the main server.");
      }
      void viewers.show(socket, {
        slug,
        screenId,
        // Ends when this server is disconnected, paired again, or no longer managed.
        hasAccess: () => link !== null && deps.relayClient.currentLink() === link,
      });
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });

  // On the main server: that call. The relay checks the signature, the ticket and the server.
  app.get("/api/fleet/ingress/relay-screen", async (c) => {
    if (!isWebSocketRequest(c)) {
      return c.json({ error: "This address only accepts a WebSocket." }, 426);
    }
    const ticket = c.req.header(RELAY_SCREEN_TICKET_HEADER) ?? "";
    try {
      const { header } = await deps.relayHub.handle("relay_screen", {
        header: c.req.header(RELAY_HEADER),
        contentLength: String(Buffer.byteLength(ticket)),
        readBody: async () => Buffer.from(ticket, "latin1"),
        sourceKey: getClientKey(c, deps.transportOptions),
        signal: c.req.raw.signal,
      });
      return acceptWebSocket(
        c,
        (socket) => {
          try {
            relay.arrive(ticket, socket);
          } catch {
            closeSocket(socket);
          }
        },
        { [RELAY_HEADER]: header },
      );
    } catch (err) {
      return deps.handleFleetError(c, err);
    }
  });
}
