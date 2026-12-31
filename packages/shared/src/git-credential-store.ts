import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { formatGitTokenHint, validateGitAccessToken } from "./safety.js";
import {
  type StatementCache,
  runInImmediateTransaction,
} from "./sqlite-helpers.js";
import type { GitCredentialRecord, GitProvider } from "./types.js";

interface GitCredentialRow {
  id: string;
  provider: GitProvider;
  label: string;
  account_login: string | null;
  token_enc: string;
  token_hint: string;
  is_default: number;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}

export interface SecretCipher {
  encrypt: (value: string) => string;
  decrypt: (stored: string) => string;
}

export class GitCredentialStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly stmt: StatementCache,
    private readonly cipher: SecretCipher,
  ) {}

  private mapRow(row: GitCredentialRow): GitCredentialRecord {
    return {
      id: row.id,
      provider: row.provider,
      label: row.label,
      accountLogin: row.account_login ?? null,
      tokenHint: row.token_hint,
      isDefault: row.is_default !== 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastUsedAt: row.last_used_at ?? null,
    };
  }

  /** Saves a GitHub token. A token that is already saved is updated instead of added twice. */
  create(input: {
    provider?: GitProvider | undefined;
    label: string;
    token: string;
    accountLogin?: string | null | undefined;
    isDefault?: boolean | undefined;
  }): GitCredentialRecord {
    const provider: GitProvider = input.provider ?? "github";
    const safeToken = validateGitAccessToken(input.token);
    const label = input.label.trim().slice(0, 80);
    if (!label) {
      throw new Error("GitHub credential label cannot be empty.");
    }
    const accountLogin = input.accountLogin?.trim()
      ? input.accountLogin.trim().slice(0, 100)
      : null;
    const saved = this.findByToken(safeToken);
    if (saved) {
      this.updateMeta(saved.id, {
        label,
        ...(accountLogin ? { accountLogin } : {}),
      });
      return input.isDefault === true
        ? this.setDefault(saved.id)!
        : this.get(saved.id)!;
    }
    const id = `ghc_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const tokenEnc = this.cipher.encrypt(safeToken);
    const tokenHint = formatGitTokenHint(safeToken);

    runInImmediateTransaction(this.db, () => {
      const existingCountRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM git_credentials")
        .get() as { cnt: number };
      const shouldBeDefault =
        Number(existingCountRow.cnt) === 0 || input.isDefault === true;
      if (shouldBeDefault) {
        this.db.prepare("UPDATE git_credentials SET is_default = 0").run();
      }
      this.db
        .prepare(
          `INSERT INTO git_credentials (
            id, provider, label, account_login, token_enc, token_hint,
            is_default, created_at, updated_at, last_used_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          id,
          provider,
          label,
          accountLogin,
          tokenEnc,
          tokenHint,
          shouldBeDefault ? 1 : 0,
          now,
          now,
        );
    });

    return this.get(id)!;
  }

  private findByToken(token: string): GitCredentialRecord | null {
    // The hint narrows it down, so normally at most one token is decrypted.
    const rows = this.stmt("SELECT * FROM git_credentials WHERE token_hint = ?").all(
      formatGitTokenHint(token),
    ) as unknown as GitCredentialRow[];
    const row = rows.find((r) => {
      try {
        return this.cipher.decrypt(r.token_enc) === token;
      } catch {
        return false; // Unreadable after a key change; it must not block saving the token again.
      }
    });
    return row ? this.mapRow(row) : null;
  }

  hasAny(): boolean {
    const row = this.stmt("SELECT 1 AS ok FROM git_credentials LIMIT 1").get() as
      | { ok: number }
      | undefined;
    return row !== undefined;
  }

  list(): GitCredentialRecord[] {
    const rows = this.stmt(
      "SELECT * FROM git_credentials ORDER BY is_default DESC, created_at DESC",
    ).all() as unknown as GitCredentialRow[];
    return rows.map((row) => this.mapRow(row));
  }

  get(id: string): GitCredentialRecord | null {
    const row = this.stmt("SELECT * FROM git_credentials WHERE id = ?").get(
      id,
    ) as GitCredentialRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  getDefault(): GitCredentialRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM git_credentials ORDER BY is_default DESC, created_at DESC LIMIT 1",
      )
      .get() as GitCredentialRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  /** Internal runtime helper: decrypts a saved GitHub token strictly for bridge/API requests. */
  getSecretForRuntime(
    id: string,
  ): { record: GitCredentialRecord; token: string } | null {
    const row = this.db
      .prepare("SELECT * FROM git_credentials WHERE id = ?")
      .get(id) as GitCredentialRow | undefined;
    if (!row) {
      return null;
    }
    return {
      record: this.mapRow(row),
      token: this.cipher.decrypt(row.token_enc),
    };
  }

  touchLastUsed(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE git_credentials SET last_used_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(now, now, id);
  }

  setDefault(id: string): GitCredentialRecord | null {
    const now = new Date().toISOString();
    const found = runInImmediateTransaction(this.db, () => {
      const existing = this.db
        .prepare("SELECT id FROM git_credentials WHERE id = ?")
        .get(id) as { id: string } | undefined;
      if (!existing) return false;
      this.db.prepare("UPDATE git_credentials SET is_default = 0").run();
      this.db
        .prepare(
          "UPDATE git_credentials SET is_default = 1, updated_at = ? WHERE id = ?",
        )
        .run(now, id);
      return true;
    });
    return found ? this.get(id) : null;
  }

  updateMeta(
    id: string,
    patch: { label?: string | undefined; accountLogin?: string | null | undefined },
  ): GitCredentialRecord | null {
    const existing = this.get(id);
    if (!existing) {
      return null;
    }
    const now = new Date().toISOString();
    const nextLabel =
      patch.label !== undefined
        ? patch.label.trim().slice(0, 80) || existing.label
        : existing.label;
    const nextAccountLogin =
      patch.accountLogin !== undefined
        ? patch.accountLogin?.trim()
          ? patch.accountLogin.trim().slice(0, 100)
          : null
        : existing.accountLogin;
    this.db
      .prepare(
        "UPDATE git_credentials SET label = ?, account_login = ?, updated_at = ? WHERE id = ?",
      )
      .run(nextLabel, nextAccountLogin, now, id);
    return this.get(id);
  }

  delete(id: string): boolean {
    return runInImmediateTransaction(this.db, () => {
      const existing = this.db
        .prepare("SELECT is_default FROM git_credentials WHERE id = ?")
        .get(id) as { is_default: number } | undefined;
      if (!existing) return false;
      const res = this.db
        .prepare("DELETE FROM git_credentials WHERE id = ?")
        .run(id);
      const deleted = Number(res.changes) > 0;
      this.db
        .prepare(
          "UPDATE apps SET git_credential_id = NULL WHERE git_credential_id = ?",
        )
        .run(id);
      if (deleted && existing.is_default !== 0) {
        const nextRow = this.db
          .prepare(
            "SELECT id FROM git_credentials ORDER BY created_at DESC LIMIT 1",
          )
          .get() as { id: string } | undefined;
        if (nextRow) {
          this.db
            .prepare(
              "UPDATE git_credentials SET is_default = 1, updated_at = ? WHERE id = ?",
            )
            .run(new Date().toISOString(), nextRow.id);
        }
      }
      return deleted;
    });
  }
}
