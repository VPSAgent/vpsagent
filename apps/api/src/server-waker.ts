import {
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  type WakeCard,
  WakeCardSchema,
} from "@vpsagent/shared";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { RelayHub } from "./relay-hub.js";

const SETTING = "fleet_wake_cards";
const TIMEOUT_MS = 10_000;
/** One missed answer must not hide the button until the next time a server connects. */
const ATTEMPT_DELAYS_MS = [0, 30_000, 5 * 60_000];

const AnswerSchema = z.object({ card: WakeCardSchema.nullable() });

/**
 * Turns on managed servers that are off, with a signal on the local network. A server that is
 * off cannot be asked anything, not even over Tailscale, so what is needed is learned while it
 * is connected: its network card, and proof that it shares a local network with this server.
 */
export class ServerWaker {
  /** The newest connection of each server. Work for an older one must not save anything. */
  private readonly connections = new Map<string, symbol>();

  constructor(
    private readonly store: RegistryStore,
    private readonly hub: RelayHub,
    private readonly bridge: RuntimeBridge,
    private readonly attemptDelaysMs: readonly number[] = ATTEMPT_DELAYS_MS,
  ) {}

  watch(): void {
    this.hub.onConnectionChange((serverId) => {
      const connection = Symbol(serverId);
      this.connections.set(serverId, connection);
      if (this.hub.isConnected(serverId)) void this.learn(serverId, connection).catch(() => {});
    });
  }

  canWake(serverId: string): boolean {
    return Boolean(this.bridge.sendWakeSignal && this.cards()[serverId]);
  }

  async wake(serverId: string): Promise<void> {
    const card = this.cards()[serverId];
    if (!card || !this.bridge.sendWakeSignal) {
      throw new RuntimeBridgeError(
        409,
        "This server cannot be turned on from here. Use its hosting provider's control panel or its power button.",
      );
    }
    await this.bridge.sendWakeSignal(card);
  }

  private async learn(serverId: string, connection: symbol): Promise<void> {
    if (!this.bridge.isWakeTargetNearby) return;
    for (const delayMs of this.attemptDelaysMs) {
      await sleep(delayMs, undefined, { ref: false });
      if (this.connections.get(serverId) !== connection) return;
      const card = await this.findCard(serverId).catch(() => undefined);
      if (this.connections.get(serverId) !== connection) return;
      if (card) {
        this.store.setSetting(SETTING, { ...this.cards(), [serverId]: card });
        return;
      }
      // Undefined means no clear answer, which says nothing about a card that is known.
      if (card === null && delayMs === this.attemptDelaysMs.at(-1)) this.forget(serverId);
    }
  }

  /** Null when the server cannot be turned on from here, undefined without a clear answer. */
  private async findCard(serverId: string): Promise<WakeCard | null | undefined> {
    const outcome = await this.hub.send(
      serverId,
      { kind: "http", method: "GET", path: "/api/system/wake-card", body: null, ownerConfirmed: false },
      TIMEOUT_MS,
    );
    // Older versions do not know this question. They cannot be turned on from here.
    if (outcome.kind !== "answered" || outcome.response.status !== 200) return undefined;
    const { card } = AnswerSchema.parse(JSON.parse(outcome.response.body));
    return card && (await this.bridge.isWakeTargetNearby?.(card)) ? card : null;
  }

  private forget(serverId: string): void {
    const { [serverId]: known, ...others } = this.cards();
    if (known) this.store.setSetting(SETTING, others);
  }

  private cards(): Record<string, WakeCard> {
    return this.store.getSetting<Record<string, WakeCard>>(SETTING) ?? {};
  }
}
