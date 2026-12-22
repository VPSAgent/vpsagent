import { useEffect, useState } from "react";
import {
  createApi,
  type AppRecord,
  type McpTokenScope,
  type McpTokenTtlHours,
  type ServerAccess,
} from "../../api";
import { CopyBox } from "../../components/CopyBox";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { Notice } from "../../components/Notice";
import { buttonPrimary } from "../../components/PageHeader";
import { TextField } from "../../components/TextField";
import { useSession } from "../../data/SessionProvider";
import { errorMessage } from "../../errors";
import { MAIN_SERVER_ID } from "../../server/routes";
import { useMainApi, useServers } from "../../server/ServersProvider";
import { covers, onlyServerId } from "./coverage";
import { SCOPES } from "./scopes";
import { formatFullTime } from "../../format";

const ENABLE_HOST_ADMIN_CMD =
  "sudo python3 /var/lib/vpsagent/runtime-bridge.py --set-host-admin on && sudo systemctl restart vpsagent-runtime";

export interface NewKey {
  id: string;
  expiresAt: string | null;
  rawToken: string;
}

type Coverage = "main" | "all" | "chosen";

const COVERAGES: ReadonlyArray<readonly [Coverage, string, string]> = [
  ["main", "This main server only", "The safest choice."],
  ["all", "All servers", "Also servers you add later."],
  ["chosen", "Chosen servers", "Only the ones you tick."],
];

export function NewKeyForm({
  newKey,
  onCreated,
  setError,
}: {
  newKey: NewKey | null;
  onCreated: (key: NewKey) => void;
  setError: (message: string | null) => void;
}) {
  const api = useMainApi();
  const { keys } = useSession();
  const { servers, several } = useServers();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<McpTokenScope>("safe-auto-deploy");
  const [ttlHours, setTtlHours] = useState<McpTokenTtlHours>(null);
  const [coverage, setCoverage] = useState<Coverage>("main");
  const [chosen, setChosen] = useState<string[]>([]);
  const [limitApps, setLimitApps] = useState(false);
  const [slugs, setSlugs] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const manageable = servers.filter((s) => s.connection !== "watch-only");
  const access: ServerAccess =
    coverage === "chosen"
      ? chosen.filter((id) => manageable.some((s) => s.id === id))
      : coverage;
  // App names only say something about one server.
  const appServerId = onlyServerId(access);
  const appsLimited = limitApps && appServerId !== null;

  const fullAdminPossible =
    (covers(access, MAIN_SERVER_ID) && keys.hostAdminEnabled) ||
    manageable.some((s) => !s.isMain && s.hostAdminEnabled && covers(access, s.id));
  const usedScope = scope === "host-admin" && !fullAdminPossible ? "safe-auto-deploy" : scope;

  const problem =
    Array.isArray(access) && access.length === 0
      ? "Tick at least one server."
      : appsLimited && slugs.length === 0
        ? "Choose at least one app."
        : null;

  const changeAccess = (change: () => void) => {
    change();
    // The same name can be another app on another server.
    setSlugs([]);
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.createToken(
        name.trim(),
        usedScope,
        appsLimited ? slugs : [],
        ttlHours,
        access,
      );
      onCreated({ id: res.token.id, expiresAt: res.token.expiresAt, rawToken: res.rawToken });
      setName("");
      setLimitApps(false);
      setSlugs([]);
      await keys.refresh().catch(() => {});
    } catch (err) {
      setError(errorMessage(err, "Could not create the key."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface-panel space-y-6 p-5 sm:p-6">
      <h2 className="section-title">New key</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
        className="space-y-6"
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <TextField
            label="Name"
            placeholder="Claude Code on my laptop"
            required
            maxLength={100}
            value={name}
            onChange={setName}
          />
          <label className="block">
            <span className="field-label">Works for</span>
            <select
              value={ttlHours ?? ""}
              onChange={(e) =>
                setTtlHours(
                  e.target.value ? (Number(e.target.value) as McpTokenTtlHours) : null,
                )
              }
              className="field-input w-full rounded-[8px] px-3 py-2 text-[14px]"
            >
              <option value="">Until you turn it off</option>
              <option value="1">1 hour</option>
              <option value="24">1 day</option>
              <option value="168">1 week</option>
            </select>
          </label>
        </div>

        {several && (
          <fieldset>
            <legend className="field-label">Which servers can it use?</legend>
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
              {COVERAGES.map(([id, title, detail]) => (
                <label key={id} className="choice-card">
                  <input
                    type="radio"
                    name="key-servers"
                    checked={coverage === id}
                    onChange={() => changeAccess(() => setCoverage(id))}
                  />
                  <span>
                    <span className="block text-[14px] font-medium text-fg">{title}</span>
                    <span className="block text-[13px] text-muted">{detail}</span>
                  </span>
                </label>
              ))}
            </div>
            {coverage === "chosen" && (
              <div className="mt-3 grid grid-cols-1 gap-x-4 sm:grid-cols-2 md:grid-cols-3">
                {manageable.map((server) => (
                  <Tick
                    key={server.id}
                    label={server.name}
                    checked={chosen.includes(server.id)}
                    onChange={(on) =>
                      changeAccess(() =>
                        setChosen((prev) =>
                          on ? [...prev, server.id] : prev.filter((id) => id !== server.id),
                        ),
                      )
                    }
                  />
                ))}
              </div>
            )}
          </fieldset>
        )}

        <fieldset>
          <legend className="field-label">What may it do?</legend>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {SCOPES.map((option) => {
              const off = option.id === "host-admin" && !fullAdminPossible;
              return (
                <label key={option.id} className="choice-card">
                  <input
                    type="radio"
                    name="key-scope"
                    checked={usedScope === option.id}
                    disabled={off}
                    onChange={() => setScope(option.id)}
                  />
                  <span>
                    <span className="block text-[14px] font-medium text-fg">
                      {option.title}
                      {option.id === "safe-auto-deploy" && (
                        <span className="font-normal text-muted"> · Recommended</span>
                      )}
                    </span>
                    <span className="block text-[13px] text-muted">
                      {off ? "Switched off on the server for safety." : option.detail}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
          {!fullAdminPossible && (
            <details className="mt-3 text-[13px] text-muted">
              <summary className="cursor-pointer py-1 hover:text-fg">
                How to allow “Full admin”
              </summary>
              <div className="mt-2 space-y-2.5">
                <p>
                  Only do this if your AI must run commands on the server itself. Log in to the
                  server and run:
                </p>
                <CopyBox text={ENABLE_HOST_ADMIN_CMD} label="Copy command" />
              </div>
            </details>
          )}
        </fieldset>

        <div>
          <Tick
            label="Only for certain apps"
            checked={appsLimited}
            disabled={appServerId === null}
            onChange={setLimitApps}
          />
          {appServerId === null && (
            <p className="text-[13px] text-muted">
              Possible for a key that works on exactly one server, because two servers can have
              different apps with the same name.
            </p>
          )}
          {appsLimited && (
            <ErrorBoundary
              resetKey={appServerId}
              fallback={<Notice tone="bad">The apps of this server cannot be shown.</Notice>}
            >
              <AppPicker
                key={appServerId}
                serverId={appServerId}
                serverName={
                  several ? (servers.find((s) => s.id === appServerId)?.name ?? null) : null
                }
                selected={slugs}
                onChange={setSlugs}
              />
            </ErrorBoundary>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={busy || problem !== null} className={buttonPrimary}>
            {busy ? "Creating…" : "Create key"}
          </button>
          {problem && <span className="text-[13px] text-muted">{problem}</span>}
        </div>
      </form>

      {newKey && (
        <div role="status" className="space-y-3 rounded-[10px] border border-ok-line bg-ok-soft p-4">
          <p className="text-[15px] font-medium text-fg">Copy your new key now</p>
          <p className="text-[13px] text-fg-2">
            It is shown only this once. The instructions below already contain it.
            {newKey.expiresAt &&
              ` It works until ${formatFullTime(newKey.expiresAt)}.`}
          </p>
          <CopyBox text={newKey.rawToken} label="Copy key" primary />
        </div>
      )}
    </section>
  );
}

function Tick({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={`flex min-h-[40px] items-center gap-2.5 text-[14px] max-lg:min-h-[44px] ${
        disabled ? "text-muted" : "text-fg cursor-pointer"
      }`}
    >
      <input
        type="checkbox"
        className="tick"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="min-w-0 truncate">{label}</span>
    </label>
  );
}

function AppPicker({
  serverId,
  serverName,
  selected,
  onChange,
}: {
  serverId: string;
  serverName: string | null;
  selected: string[];
  onChange: (slugs: string[]) => void;
}) {
  const { getLastKnown } = useServers();
  const [apps, setApps] = useState<AppRecord[] | null>(() => getLastKnown(serverId).apps ?? null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    createApi(serverId)
      .listApps()
      .then((res) => {
        if (!cancelled) setApps(res.apps);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err, "Could not load the apps."));
      });
    return () => {
      cancelled = true;
    };
  }, [serverId]);

  return (
    <fieldset className="mt-2">
      <legend className="mb-1 text-[13px] text-muted">
        {serverName ? `Apps on ${serverName}` : "Your apps"}
      </legend>
      {!apps ? (
        error ? (
          <Notice tone="warn">{error}</Notice>
        ) : (
          <p className="text-[14px] text-muted">Loading the apps…</p>
        )
      ) : apps.length === 0 ? (
        <p className="text-[14px] text-muted">There are no apps on this server yet.</p>
      ) : (
        <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2 md:grid-cols-3">
          {apps.map((app) => (
            <Tick
              key={app.slug}
              label={app.name}
              checked={selected.includes(app.slug)}
              onChange={(on) =>
                onChange(
                  on ? [...selected, app.slug] : selected.filter((slug) => slug !== app.slug),
                )
              }
            />
          ))}
        </div>
      )}
    </fieldset>
  );
}
