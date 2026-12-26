import { describe, expect, it } from "vitest";
import { RfbClientFilter, RfbViolation } from "./rfb-filter.js";

const u16 = (n: number) => [(n >> 8) & 255, n & 255];
const u32 = (n: number) => [...u16(n >>> 16), ...u16(n & 0xffff)];
const HELLO = Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1, 1])]);

const key = (code: number, down: boolean) => [4, down ? 1 : 0, 0, 0, ...u32(code)];
const extendedKey = (code: number, down: boolean, physical: number) => [
  255, 0, ...u16(down ? 1 : 0), ...u32(code), ...u32(physical),
];
const pointer = (buttons: number, x: number, y: number) => [5, buttons, ...u16(x), ...u16(y)];
const clipboard = (text: string) => [6, 0, 0, 0, ...u32(text.length), ...Buffer.from(text)];
const resize = [251, 0, ...u16(640), ...u16(480), 1, 0, ...Array(16).fill(0)];
const update = [3, 1, ...u16(0), ...u16(0), ...u16(1280), ...u16(800)];
const pixelFormat = [0, 0, 0, 0, ...Array(16).fill(7)];
const fence = [248, 0, 0, 0, ...u32(1), 3, 4, 4, 4];
const encodings = (...list: number[]) => [2, 0, ...u16(list.length), ...list.flatMap((n) => u32(n >>> 0))];

function started() {
  const filter = new RfbClientFilter();
  expect(filter.push(HELLO).data).toEqual(HELLO);
  return filter;
}
const send = (filter: RfbClientFilter, ...messages: number[][]) => {
  const { data, usedInput } = filter.push(Buffer.from(messages.flat()));
  return { bytes: [...data], usedInput };
};

const INPUT = [key(97, true), key(97, false), extendedKey(98, true, 48), pointer(1, 5, 6), pointer(0, 5, 6)];

describe("what a viewer may send to an agent screen", () => {
  it("lets no mouse or keyboard through while watching, also in between other messages", () => {
    const filter = started();
    const mixed = INPUT.flatMap((message) => [message, update]);
    expect(send(filter, pixelFormat, ...mixed, fence)).toEqual({
      bytes: [...pixelFormat, ...INPUT.flatMap(() => update), ...fence],
      usedInput: false,
    });
  });

  it("decides the same way when messages come one byte at a time", () => {
    const all = [...INPUT, clipboard("secret"), resize, update, encodings(0, 7), ...INPUT, fence];
    for (const hasControl of [false, true]) {
      const whole = started();
      const slow = started();
      if (hasControl) [whole, slow].forEach((filter) => filter.startControl());
      const pieces = all.flat().flatMap((byte) => send(slow, [byte]).bytes);
      expect(pieces).toEqual(send(whole, ...all).bytes);
      const inputs = hasControl ? INPUT.flat() : [];
      expect(pieces).toEqual([...inputs, ...update, ...encodings(0, 7), ...inputs, ...fence]);
    }
  });

  it("never passes on the clipboard or a new screen size, with or without control", () => {
    const filter = started();
    filter.startControl();
    expect(send(filter, clipboard("x".repeat(5000)), resize, update).bytes).toEqual(update);
  });

  it("lets go of everything that is still pressed when control ends", () => {
    const filter = started();
    filter.startControl();
    const pressed = [key(0xffe1, true), key(97, true), key(97, false), extendedKey(98, true, 48), pointer(5, 300, 7)];
    expect(send(filter, ...pressed)).toEqual({ bytes: pressed.flat(), usedInput: true });
    expect([...filter.endControl()]).toEqual([
      ...extendedKey(98, false, 48), ...key(0xffe1, false), ...pointer(0, 300, 7),
    ]);
    expect(send(filter, ...INPUT).bytes).toEqual([]);
    filter.startControl();
    expect([...filter.endControl()]).toEqual([]);
  });

  it("always shares the screen, so nobody else is thrown out", () => {
    const filter = new RfbClientFilter();
    const wantsItAlone = Buffer.concat([HELLO.subarray(0, 13), Buffer.from([0])]);
    expect(filter.push(wantsItAlone).data).toEqual(HELLO);
  });

  it("takes out encodings that would change how later messages look", () => {
    const extendedClipboard = 0xc0a1e5ce | 0;
    const extendedMouseButtons = -316;
    const filter = started();
    expect(send(filter, encodings(7, extendedClipboard, -239, extendedMouseButtons, 12345)).bytes)
      .toEqual(encodings(7, -239));
  });

  it("ends the connection at anything it does not know", () => {
    const broken: Array<[string, number[]]> = [
      ["an unknown message", [99]],
      ["the extended clipboard", [6, 0, 0, 0, ...u32(-4 >>> 0), 0, 0, 0, 0]],
      ["a huge clipboard", [6, 0, 0, 0, ...u32(0x7fffffff)]],
      ["an unknown keyboard message", [255, 1, ...Array(10).fill(0)]],
      ["too many encodings", [2, 0, ...u16(60000)]],
      ["a long fence", [248, 0, 0, 0, 0, 0, 0, 0, 65]],
    ];
    for (const [what, bytes] of broken) {
      const filter = started();
      filter.startControl();
      expect(() => send(filter, bytes), what).toThrow(RfbViolation);
    }
    expect(() => new RfbClientFilter().push(Buffer.from("GET / HTTP/1."))).toThrow(RfbViolation);
    expect(() => new RfbClientFilter().push(Buffer.from("RFB 003.008\n\x02"))).toThrow(RfbViolation);
  });

  it("does not remember endless numbers of pressed keys", () => {
    const filter = started();
    filter.startControl();
    expect(() => {
      for (let code = 0; code < 100; code++) send(filter, key(code, true));
    }).toThrow(RfbViolation);
  });
});
