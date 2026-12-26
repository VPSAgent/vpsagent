/**
 * What a viewer sends to a screen, in the language of VNC (RFB 3.8, RFC 6143). This is where
 * "watch only" is enforced: without control, no mouse or keyboard message gets through, whatever
 * the page in the browser does.
 *
 * It reads every message and writes it again, so both sides always agree on where one ends.
 * Encodings that change the form of later messages are therefore taken out of the list the
 * viewer offers, and anything unknown ends the connection.
 */
const VERSION = Buffer.from("RFB 003.008\n", "latin1");
const SECURITY_NONE = 1;

const SET_PIXEL_FORMAT = 0;
const SET_ENCODINGS = 2;
const UPDATE_REQUEST = 3;
const KEY = 4;
const POINTER = 5;
const CLIPBOARD = 6;
const CONTINUOUS_UPDATES = 150;
const FENCE = 248;
const SET_DESKTOP_SIZE = 251;
const EXTENDED_KEY = 255;

const MAX_ENCODINGS = 256;
const MAX_CLIPBOARD_BYTES = 1024 * 1024;
const MAX_KEYS_DOWN = 64;

const isHarmlessEncoding = (encoding: number): boolean =>
  [0, 1, 2, 5, 6, 7, 16, 21, 50].includes(encoding) || // pictures
  (encoding >= -32 && encoding <= -23) || // JPEG quality
  (encoding >= -256 && encoding <= -247) || // compression
  // tight PNG, cursors, size, last rectangle, keyboard lights and codes, name, flow control
  [-260, -239, -223, -224, -258, -261, -307, -308, -312, -313, 0x574d5664].includes(encoding);

export class RfbViolation extends Error {}

export class RfbClientFilter {
  private pending: Buffer = Buffer.alloc(0);
  private phase: "version" | "security" | "start" | "messages" = "version";
  private control = false;
  /** Bytes of a clipboard message that are still to be thrown away. */
  private toDiscard = 0;
  /** Message that lets go of each key that is down. */
  private readonly keysDown = new Map<string, Buffer>();
  private buttonsDown = 0;
  private pointer = Buffer.alloc(4);

  get hasControl(): boolean {
    return this.control;
  }

  startControl(): void {
    this.control = true;
  }

  /** Returns the messages that let go of all keys and mouse buttons. Send them before anything else. */
  endControl(): Buffer {
    this.control = false;
    const releases = [...this.keysDown.values()].reverse();
    if (this.buttonsDown !== 0) {
      releases.push(Buffer.concat([Buffer.from([POINTER, 0]), this.pointer]));
    }
    this.keysDown.clear();
    this.buttonsDown = 0;
    return Buffer.concat(releases);
  }

  /** The part of `chunk` that may go to the screen, and whether mouse or keyboard was used. */
  push(chunk: Buffer): { data: Buffer; usedInput: boolean } {
    let data = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
    const passed: Buffer[] = [];
    let usedInput = false;
    for (;;) {
      if (this.toDiscard > 0) {
        const count = Math.min(this.toDiscard, data.length);
        this.toDiscard -= count;
        data = data.subarray(count);
      }
      const length = this.nextLength(data);
      if (length === null || data.length < length) break;
      const message = this.review(data.subarray(0, length));
      data = data.subarray(length);
      if (!message) continue;
      passed.push(message);
      if (this.phase === "messages" && isInput(message)) usedInput = true;
    }
    // A copy, so that a few waiting bytes do not keep a large chunk in memory.
    this.pending = Buffer.from(data);
    return { data: Buffer.concat(passed), usedInput };
  }

  /** Length of the message that `data` starts with, or null when more is needed to know it. */
  private nextLength(data: Buffer): number | null {
    if (data.length === 0) return null;
    if (this.phase === "version") return VERSION.length;
    if (this.phase !== "messages") return 1;
    const type = data[0]!;
    switch (type) {
      case SET_PIXEL_FORMAT:
        return 20;
      case SET_ENCODINGS: {
        if (data.length < 4) return null;
        const count = data.readUInt16BE(2);
        if (count > MAX_ENCODINGS) throw new RfbViolation("Too many encodings.");
        return 4 + 4 * count;
      }
      case UPDATE_REQUEST:
      case CONTINUOUS_UPDATES:
        return 10;
      case KEY:
        return 8;
      case POINTER:
        return 6;
      case CLIPBOARD:
        return 8;
      case FENCE: {
        if (data.length < 9) return null;
        const count = data[8]!;
        if (count > 64) throw new RfbViolation("Fence message is too long.");
        return 9 + count;
      }
      case SET_DESKTOP_SIZE:
        return data.length < 8 ? null : 8 + 16 * data[6]!;
      case EXTENDED_KEY:
        return 12;
      default:
        throw new RfbViolation(`Unknown message ${type}.`);
    }
  }

  private review(message: Buffer): Buffer | null {
    if (this.phase === "version") {
      if (!message.equals(VERSION)) throw new RfbViolation("Unknown version.");
      this.phase = "security";
      return message;
    }
    if (this.phase === "security") {
      if (message[0] !== SECURITY_NONE) throw new RfbViolation("Unknown security type.");
      this.phase = "start";
      return message;
    }
    if (this.phase === "start") {
      this.phase = "messages";
      return Buffer.from([1]); // Always share: another viewer must never be thrown out.
    }
    switch (message[0]) {
      case SET_ENCODINGS:
        return withHarmlessEncodings(message);
      case KEY:
      case EXTENDED_KEY:
        return this.control ? this.key(message) : null;
      case POINTER:
        if (!this.control) return null;
        this.buttonsDown = message[1]!;
        this.pointer = Buffer.from(message.subarray(2, 6));
        return message;
      case CLIPBOARD: {
        // A negative length means the extended form, which is never agreed on here.
        const length = message.readInt32BE(4);
        if (length < 0 || length > MAX_CLIPBOARD_BYTES) {
          throw new RfbViolation("Unexpected clipboard message.");
        }
        this.toDiscard = length;
        return null;
      }
      case SET_DESKTOP_SIZE:
        return null; // Agents count on the size of their screen.
      default:
        return message;
    }
  }

  private key(message: Buffer): Buffer {
    const isExtended = message[0] === EXTENDED_KEY;
    if (isExtended && message[1] !== 0) throw new RfbViolation("Unknown keyboard message.");
    const isDown = isExtended ? message.readUInt16BE(2) !== 0 : message[1] !== 0;
    // The extended form ends with the code of the physical key, which stays the same.
    const id = isExtended ? `code ${message.toString("hex", 8)}` : message.toString("hex", 4);
    if (!isDown) {
      this.keysDown.delete(id);
      return message;
    }
    if (this.keysDown.size >= MAX_KEYS_DOWN && !this.keysDown.has(id)) {
      throw new RfbViolation("Too many keys are down.");
    }
    const release = Buffer.from(message);
    if (isExtended) release.writeUInt16BE(0, 2);
    else release[1] = 0;
    this.keysDown.set(id, release);
    return message;
  }
}

const isInput = (message: Buffer): boolean =>
  message[0] === KEY || message[0] === POINTER || message[0] === EXTENDED_KEY;

function withHarmlessEncodings(message: Buffer): Buffer {
  const kept: number[] = [];
  for (let at = 4; at < message.length; at += 4) {
    const encoding = message.readInt32BE(at);
    if (isHarmlessEncoding(encoding)) kept.push(encoding);
  }
  const result = Buffer.alloc(4 + 4 * kept.length);
  result[0] = SET_ENCODINGS;
  result.writeUInt16BE(kept.length, 2);
  kept.forEach((encoding, i) => result.writeInt32BE(encoding, 4 + 4 * i));
  return result;
}
