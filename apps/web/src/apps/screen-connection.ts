import RFB from "@novnc/novnc";
import {
  type ControlProblem,
  type EndReason,
  type ScreenNotice,
  readNotice,
  reconnectDelay,
} from "./screens";

export interface ScreenState {
  phase: "connecting" | "live" | "reconnecting" | "ended";
  /**
   * "asking" while the server waits for the agent to let go, "releasing" until the server has
   * confirmed a "give back". Only then can control be asked for again, so answers never mix.
   */
  control: "watching" | "asking" | "using" | "releasing";
  /** Set with "ended". */
  end: { reason: EndReason; message: string } | null;
  problem: ControlProblem | null;
  /** Why control ended by itself. */
  gaveBack: "idle" | "taken_over" | "disconnected" | null;
}

const START: ScreenState = {
  phase: "connecting",
  control: "watching",
  end: null,
  problem: null,
  gaveBack: null,
};

/**
 * What noVNC talks to. Pictures and input go through it, and the server's own notices are taken
 * out before noVNC sees them.
 */
class ScreenChannel {
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  binaryType = "arraybuffer";
  protocol = "";
  private readonly socket: WebSocket;

  constructor(address: string, onNotice: (notice: ScreenNotice) => void, onClosed: () => void) {
    this.socket = new WebSocket(address);
    this.socket.binaryType = "arraybuffer";
    this.socket.onopen = (event) => this.onopen?.(event);
    this.socket.onerror = (event) => this.onerror?.(event);
    this.socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data !== "string") return this.onmessage?.({ data });
      const notice = readNotice(data);
      if (notice) onNotice(notice);
    };
    this.socket.onclose = (event) => {
      this.onclose?.(event);
      onClosed();
    };
  }

  get readyState(): number {
    return this.socket.readyState;
  }

  send(data: string | ArrayBufferView<ArrayBuffer>): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(data);
  }

  close(): void {
    this.socket.close();
  }
}

/**
 * Shows one screen in `target`. It starts as watch only, also after every new connection: the
 * server lets nothing else through until it has said yes to `takeControl`.
 */
export class ScreenConnection {
  private state = START;
  private readonly listeners = new Set<() => void>();
  private rfb: RFB | null = null;
  private channel: ScreenChannel | null = null;
  private failures = 0;
  private timer: number | null = null;
  private isZoomed = false;
  private isClosed = false;

  constructor(
    private readonly target: HTMLElement,
    private readonly address: string,
  ) {
    this.connect();
  }

  readonly getState = (): ScreenState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  takeControl(force = false): void {
    if (this.state.phase !== "live" || this.state.control !== "watching") return;
    this.set({ control: "asking", problem: null, gaveBack: null });
    this.channel?.send(JSON.stringify({ type: "take", force }));
  }

  giveBack(): void {
    if (this.state.control !== "using" && this.state.control !== "asking") return;
    this.stopUsing();
    this.set({ control: "releasing" });
    this.channel?.send(JSON.stringify({ type: "give_back" }));
  }

  /** Types text, one key after the other. */
  press(keys: readonly number[]): void {
    if (this.state.control !== "using") return;
    for (const key of keys) this.rfb?.sendKey(key, "");
  }

  focus(): void {
    this.rfb?.focus({ preventScroll: true });
  }

  /** Real size instead of fitting the space. The picture can then be dragged around. */
  setZoomed(isZoomed: boolean): void {
    this.isZoomed = isZoomed;
    this.applyView();
  }

  retry(): void {
    this.failures = 0;
    this.connect();
  }

  close(): void {
    this.isClosed = true;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.disconnect();
  }

  private connect(): void {
    this.disconnect();
    if (this.isClosed) return;
    this.set({
      ...START,
      phase: this.failures > 0 ? "reconnecting" : "connecting",
      gaveBack: this.state.gaveBack,
    });
    const channel: ScreenChannel = new ScreenChannel(
      this.address,
      (notice) => {
        if (this.channel === channel) this.receive(notice);
      },
      () => {
        if (this.channel === channel) this.lost();
      },
    );
    this.channel = channel;
    const rfb = new RFB(this.target, channel as unknown as WebSocket);
    this.rfb = rfb;
    rfb.viewOnly = true;
    rfb.background = "transparent";
    rfb.focusOnClick = true;
    this.applyView();
    rfb.addEventListener("connect", () => {
      if (this.rfb !== rfb) return;
      this.failures = 0;
      this.set({ phase: "live" });
    });
  }

  private applyView(): void {
    if (!this.rfb) return;
    this.rfb.scaleViewport = !this.isZoomed;
    this.rfb.clipViewport = this.isZoomed;
    this.rfb.dragViewport = this.isZoomed;
  }

  private receive(notice: ScreenNotice): void {
    if (notice.type === "control") {
      if (notice.on) {
        // Given back before the answer came: the server has that message by now.
        if (this.state.control !== "asking" || !this.rfb) return;
        this.rfb.viewOnly = false;
        this.set({ control: "using", problem: null });
        this.focus();
      } else {
        // A second "off", because both sides ended control at the same moment, means nothing.
        if (this.state.control === "asking" && !notice.problem) return;
        if (this.state.control === "watching") return;
        this.stopUsing();
        this.set({
          control: "watching",
          problem: notice.problem ?? null,
          gaveBack: notice.reason ?? null,
        });
      }
    } else if (notice.type === "end") {
      if (notice.reason === "lost") return; // The socket closes next, and lost() tries again.
      const { reason, message } = notice;
      this.disconnect();
      this.set({ phase: "ended", control: "watching", end: { reason, message } });
    }
  }

  private lost(): void {
    if (this.state.control === "using") this.set({ gaveBack: "disconnected" });
    this.rfb = null; // It has seen the end of the connection already and cleaned up.
    this.disconnect();
    this.failures += 1;
    const delay = reconnectDelay(this.failures);
    if (delay === null) {
      this.set({
        phase: "ended",
        control: "watching",
        end: { reason: "lost", message: "The connection to the screen was lost." },
      });
      return;
    }
    this.set({ phase: "reconnecting", control: "watching" });
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  private stopUsing(): void {
    if (!this.rfb) return;
    this.rfb.viewOnly = true;
    this.rfb.blur();
  }

  private disconnect(): void {
    const { rfb, channel } = this;
    this.rfb = null;
    this.channel = null;
    rfb?.disconnect();
    channel?.close();
    // noVNC removes its picture only when the socket has closed, and a new one may come first.
    this.target.replaceChildren();
  }

  private set(change: Partial<ScreenState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of [...this.listeners]) listener();
  }
}
