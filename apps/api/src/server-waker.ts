import {
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  type WakeCard,
  WakeCardSchema,
} from "@vpsagent/shared";
import { z } from "zod";
import type { RelayHub } from "./relay-hub.js";

const SETTING = "fleet_wake_cards";
const TIMEOUT_MS = 10_000;

const AnswerSchema = z.object({ card: WakeCardSchema.nullable() });

/**
 * Turns on managed servers that are off, with a signal on the local network. A server that is
 * off cannot be asked anything, not even over Tailscale, so what is needed is learned while it
 * is connected: its network card, and proof that it shares a local network with this server.
 */
export class ServerWaker {
  constructor(
    private readonly store: RegistryStore,
    private readonly hub: RelayHub,
    private readonly bridge: RuntimeBridge,
  ) {}

  watch(): void {
    this.hub.onConnectionChange((serverId) => {
      if (this.hub.isConnected(serverId)) void this.learn(serverId).catch(() => {});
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

  private async learn(serverId: string): Promise<void> {
    if (!this.bridge.isWakeTargetNearby) return;
    const outcome = await this.hub.send(
      serverId,
      { kind: "http", method: "GET", path: "/api/system/wake-card", body: null, ownerConfirmed: false },
      TIMEOUT_MS,
    );
    // Older versions do not know this question. They cannot be turned on from here.
    if (outcome.kind !== "answered" || outcome.response.status !== 200) return;
    const { card } = AnswerSchema.parse(JSON.parse(outcome.response.body));
    const isNearby = card !== null && (await this.bridge.isWakeTargetNearby(card));
    const { [serverId]: known, ...others } = this.cards();
    if (isNearby) this.store.setSetting(SETTING, { ...others, [serverId]: card });
    else if (known) this.store.setSetting(SETTING, others);
  }

  private cards(): Record<string, WakeCard> {
    return this.store.getSetting<Record<string, WakeCard>>(SETTING) ?? {};
  }
}
