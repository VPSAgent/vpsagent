import { useEffect, useMemo, useRef, useState } from "react";
import { buttonGhost, buttonPrimary, buttonSecondary } from "./PageHeader";
import { Eye, EyeOff, FileUp, Layers, Plus, ShieldCheck, X } from "./Icons";
import type { AppEnvEntry, AppEnvRequest, AppRecord } from "../api";
import {
  appendMissingKeysToEnvDraft,
  isBuildTimePublicEnvKey,
  isLikelySecretEnvKey,
  parseEnvBlock,
} from "../env-utils";

interface AppEnvPanelProps {
  app: AppRecord;
  envVars: AppEnvEntry[];
  missingEnvKeys: string[];
  envRequest: AppEnvRequest | null;
  busy: boolean;
  envNeedsRebuild: boolean;
  changedBuildTimeKeys: string[];
  onSaveVars: (
    vars: Array<{ key: string; value: string; isSecret?: boolean }>,
    options?: { rebuild?: boolean },
  ) => Promise<boolean>;
  onDeleteVar: (key: string) => Promise<void>;
  onSetVarVisibility: (key: string, isSecret: boolean) => Promise<void>;
  onDismissRequest: () => Promise<void>;
  onRebuild: () => Promise<void>;
  onClearRebuildBanner: () => void;
}

export function AppEnvPanel({
  app,
  envVars,
  missingEnvKeys,
  envRequest,
  busy,
  envNeedsRebuild,
  changedBuildTimeKeys,
  onSaveVars,
  onDeleteVar,
  onSetVarVisibility,
  onDismissRequest,
  onRebuild,
  onClearRebuildBanner,
}: AppEnvPanelProps) {
  const [entryMode, setEntryMode] = useState<"bulk" | "single">("bulk");

  // Bulk .env paste state
  const [bulkText, setBulkText] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Single key/value state
  const [singleKey, setSingleKey] = useState("");
  const [singleVal, setSingleVal] = useState("");
  const [showSingleVal, setShowSingleVal] = useState(false);

  // Agent-requested checklist state
  const [checklistValues, setChecklistValues] = useState<
    Record<string, string>
  >({});
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [showChecklistPaste, setShowChecklistPaste] = useState(false);
  const [checklistPasteText, setChecklistPasteText] = useState("");
  const [checklistPasteNote, setChecklistPasteNote] = useState<string | null>(
    null,
  );

  // Reset checklist drafts when app or request changes
  useEffect(() => {
    setChecklistValues({});
    setRevealedKeys({});
    setShowChecklistPaste(false);
    setChecklistPasteText("");
    setChecklistPasteNote(null);
  }, [app.slug, envRequest?.updatedAt]);

  const existingKeySet = useMemo(
    () => new Set(envVars.map((e) => e.key)),
    [envVars],
  );

  const requestedKeySet = useMemo(
    () => new Set((envRequest?.keys ?? []).map((k) => k.key)),
    [envRequest],
  );

  const visibleMissingKeys = useMemo(
    () => missingEnvKeys.filter((k) => !requestedKeySet.has(k)),
    [missingEnvKeys, requestedKeySet],
  );

  const bulkParsed = useMemo(() => parseEnvBlock(bulkText), [bulkText]);
  const bulkBuildTimeKeys = useMemo(
    () => bulkParsed.vars.filter((v) => v.isBuildTime).map((v) => v.key),
    [bulkParsed],
  );
  const bulkSecretCount = useMemo(
    () => bulkParsed.vars.filter((v) => v.isSecret).length,
    [bulkParsed],
  );

  const filledChecklistEntries = useMemo(() => {
    if (!envRequest) return [];
    return envRequest.keys
      .map((item) => ({
        key: item.key,
        value: checklistValues[item.key] ?? "",
        isSecret: item.isSecret,
      }))
      .filter((item) => item.value.length > 0);
  }, [envRequest, checklistValues]);

  const checklistHasBuildTime = useMemo(() => {
    if (!envRequest) return false;
    return (
      envRequest.rebuildAfterSave ||
      filledChecklistEntries.some((item) => isBuildTimePublicEnvKey(item.key))
    );
  }, [envRequest, filledChecklistEntries]);

  const handleFileImport = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setBulkText(reader.result);
        setEntryMode("bulk");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  const handleBulkSave = async (rebuild: boolean) => {
    if (bulkParsed.vars.length === 0 || bulkParsed.errors.length > 0) return;
    const saved = await onSaveVars(
      bulkParsed.vars.map((v) => ({
        key: v.key,
        value: v.value,
        isSecret: v.isSecret,
      })),
      { rebuild },
    );
    if (saved) {
      setBulkText("");
    }
  };

  const handleSingleSave = async (e: React.FormEvent, rebuild = false) => {
    e.preventDefault();
    const key = singleKey.trim();
    if (!key) return;
    const saved = await onSaveVars(
      [
        {
          key,
          value: singleVal,
          isSecret: isLikelySecretEnvKey(key),
        },
      ],
      { rebuild },
    );
    if (saved) {
      setSingleKey("");
      setSingleVal("");
      setShowSingleVal(false);
    }
  };

  const handleChecklistAutoFill = () => {
    if (!envRequest) return;
    const parsed = parseEnvBlock(checklistPasteText);
    if (parsed.vars.length === 0) {
      setChecklistPasteNote("No NAME=value lines found.");
      return;
    }
    const next = { ...checklistValues };
    let matched = 0;
    const unmatched: string[] = [];
    for (const entry of parsed.vars) {
      if (requestedKeySet.has(entry.key)) {
        next[entry.key] = entry.value;
        matched += 1;
      } else {
        unmatched.push(entry.key);
      }
    }
    setChecklistValues(next);
    setChecklistPasteText("");
    setShowChecklistPaste(false);
    setChecklistPasteNote(
      unmatched.length > 0
        ? `Filled ${matched} requested field${matched === 1 ? "" : "s"}. (${unmatched.length} more not in this list; add them below if you need them.)`
        : `Filled ${matched} requested field${matched === 1 ? "" : "s"}. Review and click Save below.`,
    );
  };

  const handleChecklistSave = async (rebuild: boolean) => {
    if (filledChecklistEntries.length === 0) return;
    const saved = await onSaveVars(filledChecklistEntries, { rebuild });
    if (saved) {
      setChecklistValues({});
      setChecklistPasteNote(null);
    }
  };

  const handleFillMissingInBulk = () => {
    setBulkText((prev) => appendMissingKeysToEnvDraft(prev, visibleMissingKeys));
    setEntryMode("bulk");
  };

  const isGitApp = app.sourceType === "git";
  const singleIsBuildTime =
    singleKey.trim().length > 0 && isBuildTimePublicEnvKey(singleKey.trim());

  return (
    <div className="space-y-4">
      {envNeedsRebuild && isGitApp && (
        <div className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-[13px] text-warn flex flex-wrap items-center justify-between gap-3">
          <span>
            Saved
            {changedBuildTimeKeys.length > 0
              ? ` (${changedBuildTimeKeys.slice(0, 4).join(", ")}${changedBuildTimeKeys.length > 4 ? ", …" : ""})`
              : ""}
            . These become part of the app when it is built, so build it again to use them.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                onClearRebuildBanner();
                void onRebuild();
              }}
              className={buttonSecondary}
            >
              Rebuild now
            </button>
            <button
              type="button"
              onClick={onClearRebuildBanner}
              className="text-warn/80 hover:text-warn cursor-pointer p-1"
              aria-label="Dismiss rebuild reminder"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {envRequest && envRequest.keys.length > 0 && (
        <div className="rounded-xl border border-accent-line bg-accent-soft/40 p-4 space-y-3.5">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-accent shrink-0" />
                <h3 className="text-[13px] font-semibold text-fg">
                  Settings asked for by {envRequest.requestedBy} (
                  {envRequest.keys.length})
                </h3>
              </div>
              {envRequest.note && (
                <p className="text-[13px] text-muted">{envRequest.note}</p>
              )}
              <p className="text-[12px] text-subtle">
                What you type here is stored locked on your server. The AI cannot read it.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setShowChecklistPaste((v) => !v)}
                className={buttonSecondary}
              >
                {showChecklistPaste ? "Hide paste" : "Paste them all at once"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onDismissRequest()}
                className={buttonGhost}
              >
                Close
              </button>
            </div>
          </div>

          {showChecklistPaste && (
            <div className="rounded-lg border border-line bg-canvas p-3 space-y-2">
              <textarea
                aria-label="Settings, one NAME=value per line"
                rows={4}
                value={checklistPasteText}
                onChange={(e) => setChecklistPasteText(e.target.value)}
                placeholder={"One NAME=value per line"}
                className="field-input w-full rounded-lg px-3 py-2 text-[13px] font-mono"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={handleChecklistAutoFill}
                  disabled={!checklistPasteText.trim()}
                  className={buttonPrimary}
                >
                  Fill matching fields
                </button>
              </div>
            </div>
          )}

          {checklistPasteNote && (
            <p className="text-[12px] text-muted">{checklistPasteNote}</p>
          )}

          <div className="space-y-2.5">
            {envRequest.keys.map((item) => {
              const isBuildTime = isBuildTimePublicEnvKey(item.key);
              const isRevealed = Boolean(revealedKeys[item.key]);
              const alreadySet = existingKeySet.has(item.key);
              return (
                <div
                  key={item.key}
                  className="rounded-lg border border-line bg-canvas p-3 space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <label
                        htmlFor={`req-env-${item.key}`}
                        className="text-[13px] font-mono font-medium text-fg"
                      >
                        {item.key}
                      </label>
                      {isBuildTime && (
                        <span className="rounded bg-warn-soft px-1.5 py-0.5 text-[12px] font-medium text-warn">
                          Used while building
                        </span>
                      )}
                      {item.isSecret && (
                        <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[12px] text-subtle">
                          Secret
                        </span>
                      )}
                      {!item.required && (
                        <span className="text-[12px] text-subtle">
                          (optional)
                        </span>
                      )}
                      {alreadySet && (
                        <span className="text-[12px] text-ok">
                          Already saved. Type a new value to replace it.
                        </span>
                      )}
                    </div>
                  </div>
                  {item.description && (
                    <p className="text-[12px] text-subtle">{item.description}</p>
                  )}
                  <div className="relative flex items-center">
                    <input
                      id={`req-env-${item.key}`}
                      type={
                        item.isSecret && !isRevealed ? "password" : "text"
                      }
                      value={checklistValues[item.key] ?? ""}
                      onChange={(e) =>
                        setChecklistValues((prev) => ({
                          ...prev,
                          [item.key]: e.target.value,
                        }))
                      }
                      placeholder={
                        alreadySet
                          ? "Leave blank to keep existing value"
                          : item.isSecret
                            ? "Paste the secret value"
                            : "Enter value"
                      }
                      autoComplete="off"
                      className="field-input w-full rounded-lg px-3 py-1.5 pr-9 text-[13px] font-mono"
                    />
                    {item.isSecret && (
                      <button
                        type="button"
                        onClick={() =>
                          setRevealedKeys((prev) => ({
                            ...prev,
                            [item.key]: !prev[item.key],
                          }))
                        }
                        className="absolute right-2.5 text-subtle hover:text-fg cursor-pointer"
                        aria-label={isRevealed ? "Hide value" : "Show value"}
                      >
                        {isRevealed ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-[12px] text-subtle">
              {filledChecklistEntries.length} of {envRequest.keys.length} filled
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {isGitApp && checklistHasBuildTime ? (
                <>
                  <button
                    type="button"
                    disabled={busy || filledChecklistEntries.length === 0}
                    onClick={() => void handleChecklistSave(false)}
                    className={buttonSecondary}
                  >
                    Save only
                  </button>
                  <button
                    type="button"
                    disabled={busy || filledChecklistEntries.length === 0}
                    onClick={() => void handleChecklistSave(true)}
                    className={buttonPrimary}
                  >
                    Save {filledChecklistEntries.length || ""} and rebuild
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busy || filledChecklistEntries.length === 0}
                  onClick={() => void handleChecklistSave(false)}
                  className={buttonPrimary}
                >
                  Save {filledChecklistEntries.length || ""} setting
                  {filledChecklistEntries.length === 1 ? "" : "s"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {visibleMissingKeys.length > 0 && (
        <div className="rounded-lg border border-warn-line bg-warn-soft p-3.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[13px] font-medium text-warn">
              The project mentions these settings, and they are not set yet:
            </p>
            <button
              type="button"
              onClick={handleFillMissingInBulk}
              className={buttonSecondary}
            >
              Fill in all {visibleMissingKeys.length}
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {visibleMissingKeys.map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setSingleKey(key);
                  setEntryMode("single");
                }}
                className={buttonSecondary}
              >
                + {key}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="rounded-xl border border-line bg-canvas p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex rounded-lg border border-line bg-surface p-0.5 text-[13px]">
            <button
              type="button"
              aria-pressed={entryMode === "bulk"}
              onClick={() => setEntryMode("bulk")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium cursor-pointer transition-colors ${
                entryMode === "bulk"
                  ? "bg-canvas text-fg shadow-xs"
                  : "text-subtle hover:text-fg"
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              Several at once
            </button>
            <button
              type="button"
              aria-pressed={entryMode === "single"}
              onClick={() => setEntryMode("single")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium cursor-pointer transition-colors ${
                entryMode === "single"
                  ? "bg-canvas text-fg shadow-xs"
                  : "text-subtle hover:text-fg"
              }`}
            >
              <Plus className="h-3.5 w-3.5" />
              Add one
            </button>
          </div>

          {entryMode === "bulk" && (
            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".env,.env.local,.env.production,text/plain,.txt"
                onChange={handleFileImport}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className={buttonSecondary}
              >
                <FileUp className="h-3.5 w-3.5" />
                Open a file
              </button>
            </div>
          )}
        </div>

        {entryMode === "bulk" ? (
          <div className="space-y-3">
            <textarea
              aria-label="Settings, one NAME=value per line"
              rows={6}
              value={bulkText}
              onChange={(e) => setBulkText(e.target.value)}
              placeholder={[
                "# One NAME=value per line, for example:",
                "NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co",
                "NEXT_PUBLIC_SUPABASE_ANON_KEY=eyJ...",
                "SUPABASE_SERVICE_ROLE_KEY=eyJ...",
                "POLAR_ACCESS_TOKEN=polar_oat_...",
              ].join("\n")}
              spellCheck={false}
              className="field-input w-full rounded-lg px-3 py-2.5 text-[13px] font-mono leading-relaxed"
            />

            {bulkParsed.errors.length > 0 && (
              <div className="rounded-lg border border-bad-line bg-bad-soft px-3 py-2 text-[13px] text-bad space-y-0.5">
                {bulkParsed.errors.slice(0, 4).map((err) => (
                  <p key={err.line}>{err.message}</p>
                ))}
                {bulkParsed.errors.length > 4 && (
                  <p>
                    …and {bulkParsed.errors.length - 4} more formatting issue
                    {bulkParsed.errors.length - 4 === 1 ? "" : "s"}.
                  </p>
                )}
              </div>
            )}

            {bulkParsed.vars.length > 0 && (
              <div className="space-y-2">
                <p className="text-[12px] text-muted">
                  Ready to save{" "}
                  <strong className="text-fg">
                    {bulkParsed.vars.length} setting
                    {bulkParsed.vars.length === 1 ? "" : "s"}
                  </strong>
                  {bulkSecretCount > 0 ? ` · ${bulkSecretCount} secret${bulkSecretCount === 1 ? "" : "s"}` : ""}
                  {bulkBuildTimeKeys.length > 0
                    ? ` · ${bulkBuildTimeKeys.length} used while building`
                    : ""}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {bulkParsed.vars.slice(0, 12).map((entry) => (
                    <span
                      key={entry.key}
                      className="inline-flex items-center gap-1 rounded border border-line bg-surface px-2 py-0.5 text-[12px] font-mono text-fg"
                    >
                      {entry.key}
                      {entry.isBuildTime && (
                        <span className="text-[12px] font-sans font-medium text-warn">
                          build
                        </span>
                      )}
                    </span>
                  ))}
                  {bulkParsed.vars.length > 12 && (
                    <span className="text-[12px] text-subtle px-1 py-0.5">
                      +{bulkParsed.vars.length - 12} more
                    </span>
                  )}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[12px] text-subtle">
                All values are stored locked. Names that start with <code>NEXT_PUBLIC_</code> or{" "}
                <code>VITE_</code> end up in the public part of the app, so never put a password there.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {isGitApp && bulkBuildTimeKeys.length > 0 ? (
                  <>
                    <button
                      type="button"
                      disabled={
                        busy ||
                        bulkParsed.vars.length === 0 ||
                        bulkParsed.errors.length > 0
                      }
                      onClick={() => void handleBulkSave(false)}
                      className={buttonSecondary}
                    >
                      Save only
                    </button>
                    <button
                      type="button"
                      disabled={
                        busy ||
                        bulkParsed.vars.length === 0 ||
                        bulkParsed.errors.length > 0
                      }
                      onClick={() => void handleBulkSave(true)}
                      className={buttonPrimary}
                    >
                      Save {bulkParsed.vars.length} and rebuild
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={
                      busy ||
                      bulkParsed.vars.length === 0 ||
                      bulkParsed.errors.length > 0
                    }
                    onClick={() => void handleBulkSave(false)}
                    className={buttonPrimary}
                  >
                    Save {bulkParsed.vars.length || ""} setting
                    {bulkParsed.vars.length === 1 ? "" : "s"}
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <form
            onSubmit={(e) => void handleSingleSave(e, false)}
            className="flex flex-wrap gap-2"
          >
            <input
              type="text"
              value={singleKey}
              onChange={(e) => setSingleKey(e.target.value)}
              placeholder="SETTING_NAME"
              aria-label="Name of the setting"
              required
              className="field-input rounded-lg px-3 py-2 text-[13px] font-mono"
            />
            <div className="relative flex-1 min-w-[200px]">
              <input
                type={
                  showSingleVal || singleIsBuildTime ? "text" : "password"
                }
                value={singleVal}
                onChange={(e) => setSingleVal(e.target.value)}
                placeholder="Value"
                aria-label="Value of the setting"
                required
                className="field-input w-full rounded-lg px-3 py-2 pr-9 text-[13px] font-mono"
              />
              {!singleIsBuildTime && (
                <button
                  type="button"
                  onClick={() => setShowSingleVal((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-subtle hover:text-fg cursor-pointer"
                  aria-label={showSingleVal ? "Hide value" : "Show value"}
                >
                  {showSingleVal ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </button>
              )}
            </div>
            <button
              type="submit"
              disabled={busy}
              className={buttonPrimary}
            >
              Save setting
            </button>
            {isGitApp && singleIsBuildTime && (
              <button
                type="button"
                disabled={busy || !singleKey.trim() || !singleVal}
                onClick={(e) => void handleSingleSave(e, true)}
                className={buttonSecondary}
              >
                Save and rebuild
              </button>
            )}
          </form>
        )}
      </div>

      {isGitApp &&
        envVars.some(
          (e) => isBuildTimePublicEnvKey(e.key) && e.isSecret,
        ) && (
          <div className="rounded-lg border border-warn-line bg-warn-soft px-3.5 py-2.5 text-[13px] text-warn">
            Some settings with a public name (<code>NEXT_PUBLIC_</code> or <code>VITE_</code>) are marked as
            secret, so the app is built without them. Click <strong>Include in build</strong> next to a
            setting to use it. Anyone who opens the app can then see its value.
          </div>
        )}

      <div className="divide-y divide-line rounded-lg border border-line bg-canvas">
        {envVars.length === 0 ? (
          <p className="p-3.5 text-[13px] text-subtle">No saved settings yet.</p>
        ) : (
          envVars.map((entry) => {
            const isBuildTime = isBuildTimePublicEnvKey(entry.key);
            const skippedSecretBuildVar = isGitApp && isBuildTime && entry.isSecret;
            return (
              <div
                key={entry.key}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-[13px]"
              >
                <div className="min-w-0 [overflow-wrap:anywhere] flex flex-wrap items-center gap-2">
                  <span className="font-mono text-fg">{entry.key}</span>
                  {isBuildTime && !entry.isSecret && (
                    <span className="rounded bg-warn-soft px-1.5 py-0.5 text-[12px] font-medium text-warn">
                      Used while building
                        </span>
                  )}
                  {skippedSecretBuildVar && (
                    <span className="rounded border border-warn-line bg-warn-soft px-1.5 py-0.5 text-[12px] font-medium text-warn">
                      Secret, not in the build
                    </span>
                  )}
                  <span className="font-mono text-subtle">
                    {entry.maskedValue}
                  </span>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  {skippedSecretBuildVar && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onSetVarVisibility(entry.key, false)}
                      className="btn-press text-warn hover:underline cursor-pointer disabled:opacity-50"
                    >
                      Include in build
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setSingleKey(entry.key);
                      setSingleVal("");
                      setEntryMode("single");
                    }}
                    className="btn-press text-muted hover:text-fg cursor-pointer"
                  >
                    Update
                  </button>
                  <button
                    type="button"
                    onClick={() => void onDeleteVar(entry.key)}
                    className={`${buttonGhost} hover:text-bad`}
                  >
                    Remove
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
