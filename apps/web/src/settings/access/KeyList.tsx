import { useState } from "react";
import { ApiHttpError, isMcpTokenActive, type McpTokenRecord } from "../../api";
import { useConfirm } from "../../components/ConfirmDialog";
import { buttonGhost } from "../../components/PageHeader";
import { ServerTag } from "../../components/ServerTag";
import { useSession } from "../../data/SessionProvider";
import { errorMessage } from "../../errors";
import { formatFullTime, formatRelativeTime } from "../../format";
import { useMainApi, useServers } from "../../server/ServersProvider";
import type { PaneProps } from "../types";
import { describeAccess } from "./coverage";
import { scopeInfo } from "./scopes";

export function KeyList({
  setError,
  setNotice,
  onRevoked,
}: PaneProps & { onRevoked: (id: string) => void }) {
  const api = useMainApi();
  const confirm = useConfirm();
  const { tokens, serverTimeOffsetMs, refresh } = useSession().keys;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showOld, setShowOld] = useState(false);

  const isActive = (token: McpTokenRecord) => isMcpTokenActive(token, serverTimeOffsetMs);
  const active = tokens.filter(isActive);
  const old = tokens.filter((t) => !isActive(t));

  const turnOff = async (token: McpTokenRecord) => {
    const ok = await confirm({
      title: `Turn off “${token.name}”?`,
      message:
        "AI tools that use this key stop working at once, and its waiting requests are cancelled. Scheduled tasks it saved without asking you are switched off too. You cannot turn it on again.",
      confirmLabel: "Turn off",
      danger: true,
    });
    if (!ok) return;
    setBusyId(token.id);
    setError(null);
    try {
      await api.revokeToken(token.id);
      onRevoked(token.id);
      setNotice(`“${token.name}” is turned off.`);
      await refresh();
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 404) await refresh().catch(() => {});
      setError(errorMessage(err, "Could not turn off the key."));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="surface-panel overflow-hidden">
      <h2 className="section-title px-4 py-4 sm:px-6">Your keys</h2>
      {active.length === 0 ? (
        <p className="border-t border-rule px-4 py-6 text-[14px] text-muted sm:px-6">
          No active keys. Create one below to connect your AI.
        </p>
      ) : (
        <ul className="divide-y divide-rule border-t border-rule">
          {active.map((token) => (
            <KeyRow
              key={token.id}
              token={token}
              busy={busyId === token.id}
              onTurnOff={() => void turnOff(token)}
            />
          ))}
        </ul>
      )}
      {old.length > 0 && (
        <div className="border-t border-rule">
          <button
            type="button"
            aria-expanded={showOld}
            onClick={() => setShowOld((v) => !v)}
            className="min-h-[44px] w-full px-4 text-left text-[13px] text-muted hover:text-fg sm:px-6 cursor-pointer"
          >
            {showOld ? "Hide" : "Show"} {old.length} old {old.length === 1 ? "key" : "keys"}
          </button>
          {showOld && (
            <ul className="divide-y divide-rule border-t border-rule">
              {old.map((token) => (
                <KeyRow key={token.id} token={token} />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function KeyRow({
  token,
  busy = false,
  onTurnOff,
}: {
  token: McpTokenRecord;
  busy?: boolean;
  /** Missing for a key that no longer works. */
  onTurnOff?: () => void;
}) {
  const { servers, several } = useServers();
  const info = scopeInfo(token.scope);
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-4 sm:px-6">
      <div className="min-w-0 flex-1 basis-60 space-y-1.5">
        <p
          className={`text-[15px] font-medium break-words ${onTurnOff ? "text-fg" : "text-muted"}`}
        >
          {token.name}
        </p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px]">
          <span className={`inline-flex items-center gap-1.5 font-medium ${info.text}`}>
            <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${info.dot}`} />
            {info.title}
          </span>
          {several && (
            <ServerTag name={describeAccess(token.serverAccess ?? "main", servers)} />
          )}
          {token.allowedSlugs.length > 0 && (
            <span className="text-fg-2 break-words">
              Only {token.allowedSlugs.length === 1 ? "app" : "apps"}{" "}
              <span className="font-mono">{token.allowedSlugs.join(", ")}</span>
            </span>
          )}
        </div>
        <p className="text-[13px] text-muted">
          {token.lastUsedAt ? (
            <span title={formatFullTime(token.lastUsedAt)}>
              Used {formatRelativeTime(token.lastUsedAt)}
            </span>
          ) : (
            "Never used"
          )}
          {" · "}
          {!onTurnOff
            ? token.revokedAt
              ? "Turned off"
              : "Expired"
            : token.expiresAt
              ? `Works until ${formatFullTime(token.expiresAt)}`
              : "No end date"}
          {" · "}
          <span className="font-mono">{token.tokenPrefix}…</span>
        </p>
      </div>
      {onTurnOff && (
        <button
          type="button"
          disabled={busy}
          aria-label={`Turn off ${token.name}`}
          onClick={onTurnOff}
          className={`${buttonGhost} hover:text-bad max-sm:-ml-3`}
        >
          {busy ? "Turning off…" : "Turn off"}
        </button>
      )}
    </li>
  );
}
