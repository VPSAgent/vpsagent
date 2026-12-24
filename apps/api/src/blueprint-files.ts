import fs from "node:fs";
import path from "node:path";

/** The files that `writeApartmentBlueprint` replaces, in the order they are put back. */
const BLUEPRINT_FILE_MODES = {
  "docker-compose.yml": 0o644,
  ".env": 0o600,
  "probe.json": 0o644,
} as const;

export type BlueprintFileName = keyof typeof BLUEPRINT_FILE_MODES;

export interface BlueprintFilesSnapshot {
  /** Writes the saved files back. Files that did not exist are left alone. Throws on failure. */
  restore(): void;
  /**
   * Like `restore`, but also removes what did not exist before: single files, or the whole
   * folder when the app had none. Nothing else in an existing folder is ever deleted.
   */
  restoreAndRemoveNew(): void;
}

/** Remembers an app's blueprint files, so that a failed change can be undone. */
export function snapshotBlueprintFiles(
  appDir: string,
  options: {
    /** Default: all of them. */
    files?: readonly BlueprintFileName[];
    /**
     * Makes the old `.env` from the encrypted store instead of keeping the file's plaintext.
     * Called only when restoring; null leaves an existing file as it is.
     */
    renderEnv?: () => string | null;
  } = {},
): BlueprintFilesSnapshot {
  const { renderEnv } = options;
  const names = options.files ?? (Object.keys(BLUEPRINT_FILE_MODES) as BlueprintFileName[]);
  const dirExisted = fs.existsSync(appDir);
  const saved = names.map((name) => {
    const filePath = path.join(appDir, name);
    const existed = fs.existsSync(filePath);
    const isRendered = name === ".env" && renderEnv !== undefined;
    const content = existed && !isRendered ? fs.readFileSync(filePath, "utf8") : null;
    return {
      filePath,
      existed,
      mode: BLUEPRINT_FILE_MODES[name],
      oldContent: () => (existed && isRendered ? renderEnv() : content),
    };
  });

  const putBack = (removeNew: boolean) => {
    for (const { filePath, existed, mode, oldContent } of saved) {
      const content = oldContent();
      if (content !== null) {
        fs.writeFileSync(filePath, content, { encoding: "utf8", mode });
      } else if (removeNew && !existed) {
        fs.rmSync(filePath, { force: true });
      }
    }
  };

  return {
    restore: () => putBack(false),
    restoreAndRemoveNew: () => {
      if (dirExisted) putBack(true);
      else fs.rmSync(appDir, { recursive: true, force: true });
    },
  };
}
