/**
 * Minimal, zero-dependency QR Code (Model 2, Byte mode, Error Correction L)
 * SVG generator for TOTP `otpauth://` provisioning URIs (Versions 1–10).
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(ecCount: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ res[0]!;
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    for (let i = 0; i < ecCount; i++) {
      res[i] = res[i]! ^ gfMul(gen[i + 1]!, factor);
    }
  }
  return res;
}

// Version 1..10 EC Level L: [totalDataCodewords, ecCodewordsPerBlock, group1Blocks, group1Data, group2Blocks, group2Data]
const VERSION_L_SPECS: ReadonlyArray<
  readonly [number, number, number, number, number, number]
> = [
  [0, 0, 0, 0, 0, 0], // unused index 0
  [19, 7, 1, 19, 0, 0], // v1 (21x21)
  [34, 10, 1, 34, 0, 0], // v2 (25x25)
  [55, 15, 1, 55, 0, 0], // v3 (29x29)
  [80, 20, 1, 80, 0, 0], // v4 (33x33)
  [108, 26, 1, 108, 0, 0], // v5 (37x37)
  [136, 18, 2, 68, 0, 0], // v6 (41x41)
  [156, 20, 2, 78, 0, 0], // v7 (45x45)
  [194, 24, 2, 97, 0, 0], // v8 (49x49)
  [232, 30, 2, 116, 0, 0], // v9 (53x53)
  [274, 18, 2, 68, 2, 69], // v10 (57x57)
];

const ALIGNMENT_CENTERS: ReadonlyArray<readonly number[]> = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// Version information bits (18-bit BCH) for versions 7..10
const VERSION_INFO_BITS: Record<number, number> = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
};

// Format info bits for EC Level L (01) with mask 0..7 (already XORed with 0x5412)
const FORMAT_INFO_L: readonly number[] = [
  0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
];

function selectVersion(byteLength: number): number {
  for (let v = 1; v < VERSION_L_SPECS.length; v++) {
    const totalData = VERSION_L_SPECS[v]![0];
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    const capacityBytes = Math.floor((totalData * 8 - headerBits) / 8);
    if (byteLength <= capacityBytes) {
      return v;
    }
  }
  throw new Error("QR payload exceeds supported length.");
}

function buildCodewords(dataBytes: Uint8Array, version: number): Uint8Array {
  const [totalData, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] =
    VERSION_L_SPECS[version]!;

  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator (0100) + character count
  pushBits(0b0100, 4);
  pushBits(dataBytes.length, version <= 9 ? 8 : 16);
  for (const b of dataBytes) {
    pushBits(b, 8);
  }

  const maxBits = totalData * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const dataCw = new Uint8Array(totalData);
  let cwIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bits[i + j]!;
    }
    dataCw[cwIdx++] = b;
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (cwIdx < totalData) {
    dataCw[cwIdx++] = padBytes[padIdx++ % 2]!;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i++) {
    const blk = dataCw.subarray(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const blk = dataCw.subarray(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, ecPerBlock));
  }

  const out: number[] = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]!);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of ecBlocks) {
      out.push(blk[i]!);
    }
  }
  return Uint8Array.from(out);
}

export function generateQrMatrix(text: string): boolean[][] {
  const dataBytes = Buffer.from(text, "utf8");
  const version = selectVersion(dataBytes.length);
  const size = 17 + version * 4;
  const modules: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );
  const isFunc: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r]![c] = dark;
    isFunc[r]![c] = true;
  };

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 0; i < size; i++) {
    if (!isFunc[6]![i]) setFunc(6, i, i % 2 === 0);
    if (!isFunc[i]![6]) setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns (skip only the 3 corners occupied by finder patterns)
  const centers = ALIGNMENT_CENTERS[version] ?? [];
  for (const rCenter of centers) {
    for (const cCenter of centers) {
      if (
        (rCenter < 9 && cCenter < 9) ||
        (rCenter < 9 && cCenter >= size - 8) ||
        (rCenter >= size - 8 && cCenter < 9)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(rCenter + dr, cCenter + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i < 9; i++) {
    if (!isFunc[8]![i]) setFunc(8, i, false);
    if (!isFunc[i]![8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info for versions >= 7
  const vBits = VERSION_INFO_BITS[version];
  if (vBits !== undefined) {
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, dark);
      setFunc(a, b, dark);
    }
  }

  // Place data bits in zig-zag order
  const codewords = buildCodewords(dataBytes, version);
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const row = upward ? size - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (isFunc[row]![c]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          const cw = codewords[bitIndex >>> 3]!;
          dark = ((cw >>> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex++;
        }
        modules[row]![c] = dark;
      }
    }
    upward = !upward;
  }

  // Mask 0 ((r + c) % 2 === 0) — simple, valid, and cleanly scannable by all authenticators
  const mask = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunc[r]![c] && (r + c) % 2 === 0) {
        modules[r]![c] = !modules[r]![c];
      }
    }
  }

  // Write format info for EC L + mask 0 (ISO/IEC 18004: bit 14 MSB -> bit 0 LSB)
  const fmt = FORMAT_INFO_L[mask]!;
  const fmtBit = (idx: number): boolean => ((fmt >>> idx) & 1) === 1;
  // Horizontal strip under top-left finder: bits 14..9 at (8,0..5), bit 8 at (8,7), bit 7 at (8,8)
  for (let i = 0; i <= 5; i++) {
    modules[8]![i] = fmtBit(14 - i);
  }
  modules[8]![7] = fmtBit(8);
  modules[8]![8] = fmtBit(7);
  // Vertical strip right of top-left finder: bit 6 at (7,8), bits 5..0 at (5..0,8)
  modules[7]![8] = fmtBit(6);
  for (let i = 0; i <= 5; i++) {
    modules[5 - i]![8] = fmtBit(5 - i);
  }
  // Vertical strip right of bottom-left finder: bits 14..8 at (size-1..size-7, 8)
  for (let i = 0; i <= 6; i++) {
    modules[size - 1 - i]![8] = fmtBit(14 - i);
  }
  // Horizontal strip under top-right finder: bits 7..0 at (8, size-8..size-1)
  for (let i = 0; i <= 7; i++) {
    modules[8]![size - 8 + i] = fmtBit(7 - i);
  }

  return modules;
}

export function renderQrSvg(text: string, margin = 4): string {
  const matrix = generateQrMatrix(text);
  const size = matrix.length;
  const full = size + margin * 2;
  const paths: string[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r]![c]) {
        paths.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="QR code for authenticator app"><rect width="${full}" height="${full}" fill="#ffffff"/><path d="${paths.join("")}" fill="#111111"/></svg>`;
}
