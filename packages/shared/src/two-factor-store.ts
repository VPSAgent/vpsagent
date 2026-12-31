import type { DatabaseSync } from "node:sqlite";
import type { SecretCipher } from "./git-credential-store.js";
import type { SettingsAccessor } from "./notification-store.js";
import { verifyRecoveryCode, verifyTotpCode } from "./totp.js";

export interface TwoFactorStatus {
  enabled: boolean;
  enabledAt: string | null;
  recoveryCodesRemaining: number;
}

export class TwoFactorStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly cipher: SecretCipher,
    private readonly settings: SettingsAccessor,
  ) {}

  private readRaw(): {
    enabled: boolean;
    secretEnc: string | null;
    recoveryCodeHashes: string[];
    lastUsedStep: number | null;
    enabledAt: string | null;
    pendingSecretEnc: string | null;
    pendingCreatedAt: string | null;
  } {
    const raw = this.settings.get<{
      enabled?: unknown;
      secretEnc?: unknown;
      recoveryCodeHashes?: unknown;
      lastUsedStep?: unknown;
      enabledAt?: unknown;
      pendingSecretEnc?: unknown;
      pendingCreatedAt?: unknown;
    }>("owner_totp_v1");
    return {
      enabled:
        raw?.enabled === true &&
        typeof raw.secretEnc === "string" &&
        raw.secretEnc.length > 0,
      secretEnc: typeof raw?.secretEnc === "string" ? raw.secretEnc : null,
      recoveryCodeHashes: Array.isArray(raw?.recoveryCodeHashes)
        ? raw.recoveryCodeHashes.filter((v): v is string => typeof v === "string")
        : [],
      lastUsedStep:
        typeof raw?.lastUsedStep === "number" && Number.isInteger(raw.lastUsedStep)
          ? raw.lastUsedStep
          : null,
      enabledAt: typeof raw?.enabledAt === "string" ? raw.enabledAt : null,
      pendingSecretEnc:
        typeof raw?.pendingSecretEnc === "string" ? raw.pendingSecretEnc : null,
      pendingCreatedAt:
        typeof raw?.pendingCreatedAt === "string" ? raw.pendingCreatedAt : null,
    };
  }

  getStatus(): TwoFactorStatus {
    const rec = this.readRaw();
    return {
      enabled: rec.enabled,
      enabledAt: rec.enabled ? rec.enabledAt : null,
      recoveryCodesRemaining: rec.enabled ? rec.recoveryCodeHashes.length : 0,
    };
  }

  beginSetup(secretBase32: string): void {
    const rec = this.readRaw();
    if (rec.enabled) {
      throw new Error("Two-factor authentication is already enabled.");
    }
    this.settings.set("owner_totp_v1", {
      enabled: false,
      secretEnc: null,
      recoveryCodeHashes: [],
      lastUsedStep: null,
      enabledAt: null,
      pendingSecretEnc: this.cipher.encrypt(secretBase32),
      pendingCreatedAt: new Date().toISOString(),
    });
  }

  getPendingSecret(maxAgeMs = 30 * 60 * 1000): string | null {
    const rec = this.readRaw();
    if (rec.enabled || !rec.pendingSecretEnc || !rec.pendingCreatedAt) {
      return null;
    }
    const createdMs = Date.parse(rec.pendingCreatedAt);
    if (!Number.isFinite(createdMs) || Date.now() - createdMs > maxAgeMs) {
      return null;
    }
    return this.cipher.decrypt(rec.pendingSecretEnc);
  }

  enable(
    secretBase32: string,
    recoveryCodeHashes: string[],
    initialStep: number,
  ): TwoFactorStatus {
    const now = new Date().toISOString();
    this.settings.set("owner_totp_v1", {
      enabled: true,
      secretEnc: this.cipher.encrypt(secretBase32),
      recoveryCodeHashes,
      lastUsedStep: initialStep,
      enabledAt: now,
      pendingSecretEnc: null,
      pendingCreatedAt: null,
    });
    return {
      enabled: true,
      enabledAt: now,
      recoveryCodesRemaining: recoveryCodeHashes.length,
    };
  }

  verifyCode(
    rawCode: string,
    options?: { allowRecoveryCode?: boolean; timestampMs?: number },
  ): {
    valid: boolean;
    usedRecoveryCode: boolean;
    recoveryCodesRemaining: number;
  } {
    const rec = this.readRaw();
    if (!rec.enabled || !rec.secretEnc) {
      return { valid: false, usedRecoveryCode: false, recoveryCodesRemaining: 0 };
    }
    const secret = this.cipher.decrypt(rec.secretEnc);
    const totpCheck = verifyTotpCode(secret, rawCode, {
      timestampMs: options?.timestampMs,
      lastUsedStep: rec.lastUsedStep,
    });
    if (totpCheck.valid && totpCheck.matchedStep !== null) {
      this.settings.set("owner_totp_v1", {
        ...rec,
        lastUsedStep: totpCheck.matchedStep,
      });
      return {
        valid: true,
        usedRecoveryCode: false,
        recoveryCodesRemaining: rec.recoveryCodeHashes.length,
      };
    }

    if (options?.allowRecoveryCode !== false) {
      const matchedIdx = verifyRecoveryCode(rawCode, rec.recoveryCodeHashes);
      if (matchedIdx !== -1) {
        const remaining = rec.recoveryCodeHashes.filter(
          (_, idx) => idx !== matchedIdx,
        );
        this.settings.set("owner_totp_v1", {
          ...rec,
          recoveryCodeHashes: remaining,
        });
        return {
          valid: true,
          usedRecoveryCode: true,
          recoveryCodesRemaining: remaining.length,
        };
      }
    }

    return {
      valid: false,
      usedRecoveryCode: false,
      recoveryCodesRemaining: rec.recoveryCodeHashes.length,
    };
  }

  replaceRecoveryCodes(recoveryCodeHashes: string[]): TwoFactorStatus {
    const rec = this.readRaw();
    if (!rec.enabled || !rec.secretEnc) {
      throw new Error("Two-factor authentication is not enabled.");
    }
    this.settings.set("owner_totp_v1", {
      ...rec,
      recoveryCodeHashes,
    });
    return {
      enabled: true,
      enabledAt: rec.enabledAt,
      recoveryCodesRemaining: recoveryCodeHashes.length,
    };
  }

  disable(): void {
    this.db.prepare("DELETE FROM system_settings WHERE key = 'owner_totp_v1'").run();
  }
}
