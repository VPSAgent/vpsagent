import { useEffect, useState } from "react";
import type { GitCredentialRecord } from "../api";
import { buttonSecondary } from "../components/PageHeader";
import { serverErrorMessage } from "../errors";
import { MAIN_SERVER_ID, formatRoute } from "../server/routes";
import { useServerScope } from "../server/ServerScope";
import { useMainApi } from "../server/ServersProvider";
import type { SectionProps } from "./types";

/** Shown while this server cannot open private GitHub projects. */
export function GithubAccessOffer({
  onCopied,
  setError,
  setNotice,
}: Omit<SectionProps, "onRefresh"> & { onCopied: () => Promise<void> }) {
  const mainApi = useMainApi();
  const { server } = useServerScope();
  const [saved, setSaved] = useState<GitCredentialRecord[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (server.isMain) return;
    let cancelled = false;
    mainApi
      .listGitCredentials()
      .then((res) => {
        if (!cancelled) setSaved(res.credentials);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mainApi, server.isMain]);

  const copy = async (credential: GitCredentialRecord) => {
    setBusy(true);
    setError(null);
    try {
      await mainApi.shareGitCredential(server.id, credential.id);
      await onCopied();
      setNotice(`${server.name} can use “${credential.label}” now.`);
    } catch (err) {
      setError(serverErrorMessage(err, "Could not copy the GitHub access."));
    } finally {
      setBusy(false);
    }
  };

  const offered = [...saved].sort((a, b) => Number(b.isDefault) - Number(a.isDefault)).slice(0, 3);
  return (
    <div className="surface-well flex flex-wrap items-center justify-between gap-3 rounded-[8px] px-4 py-3 text-[14px] text-fg-2">
      {offered.length > 0 ? (
        <>
          <span className="min-w-0 flex-1 basis-60">
            {server.name} cannot open your private GitHub projects yet. Your main server can.
          </span>
          <span className="flex flex-wrap gap-2">
            {offered.map((credential) => (
              <button
                key={credential.id}
                type="button"
                disabled={busy}
                onClick={() => void copy(credential)}
                className={buttonSecondary}
              >
                Also use “{credential.label}” here
              </button>
            ))}
          </span>
        </>
      ) : (
        <span>
          Is the project private?{" "}
          <a
            href={formatRoute({
              scope: server.isMain ? MAIN_SERVER_ID : server.id,
              page: "keys",
              settings: "github",
            })}
            className="link"
          >
            Connect GitHub first
          </a>
        </span>
      )}
    </div>
  );
}
