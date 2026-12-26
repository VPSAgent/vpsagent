import crypto from "node:crypto";
import { RELAY_SCREEN_TICKET, type RegistryStore } from "@vpsagent/shared";
import type { WebSocket } from "ws";
import { MAX_VIEWER_TEXT_BYTES, endSocket } from "./agent-screens.js";
import type { RelayHub, RelayOutcome } from "./relay-hub.js";
import { joinSockets } from "./web-sockets.js";

/** All servers together. Each one also has its own limit. */
const MAX_VIEWERS = 12;
const TICKET_MS = 20_000;
const CHECK_ACCESS_MS = 10_000;

interface Ticket {
  serverId: string;
  /** Set once the server has shown the ticket. It works only once. */
  isUsed: boolean;
  arrive: (socket: WebSocket) => void;
}

export interface RemoteVisit {
  serverId: string;
  slug: string;
  screenId: string;
  /** Asked again and again while the screen is open. */
  hasAccess: () => boolean;
}

/**
 * Main-server side of agent screens on managed servers.
 *
 * Managed servers accept no connections. So the main server asks one over the relay to call back
 * with a WebSocket, and gives it a ticket that works once, for that server only. The managed
 * server does everything else, also "watch only"; here the two sockets are only joined.
 */
export class ScreenRelay {
  private readonly tickets = new Map<string, Ticket>();
  private readonly viewers = new Map<WebSocket, () => void>();
  private closed = false;

  constructor(
    private readonly store: RegistryStore,
    private readonly hub: RelayHub,
    private readonly checkAccessMs = CHECK_ACCESS_MS,
  ) {
    hub.onScreen((serverId, ticket) => {
      const known = this.tickets.get(ticket);
      if (!known || known.isUsed || known.serverId !== serverId) return false;
      known.isUsed = true;
      return true;
    });
  }

  async show(browser: WebSocket, visit: RemoteVisit): Promise<void> {
    if (this.closed) return endSocket(browser, "lost", "VPSAgent is restarting.");
    if (this.viewers.size >= MAX_VIEWERS) {
      return endSocket(browser, "busy", "Too many screens are open. Close one first.");
    }
    browser.pause(); // Until there is somebody who listens.
    const { serverId } = visit;
    const generation = this.store.fleet.getMemberAuth(serverId)?.pairingGeneration;
    const checkAccess = () => {
      try {
        const member = this.store.fleet.getMemberAuth(serverId);
        const isManaged =
          member?.pairingGeneration === generation &&
          (member?.status === "active" || member?.status === "paused") &&
          Boolean(member.relayOpenedAt);
        if (!isManaged) endSocket(browser, "no_access", "This server is no longer connected.");
        else if (!visit.hasAccess()) {
          endSocket(browser, "no_access", "Sign in again to see this screen.");
        } else return true;
      } catch {
        endSocket(browser, "lost", "VPSAgent could not check your sign-in.");
      }
      return false;
    };
    const timer = setInterval(checkAccess, this.checkAccessMs);
    timer.unref();
    this.viewers.set(browser, checkAccess);
    browser.once("close", () => {
      clearInterval(timer);
      this.viewers.delete(browser);
    });
    if (!checkAccess()) return;

    const ticket = crypto.randomBytes(32).toString("base64url");
    const arrived = this.expect(ticket, serverId);
    let isJoined = false;
    try {
      const outcome = await this.hub.send(
        serverId,
        {
          kind: "http",
          method: "POST",
          path: `/api/apps/${visit.slug}/screens/${visit.screenId}/call-back`,
          body: JSON.stringify({ ticket }),
          ownerConfirmed: false,
        },
        TICKET_MS,
        () => browser.readyState === browser.OPEN && checkAccess(),
      );
      const problem = explain(outcome);
      if (problem) return endSocket(browser, problem.isTemporary ? "lost" : "failed", problem.message);
      const server = await arrived;
      if (!server || browser.readyState !== browser.OPEN) {
        return endSocket(browser, "lost", "The other server did not answer in time.");
      }
      joinSockets(browser, server, MAX_VIEWER_TEXT_BYTES);
      isJoined = true;
      browser.resume();
      server.resume();
    } finally {
      this.tickets.delete(ticket);
      // It can arrive although the answer got lost. Left open, it would keep a place on that server.
      if (!isJoined) void arrived.then((server) => server?.terminate());
    }
  }

  /** The socket of a managed server whose ticket the relay has just accepted. */
  arrive(ticket: string, socket: WebSocket): void {
    socket.pause();
    const known = RELAY_SCREEN_TICKET.test(ticket) ? this.tickets.get(ticket) : undefined;
    if (known) known.arrive(socket);
    else socket.terminate();
  }

  private expect(ticket: string, serverId: string): Promise<WebSocket | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.tickets.delete(ticket);
        resolve(null);
      }, TICKET_MS);
      timer.unref();
      this.tickets.set(ticket, {
        serverId,
        isUsed: false,
        arrive: (socket) => {
          clearTimeout(timer);
          this.tickets.delete(ticket);
          resolve(socket);
        },
      });
    });
  }

  /** Ends the views that are no longer allowed, without waiting for the next regular check. */
  checkAccess(): void {
    for (const check of this.viewers.values()) check();
  }

  close(): void {
    this.closed = true;
    for (const browser of this.viewers.keys()) {
      endSocket(browser, "lost", "VPSAgent is restarting.");
    }
  }
}

function explain(outcome: RelayOutcome): { message: string; isTemporary: boolean } | null {
  if (outcome.kind === "not_sent") {
    return { message: "This server is not connected right now.", isTemporary: true };
  }
  if (outcome.kind === "unknown") {
    return { message: "The other server did not answer in time.", isTemporary: true };
  }
  const { status, body } = outcome.response;
  if (status === 200) return null;
  let answer: { error?: unknown; code?: unknown } = {};
  try {
    if (body.length <= 16 * 1024) answer = JSON.parse(body) ?? {};
  } catch {
    // Not from VPSAgent's own route.
  }
  if (status === 404 && answer.code !== "app_not_found") {
    return { message: "Update VPSAgent on this server to see its agent screens.", isTemporary: false };
  }
  return {
    message:
      typeof answer.error === "string"
        ? answer.error.slice(0, 300)
        : "The other server could not show this screen.",
    isTemporary: status >= 500,
  };
}
