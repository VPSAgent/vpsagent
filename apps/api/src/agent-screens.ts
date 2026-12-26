import { AsyncResource } from "node:async_hooks";
import type { Duplex } from "node:stream";
import {
  type AgentScreens,
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  SCREEN_DATA,
  SCREEN_NOTE,
  ScreenMessageReader,
  encodeScreenMessage,
  validateAgentScreenId,
  validateAppSlug,
} from "@vpsagent/shared";
import type { WebSocket } from "ws";
import { RfbClientFilter } from "./rfb-filter.js";
import { closeSocket, sendWithPause } from "./web-sockets.js";

/** The same number is in bootstrap/runtime-bridge.py. */
const MAX_VIEWERS = 8;
const LIST_REUSE_MS = 1_500;
const CHECK_ACCESS_MS = 10_000;
const FIRST_NOTE_TIMEOUT_MS = 20_000;
/** Longer than the 8 seconds the program in the app waits for its agent. */
const CONTROL_TIMEOUT_MS = 12_000;
const IDLE_CONTROL_MS = 5 * 60_000;
const GOODBYE_MS = 2_000;
export const MAX_VIEWER_TEXT_BYTES = 4 * 1024;

/** Why a viewer was disconnected. The dashboard only connects again by itself after "lost". */
export type ScreenEndReason = "closed" | "lost" | "no_access" | "busy" | "failed";

/** Text messages to the page. Binary messages are the VNC connection itself. */
export type ScreenNotice =
  | { type: "open" }
  | {
      type: "control";
      on: boolean;
      /** Why control was refused. */
      problem?: "in_use" | "agent_busy" | "failed";
      /** Why control ended without being asked to. */
      reason?: "idle" | "taken_over";
    }
  | { type: "end"; reason: ScreenEndReason; message: string };

export function endSocket(ws: WebSocket, reason: ScreenEndReason, message: string): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ type: "end", reason, message } satisfies ScreenNotice));
  }
  closeSocket(ws);
}

export interface AgentScreensOptions {
  idleControlMs?: number | undefined;
  checkAccessMs?: number | undefined;
}

export interface ScreenVisit {
  slug: string;
  screenId: string;
  /** Asked again and again while the screen is open. */
  hasAccess: () => boolean;
}

/** Watching and using the agent screens of the T3 Code apps on this server. */
export class AgentScreenViewers {
  private readonly viewers = new Set<ScreenViewer>();
  /** Who has the mouse and keyboard, by screen id. */
  private readonly inControl = new Map<string, ScreenViewer>();
  private readonly lists = new Map<string, { atMs: number; answer: Promise<AgentScreens> }>();
  private closed = false;

  constructor(
    private readonly store: RegistryStore,
    private readonly bridge: RuntimeBridge,
    private readonly options: AgentScreensOptions = {},
  ) {}

  /** The app's name in the right form, or an error that says why it has no screens to watch. */
  requireApp(slugRaw: string): string {
    const slug = validateAppSlug(slugRaw);
    const app = this.store.getApp(slug);
    if (!app) throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    if (app.runtimeOptions.template !== "t3-code") {
      throw new RuntimeBridgeError(
        400,
        `App "${slug}" is not a T3 Code app, so it has no agent screens.`,
      );
    }
    return slug;
  }

  private requireBridge() {
    if (!this.bridge.agentScreens) {
      throw new RuntimeBridgeError(501, "This server cannot show agent screens yet. Update VPSAgent.");
    }
    return this.bridge.agentScreens;
  }

  /** Several open pages share one look into the app. */
  async list(slugRaw: string): Promise<AgentScreens> {
    const slug = this.requireApp(slugRaw);
    const bridge = this.requireBridge();
    const known = this.lists.get(slug);
    if (known && Date.now() - known.atMs < LIST_REUSE_MS) return known.answer;
    const entry = { atMs: Date.now(), answer: bridge.list(slug) };
    this.lists.set(slug, entry);
    try {
      return await entry.answer;
    } catch (err) {
      if (this.lists.get(slug) === entry) this.lists.delete(slug);
      throw err;
    }
  }

  /** Shows a screen on this socket until one side ends it. Starts as watch only. */
  async show(ws: WebSocket, visit: ScreenVisit): Promise<void> {
    if (this.closed) return endSocket(ws, "lost", "VPSAgent is restarting.");
    if (this.viewers.size >= MAX_VIEWERS) {
      return endSocket(ws, "busy", "Too many screens are open on this server. Close one first.");
    }
    // Whatever ends control later, the activity list says from where it was taken.
    const recordControl = AsyncResource.bind(this.recordControl.bind(this));
    const viewer: ScreenViewer = new ScreenViewer(ws, visit, {
      idleControlMs: this.options.idleControlMs ?? IDLE_CONTROL_MS,
      checkAccessMs: this.options.checkAccessMs ?? CHECK_ACCESS_MS,
      appExists: () => this.store.getApp(visit.slug)?.runtimeOptions.template === "t3-code",
      othersInControl: () => {
        const other = this.inControl.get(visit.screenId);
        return other === viewer ? undefined : other;
      },
      onControl: (on, reason) => {
        if (on) this.inControl.set(visit.screenId, viewer);
        else if (this.inControl.get(visit.screenId) === viewer) {
          this.inControl.delete(visit.screenId);
        }
        recordControl(visit.slug, on, reason);
      },
    });
    this.viewers.add(viewer);
    try {
      await viewer.run((signal) =>
        this.requireBridge().open(visit.slug, validateAgentScreenId(visit.screenId), signal),
      );
    } finally {
      this.viewers.delete(viewer);
    }
  }

  /** Ends the views that are no longer allowed, without waiting for the next regular check. */
  checkAccess(): void {
    for (const viewer of this.viewers) viewer.checkAccess();
  }

  close(): void {
    this.closed = true;
    for (const viewer of this.viewers) viewer.end("lost", "VPSAgent is restarting.");
  }

  private recordControl(slug: string, on: boolean, reason: string | null): void {
    try {
      this.store.recordAudit({
        actor: "user",
        action: on ? "agent_screen.control_taken" : "agent_screen.control_given_back",
        targetSlug: slug,
        summary: `${on ? "Took" : "Gave back"} mouse and keyboard of an agent's screen in "${slug}"${reason ? ` (${reason})` : ""}`,
        riskLevel: on ? "medium" : "low",
      });
    } catch {
      // The database is closed while VPSAgent stops. Letting go of the keys matters more.
    }
  }
}

interface ViewerHooks {
  idleControlMs: number;
  checkAccessMs: number;
  appExists: () => boolean;
  othersInControl: () => ScreenViewer | undefined;
  onControl: (on: boolean, reason: string | null) => void;
}

class ScreenViewer {
  private readonly filter = new RfbClientFilter();
  private readonly stopOpening = new AbortController();
  private stream: Duplex | null = null;
  private isOpen = false;
  private ended = false;
  /** Set while the program in the app has not answered "take" yet. */
  private asking: ((problem: string | null) => void) | null = null;
  private wantsControl = false;
  /** Counts the requests for control, so that a cancelled one does not go on after a new one. */
  private request = 0;
  private givenBack: Array<() => void> = [];
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly finished: Promise<void>;
  private finish: () => void = () => {};

  constructor(
    private readonly ws: WebSocket,
    private readonly visit: ScreenVisit,
    private readonly hooks: ViewerHooks,
  ) {
    this.finished = new Promise((resolve) => {
      this.finish = resolve;
    });
  }

  async run(open: (signal: AbortSignal) => Promise<Duplex>): Promise<void> {
    const { ws } = this;
    ws.pause(); // Nothing the page sends has a meaning before the screen is there.
    ws.once("close", () => this.stop());
    const accessTimer = setInterval(() => this.checkAccess(), this.hooks.checkAccessMs);
    accessTimer.unref();
    const firstNote = setTimeout(
      () => this.end("failed", "The screen did not answer. Try again in a moment."),
      FIRST_NOTE_TIMEOUT_MS,
    );
    firstNote.unref();
    try {
      this.checkAccess();
      if (this.ended) return;
      const stream = await open(this.stopOpening.signal);
      if (this.ended) {
        stream.destroy();
        return;
      }
      this.stream = stream;
      const reader = new ScreenMessageReader();
      stream.on("error", () => stream.destroy());
      stream.once("close", () => this.end("lost", "The connection to the screen was lost."));
      stream.on("data", (chunk: Buffer) => {
        if (this.ended) return;
        try {
          for (const { kind, content } of reader.push(chunk)) {
            if (kind === SCREEN_DATA) sendWithPause(ws, content, true, stream);
            else this.receiveNote(content, () => clearTimeout(firstNote));
          }
        } catch {
          this.end("failed", "The screen sent something unexpected.");
        }
      });
      ws.on("message", (data: Buffer, isBinary) => {
        if (this.ended) return;
        try {
          if (isBinary) this.receiveInput(data);
          else this.receiveRequest(data);
        } catch {
          this.end("failed", "The page sent something unexpected.");
        }
      });
      await this.finished;
    } catch (err) {
      this.end("failed", err instanceof RuntimeBridgeError ? err.message : "The screen could not be opened.");
    } finally {
      clearInterval(accessTimer);
      clearTimeout(firstNote);
    }
  }

  checkAccess(): void {
    if (this.ended) return;
    try {
      if (!this.visit.hasAccess()) this.end("no_access", "Sign in again to see this screen.");
      else if (!this.hooks.appExists()) this.end("closed", "This app is gone.");
    } catch {
      this.end("lost", "VPSAgent could not check your sign-in.");
    }
  }

  end(reason: ScreenEndReason, message: string): void {
    if (this.ended) return;
    endSocket(this.ws, reason, message);
    this.stop();
  }

  /** Lets go of everything, whatever ended the view. */
  private stop(): void {
    if (this.ended) return;
    this.releaseControl("disconnected");
    this.ended = true;
    this.stopOpening.abort();
    this.asking?.("failed");
    const { stream } = this;
    if (stream && !stream.destroyed) {
      // What was written still arrives. Then the program in the app sees the end and stops.
      stream.resume();
      stream.end();
      setTimeout(() => stream.destroy(), GOODBYE_MS).unref();
    }
    for (const resolve of this.givenBack.splice(0)) resolve();
    this.finish();
  }

  private tell(notice: ScreenNotice): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(notice));
  }

  private write(kind: typeof SCREEN_DATA | typeof SCREEN_NOTE, content: Buffer | string): void {
    const { stream, ws } = this;
    if (!stream || stream.destroyed || content.length === 0) return;
    // A paused socket still hands over what it already read, so wait for "drain" only once.
    if (!stream.write(encodeScreenMessage(kind, content)) && !ws.isPaused) {
      ws.pause();
      stream.once("drain", () => ws.resume());
    }
  }

  private receiveNote(content: Buffer, onFirst: () => void): void {
    const note = JSON.parse(content.toString("utf8")) as {
      type?: unknown;
      on?: unknown;
      problem?: unknown;
    };
    onFirst();
    if (note.type === "open") {
      this.isOpen = true;
      this.tell({ type: "open" });
      this.ws.resume();
    } else if (note.type === "closed") {
      this.end("closed", "The agent's screen was closed.");
    } else if (note.type === "control") {
      // "Off" without a problem answers an earlier "give back", also when "take" was sent since.
      if (note.on === true) this.asking?.(null);
      else if (note.problem !== undefined) this.asking?.(String(note.problem));
      else for (const resolve of this.givenBack.splice(0)) resolve();
    }
  }

  private receiveInput(data: Buffer): void {
    if (!this.isOpen) return;
    const { data: allowed, usedInput } = this.filter.push(data);
    this.write(SCREEN_DATA, allowed);
    if (usedInput) this.restartIdleTimer();
  }

  private receiveRequest(data: Buffer): void {
    if (data.length > MAX_VIEWER_TEXT_BYTES) throw new Error("Request is too long.");
    const request = JSON.parse(data.toString("utf8")) as { type?: unknown; force?: unknown };
    if (request.type === "take") void this.takeControl(request.force === true);
    else if (request.type === "give_back") void this.giveBack();
    else throw new Error("Unknown request.");
  }

  private async takeControl(force: boolean): Promise<void> {
    if (!this.isOpen || this.wantsControl) return;
    if (this.asking) {
      this.wantsControl = true; // Changed their mind twice. The first question still counts.
      return;
    }
    const other = this.hooks.othersInControl();
    if (other && !force) return this.tell({ type: "control", on: false, problem: "in_use" });
    this.wantsControl = true;
    const request = ++this.request;
    await other?.giveBack("taken_over");
    if (this.ended || !this.wantsControl || request !== this.request) return;
    const problem = await this.ask();
    if (this.ended) return;
    if (problem !== null) {
      this.wantsControl = false;
      return this.tell({
        type: "control",
        on: false,
        problem: problem === "in_use" || problem === "agent_busy" ? problem : "failed",
      });
    }
    if (!this.wantsControl) {
      // Given back while the agent was still finishing.
      const confirmed = this.confirmation();
      this.write(SCREEN_NOTE, "give back");
      await confirmed;
      return this.tell({ type: "control", on: false });
    }
    this.filter.startControl();
    this.hooks.onControl(true, null);
    this.restartIdleTimer();
    this.tell({ type: "control", on: true });
  }

  /** Null when the program in the app says that the agent has stopped using mouse and keyboard. */
  private ask(): Promise<string | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.asking?.("failed");
        // It may still say yes later. A new connection is the only sure way to a known state.
        this.end("lost", "The app did not answer in time.");
      }, CONTROL_TIMEOUT_MS);
      this.asking = (problem) => {
        clearTimeout(timer);
        this.asking = null;
        resolve(problem);
      };
      this.write(SCREEN_NOTE, "take");
    });
  }

  /** Resolves when the agent can use the screen again, which the program in the app confirms. */
  private async giveBack(reason?: "idle" | "taken_over"): Promise<void> {
    this.wantsControl = false;
    if (this.asking) return; // takeControl() gives it back as soon as it gets it.
    if (this.filter.hasControl) {
      const confirmed = this.confirmation(); // Listens before the question is sent.
      this.releaseControl(reason === "idle" ? "not used for a while" : reason === "taken_over" ? "taken over in another window" : null);
      await confirmed;
    } else if (this.givenBack.length > 0) return; // Already on its way, and reported when it is done.
    this.tell({ type: "control", on: false, ...(reason ? { reason } : {}) });
  }

  /** From this moment on nothing the page sends moves the mouse or presses a key. */
  private releaseControl(reason: string | null): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!this.filter.hasControl) return;
    this.write(SCREEN_DATA, this.filter.endControl());
    this.write(SCREEN_NOTE, "give back");
    this.hooks.onControl(false, reason);
  }

  private confirmation(): Promise<void> {
    if (this.ended) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.end("lost", "The app did not answer in time."), 3_000);
      this.givenBack.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private restartIdleTimer(): void {
    if (!this.filter.hasControl) return;
    if (this.idleTimer) this.idleTimer.refresh();
    else {
      this.idleTimer = setTimeout(() => void this.giveBack("idle"), this.hooks.idleControlMs);
      this.idleTimer.unref();
    }
  }
}
