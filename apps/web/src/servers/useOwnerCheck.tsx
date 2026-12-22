import { useCallback, useState, type ReactNode } from "react";
import { TextField } from "../components/TextField";
import { useSession } from "../data/SessionProvider";

/** Asks for the password (and two-step code) again before an important change. */
export function useOwnerCheck(): {
  ready: boolean;
  proof: { passphrase: string; totpCode?: string };
  clear: () => void;
  fields: ReactNode;
} {
  const { session } = useSession();
  const twoStep = Boolean(session.twoFactor?.enabled);
  const [passphrase, setPassphrase] = useState("");
  const [code, setCode] = useState("");

  const clear = useCallback(() => {
    setPassphrase("");
    setCode("");
  }, []);

  return {
    ready: passphrase !== "" && (!twoStep || code.trim() !== ""),
    proof: { passphrase, ...(twoStep ? { totpCode: code.trim() } : {}) },
    clear,
    fields: (
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <TextField
          label="Your password"
          type="password"
          autoComplete="current-password"
          value={passphrase}
          onChange={setPassphrase}
        />
        {twoStep && (
          <TextField
            label="Two-step code"
            autoComplete="one-time-code"
            inputMode="numeric"
            mono
            value={code}
            onChange={setCode}
          />
        )}
      </div>
    ),
  };
}
