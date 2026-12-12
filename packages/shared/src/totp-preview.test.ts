import { describe, expect, it } from "vitest";
import {
  buildOtpAuthUri,
  buildPreviewSlug,
  computePreviewExpiryIso,
  decodeBase32,
  encodeBase32,
  formatTotpSecretForDisplay,
  generateQrMatrix,
  generateRecoveryCodes,
  generateTotpCode,
  generateTotpSecret,
  hashRecoveryCode,
  isPreviewExpired,
  renderQrSvg,
  verifyRecoveryCode,
  verifyTotpCode,
} from "./index.js";

describe("TOTP & 2FA helpers", () => {
  it("encodes and decodes Base32 round-trip", () => {
    const raw = Buffer.from("12345678901234567890", "utf8");
    const encoded = encodeBase32(raw);
    expect(encoded).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(decodeBase32(encoded).toString("utf8")).toBe("12345678901234567890");
  });

  it("matches RFC 6238 SHA-1 test vector and enforces replay protection", () => {
    // RFC 6238 SHA-1 secret = "12345678901234567890", T = 59s -> 8-digit 94287082, 6-digit 287082
    const rfcSecret = encodeBase32(Buffer.from("12345678901234567890", "utf8"));
    const code = generateTotpCode(rfcSecret, { timestampMs: 59_000 });
    expect(code).toBe("287082");

    const ok = verifyTotpCode(rfcSecret, code, { timestampMs: 59_000 });
    expect(ok.valid).toBe(true);
    expect(ok.matchedStep).toBe(1);

    // Same step must be rejected once recorded as lastUsedStep (replay protection)
    const replayed = verifyTotpCode(rfcSecret, code, {
      timestampMs: 59_000,
      lastUsedStep: ok.matchedStep,
    });
    expect(replayed.valid).toBe(false);

    // Next step succeeds
    const nextCode = generateTotpCode(rfcSecret, { timestampMs: 90_000 });
    const nextOk = verifyTotpCode(rfcSecret, nextCode, {
      timestampMs: 90_000,
      lastUsedStep: ok.matchedStep,
    });
    expect(nextOk.valid).toBe(true);
    expect(nextOk.matchedStep).toBe(3);
  });

  it("builds valid otpauth URI and renders a clean QR SVG", () => {
    const secret = generateTotpSecret(20);
    expect(secret.length).toBe(32);
    expect(formatTotpSecretForDisplay(secret)).toMatch(/^[A-Z2-7]{4}( [A-Z2-7]{4}){7}$/);
    const uri = buildOtpAuthUri({
      secret,
      issuer: "VPSAgent",
      accountName: "vps.example.com",
    });
    expect(uri).toContain("otpauth://totp/VPSAgent:vps.example.com?");
    expect(uri).toContain(`secret=${secret}`);

    const matrix = generateQrMatrix(uri);
    expect(matrix.length).toBeGreaterThanOrEqual(21);
    expect(matrix.length).toBe(matrix[0]!.length);
    const svg = renderQrSvg(uri);
    expect(svg).toMatch(/^<svg /);
    expect(svg).toContain("</svg>");

    // Long hostname (version >= 7) must include alignment patterns on timing lines (row/col 6)
    const longUri = buildOtpAuthUri({
      secret,
      issuer: "VPSAgent",
      accountName: "control-plane.my-long-domain.example.com",
    });
    const longMatrix = generateQrMatrix(longUri);
    expect(longMatrix.length).toBeGreaterThanOrEqual(45); // Version 7 is 45x45
    // Version 7 alignment center at (6, 22) must have light ring modules at (5, 22) and (7, 22)
    expect(longMatrix[6]![22]).toBe(true);
    expect(longMatrix[5]![22]).toBe(false);
    expect(longMatrix[7]![22]).toBe(false);
  });

  it("generates, hashes, and verifies one-time recovery codes", () => {
    const codes = generateRecoveryCodes(8);
    expect(codes).toHaveLength(8);
    for (const c of codes) {
      expect(c).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    }
    const hashes = codes.map((c) => hashRecoveryCode(c));
    expect(verifyRecoveryCode(codes[3]!.toLowerCase().replace("-", " "), hashes)).toBe(3);
    expect(verifyRecoveryCode("ZZZZ-ZZZZ", hashes)).toBe(-1);
  });
});

describe("Preview Link helpers", () => {
  it("builds deterministic, URL-safe preview slugs within 48 chars", () => {
    const slugA = buildPreviewSlug("my-storefront", "feat/New_Checkout_Flow!!!");
    const slugB = buildPreviewSlug("my-storefront", "feat/New_Checkout_Flow!!!");
    const slugC = buildPreviewSlug("my-storefront", "fix/other-branch");
    expect(slugA).toBe(slugB);
    expect(slugA).not.toBe(slugC);
    expect(slugA.length).toBeLessThanOrEqual(48);
    expect(slugA).toMatch(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);

    const longSlug = buildPreviewSlug(
      "very-long-production-application-slug-name-1234",
      "feature/super-long-branch-name-with-lots-of-segments/v2",
    );
    expect(longSlug.length).toBeLessThanOrEqual(48);
  });

  it("computes and evaluates preview expiry timestamps", () => {
    const baseMs = Date.parse("2026-06-01T00:00:00.000Z");
    const expires = computePreviewExpiryIso(24, baseMs);
    expect(expires).toBe("2026-06-02T00:00:00.000Z");
    expect(isPreviewExpired(expires, baseMs + 1000)).toBe(false);
    expect(isPreviewExpired(expires, baseMs + 24 * 60 * 60 * 1000)).toBe(true);
  });
});
