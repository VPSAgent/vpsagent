import crypto from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RECOVERY_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export const DEFAULT_TOTP_PERIOD_SECONDS = 30;
export const DEFAULT_TOTP_DIGITS = 6;
export const DEFAULT_TOTP_WINDOW = 1;
export const DEFAULT_RECOVERY_CODE_COUNT = 8;

export function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, "");
  if (!cleaned) {
    throw new Error("Base32 secret cannot be empty.");
  }
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character "${ch}".`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(numBytes = 20): string {
  return encodeBase32(crypto.randomBytes(numBytes));
}

export function getTotpStep(
  timestampMs = Date.now(),
  periodSeconds = DEFAULT_TOTP_PERIOD_SECONDS,
): number {
  return Math.floor(timestampMs / 1000 / periodSeconds);
}

export function generateTotpCodeForStep(
  secretBase32: string,
  step: number,
  digits = DEFAULT_TOTP_DIGITS,
): string {
  const key = decodeBase32(secretBase32);
  const counter = Buffer.alloc(8);
  const bigStep = BigInt(step);
  counter.writeBigUInt64BE(bigStep, 0);

  const hmac = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, "0");
}

export function generateTotpCode(
  secretBase32: string,
  options?: {
    timestampMs?: number | undefined;
    periodSeconds?: number | undefined;
    digits?: number | undefined;
  },
): string {
  const step = getTotpStep(
    options?.timestampMs ?? Date.now(),
    options?.periodSeconds ?? DEFAULT_TOTP_PERIOD_SECONDS,
  );
  return generateTotpCodeForStep(
    secretBase32,
    step,
    options?.digits ?? DEFAULT_TOTP_DIGITS,
  );
}

export function normalizeTotpInput(code: string): string {
  return code.replace(/[\s-]+/g, "").trim();
}

export function verifyTotpCode(
  secretBase32: string,
  rawCode: string,
  options?: {
    timestampMs?: number | undefined;
    periodSeconds?: number | undefined;
    digits?: number | undefined;
    window?: number | undefined;
    lastUsedStep?: number | null | undefined;
  },
): { valid: boolean; matchedStep: number | null } {
  const digits = options?.digits ?? DEFAULT_TOTP_DIGITS;
  const normalized = normalizeTotpInput(rawCode);
  if (normalized.length !== digits || !/^\d+$/.test(normalized)) {
    return { valid: false, matchedStep: null };
  }

  const currentStep = getTotpStep(
    options?.timestampMs ?? Date.now(),
    options?.periodSeconds ?? DEFAULT_TOTP_PERIOD_SECONDS,
  );
  const window = Math.max(0, options?.window ?? DEFAULT_TOTP_WINDOW);
  const lastUsedStep = options?.lastUsedStep ?? null;
  const candidateBuf = Buffer.from(normalized, "utf8");

  for (let delta = -window; delta <= window; delta++) {
    const step = currentStep + delta;
    if (step < 0) continue;
    if (lastUsedStep !== null && step <= lastUsedStep) continue;
    const expected = generateTotpCodeForStep(secretBase32, step, digits);
    const expectedBuf = Buffer.from(expected, "utf8");
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return { valid: true, matchedStep: step };
    }
  }
  return { valid: false, matchedStep: null };
}

export function buildOtpAuthUri(params: {
  secret: string;
  issuer?: string;
  accountName?: string;
  digits?: number;
  periodSeconds?: number;
}): string {
  const issuer = params.issuer?.trim() || "VPSAgent";
  const accountName = params.accountName?.trim() || "owner";
  const digits = params.digits ?? DEFAULT_TOTP_DIGITS;
  const period = params.periodSeconds ?? DEFAULT_TOTP_PERIOD_SECONDS;
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}`;
  const query = new URLSearchParams({
    secret: params.secret.toUpperCase().replace(/\s+/g, ""),
    issuer,
    algorithm: "SHA1",
    digits: String(digits),
    period: String(period),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}

export function formatTotpSecretForDisplay(secret: string): string {
  const cleaned = secret.toUpperCase().replace(/\s+/g, "");
  return cleaned.match(/.{1,4}/g)?.join(" ") ?? cleaned;
}

export function generateRecoveryCodes(
  count = DEFAULT_RECOVERY_CODE_COUNT,
): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = crypto.randomBytes(8);
    let raw = "";
    for (let j = 0; j < 8; j++) {
      raw += RECOVERY_ALPHABET[bytes[j]! % RECOVERY_ALPHABET.length];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function hashRecoveryCode(code: string, saltHex?: string): string {
  const normalized = normalizeRecoveryCode(code);
  const salt = saltHex ?? crypto.randomBytes(16).toString("hex");
  const digest = crypto
    .createHash("sha256")
    .update(`vpsagent-recovery-v1:${salt}:${normalized}`, "utf8")
    .digest("hex");
  return `r2fa$${salt}$${digest}`;
}

export function verifyRecoveryCode(
  rawCode: string,
  storedHashes: string[],
): number {
  const normalized = normalizeRecoveryCode(rawCode);
  if (normalized.length < 6) {
    return -1;
  }
  for (let i = 0; i < storedHashes.length; i++) {
    const entry = storedHashes[i]!;
    const parts = entry.split("$");
    if (parts.length !== 3 || parts[0] !== "r2fa") {
      continue;
    }
    const salt = parts[1]!;
    const expectedDigest = parts[2]!;
    const actual = hashRecoveryCode(normalized, salt).split("$")[2]!;
    const a = Buffer.from(actual, "utf8");
    const b = Buffer.from(expectedDigest, "utf8");
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return i;
    }
  }
  return -1;
}
